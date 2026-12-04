import { z } from "zod";
import { imageLabel, timeOf } from "../cluster/swarm";
import type { ServiceSummary } from "../cluster/types";
import { type GhDeployment, isTagRef, RequestBudget } from "../github/GitHubClient";
import { bareTag, DeployLinkSchema, linkOf, matchDeployment, resolveRepo, resolveRepoRef, type SwarmFacts } from "../github/fuse";
import { ToolError, cursorParam, decodeCursor, defineTool, encodeCursor, envelopeSchema, limitParam, resolveServers, resolveWindow, scopeShape } from "./contract";
import type { ServerEntry } from "../registry";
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

// Position in the candidate list (updated_at desc, server, service) and the window end it was built with.
const CursorSchema = z.object({ offset: z.number().int().min(0), to: z.number().int().min(0) });
const MAX_LOOKUPS = 60;
// A service Swarm touched this long after its update completed was not deployed (daemon restart, scale, ...).
const TOUCH_MS = 60_000;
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
  server: ServerEntry;
  service: ServiceSummary;
  // Position in the candidate list.
  index: number;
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
    const cursor = args.cursor === undefined ? undefined : decodeCursor(args.cursor, CursorSchema);
    // A cursor keeps the window end of the first page, so the candidate list does not shift under it.
    const window = resolveWindow(args, cursor ? new Date(cursor.to) : ctx.now());
    const { ok, failed } = await fanOut(ctx, resolveServers(ctx.registry, args.server), (source) => source.listServices({}, { signal: ctx.signal }));
    const inWindow = (updatedAt: string): boolean => timeOf(updatedAt) >= window.from.getTime() && timeOf(updatedAt) <= window.to.getTime();
    const allRecent = ok
      .flatMap(({ server, value }) => value.filter((s) => inWindow(s.updated_at)).map((s) => ({ server, service: s })))
      .sort((a, b) => timeOf(b.service.updated_at) - timeOf(a.service.updated_at) || a.server.slug.localeCompare(b.server.slug) || a.service.name.localeCompare(b.service.name));
    const offset = cursor?.offset ?? 0;
    const candidates = allRecent.slice(offset);
    const lookup = async ({ server, service }: (typeof allRecent)[number], index: number): Promise<Looked> => {
      const update = await ctx.cluster(server).serviceUpdateHistory(service.id, { signal: ctx.signal });
      const status = update.update_status;
      const touched = status?.completed_at !== undefined && timeOf(update.updated_at) - timeOf(status.completed_at) > TOUCH_MS;
      const item: Item = {
        server: server.slug,
        service: update.service,
        ...(update.stack === undefined ? {} : { stack: update.stack }),
        at: update.updated_at,
        ...(status?.started_at && !touched ? { started_at: status.started_at } : {}),
        ...(status ? { state: status.state } : {}),
        ...(status?.message ? { message: status.message } : {}),
        image: imageLabel(update.image),
        ...(update.previous_image ? { previous_image: imageLabel(update.previous_image) } : {}),
        ...(update.failed_image ? { failed_image: imageLabel(update.failed_image) } : {}),
      };
      const tag = (t?: string): string[] => (t ? [t] : []);
      const matchTags = [...tag(update.image.tag), ...tag(update.failed_image?.tag)];
      const unchanged = touched || (!status && update.previous_image !== undefined && JSON.stringify(update.previous_image) === JSON.stringify(update.image));
      return { item, server, service, index, unchanged, repo: resolveRepo(service, ctx.registry), matchTags, reachedTags: [...matchTags, ...tag(update.previous_image?.tag)] };
    };
    // Looks candidates up newest first, a batch at a time, until the page is full. Every candidate consumed advances the cursor, found or not.
    const looked: Looked[] = [];
    let consumed = 0;
    let lookupFailures = 0;
    let stopped = false;
    const shown = (): number => looked.filter((l) => args.include_unchanged || !l.unchanged).length;
    while (consumed < candidates.length && consumed < MAX_LOOKUPS && shown() < args.limit && !stopped) {
      const base = consumed;
      const batch = candidates.slice(base, Math.min(base + Math.max(args.limit - shown(), 1), MAX_LOOKUPS));
      consumed += batch.length;
      const settled = await Promise.allSettled(batch.map((c, i) => lookup(c, base + i)));
      const cancelled = settled.find((r) => r.status === "rejected" && r.reason instanceof ToolError && r.reason.code === "cancelled");
      if (cancelled) throw (cancelled as PromiseRejectedResult).reason;
      looked.push(...settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
      // A service removed since the listing is simply gone from the deploys.
      const broken = settled.filter((r) => r.status === "rejected" && !(r.reason instanceof ToolError && r.reason.code === "not_found")).length;
      lookupFailures += broken;
      stopped = broken === batch.length;
    }
    const visible = looked.filter((l) => args.include_unchanged || !l.unchanged);
    const hidden = looked.length - visible.length;

    let items: Item[] = visible.map((l) => l.item);
    const githubOnly: Item[] = [];
    let omittedGithub = 0;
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

      // A tag counts as having reached Swarm when any current service of the window runs it or a looked-up update came from it.
      const reached = new Map<string, Set<string>>();
      const markReached = (repo: string | undefined, tags: string[]): void => {
        if (repo === undefined) return;
        const set = reached.get(repo) ?? new Set<string>();
        for (const t of tags) set.add(bareTag(t));
        reached.set(repo, set);
      };
      for (const { service: s } of allRecent) markReached(resolveRepo(s, ctx.registry), s.image.tag ? [s.image.tag] : []);
      for (const l of looked) markReached(l.repo, l.reachedTags);

      // Only the updates shown link a deployment (a deployment may serve several services of one repo).
      const matched = new Set<number>();
      const links = new Map<string, ReturnType<typeof linkOf>>();
      for (const l of visible) {
        const deployments = l.repo === undefined ? undefined : byRepo.get(l.repo);
        const facts: SwarmFacts = { at: timeOf(l.service.updated_at), tags: l.matchTags.length ? l.matchTags : l.service.image.tag ? [l.service.image.tag] : [] };
        const d = deployments && matchDeployment(facts, deployments);
        if (!d) continue;
        matched.add(d.id);
        links.set(`${l.item.server}/${l.item.service}`, linkOf(d, l.service.image.tag));
      }
      // Updates on later pages claim their deployments too, so they are not listed twice across pages.
      for (const { service: s } of allRecent.slice(offset + consumed)) {
        const repo = resolveRepo(s, ctx.registry);
        const d = repo === undefined ? undefined : matchDeployment({ at: timeOf(s.updated_at), tags: s.image.tag ? [s.image.tag] : [] }, byRepo.get(repo) ?? []);
        if (d) matched.add(d.id);
      }
      const guessed = (repo: string | undefined): { repo_guess?: true } => (repo !== undefined && repos.get(repo)?.guess ? { repo_guess: true } : {});
      const repoOf = new Map(visible.map((l) => [`${l.item.server}/${l.item.service}`, l.repo]));
      items = items.map((i) => {
        const key = `${i.server}/${i.service}`;
        const github = links.get(key);
        return github ? { ...i, github, ...guessed(repoOf.get(key)) } : i;
      });
      // Deployments without a Swarm update are listed on the first page only.
      if (offset === 0) {
        const listed: Item[] = [];
        for (const [repo, deployments] of byRepo) {
          for (const d of deployments) {
            if (matched.has(d.id) || !inWindow(d.created_at) || (isTagRef(d.ref) && reached.get(repo)?.has(bareTag(d.ref)))) continue;
            const { server, stack } = repos.get(repo)!;
            listed.push({ server, repo, ...(stack === undefined ? {} : { stack }), at: d.created_at, github: linkOf(d), github_only: true, ...guessed(repo) });
          }
        }
        listed.sort((a, b) => timeOf(b.at) - timeOf(a.at));
        githubOnly.push(...listed.slice(0, args.limit));
        omittedGithub = listed.length - githubOnly.length;
      }
    }
    const failedDeploys = githubOnly.filter((i) => FAILED_STATUSES.has(i.github?.status ?? "")).length;
    const more = offset + consumed < allRecent.length;
    return {
      summary: `${allRecent.length} service update${allRecent.length === 1 ? "" : "s"} in the window${hidden ? ` (${hidden} unchanged hidden: same image or not deployed)` : ""}${githubOnly.length ? `, ${githubOnly.length} GitHub deployment${githubOnly.length === 1 ? "" : "s"} without a matching Swarm update${failedDeploys ? ` (${failedDeploys} failed)` : ""}${omittedGithub ? `, ${omittedGithub} more not listed` : ""}` : ""}${failureNote(failed)}${lookupFailures ? `; ${lookupFailures} lookup${lookupFailures === 1 ? "" : "s"} failed${stopped ? ", stopped" : ""}` : ""}${ctx.github ? githubNote : "; GitHub not configured"}`,
      items: [...items, ...githubOnly],
      truncated: more || omittedGithub > 0,
      next_cursor: (kept) => {
        // A byte-capped page resumes right after the last Swarm update it kept; otherwise after every candidate consumed.
        const keptSwarm = Math.min(kept, items.length);
        const next = keptSwarm < items.length ? (visible[keptSwarm - 1]?.index ?? -1) + 1 : consumed;
        return encodeCursor({ offset: offset + next, to: window.to.getTime() });
      },
      window,
    };
  },
});
