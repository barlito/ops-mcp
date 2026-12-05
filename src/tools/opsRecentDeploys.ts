import { z } from "zod";
import { parseImage } from "../cluster/sanitize";
import { imageLabel, timeOf } from "../cluster/swarm";
import type { ImageRef, ServiceSummary, TaskInfo } from "../cluster/types";
import { type GhDeployment, isTagRef } from "../github/GitHubClient";
import { bareTag, type DeployLink, linkOf, matchDeployment, ownsImage, resolveRepo, resolveRepoRef, type SwarmFacts } from "../github/fuse";
import { ToolError, defineTool, envelopeSchema, limitParam, resolveServers, resolveWindow, scopeShape } from "./contract";
import type { ServerEntry } from "../registry";
import { failureNote, fanOut } from "./fanOut";

// Only what a reader needs to follow up: deployment_id goes to ops_deploy_impact.
const CompactLinkSchema = z.object({
  deployment_id: z.number(),
  kind: z.enum(["deploy", "rollback"]),
  tag: z.string().optional(),
  ref: z.string().optional(),
  status: z.string(),
  run_url: z.string().optional(),
});
const compactLink = ({ deployment_id, kind, tag, ref, status, run_url }: DeployLink): z.infer<typeof CompactLinkSchema> => ({ deployment_id, kind, ...(tag ? { tag } : {}), ...(ref ? { ref } : {}), status, ...(run_url ? { run_url } : {}) });

// Drops the registry host (first path segment holding a dot or a port, or localhost).
const shortName = (name: string): string => name.replace(/^(?:[^/]*[.:][^/]*|localhost)\//, "");
const shortImage = (image: ImageRef): string => imageLabel({ ...image, name: shortName(image.name) });
const shortDigest = (digest: string): string => digest.replace(/^sha256:/, "").slice(0, 12);

const TOUCHED = "touched by the stack deploy, image unchanged";
const UNKNOWN_PREVIOUS = "redeployed; previous version not in task history";

// Swarm's PreviousSpec is unreliable for some services (workers): the task history tells which image ran before the
// current one and since when the current one runs (oldest task of the run of current-image tasks). Without an older
// task of another image, `previous` is absent: `since` is then the oldest known task of the current image.
function fromTasks(tasks: TaskInfo[], current: string): { previous?: ImageRef; since: string } | false {
  const list = tasks.filter((t) => t.image !== undefined);
  const first = list.findIndex((t) => t.image === current);
  if (first < 0) return false;
  const prev = list.findIndex((t, i) => i > first && t.image !== current);
  if (prev < 0) return { since: list.filter((t) => t.image === current).reduce((a, t) => (timeOf(t.created_at) < timeOf(a) ? t.created_at : a), list[first]!.created_at) };
  return { previous: parseImage(list[prev]!.image), since: list[prev - 1]!.created_at };
}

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
  // Swarm ran a real update (state present) but the image is the same: redeployed, same version.
  same_version: z.literal(true).optional(),
  // The tag did not change but the image behind it did.
  image_change: z.string().optional(),
  note: z.string().optional(),
  github: CompactLinkSchema.optional(),
  github_only: z.literal(true).optional(),
  // The repository is the stack name, not a label or registry entry.
  repo_guess: z.literal(true).optional(),
});
type Item = z.infer<typeof ItemSchema>;

// Updates looked up per call, in batches; the rest of the window is only counted.
const MAX_LOOKUPS = 150;
const DEFAULT_LIMIT = 30;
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
}

const gh = (d: Item["github"]): string => (d ? ` [github #${d.deployment_id} ${d.kind} ${d.tag ?? d.ref ?? "?"} ${d.status}${d.run_url ? ` ${d.run_url}` : ""}]` : "");

