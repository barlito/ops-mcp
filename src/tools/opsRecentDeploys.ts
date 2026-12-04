import { z } from "zod";
import { imageLabel, timeOf } from "../cluster/swarm";
import type { ServiceSummary } from "../cluster/types";
import { type GhDeployment, isTagRef, RequestBudget } from "../github/GitHubClient";
import { bareTag, DeployLinkSchema, linkOf, matchDeployment, resolveRepo, resolveRepoRef, type SwarmFacts } from "../github/fuse";
import { ToolError, cursorParam, decodeCursor, defineTool, encodeCursor, envelopeSchema, limitParam, resolveServers, resolveWindow, scopeShape } from "./contract";
import { failureNote, fanOut } from "./fanOut";

const ItemSchema = z.object({
  server: z.string(),
  service: z.string().optional(),
  repo: z.string().optional(),
  stack: z.string().optional(),
  at: z.string(),
  // Start of the rollout: the ts to give ops_deploy_impact (`at` is when Swarm last touched the service, i.e. the end).
  started_at: z.string().optional(),
  state: z.string().optional(),
  message: z.string().optional(),
  image: z.string().optional(),
  previous_image: z.string().optional(),
  failed_image: z.string().optional(),
  github: DeployLinkSchema.optional(),
  github_only: z.literal(true).optional(),
  // The repository is the stack name, not a label or registry entry.
  repo_guess: z.literal(true).optional(),
});
type Item = z.infer<typeof ItemSchema>;

// Exclusive upper bounds (ms) of the next page: Swarm updates by `at`, GitHub-only deployments by creation.
const CursorSchema = z.object({ s: z.number().int().min(0), g: z.number().int().min(0) });
const NO_BOUND = Number.MAX_SAFE_INTEGER;
const MAX_LOOKUPS = 60;
const LOOKBACK_MS = 3_600_000;
const MAX_REPOS = 20;
const GITHUB_REQUEST_BUDGET = 30;
const FAILED_STATUSES = new Set(["failure", "error"]);

interface Repo {
  server: string;
  stack?: string;
  guess: boolean;
}

interface Looked {
  item: Item;
  // Same image as before and no update state: nothing visibly changed.
  unchanged: boolean;
  repo?: string;
  matchTags: string[];
  reachedTags: string[];
}

const gh = (d: Item["github"]): string => (d ? ` [github #${d.deployment_id} ${d.kind} ${d.tag ?? d.ref ?? "?"} ${d.sha} ${d.status}${d.creator ? ` by ${d.creator}` : ""}${d.run_url ? ` ${d.run_url}` : ""}]` : "");

