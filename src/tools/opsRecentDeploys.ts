import { z } from "zod";
import { imageLabel, timeOf } from "../cluster/swarm";
import type { ServiceSummary } from "../cluster/types";
import { type GhDeployment, isTagRef } from "../github/GitHubClient";
import { bareTag, DeployLinkSchema, linkOf, matchDeployment, ownsImage, resolveRepo, resolveRepoRef, type SwarmFacts } from "../github/fuse";
import { ToolError, defineTool, envelopeSchema, limitParam, resolveServers, resolveWindow, scopeShape } from "./contract";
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

// Updates looked up per call, in batches; the rest of the window is only counted.
const MAX_LOOKUPS = 150;
const BATCH = 10;
// A service Swarm touched this long after its update completed was not necessarily deployed again.
const TOUCH_MS = 60_000;
const MAX_GITHUB_ONLY = 20;
const LOOKBACK_MS = 3_600_000;
const MAX_REPOS = 20;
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
  // Same image as before and no update state: nothing visibly changed.
  unchanged: boolean;
  repo?: string;
  facts: Omit<SwarmFacts, "at">;
  start: number;
  reachedTags: string[];
}

const gh = (d: Item["github"]): string => (d ? ` [github #${d.deployment_id} ${d.kind} ${d.tag ?? d.ref ?? "?"} ${d.sha} ${d.status}${d.creator ? ` by ${d.creator}` : ""}${d.run_url ? ` ${d.run_url}` : ""}]` : "");