export const opsRecentDeploys = defineTool({
  name: "ops_recent_deploys",
  description:
    "List the services updated in the window (newest first) with `at` (when Swarm last touched the service, the end of the rollout), `started_at` (start of the rollout: pass it as ts to ops_deploy_impact) and their update state (completed, rollback_completed, paused), message, and the image before and after. Use it to answer 'what changed recently' when something started failing. Swarm keeps only the last update of each service. previous_image comes from the service task history when it shows an earlier image (Swarm's own record is unreliable for workers), with started_at the start of the current image. A service whose previous_image equals its image (same tag and digest) was touched by a stack deploy of the same version: with an update state it is shown as same_version (redeployed, same version), without one it is hidden as unchanged. Same tag but another digest is reported in image_change (same tag, new image), never as same_version. Updates that changed nothing (same image and no update state, or a rollout that completed before the window and was only touched by Swarm since) are hidden and counted in the summary unless they match a GitHub deployment; include_unchanged=true lists them. A rollout that completed inside the window is listed with at = its completion even if Swarm touched the service later. Updates beyond limit are only counted: narrow since/until to see them. After an automatic rollback Swarm restores the old spec and forgets the failed one: image is then the restored version and failed_image the version that failed, taken from recent failed tasks. previous_image is the image before the update otherwise (also after a manual rollback). When GitHub Deployments are configured, each update carries the matching production deployment in `github` (deployment_id for ops_deploy_impact, tag, status, run_url; kind rollback when it was a swarm-rollback run (a branch ref in a repo that also deploys tags); a deployment from a branch carries ref and the running image tag, since its tag comes from Swarm), and production deployments of the window with no current Swarm update in the window are listed after the Swarm updates (failed ones always, first in the list, as are the Swarm updates whose linked deployment failed, which count in the failed total too; at most 20 of the others, the summary counts the rest) with github_only, `repo` and no image or service: Swarm keeps only the last update of a service, so an older successful deploy also appears there; look at the status (failure or error means the deploy itself failed, possibly before reaching Swarm).",
  inputSchema: z.object({ server: scopeShape.server, since: scopeShape.since, until: scopeShape.until, limit: limitParam(DEFAULT_LIMIT, 50), include_unchanged: z.boolean().default(false).describe("Also list updates whose image did not change and that carry no update state (hidden and counted in the summary by default).") }),
  outputSchema: envelopeSchema(ItemSchema),
  formatItem: (d: Item) => `${d.at}${d.started_at ? ` (started ${d.started_at})` : ""} ${d.server} ${d.service ?? d.repo} ${d.previous_image ? `${d.previous_image} -> ` : ""}${d.image ?? "(no matching current Swarm update)"}${d.state ? ` ${d.state}` : ""}${d.failed_image ? ` (failed: ${d.failed_image})` : ""}${d.note ? ` (${d.note})` : ""}${d.same_version ? " (redeployed, same version)" : ""}${d.image_change ? ` (${d.image_change})` : ""}${d.message ? ` "${d.message}"` : ""}${gh(d.github)}`,
  async handler(args, ctx) {
    const window = resolveWindow(args, ctx.now());
    const { ok, failed } = await fanOut(ctx, resolveServers(ctx.registry, args.server), (source) => source.listServices({}, { signal: ctx.signal }));
    const inWindow = (updatedAt: string): boolean => timeOf(updatedAt) >= window.from.getTime() && timeOf(updatedAt) <= window.to.getTime();
    const candidates = ok
      .flatMap(({ server, value }) => value.filter((s) => timeOf(s.updated_at) >= window.from.getTime()).map((s) => ({ server, service: s })))
      .sort((a, b) => timeOf(b.service.updated_at) - timeOf(a.service.updated_at) || a.server.slug.localeCompare(b.server.slug) || a.service.name.localeCompare(b.service.name));
    // One task listing per server, grouped by service (a service removed meanwhile just has no tasks).
    const tasksByServer = new Map<string, Map<string, TaskInfo[]>>();
    let taskFailures = 0;
    const needed = [...new Set(candidates.slice(0, MAX_LOOKUPS).map((c) => c.server.slug))];
    const settledTasks = await Promise.allSettled(
      ok.filter(({ server }) => needed.includes(server.slug)).map(async ({ server, value }) => {
        const tasks = await ctx.cluster(server).listTasks({}, { signal: ctx.signal, known: { services: value, nodes: [] } });
        const byService = new Map<string, TaskInfo[]>();
        for (const t of tasks) byService.set(t.service, [...(byService.get(t.service) ?? []), t]);
        tasksByServer.set(server.slug, byService);
      }),
    );
    const cancelledTasks = settledTasks.find((r) => r.status === "rejected" && r.reason instanceof ToolError && r.reason.code === "cancelled");
    if (cancelledTasks) throw (cancelledTasks as PromiseRejectedResult).reason;
    taskFailures = settledTasks.filter((r) => r.status === "rejected").length;
    const lookup = async ({ server, service }: (typeof candidates)[number]): Promise<Looked> => {
      const spec = await ctx.cluster(server).serviceUpdateHistory(service.id, { signal: ctx.signal });
      const rolledBack = spec.update_status?.state.startsWith("rollback") ?? false;
      const tasks = rolledBack ? undefined : tasksByServer.get(server.slug)?.get(service.name);
      const found = tasks && fromTasks(tasks, imageLabel(spec.image));
      // The task history only dates a deploy when the current image started inside the window (or right at the update):
      // an image that changed long ago and a service only touched since is a touch.
      const recent = found !== undefined && found !== false && (timeOf(found.since) >= window.from.getTime() || timeOf(spec.updated_at) - timeOf(found.since) <= TOUCH_MS * 5);
      const history = recent ? found : undefined;
      // The current image's first known task is recent and no older task exists: redeployed, previous version unknown
      // (Swarm's PreviousSpec is not trusted, the task history was pruned).
      const unknownPrevious = history !== undefined && history.previous === undefined;
      // Confirmed by the tasks: nothing changed inside the window.
      const confirmedSame = tasks !== undefined && !recent;
      const update = history?.previous ? { ...spec, previous_image: history.previous } : unknownPrevious ? { ...spec, previous_image: undefined } : confirmedSame && !spec.update_status ? { ...spec, previous_image: spec.image } : spec;
      const status = update.update_status;
      const completed = status?.completed_at ? timeOf(status.completed_at) : undefined;
      // Swarm touches services without deploying them: a rollout completed inside the window is the deploy (at = completion),
      // one completed before it is only a touch.
      const touchedLater = completed !== undefined && timeOf(update.updated_at) - completed > TOUCH_MS;
      const untouched = touchedLater && completed! < window.from.getTime();
      const sameTag = update.previous_image !== undefined && imageLabel(update.previous_image) === imageLabel(update.image);
      const before = update.previous_image?.digest;
      const after = update.image.digest;
      const newDigest = sameTag && before !== undefined && after !== undefined && before !== after;
      const oneSided = sameTag && (before === undefined) !== (after === undefined);
      const registryChanged = !sameTag && update.previous_image !== undefined && shortImage(update.previous_image) === shortImage(update.image);
      const at = touchedLater && !untouched ? status!.completed_at! : update.updated_at;
      // A start after the update (e.g. the oldest kept task of an hourly restart) or before the window is not this rollout's.
      const rawStart = untouched ? undefined : (status?.started_at ?? history?.since);
      const startedAt = rawStart !== undefined && timeOf(rawStart) >= window.from.getTime() && timeOf(rawStart) <= timeOf(at) + TOUCH_MS * 5 ? rawStart : undefined;
      const item: Item = {
        server: server.slug,
        service: update.service,
        ...(update.stack === undefined ? {} : { stack: update.stack }),
        at,
        ...(startedAt !== undefined ? { started_at: startedAt } : {}),
        ...(status ? { state: status.state } : {}),
        ...(status?.message ? { message: status.message } : {}),
        image: shortImage(update.image),
        ...(update.previous_image ? { previous_image: shortImage(update.previous_image) } : {}),
        ...(update.failed_image ? { failed_image: shortImage(update.failed_image) } : {}),
        ...(registryChanged ? { image_change: "registry changed" } : {}),
        ...(newDigest ? { image_change: `same tag, new image (digest ${shortDigest(before!)} → ${shortDigest(after!)})` } : oneSided ? { image_change: "same tag, digest unknown on one side" } : {}),
        ...(status && sameTag && !newDigest && !oneSided ? { same_version: true as const } : {}),
        ...(!status && !untouched && confirmedSame ? { note: TOUCHED } : {}),
        ...(unknownPrevious ? { note: UNKNOWN_PREVIOUS } : {}),
      };
      const facts = {
        images: [update.image, ...(update.failed_image ? [update.failed_image] : [])],
        changed: update.previous_image === undefined || JSON.stringify(update.previous_image) !== JSON.stringify(update.image),
        hasState: status !== undefined,
      };
      const repo = resolveRepo(service, ctx.registry);
      const unchanged = untouched || (!status && update.previous_image !== undefined && JSON.stringify(update.previous_image) === JSON.stringify(update.image));
      return { item, server, service, unchanged, start: untouched ? completed! : timeOf(item.started_at ?? item.at), facts, repo, };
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
    // A rollout that started inside the window belongs to it even when it ended after `until`.
    looked.splice(0, looked.length, ...looked.filter((l) => inWindow(l.item.at) || (l.item.started_at !== undefined && inWindow(l.item.started_at))));
    const updateCount = looked.length + lookupFailures + notLooked;
    const keyOf = (i: { server: string; service?: string }): string => `${i.server}/${i.service}`;
    const links = new Map<string, DeployLink>();
    const matched = new Set<number>();
    const guessedRepos = new Set<string>();
    const githubOnly: Item[] = [];
    const failedOnly: Item[] = [];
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

      // Matching runs once over the updates of the window (hidden ones included), so a deployment is either linked to an
      // update or listed alone, never both. An update outside the window claims nothing, and a tag an update used to run
      // (previous_image) suppresses nothing: that earlier update is not known to be in the window.
      for (const l of looked) {
        const d = l.repo === undefined ? undefined : matchDeployment({ at: l.start, ...l.facts }, byRepo.get(l.repo) ?? [], l.repo, ctx.github.owner);
        if (!d) continue;
        matched.add(d.id);
        links.set(keyOf(l.item), linkOf(d, l.service.image.tag));
        if (repos.get(l.repo!)?.guess) guessedRepos.add(keyOf(l.item));
      }
      // A tag that is the CURRENT image tag of an update of the window that no deployment claimed (a slow build: the deployment
      // was created long before the rollout) is not absent from Swarm. Never a previous_image tag, and never a tag whose update is
      // already linked to a deployment (an older redeploy of the same tag is superseded and stays listed).
      const running = new Map<string, Set<string>>();
      for (const l of looked) {
        if (l.repo === undefined || links.has(keyOf(l.item)) || !l.service.image.tag || !ownsImage(l.service.image.name, l.repo, ctx.github.owner)) continue;
        running.set(l.repo, (running.get(l.repo) ?? new Set<string>()).add(bareTag(l.service.image.tag)));
      }
      const listed: Item[] = [];
      for (const [repo, deployments] of byRepo) {
        for (const d of deployments) {
          if (matched.has(d.id) || !inWindow(d.created_at) || (isTagRef(d.ref) && running.get(repo)?.has(bareTag(d.ref)))) continue;
          const { server, stack } = repos.get(repo)!;
          listed.push({ server, repo, ...(stack === undefined ? {} : { stack }), at: d.created_at, github: compactLink(linkOf(d)), github_only: true, ...(repos.get(repo)!.guess ? { repo_guess: true as const } : {}) });
        }
      }
      listed.sort((a, b) => timeOf(b.at) - timeOf(a.at));
      const isFailed = (i: Item): boolean => FAILED_STATUSES.has(i.github?.status ?? "");
      const others = listed.filter((i) => !isFailed(i));
      failedOnly.push(...listed.filter(isFailed));
      githubOnly.push(...others.slice(0, MAX_GITHUB_ONLY));
      omittedGithub = others.length - Math.min(others.length, MAX_GITHUB_ONLY);
    }
    // The link is known before anything is hidden: an unchanged update that matches a deployment is a deploy.
    const withLinks = looked.map((l): Item => {
      const key = keyOf(l.item);
      const github = links.get(key);
      return github ? { ...l.item, github: compactLink(github), ...(guessedRepos.has(key) ? { repo_guess: true as const } : {}) } : l.item;
    });
    const failedLink = (i: Item): boolean => FAILED_STATUSES.has(i.github?.status ?? "");
    const visible = withLinks
      .filter((i, n) => args.include_unchanged || !looked[n]!.unchanged || i.github !== undefined)
      .sort((a, b) => Number(failedLink(b)) - Number(failedLink(a)) || timeOf(b.at) - timeOf(a.at) || a.server.localeCompare(b.server) || (a.service ?? "").localeCompare(b.service ?? ""));
    const hidden = looked.length - withLinks.filter((i, n) => args.include_unchanged || !looked[n]!.unchanged || i.github !== undefined).length;
    const swarm = visible.slice(0, args.limit);
    const overLimit = visible.length - swarm.length;
    const failedLinked = new Set([...links.values()].filter((d) => FAILED_STATUSES.has(d.status)).map((d) => d.deployment_id));
    const failedDeploys = failedOnly.length + failedLinked.size;
    const listedOnly = failedOnly.length + githubOnly.length;
    const cut = [
      overLimit ? `${overLimit} more updates not shown, raise limit or narrow since/until` : "",
      notLooked ? `${notLooked} updates not looked up (max ${MAX_LOOKUPS}), use server= or since` : "",
    ].filter(Boolean);
    return {
      summary: `${failedDeploys ? `${failedDeploys} failed deploy${failedDeploys === 1 ? "" : "s"}; ` : ""}${updateCount} service update${updateCount === 1 ? "" : "s"} in the window${hidden ? ` (${hidden} unchanged hidden: same image or only touched)` : ""}${cut.length ? `; ${cut.join("; ")}` : ""}${listedOnly ? `, ${listedOnly} GitHub deployment${listedOnly === 1 ? "" : "s"} with no current Swarm update in the window (Swarm keeps only the last update)${omittedGithub ? `, ${omittedGithub} more not listed` : ""}` : ""}${failureNote(failed)}${taskFailures ? `; task history unavailable for ${taskFailures} server${taskFailures === 1 ? "" : "s"}` : ""}${lookupFailures ? `; ${lookupFailures} lookup${lookupFailures === 1 ? "" : "s"} failed${stopped ? ", stopped" : ""}` : ""}${ctx.github ? githubNote : "; GitHub not configured"}`,
      items: [...failedOnly, ...swarm, ...githubOnly],
      truncated: overLimit > 0 || notLooked > 0 || omittedGithub > 0,
      window,
    };
  },
});