export const opsRecentDeploys = defineTool({
  name: "ops_recent_deploys",
  description:
    "List the services updated in the window (newest first) with `at` (when Swarm last touched the service, the end of the rollout), `started_at` (start of the rollout: pass it as ts to ops_deploy_impact) and their update state (completed, rollback_completed, paused), message, and the image before and after. Use it to answer 'what changed recently' when something started failing. Swarm keeps only the last update of each service. Updates with the same image as before and no update state (e.g. a scale or a config touch) are hidden and counted in the summary; include_unchanged=true lists them. Follow next_cursor for older updates. After an automatic rollback Swarm restores the old spec and forgets the failed one: image is then the restored version and failed_image the version that failed, taken from recent failed tasks. previous_image is the image before the update otherwise (also after a manual rollback). When GitHub Deployments are configured, each update carries the matching production deployment in `github` (deployment_id for ops_deploy_impact, tag, short sha, status, run_url, creator; kind rollback when it was a swarm-rollback run (a branch ref in a repo that also deploys tags); a deployment from a branch carries ref and the running image tag, since its tag comes from Swarm), and production deployments of the window with no matching current Swarm update are listed after the Swarm updates with github_only, `repo` and no image or service: Swarm keeps only the last update of a service, so an older successful deploy also appears there; look at the status (failure or error means the deploy itself failed, possibly before reaching Swarm).",
  inputSchema: z.object({ server: scopeShape.server, since: scopeShape.since, until: scopeShape.until, limit: limitParam(10, 20), include_unchanged: z.boolean().default(false).describe("Also list updates whose image did not change and that carry no update state (hidden and counted in the summary by default)."), cursor: cursorParam }),
  outputSchema: envelopeSchema(ItemSchema),
  formatItem: (d: Item) => `${d.at}${d.started_at ? ` (started ${d.started_at})` : ""} ${d.server} ${d.service ?? d.repo} ${d.previous_image ? `${d.previous_image} -> ` : ""}${d.image ?? "(no matching current Swarm update)"}${d.state ? ` ${d.state}` : ""}${d.failed_image ? ` (failed: ${d.failed_image})` : ""}${d.message ? ` "${d.message}"` : ""}${gh(d.github)}`,
  async handler(args, ctx) {
    const window = resolveWindow(args, ctx.now());
    const { ok, failed } = await fanOut(ctx, resolveServers(ctx.registry, args.server), (source) => source.listServices({}, { signal: ctx.signal }));
    const inWindow = (updatedAt: string): boolean => timeOf(updatedAt) >= window.from.getTime() && timeOf(updatedAt) <= window.to.getTime();
    const allRecent = ok
      .flatMap(({ server, value }) => value.filter((s) => inWindow(s.updated_at)).map((s) => ({ server, service: s })))
      .sort((a, b) => timeOf(b.service.updated_at) - timeOf(a.service.updated_at) || a.service.name.localeCompare(b.service.name));
    const cursor = args.cursor === undefined ? undefined : decodeCursor(args.cursor, CursorSchema);
    const candidates = cursor ? allRecent.filter((r) => timeOf(r.service.updated_at) < cursor.s) : allRecent;
    const lookup = async ({ server, service }: (typeof allRecent)[number]): Promise<Looked> => {
      const update = await ctx.cluster(server).serviceUpdateHistory(service.id, { signal: ctx.signal });
      const item: Item = {
        server: server.slug,
        service: update.service,
        ...(update.stack === undefined ? {} : { stack: update.stack }),
        at: update.updated_at,
        ...(update.update_status?.started_at ? { started_at: update.update_status.started_at } : {}),
        ...(update.update_status ? { state: update.update_status.state } : {}),
        ...(update.update_status?.message ? { message: update.update_status.message } : {}),
        image: imageLabel(update.image),
        ...(update.previous_image ? { previous_image: imageLabel(update.previous_image) } : {}),
        ...(update.failed_image ? { failed_image: imageLabel(update.failed_image) } : {}),
      };
      const tag = (t?: string): string[] => (t ? [t] : []);
      const matchTags = [...tag(update.image.tag), ...tag(update.failed_image?.tag)];
      const unchanged = !update.update_status && update.previous_image !== undefined && JSON.stringify(update.previous_image) === JSON.stringify(update.image);
      return { item, unchanged, repo: resolveRepo(service, ctx.registry), matchTags, reachedTags: [...matchTags, ...tag(update.previous_image?.tag)] };
    };
    // Looks updates up newest first, a batch at a time, until enough of them are worth showing.
    const looked: Looked[] = [];
    let consumed = 0;
    let lookupFailures = 0;
    const shown = (): number => looked.filter((l) => args.include_unchanged || !l.unchanged).length;
    while (consumed < candidates.length && consumed < MAX_LOOKUPS && shown() < args.limit) {
      const batch = candidates.slice(consumed, consumed + args.limit);
      consumed += batch.length;
      const settled = await Promise.allSettled(batch.map(lookup));
      // A service removed since the listing is simply gone from the deploys.
      looked.push(...settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
      lookupFailures += settled.filter((r) => r.status === "rejected" && !(r.reason instanceof ToolError && r.reason.code === "not_found")).length;
    }
    let items: Item[] = looked.map((l) => l.item);
    const githubOnly: Item[] = [];
    let githubNote = "";
    if (ctx.github) {
      const repos = new Map<string, Repo>();
      const collect = (recentOnly: boolean): void => {
        for (const { server, value } of ok) {
          for (const s of value) {
            const ref = resolveRepoRef(s, ctx.registry);
            if (ref !== undefined && !repos.has(ref.repo) && inWindow(s.updated_at) === recentOnly) repos.set(ref.repo, { server: server.slug, stack: s.stack, guess: ref.guess });
          }
        }
      };
      // Repos with a Swarm update in the window first: the others only matter for deployments that failed before reaching Swarm.
      collect(true);
      collect(false);
      // Guessed repositories last: they are the first to be dropped by the cap.
      const ordered = [...repos.keys()].sort((a, b) => Number(repos.get(a)!.guess) - Number(repos.get(b)!.guess));
      const names = ordered.slice(0, MAX_REPOS);
      const skipped = repos.size - names.length;
      const budget = new RequestBudget(GITHUB_REQUEST_BUDGET);
      const ghWindow = { from: new Date(window.from.getTime() - LOOKBACK_MS), to: window.to };
      const results = await Promise.allSettled(names.map((repo) => ctx.github!.recentDeployments(repo, ghWindow, { signal: ctx.signal, budget })));
      const cancelled = results.find((r) => r.status === "rejected" && r.reason instanceof ToolError && r.reason.code === "cancelled");
      if (cancelled) throw (cancelled as PromiseRejectedResult).reason;
      const byRepo = new Map<string, GhDeployment[]>();
      const errors = new Set<string>();
      results.forEach((r, i) => {
        if (r.status === "fulfilled") byRepo.set(names[i]!, r.value);
        else if (!(r.reason instanceof ToolError && r.reason.code === "not_found" && repos.get(names[i]!)!.guess)) errors.add(r.reason instanceof ToolError ? r.reason.code : "error");
      });
      githubNote = `${errors.size ? `; GitHub unavailable (${[...errors].join(", ")})` : ""}${budget.exhausted ? `; GitHub request budget (${GITHUB_REQUEST_BUDGET}) reached, results partial` : ""}${skipped > 0 ? `; ${skipped} repositories not queried (limit ${MAX_REPOS})` : ""}`;

      const matchTags = new Map(looked.map((l) => [`${l.item.server}/${l.item.service}`, l.matchTags]));
      const reached = new Map<string, Set<string>>();
      const markReached = (repo: string | undefined, tags: string[]): void => {
        if (repo === undefined) return;
        const set = reached.get(repo) ?? new Set<string>();
        for (const t of tags) set.add(bareTag(t));
        reached.set(repo, set);
      };
      for (const { service: s } of allRecent) markReached(resolveRepo(s, ctx.registry), s.image.tag ? [s.image.tag] : []);
      for (const l of looked) markReached(l.repo, l.reachedTags);

      const matched = new Set<number>();
      const links = new Map(
        allRecent.map(({ server, service: s }) => {
          const repo = resolveRepo(s, ctx.registry);
          const deployments = repo === undefined ? undefined : byRepo.get(repo);
          const key = `${server.slug}/${s.name}`;
          const facts: SwarmFacts = { at: timeOf(s.updated_at), tags: matchTags.get(key) ?? (s.image.tag ? [s.image.tag] : []) };
          const d = deployments && matchDeployment(facts, deployments);
          if (!d) return [key, undefined] as const;
          matched.add(d.id);
          return [key, linkOf(d, s.image.tag)] as const;
        }),
      );
      const guessed = (repo: string | undefined): { repo_guess?: true } => (repo !== undefined && repos.get(repo)?.guess ? { repo_guess: true } : {});
      const repoOf = new Map(allRecent.map(({ server, service: s }) => [`${server.slug}/${s.name}`, resolveRepo(s, ctx.registry)]));
      items = items.map((i) => {
        const key = `${i.server}/${i.service}`;
        const github = links.get(key);
        return github ? { ...i, github, ...guessed(repoOf.get(key)) } : i;
      });
      for (const [repo, deployments] of byRepo) {
        for (const d of deployments) {
          if (matched.has(d.id) || !inWindow(d.created_at) || timeOf(d.created_at) >= (cursor?.g ?? NO_BOUND) || (isTagRef(d.ref) && reached.get(repo)?.has(bareTag(d.ref)))) continue;
          const { server, stack } = repos.get(repo)!;
          githubOnly.push({ server, repo, ...(stack === undefined ? {} : { stack }), at: d.created_at, github: linkOf(d), github_only: true, ...guessed(repo) });
        }
      }
      githubOnly.sort((a, b) => timeOf(b.at) - timeOf(a.at));
    }
    // A hidden update that matched a GitHub deployment stays: it is a deploy.
    const hiddenKeys = new Set(args.include_unchanged ? [] : looked.filter((l) => l.unchanged && !items.find((i) => i.server === l.item.server && i.service === l.item.service)?.github).map((l) => `${l.item.server}/${l.item.service}`));
    const swarm = items.filter((i) => !hiddenKeys.has(`${i.server}/${i.service}`));
    const failedDeploys = githubOnly.filter((i) => FAILED_STATUSES.has(i.github?.status ?? "")).length;
    const more = consumed < candidates.length;
    const page = [...swarm.slice(0, args.limit), ...githubOnly.slice(0, args.limit)];
    const lastConsumed = looked[looked.length - 1]?.item.at;
    return {
      summary: `${allRecent.length} service update${allRecent.length === 1 ? "" : "s"} in the window${hiddenKeys.size ? ` (${hiddenKeys.size} unchanged hidden: same image, no update state)` : ""}${githubOnly.length ? `, ${githubOnly.length} GitHub deployment${githubOnly.length === 1 ? "" : "s"} without a matching Swarm update${failedDeploys ? ` (${failedDeploys} failed)` : ""}` : ""}${failureNote(failed)}${lookupFailures ? `; ${lookupFailures} lookup${lookupFailures === 1 ? "" : "s"} failed` : ""}${ctx.github ? githubNote : "; GitHub not configured"}`,
      items: page,
      truncated: more || swarm.length > args.limit || githubOnly.length > args.limit,
      next_cursor: (kept) => {
        const keptItems = page.slice(0, kept);
        const keptSwarm = keptItems.filter((i) => !i.github_only);
        const keptGh = keptItems.filter((i) => i.github_only);
        // Everything visible so far is shown: skip past the updates looked up (hidden ones included).
        const lastSwarm = keptSwarm.length === swarm.length ? lastConsumed : keptSwarm[keptSwarm.length - 1]?.at;
        const lastGh = keptGh.length ? keptGh[keptGh.length - 1]!.at : undefined;
        const s = lastSwarm === undefined ? (cursor?.s ?? NO_BOUND) : timeOf(lastSwarm);
        const g = lastGh === undefined ? (cursor?.g ?? NO_BOUND) : timeOf(lastGh);
        return encodeCursor({ s, g });
      },
      window,
    };
  },
});
