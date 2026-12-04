import { z } from "zod";
import { timeOf } from "../cluster/swarm";
import { linkOf, matchDeployment, resolveRepo } from "../github/fuse";
import { countLines } from "../logs/count";
import { SAMPLE_LINES } from "../logs/fetch";
import { distinctDisplay } from "../logs/fingerprint";
import { levelPatterns } from "../logs/patterns";
import { withConcurrency, withSignal } from "../logs/LokiClient";
import { containerStartsQuery, FIRST_BUCKET_LABEL, FIRST_BUCKET_S, LAST_BUCKET_LABEL, LAST_BUCKET_S, p95Query, requestsSeries, spanSeconds, stackLevelOnly, totalQuery } from "../metrics/serviceQueries";
import { coverageNote, coverageStart, minStepSeconds, scrapeSeconds } from "../metrics/series";
import { redactAll } from "../platform/redact/secrets";
import { resolveTraefikNames } from "./traefikNames";
import { ToolError, type TimeWindow, defineTool, envelopeSchema, nameParam, parseInstant, resolveServers, scopeShape } from "./contract";

const MINUTE_MS = 60_000;
const DEFAULT_WINDOW_MS = 30 * MINUTE_MS;
const MAX_WINDOW_MS = 120 * MINUTE_MS;
const MIN_WINDOW_MS = MINUTE_MS;
// A Swarm update this close after the GitHub deployment is the rollout of that deployment.
const ROLLOUT_MS = 30 * MINUTE_MS;
// A ts a few seconds after the rollout completed still means that rollout.
const SNAP_TOLERANCE_MS = 5_000;
// Loki allows 4 concurrent queries: leave half of them to the other tools.
const LOKI_CONCURRENCY = 2;
const TOP_PATTERNS = 3;
// A pattern seen once is noise, not a new failure mode.
const MIN_PATTERN_COUNT = 2;
const FAILED_STATES = new Set(["failed", "rejected"]);

const MetricSchema = z.object({
  kind: z.literal("metric"),
  metric: z.string(),
  unit: z.string(),
  before: z.number().nullable(),
  after: z.number().nullable(),
  delta: z.number().nullable(),
  note: z.string().optional(),
});
const PatternSchema = z.object({ kind: z.literal("pattern"), level: z.string(), pattern: z.string(), count: z.number(), example: z.string() });
const ItemSchema = z.discriminatedUnion("kind", [MetricSchema, PatternSchema]);
type Item = z.infer<typeof ItemSchema>;
type Metric = z.infer<typeof MetricSchema>;

interface Reading {
  value: number | null;
  note?: string;
}

const sig = (v: number): number => Number(v.toPrecision(4));
const show = (v: number | null): string => (v === null ? "n/a" : String(v));

// A failing backend only costs its own metric; a cancelled call still aborts the whole tool.
async function read(fn: () => Promise<number | null>): Promise<Reading> {
  try {
    const value = await fn();
    return { value: value === null ? null : sig(value) };
  } catch (err) {
    if (err instanceof ToolError && err.code === "cancelled") throw err;
    return { value: null, note: err instanceof ToolError ? redactAll(err.message) : "query failed" };
  }
}

function metric(name: string, unit: string, before: Reading, after: Reading, ...notes: Array<string | undefined>): Metric {
  const missing = before.value === null || after.value === null;
  const all = [before.note, after.note, ...notes, missing && !before.note && !after.note ? "no data" : undefined].filter((n): n is string => Boolean(n));
  return {
    kind: "metric",
    metric: name,
    unit,
    before: before.value,
    after: after.value,
    delta: missing ? null : sig(after.value! - before.value!),
    ...(all.length ? { note: [...new Set(all)].join("; ") } : {}),
  };
}

