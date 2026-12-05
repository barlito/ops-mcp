import { z } from "zod";
import { type LokiApi, withSignal } from "../logs/LokiClient";
import { DAY_MS, samplePatterns, topPatterns } from "../logs/patterns";
import { LEVELS, type Level, levelsFrom, selector, UNKNOWN } from "../logs/selector";
import { isoNs, toNs } from "../logs/time";
import { clampWindow, defineTool, envelopeSchema, type ScopeParams, resolveServers, resolveWindow, scopeShape } from "./contract";

const WEEK_MS = 7 * DAY_MS;
const MAX_COUNT_ROWS = 20;
// Above this share of unclassified lines in a service, its level counts say little.
const UNCLASSIFIED_MAX = 0.2;

const ItemSchema = z.object({
  kind: z.enum(["count", "pattern"]),
  server: z.string(),
  service: z.string(),
  level: z.string(),
  count: z.number(),
  pattern: z.string().optional(),
  first_seen: z.string().optional(),
  last_seen: z.string().optional(),
  example: z.string().optional(),
  // The count of a pattern comes from a sample of the lines, not from all of them.
  sampled: z.boolean().optional(),
  // With a sample: `count` is what the sample saw (a lower bound, and what ranks), `count_max` the most the pattern can have (every
  // unseen line of its service at that level belongs to it), `estimate` the point value if the unseen lines share like the seen ones.
  count_max: z.number().optional(),
  estimate: z.number().optional(),
  service_lines: z.number().optional(),
  // On the `unknown` row of a service: its share (%) of all the service's lines, and whether that is too high to trust its level counts.
  unclassified_pct: z.number().optional(),
  unreliable: z.boolean().optional(),
});
type Item = z.infer<typeof ItemSchema>;

// Counts every line (whatever its level) so the share of unclassified lines is exact; keeps the levels at `min` or above and the
// `unknown` rows, which are counted apart: an unclassified line is not known to be an error.
async function countRows(loki: LokiApi, scope: ScopeParams, min: Level, from: Date, to: Date): Promise<Item[]> {
  const seconds = Math.ceil((to.getTime() - from.getTime()) / 1000);
  const data = await loki.query({ query: `sum by (server, service_name, detected_level) (count_over_time(${selector(scope)} [${seconds}s]))`, time: toNs(to) });
  if (data.type !== "series") return [];
  const merged = new Map<string, Item>();
  for (const s of data.series) {
    const row = { kind: "count" as const, server: s.labels.server ?? "?", service: s.labels.service_name ?? "?", level: s.labels.detected_level || UNKNOWN, count: Math.round(Number(s.points[0]?.[1] ?? 0)) };
    const key = `${row.server}\u0000${row.service}\u0000${row.level}`;
    const prev = merged.get(key);
    merged.set(key, prev ? { ...prev, count: prev.count + row.count } : row);
  }
  const all = [...merged.values()];
  const totals = new Map<string, number>();
  for (const r of all) totals.set(`${r.server}\u0000${r.service}`, (totals.get(`${r.server}\u0000${r.service}`) ?? 0) + r.count);
  const kept = levelsFrom(min) as string[];
  return all
    .filter((r) => r.count > 0 && (r.level === UNKNOWN || kept.includes(r.level)))
    .map((r) => {
      if (r.level !== UNKNOWN) return r;
      const share = r.count / totals.get(`${r.server}\u0000${r.service}`)!;
      return { ...r, unclassified_pct: Math.round(share * 100), ...(share > UNCLASSIFIED_MAX ? { unreliable: true } : {}) };
    })
    .sort((a, b) => Number(b.unreliable ?? false) - Number(a.unreliable ?? false) || b.count - a.count);
}