export const opsRecentDeploys = defineTool({
  name: "ops_recent_deploys",
  description:
    "List the services updated in the window (newest first) with `at` (when Swarm last touched the service, the end of the rollout), `started_at` (start of the rollout: pass it as ts to ops_deploy_impact) and their update state (completed, rollback_completed, paused), message, and the image before and after. Use it to answer 'what changed recently' when something started failing. Swarm keeps only the last update of each service. A worker whose previous_image equals its image was touched by a stack deploy of the same version, not redeployed with a new one. Updates that changed nothing (same image and no update state, or a rollout that completed before the window and was only touched by Swarm since) are hidden and counted in the summary unless they match a GitHub deployment; include_unchanged=true lists them. A rollout that completed inside the window is listed with at = its completion even if Swarm touched the service later. Updates beyond limit are only counted: narrow since/until to see them. After an automatic rollback Swarm restores the old spec and forgets the failed one: image is then the restored version and failed_image the version that failed, taken from recent failed tasks. previous_image is the image before the update otherwise (also after a manual rollback). When GitHub Deployments are configured, each update carries the matching production deployment in `github` (deployment_id for ops_deploy_impact, tag, short sha, status, run_url, creator; kind rollback when it was a swarm-rollback run (a branch ref in a repo that also deploys tags); a deployment from a branch carries ref and the running image tag, since its tag comes from Swarm), and production deployments of the window with no matching current Swarm update are listed after the Swarm updates (at most 20, the summary counts the others) with github_only, `repo` and no image or service: Swarm keeps only the last update of a service, so an older successful deploy also appears there; look at the status (failure or error means the deploy itself failed, possibly before reaching Swarm).",
  inputSchema: z.object({ server: scopeShape.server, since: scopeShape.since, until: scopeShape.until, limit: limitParam(20, 50), include_unchanged: z.boolean().default(false).describe("Also list updates whose image did not change and that carry no update state (hidden and counted in the summary by default).") }),
  outputSchema: envelopeSchema(ItemSchema),
  formatItem: (d: Item) => `${d.at}${d.started_at ? ` (started ${d.started_at})` : ""} ${d.server} ${d.service ?? d.repo} ${d.previous_image ? `${d.previous_image} -> ` : ""}${d.image ?? "(no matching current Swarm update)"}${d.state ? ` ${d.state}` : ""}${d.failed_image ? ` (failed: ${d.failed_image})` : ""}${d.message ? ` "${d.message}"` : ""}${gh(d.github)}`,
  async handler(args, ctx) {
    const window = resolveWindow(args, ctx.now());
    const { ok, failed } = await fanOut(ctx, resolveServers(ctx.registry, args.server), (source) => source.listServices({}, { signal: ctx.signal }));
    const inWindow = (updatedAt: string): boolean => timeOf(updatedAt) >= window.from.getTime() && timeOf(updatedAt) <= window.to.getTime();
    const candidates = ok
      .flatMap(({ server, value }) => value.filter((s) => timeOf(s.updated_at) >= window.from.getTime()).map((s) => ({ server, service: s })))
      .sort((a, b) => timeOf(b.service.updated_at) - timeOf(a.service.updated_at) || a.server.slug.localeCompare(b.server.slug) || a.service.name.localeCompare(b.service.name));
    const lookup = async ({ server, service }: (typeof candidates)[number]): Promise<Looked> => {
      const update = await ctx.cluster(server).serviceUpdateHistory(service.id, { signal: ctx.signal });
      const status = update.update_status;
      const completed = status?.completed_at ? timeOf(status.completed_at) : undefined;
      // Swarm touches services without deploying them: a rollout completed inside the window is the deploy (at = completion),
      // one completed before it is only a touch.
      const touchedLater = completed !== undefined && timeOf(update.updated_at) - completed > TOUCH_MS;
      const untouched = touchedLater && completed! < window.from.getTime();
      const item: Item = {
        server: server.slug,
        service: update.service,
        ...(update.stack === undefined ? {} : { stack: update.stack }),
        at: touchedLater && !untouched ? status!.completed_at! : update.updated_at,
        ...(status?.started_at && !untouched ? { started_at: status.started_at } : {}),
        ...(status ? { state: status.state } : {}),
        ...(status?.message ? { message: status.message } : {}),
        image: imageLabel(update.image),
        ...(update.previous_image ? { previous_image: imageLabel(update.previous_image) } : {}),
        ...(update.failed_image ? { failed_image: imageLabel(update.failed_image) } : {}),
      };
      const tag = (t?: string): string[] => (t ? [t] : []);
      const facts = {
        images: [update.image, ...(update.failed_image ? [update.failed_image] : [])],
        changed: update.previous_image === undefined || JSON.stringify(update.previous_image) !== JSON.stringify(update.image),
        hasState: status !== undefined,
      };
      const repo = resolveRepo(service, ctx.registry);
      const reachedImages = [...facts.images, ...(update.previous_image ? [update.previous_image] : [])].filter((i) => repo !== undefined && ownsImage(i.name, repo, ctx.github?.owner));
      const unchanged = untouched || (!status && update.previous_image !== undefined && JSON.stringify(update.previous_image) === JSON.stringify(update.image));
      return { item, server, service, unchanged, start: untouched ? completed! : timeOf(item.started_at ?? item.at), facts, repo, reachedTags: reachedImages.flatMap((i) => tag(i.tag)) };
    };
    // Looks the candidates up newest first in batches (up to MAX_LOOKUPS), stopping when a whole batch fails.
    const looked: Looked[] = [];
    let attempted = 0;
    let lookupFailures = 0;
    let stopped = false;
    while (attempted < Math.min(candidates.length, MAX_LOOKUPS) && !stopped) {
      const batch = candidates.slice(attempted, Math.min(attempted + BATCH, MAX_LOOKUPS));
      attempted += batch.length;
      const settled = await Promise.allSettled(batch.map(lookup));
      const cancelled = settled.find((r) => r.status === "rejected" && r.reason instanceof ToolError && r.reason.code === "cancelled");
      if (cancelled) throw (cancelled as PromiseRejectedResult).reason;
      looked.push(...settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])));
      // A service removed since the listing is simply gone from the deploys.
      const broken = settled.filter((r) => r.status === "rejected" && !(r.reason instanceof ToolError && r.reason.code === "not_found")).length;
      lookupFailures += broken;
      stopped = broken === batch.length;
    }
    const notLooked = candidates.length - attempted;
    // The real instant of an update is its `at`, not Swarm's updated_at (a later touch moves that one).
    const lookedAll = [...looked];
    looked.splice(0, looked.length, ...looked.filter((l) => inWindow(l.item.at)));
    const updateCount = looked.length + lookupFailures + notLooked;
    const keyOf = (i: { server: string; service?: string }): string => `${i.server}/${i.service}`;
    const links = new Map<string, NonNullable<Item["github"]>>();
    const matched = new Set<number>();
    const guessedRepos = new Set<string>();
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
      const ghWindow = { from: new Date(window.from.getTime() - LOOKBACK_MS), to: window.to };
      const results = await Promise.allSettled(names.map((repo) => ctx.github!.recentDeployments(repo, ghWindow, { signal: ctx.signal })));
      const cancelled = results.find((r) => r.status === "rejected" && r.reason instanceof ToolError && r.reason.code === "cancelled");
      if (cancelled) throw (cancelled as PromiseRejectedResult).reason;
      const byRepo = new Map<string, GhDeployment[]>();
      const errors = new Set<string>();
      results.forEach((r, i) => {
        if (r.status === "fulfilled") byRepo.set(names[i]!, r.value);
        else if (!(r.reason instanceof ToolError && r.reason.code === "not_found" && repos.get(names[i]!)!.guess)) errors.add(r.reason instanceof ToolError ? r.reason.code : "error");
      });
      githubNote = `${errors.size ? `; GitHub unavailable (${[...errors].join(", ")})` : ""}${skipped > 0 ? `; ${skipped} repositories not queried (limit ${MAX_REPOS})` : ""}`;

      // Matching runs once over every candidate of the window (looked up or not), hidden ones included, so a deployment is
      // either linked to an update or listed alone, never both.
      const reached = new Map<string, Set<string>>();
      const markReached = (repo: string | undefined, tags: string[]): void => {
        if (repo === undefined) return;
        const set = reached.get(repo) ?? new Set<string>();
        for (const t of tags) set.add(bareTag(t));
        reached.set(repo, set);
      };
      const byKey = new Map(lookedAll.map((l) => [`${l.server.slug}/${l.service.name}`, l]));
      for (const { server, service: s } of candidates) {
        const l = byKey.get(`${server.slug}/${s.name}`);
        const repo = l ? l.repo : resolveRepo(s, ctx.registry);
        markReached(repo, l ? l.reachedTags : s.image.tag && repo !== undefined && ownsImage(s.image.name, repo, ctx.github.owner) ? [s.image.tag] : []);
        // An update that was not looked up has no start, image history or state to judge by: it is never linked.
        const d = !l || repo === undefined ? undefined : matchDeployment({ at: l.start, ...l.facts }, byRepo.get(repo) ?? [], repo, ctx.github.owner);
        if (!d) continue;
        matched.add(d.id);
        links.set(`${server.slug}/${s.name}`, linkOf(d, s.image.tag));
        if (repo !== undefined && repos.get(repo)?.guess) guessedRepos.add(`${server.slug}/${s.name}`);
      }
      const listed: Item[] = [];
      for (const [repo, deployments] of byRepo) {
        for (const d of deployments) {
          if (matched.has(d.id) || !inWindow(d.created_at) || (isTagRef(d.ref) && reached.get(repo)?.has(bareTag(d.ref)))) continue;
          const { server, stack } = repos.get(repo)!;
          listed.push({ server, repo, ...(stack === undefined ? {} : { stack }), at: d.created_at, github: linkOf(d), github_only: true, ...(repos.get(repo)!.guess ? { repo_guess: true as const } : {}) });
        }
      }
      listed.sort((a, b) => timeOf(b.at) - timeOf(a.at));
      githubOnly.push(...listed.slice(0, MAX_GITHUB_ONLY));
      omittedGithub = listed.length - githubOnly.length;
    }
    // The link is known before anything is hidden: an unchanged update that matches a deployment is a deploy.
    const withLinks = looked.map((l): Item => {
      const key = keyOf(l.item);
      const github = links.get(key);
      return github ? { ...l.item, github, ...(guessedRepos.has(key) ? { repo_guess: true as const } : {}) } : l.item;
    });
    const visible = withLinks
      .filter((i, n) => args.include_unchanged || !looked[n]!.unchanged || i.github !== undefined)
      .sort((a, b) => timeOf(b.at) - timeOf(a.at) || a.server.localeCompare(b.server) || (a.service ?? "").localeCompare(b.service ?? ""));
    const hidden = looked.length - withLinks.filter((i, n) => args.include_unchanged || !looked[n]!.unchanged || i.github !== undefined).length;
    const swarm = visible.slice(0, args.limit);
    const overLimit = visible.length - swarm.length;
    const failedDeploys = githubOnly.filter((i) => FAILED_STATUSES.has(i.github?.status ?? "")).length;
    const cut = [
      overLimit ? `${overLimit} more updates over limit, narrow since/until` : "",
      notLooked ? `${notLooked} updates not looked up (max ${MAX_LOOKUPS}), use server= or since` : "",
    ].filter(Boolean);
    return {
      summary: `${updateCount} service update${updateCount === 1 ? "" : "s"} in the window${hidden ? ` (${hidden} unchanged hidden: same image or only touched)` : ""}${cut.length ? `; ${cut.join("; ")}` : ""}${githubOnly.length ? `, ${githubOnly.length} GitHub deployment${githubOnly.length === 1 ? "" : "s"} without a matching Swarm update${failedDeploys ? ` (${failedDeploys} failed)` : ""}${omittedGithub ? `, ${omittedGithub} more not listed` : ""}` : ""}${failureNote(failed)}${lookupFailures ? `; ${lookupFailures} lookup${lookupFailures === 1 ? "" : "s"} failed${stopped ? ", stopped" : ""}` : ""}${ctx.github ? githubNote : "; GitHub not configured"}`,
      items: [...swarm, ...githubOnly],
      truncated: overLimit > 0 || notLooked > 0 || omittedGithub > 0,
      window,
    };
  },
});