export const opsDeployImpact = defineTool({
  name: "ops_deploy_impact",
  description:
    "Did a deploy break something? Compares equal windows before and after a deploy of one service: error log lines (error and above) and the top 3 new error patterns (present after, absent before), Traefik 5xx rate (%) and p95 latency (ms), container starts and Swarm failed tasks. Give deploy_id (GitHub deployment id from ops_recent_deploys, needs the GitHub token) or ts (RFC 3339 instant of the deploy; use started_at of ops_recent_deploys, not at). When deploy_id matches a Swarm update within 30 minutes, the rollout time of that update is the instant; a ts falling inside the service's current rollout is moved to its start and the summary says so. If the after-window ends in the future both windows are shortened to the elapsed time, and the summary says so. A metric without data is null with a note (Traefik: a note says which side had no traffic). Container starts include the rollout's own containers when the rollout starts inside the after window. Traefik series are matched on the service names declared by the Swarm labels (traefik.http.services.<name>), else on the Swarm service name, its stack prefix or the auto-generated name; a note says when only the stack-level Traefik service matched.",
  inputSchema: z.object({
    server: nameParam.describe("Server slug (see ops_list_servers)."),
    service: nameParam.describe("Full Swarm service name, e.g. carapp_php."),
    deploy_id: z.number().int().positive().optional().describe("GitHub deployment id (from ops_recent_deploys, field github.deployment_id)."),
    ts: scopeShape.until.unwrap().optional().describe("Deploy instant, RFC 3339. Alternative to deploy_id."),
    window: z.string().regex(/^\d{1,3}[mh]$/, "window must be a duration like 15m, 30m or 2h").optional().describe("Length of each of the two windows (default 30m, max 2h)."),
  }),
  outputSchema: envelopeSchema(ItemSchema),
  formatItem: (i: Item) =>
    i.kind === "pattern"
      ? `NEW ${i.level} PATTERN x${i.count} ${i.pattern} | e.g. ${i.example}`
      : `${i.metric} (${i.unit}) ${show(i.before)} -> ${show(i.after)}${i.delta === null ? "" : ` (${i.delta > 0 ? "+" : ""}${i.delta})`}${i.note ? ` [${i.note}]` : ""}`,
  async handler(args, ctx) {
    if ((args.deploy_id === undefined) === (args.ts === undefined)) throw new ToolError("invalid_arguments", "Give exactly one of deploy_id or ts.");
    const [server] = resolveServers(ctx.registry, args.server);
    const length = args.window === undefined ? DEFAULT_WINDOW_MS : Number(args.window.slice(0, -1)) * (args.window.endsWith("h") ? 60 : 1) * MINUTE_MS;
    if (length > MAX_WINDOW_MS || length < MIN_WINDOW_MS) throw new ToolError("invalid_window", "window must be between 1m and 2h.");

    const service = await ctx.cluster(server!).getService(args.service, { signal: ctx.signal });
    const swarmAt = timeOf(service.update_status?.started_at ?? service.updated_at);
    const rollbackState = service.update_status?.state.startsWith("rollback") ?? false;
    let instant: number;
    let version: string | undefined;
    let rolledBack = false;
    let movedToStart = false;
    let unlinked = false;
    if (args.deploy_id !== undefined) {
      if (!ctx.github) throw new ToolError("backend_unavailable", "GitHub Deployments are not configured: pass ts instead of deploy_id.");
      const repo = resolveRepo(service, ctx.registry);
      if (repo === undefined) throw new ToolError("invalid_arguments", `No repository known for ${args.service} (registry stack_projects, or a stack named like the repository): pass ts instead of deploy_id.`);
      const deployment = await ctx.github.deployment(repo, args.deploy_id, { signal: ctx.signal });
      const created = Date.parse(deployment.created_at);
      // Only a rollout the linking rules attach to THAT deployment is its rollout: it must be the one matchDeployment picks
      // among all the deployments of the repository (not a newer redeploy of the same tag, minutes later).
      const others = await ctx.github.recentDeployments(repo, { from: new Date(0), to: ctx.now() }, { signal: ctx.signal }).catch((err: unknown) => {
        if (err instanceof ToolError && err.code === "cancelled") throw err;
        return [];
      });
      const all = [...others.filter((d) => d.id !== deployment.id), deployment];
      // After an automatic rollback the failed image is gone from the spec: the nearest deployment created before the rollout, by time alone.
      const picked = rollbackState
        ? all.filter((d) => swarmAt >= Date.parse(d.created_at) && swarmAt - Date.parse(d.created_at) <= ROLLOUT_MS).sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at))[0]
        : matchDeployment(
            { at: swarmAt, images: [service.image], changed: service.previous_image === undefined || JSON.stringify(service.previous_image) !== JSON.stringify(service.image), hasState: service.update_status !== undefined },
            all,
            repo,
            ctx.github.owner,
          );
      const related = picked?.id === deployment.id;
      rolledBack = related && rollbackState;
      const rolledOut = related && !rolledBack;
      instant = rolledOut ? swarmAt : created;
      version = linkOf(deployment, rolledOut ? service.image.tag : undefined).tag;
      unlinked = !related;
    } else {
      instant = parseInstant(args.ts!, "ts").getTime();
      // A ts inside the current rollout (e.g. its end, as `at` of ops_recent_deploys) is moved to the rollout start.
      // Not for a rollback: its start is not the deploy being examined.
      const status = service.update_status;
      const startedAt = status?.started_at ? timeOf(status.started_at) : undefined;
      if (startedAt !== undefined && !rollbackState) {
        const inProgress = status!.state === "updating";
        const end = status!.completed_at ? timeOf(status!.completed_at) : inProgress ? ctx.now().getTime() : status!.state.endsWith("paused") ? Math.min(timeOf(service.updated_at), startedAt + ROLLOUT_MS) : startedAt;
        if (instant > startedAt && instant <= end + SNAP_TOLERANCE_MS) {
          instant = startedAt;
          movedToStart = true;
        }
      }
      const related = Math.abs(swarmAt - instant) <= ROLLOUT_MS;
      rolledBack = related && rollbackState;
      version = related && !rolledBack ? service.image.tag : undefined;
    }

    const now = ctx.now().getTime();
    if (instant >= now) throw new ToolError("invalid_window", "The deploy instant is in the future.");
    const span = Math.min(length, now - instant);
    if (span < MIN_WINDOW_MS) throw new ToolError("invalid_window", "The deploy is too recent to compare: wait at least a minute.");
    const before: TimeWindow = { from: new Date(instant - span), to: new Date(instant) };
    const after: TimeWindow = { from: new Date(instant), to: new Date(instant + span) };
    const partial = span < length;

    const loki = withConcurrency(withSignal(ctx.loki, ctx.signal), LOKI_CONCURRENCY);
    const scope = { server: args.server, service: args.service };
    const prom = (promql: string, w: TimeWindow): Promise<number | null> => ctx.prom.query(promql, w.to, { signal: ctx.signal }).then((s) => s[0]?.value ?? null);
    const { matcher, stack, names, sharedWith, guessed, sharingUnknown } = await resolveTraefikNames(ctx, server!, args.service, service);
    const requests = requestsSeries(matcher);
    const p95 = (w: TimeWindow): string => `1000 * ${p95Query(`increase(traefik_service_request_duration_seconds_bucket{${matcher}}[${spanSeconds(w)}s])`)}`;
    // Metrics only exist from some date: a before-window they do not cover says nothing about traffic or starts.
    const whole: TimeWindow = { from: before.from, to: after.to };
    const coverStep = minStepSeconds(whole);
    const [trafficStart, containerStart, scrape] = await Promise.all([
      coverageStart(ctx.prom, `count(traefik_service_requests_total{${matcher}})`, whole, coverStep, ctx.signal),
      coverageStart(ctx.prom, `count(container_memory_working_set_bytes{server="${args.server}"})`, whole, coverStep, ctx.signal),
      scrapeSeconds(ctx.prom, `traefik_service_requests_total{${matcher}}`, whole.to, ctx.signal),
    ]);
    // Totals start at the coverage start of the Traefik series, with no tolerance (relabelled series carry old cumulative values);
    // counted with the series born inside the window (Traefik creates code="500" at 1); empty without any traffic.
    const increase = (w: TimeWindow, selectorExtra = ""): string => {
      const from = trafficStart.start !== undefined && trafficStart.start.getTime() > w.from.getTime() ? trafficStart.start : w.from;
      const covered: TimeWindow = { from, to: w.to };
      // Nothing of the window is covered: an expression that is always empty.
      if (spanSeconds(covered) <= 0) return "(vector(1) == 0)";
      return totalQuery(`traefik_service_requests_total{${matcher}${selectorExtra}}`, `traefik_service_requests_total{${matcher}}`, spanSeconds(covered), scrape, from !== w.from);
    };
    const errorRate = (w: TimeWindow): string => `100 * ${increase(w, ',code=~"5.."')} / ${increase(w)}`;
    const trafficMissing = coverageNote(trafficStart, before.from, coverStep);
    const containerMissing = coverageNote(containerStart, before.from, coverStep);
    const both = <T>(fn: (w: TimeWindow) => Promise<T>): Promise<[T, T]> => Promise.all([fn(before), fn(after)]);
    const failedTasks = async (): Promise<Array<{ at: number; error?: string }>> =>
      (await ctx.cluster(server!).listTasks({ service: args.service }, { signal: ctx.signal })).filter((t) => FAILED_STATES.has(t.state)).map((t) => ({ at: timeOf(t.updated_at), error: t.error }));
    const unavailable = (err: unknown, what: string): string => {
      if (err instanceof ToolError && err.code === "cancelled") throw err;
      return err instanceof ToolError ? redactAll(err.message) : `${what} unavailable`;
    };
    const inside = (at: number, w: TimeWindow): boolean => at >= w.from.getTime() && at < w.to.getTime();

    const [errors, patterns, rate, latency, volume, starts, matched, tasks] = await Promise.all([
      both((w) => read(() => countLines(loki, scope, "error", w))),
      Promise.all([levelPatterns(loki, scope, "error", before), levelPatterns(loki, scope, "error", after)]).then(
        (groups) => ({ groups }),
        (err: unknown) => ({ error: unavailable(err, "pattern lookup") }),
      ),
      both((w) => read(() => prom(errorRate(w), w))),
      both((w) => read(() => prom(p95(w), w))),
      both((w) => read(() => prom(increase(w), w))),
      both((w) => read(() => prom(containerStartsQuery(args.server, args.service, w), w))),
      ctx.prom.query(`count by (service) (max_over_time(${requests}[${spanSeconds(after)}s]))`, after.to, { signal: ctx.signal }).catch((err: unknown) => {
        unavailable(err, "Traefik lookup");
        return [];
      }),
      failedTasks().then(
        (list): { list: typeof list; note?: string } => ({ list }),
        (err: unknown): { list: []; note?: string } => ({ list: [], note: unavailable(err, "Swarm tasks") }),
      ),
    ]);

    const shared = [
      stackLevelOnly(stack, matched.flatMap((s) => (s.labels.service ? [s.labels.service] : []))) ? `Traefik service ${matched.map((s) => s.labels.service).join(", ")} is shared by the whole stack` : "",
      sharedWith.length ? `Traefik service names also declared by ${sharedWith.join(", ")}` : "",
      sharingUnknown ? "other services' Traefik names could not be checked" : "",
      guessed ? "Traefik names guessed" : "",
    ].filter(Boolean).join("; ") || undefined;
    // "No traffic" only when the query answered empty over a covered window; a failed query already carries its own note.
    const traffic = (r: [Reading, Reading]): string | undefined => {
      const empty = r.map((x) => x.value === null && !x.note);
      // Where the data does not cover the window, an empty answer is no evidence of an absence.
      const none = trafficMissing ? undefined : empty[0] && empty[1] ? `no Traefik traffic for ${names.join(", ")}` : empty[0] ? "no Traefik traffic before the deploy" : empty[1] ? "no Traefik traffic after the deploy" : undefined;
      return [trafficMissing, none, shared].filter(Boolean).join("; ") || undefined;
    };
    const topSides = latency.flatMap((r, i) => (r.value !== null && r.value >= LAST_BUCKET_S * 1000 ? [["before", "after"][i]!] : []));
    const boundSides = latency.flatMap((r, i) => (r.value !== null && r.value <= FIRST_BUCKET_S * 1000 ? [["before", "after"][i]!] : []));
    // The rollout's own containers only fall in the after window when the instant is not past its start.
    const rolloutInAfter = swarmAt >= instant && swarmAt < after.to.getTime();
    const taskCount = (w: TimeWindow): Reading => ({ value: tasks.note ? null : tasks.list.filter((t) => inside(t.at, w)).length });
    const latestError = tasks.list.filter((t) => inside(t.at, after) && t.error).sort((a, b) => b.at - a.at)[0]?.error;
    const sampled = "groups" in patterns && patterns.groups.some((gs) => gs.capped);
    const patternNote = "error" in patterns ? `new error patterns unavailable: ${patterns.error}` : sampled ? `error patterns sampled from the newest ${SAMPLE_LINES} lines` : "groups" in patterns && patterns.groups.some((g) => g.skipped > 0) ? "error patterns sampled (time budget)" : undefined;

    const metrics: Metric[] = [
      metric("error_logs", "lines", errors[0], errors[1], patternNote),
      metric("traefik_5xx", "%", rate[0], rate[1], traffic(rate)),
      metric("traefik_p95_latency", "ms", latency[0], latency[1], traffic(latency), [boundSides.length ? `${boundSides.join(" and ")} p95 ${FIRST_BUCKET_LABEL}: upper bound` : "", topSides.length ? `${topSides.join(" and ")} p95 ${LAST_BUCKET_LABEL}: lower bound` : ""].filter(Boolean).join("; ") || undefined),
      metric("traefik_requests", "requests", volume[0], volume[1], traffic(volume)),
      metric("container_starts", "count", starts[0], starts[1], [rolloutInAfter ? "after includes the rollout's own containers" : undefined, containerMissing].filter(Boolean).join("; ") || undefined),
      metric("swarm_failed_tasks", "count", taskCount(before), taskCount(after), tasks.note ?? "Swarm keeps only a few past tasks per slot", latestError ? `latest after: ${latestError.slice(0, 120)}` : undefined),
    ];
    const newPatterns: Item[] =
      "groups" in patterns
        ? (() => {
            const known = new Set(patterns.groups[0].map((g) => g.key));
            return distinctDisplay(patterns.groups[1].filter((g) => !known.has(g.key)))
              .filter((g) => g.count >= MIN_PATTERN_COUNT)
              .sort((a, b) => b.count - a.count)
              .slice(0, TOP_PATTERNS)
              .map((g) => ({ kind: "pattern", level: g.level, pattern: g.pattern, count: g.count, example: g.example }));
          })()
        : [];

    const by = new Map(metrics.map((m) => [m.metric, m]));
    const fmt = (name: string, label: string, each = "", tail = ""): string | undefined => {
      const m = by.get(name)!;
      return m.before === null || m.after === null ? undefined : `${label} ${m.before}${each}→${m.after}${each}${tail}`;
    };
    const volume_ = by.get("traefik_requests")!;
    const reqs = volume_.before === null || volume_.after === null ? "" : `${volume_.before}→${volume_.after} req`;
    const lat = by.get("traefik_p95_latency")!;
    const bound = (v: number): string => (v <= FIRST_BUCKET_S * 1000 ? "<100" : v >= LAST_BUCKET_S * 1000 ? `≥${v}` : String(v));
    const p95Part = lat.before === null || lat.after === null ? undefined : `p95 ${bound(lat.before)}→${bound(lat.after)} ms`;
    const failedTaskChange = by.get("swarm_failed_tasks")!;
    const parts = [
      fmt("error_logs", "errors"),
      fmt("traefik_5xx", "5xx", "%", reqs ? ` of ${reqs}` : ""),
      p95Part,
      newPatterns.length ? `${newPatterns.length} new error pattern${newPatterns.length === 1 ? "" : "s"}` : undefined,
      failedTaskChange.after ? `${failedTaskChange.after} failed task${failedTaskChange.after === 1 ? "" : "s"} after` : undefined,
    ].filter((p): p is string => p !== undefined);
    const notes = [
      partial ? `after-window partial: ${Math.round(span / MINUTE_MS)} of ${Math.round(length / MINUTE_MS)} min` : undefined,
      unlinked ? "no Swarm rollout linked to this deployment, using its creation time" : undefined,
      movedToStart ? `ts inside the rollout: using its start ${new Date(instant).toISOString().slice(0, 19)}Z` : undefined,
      rolledBack ? `Swarm rolled back to ${service.image.tag ?? "the previous image"}` : undefined,
    ].filter((n): n is string => n !== undefined);
    return {
      summary: `${args.service}${version ? ` ${version}` : ""}: ${parts.length ? parts.join(", ") : "no comparable data"}${notes.length ? ` (${notes.join("; ")})` : ""}`,
      items: [...metrics, ...newPatterns],
      window: { from: before.from, to: after.to },
      scope,
    };
  },
});