export const opsLogsSummary = defineTool({
  name: "ops_logs_summary",
  description:
    "Start here for log triage: line counts per service and level at or above level_min, an `unknown` row per service for the lines Loki could not classify (counted apart, never added to error counts: an unclassified line may be an error; a service with more than 20% of them is flagged and its error counts are unreliable, so query it with ops_logs_query), plus the top recurring error patterns (ids, numbers and addresses normalised) with first/last seen (within the sample) and one redacted example. Counts cover the window (capped at 7d), patterns the last 24h of it; when that holds more than 5000 lines, patterns come from a sample shared across the busiest services (the summary says: patterns sampled across services, newest N of M lines; flagged sampled on each pattern: count is then what the newest-first sample saw and ranks the top, count_max the most it can be given the exact line count of its service, estimate (≈) a point value). Sampled counts (`estimate`) are approximate: rely on `count` (seen) and `count_max`.",
  inputSchema: z.object({
    ...scopeShape,
    level_min: z.enum(LEVELS).default("warn").describe("Lowest level counted (default warn)."),
    top: z.number().int().min(1).max(20).default(5).describe("Number of patterns returned (default 5, max 20)."),
  }),
  outputSchema: envelopeSchema(ItemSchema),
  formatItem: (i: Item) =>
    i.kind === "count"
      ? `${i.server} ${i.service} ${i.level} x${i.count}${i.unclassified_pct === undefined ? "" : ` (${i.unclassified_pct}% of the service's lines${i.unreliable ? ", error counts unreliable" : ""})`}`
      : `PATTERN ${i.server} ${i.service} ${i.level} x${i.count}${i.sampled ? `..${i.count_max} (≈${i.estimate}; newest-first sample, ${i.service_lines ?? "?"} lines in the service)` : ""} ${i.first_seen}..${i.last_seen} ${i.pattern} | e.g. ${i.example}`,
  async handler(args, ctx) {
    const loki = withSignal(ctx.loki, ctx.signal);
    resolveServers(ctx.registry, args.server);
    const window = clampWindow(resolveWindow(args, ctx.now()), WEEK_MS);
    const sampleWindow = clampWindow(window, DAY_MS);
    const [counts, sampleCounts] = await Promise.all([countRows(loki, args, args.level_min, window.from, window.to), sampleWindow.clamped ? countRows(loki, args, args.level_min, sampleWindow.from, sampleWindow.to) : undefined]);
    const { groups, sampled, total: sampleTotal } = await samplePatterns(loki, args, args.level_min, sampleWindow, (sampleCounts ?? counts).filter((r) => r.level !== UNKNOWN));
    const partial = sampled < sampleTotal;

    // Counts per service and level are exact (count_over_time); the sample only gives the shares inside them.
    const exact = new Map((sampleCounts ?? counts).filter((r) => r.level !== UNKNOWN).map((r) => [`${r.server}\u0000${r.service}\u0000${r.level}`, r.count]));
    const seen = new Map<string, number>();
    for (const g of groups) seen.set(`${g.server}\u0000${g.service}\u0000${g.level}`, (seen.get(`${g.server}\u0000${g.service}\u0000${g.level}`) ?? 0) + g.count);
    const bounds = (g: { server: string; service: string; level: string; count: number }): { count_max: number; estimate: number; service_lines?: number } => {
      const all = exact.get(lineKey(g));
      const got = seen.get(lineKey(g)) ?? 0;
      if (all === undefined || got === 0 || all <= got) return { count_max: g.count, estimate: g.count, ...(all === undefined ? {} : { service_lines: all }) };
      return { count_max: g.count + (all - got), estimate: Math.round((g.count * all) / got), service_lines: all };
    };
    const lineKey = (g: { server: string; service: string; level: string }): string => `${g.server}\u0000${g.service}\u0000${g.level}`;
    const top = topPatterns(groups, args.top);
    const patterns: Item[] = top.map((g) => ({
      kind: "pattern",
      server: g.server,
      service: g.service,
      level: g.level,
      count: g.count,
      pattern: g.pattern,
      first_seen: isoNs(g.first),
      last_seen: isoNs(g.last),
      example: g.example,
      ...(partial ? { sampled: true, ...bounds(g) } : {}),
    }));
    const classified = counts.filter((r) => r.level !== UNKNOWN);
    const total = classified.reduce((n, r) => n + r.count, 0);
    const services = new Set(classified.map((r) => `${r.server}/${r.service}`)).size;
    const unclassified = counts.filter((r) => r.level === UNKNOWN);
    const unclassifiedTotal = unclassified.reduce((n, r) => n + r.count, 0);
    const unreliable = unclassified.filter((r) => r.unreliable).length;
    const notes = [window.clamped ? "window capped at 7d" : "", sampleWindow.clamped ? "patterns from the last 24h" : "", partial ? `patterns sampled across services: newest ${sampled} of ${sampleTotal} lines (newest-first sample)` : "", groups.skipped > 0 ? `patterns sampled: ${groups.skipped} lines skipped (time budget)` : "", groups.length > top.length ? `${groups.length - top.length} more patterns not shown` : "", counts.length > MAX_COUNT_ROWS ? `${counts.length - MAX_COUNT_ROWS} more service rows not shown` : ""].filter(Boolean);
    return {
      summary: `${unreliable ? `${unreliable} service${unreliable === 1 ? "" : "s"} with >${UNCLASSIFIED_MAX * 100}% unclassified lines, their error counts are unreliable. ` : ""}${total} line${total === 1 ? "" : "s"} at ${args.level_min}+ across ${services} service${services === 1 ? "" : "s"}${unclassifiedTotal ? `, ${unclassifiedTotal} unclassified (unknown)` : ""}, ${patterns.length} pattern${patterns.length === 1 ? "" : "s"}${notes.length ? ` (${notes.join(", ")})` : ""}`,
      items: [...patterns, ...counts.slice(0, MAX_COUNT_ROWS)],
      truncated: counts.length > MAX_COUNT_ROWS,
      window,
    };
  },
});
