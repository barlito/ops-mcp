import { z } from "zod";
import { type LokiApi, withSignal } from "../logs/LokiClient";
import { DAY_MS, samplePatterns, topPatterns } from "../logs/patterns";
import { LEVELS, levelFilter, levelsFrom, logQuery, selector } from "../logs/selector";
import { isoNs, toNs } from "../logs/time";
import { clampWindow, defineTool, envelopeSchema, type ScopeParams, resolveServers, resolveWindow, scopeShape } from "./contract";

const WEEK_MS = 7 * DAY_MS;
const MAX_COUNT_ROWS = 20;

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
  // With a sample: `count` is an estimate (the pattern's share of its service's sampled lines times the service's exact line
  // count), `in_sample` the lines actually seen, `service_lines` the exact count of the service at that level.
  in_sample: z.number().optional(),
  service_lines: z.number().optional(),
});
type Item = z.infer<typeof ItemSchema>;

async function countRows(loki: LokiApi, scope: ScopeParams, levels: ReturnType<typeof levelsFrom>, from: Date, to: Date): Promise<Item[]> {
  const seconds = Math.ceil((to.getTime() - from.getTime()) / 1000);
  const inner = logQuery(selector(scope), levelFilter(levels));
  const data = await loki.query({ query: `sum by (server, service_name, detected_level) (count_over_time(${inner} [${seconds}s]))`, time: toNs(to) });
  if (data.type !== "series") return [];
  return data.series
    .map((s) => ({ kind: "count" as const, server: s.labels.server ?? "?", service: s.labels.service_name ?? "?", level: s.labels.detected_level ?? "unknown", count: Math.round(Number(s.points[0]?.[1] ?? 0)) }))
    .filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count);
}

export const opsLogsSummary = defineTool({
  name: "ops_logs_summary",
  description:
    "Start here for log triage: line counts per service and level at or above level_min, plus the top recurring error patterns (ids, numbers and addresses normalised) with first/last seen (within the sample) and one redacted example. Counts cover the window (capped at 7d), patterns the last 24h of it; when that holds more than 5000 lines, patterns come from a sample shared across the busiest services (the summary says: patterns sampled across services, newest N of M lines; flagged sampled on each pattern: count is then an estimate from the exact line count of the service, in_sample the lines seen).",
  inputSchema: z.object({
    ...scopeShape,
    level_min: z.enum(LEVELS).default("warn").describe("Lowest level counted (default warn)."),
    top: z.number().int().min(1).max(20).default(5).describe("Number of patterns returned (default 5, max 20)."),
  }),
  outputSchema: envelopeSchema(ItemSchema),
  formatItem: (i: Item) =>
    i.kind === "count"
      ? `${i.server} ${i.service} ${i.level} x${i.count}`
      : `PATTERN ${i.server} ${i.service} ${i.level} x${i.count}${i.sampled ? ` (estimated from ${i.in_sample} in sample, ${i.service_lines} lines in the service)` : ""} ${i.first_seen}..${i.last_seen} ${i.pattern} | e.g. ${i.example}`,
  async handler(args, ctx) {
    const loki = withSignal(ctx.loki, ctx.signal);
    resolveServers(ctx.registry, args.server);
    const window = clampWindow(resolveWindow(args, ctx.now()), WEEK_MS);
    const sampleWindow = clampWindow(window, DAY_MS);
    const levels = levelsFrom(args.level_min);
    const [counts, sampleCounts] = await Promise.all([countRows(loki, args, levels, window.from, window.to), sampleWindow.clamped ? countRows(loki, args, levels, sampleWindow.from, sampleWindow.to) : undefined]);
    const { groups, sampled, total: sampleTotal } = await samplePatterns(loki, args, args.level_min, sampleWindow, sampleCounts ?? counts);
    const partial = sampled < sampleTotal;

    // Counts per service and level are exact (count_over_time); the sample only gives the shares inside them.
    const exact = new Map((sampleCounts ?? counts).map((r) => [`${r.server}\u0000${r.service}\u0000${r.level}`, r.count]));
    const seen = new Map<string, number>();
    for (const g of groups) seen.set(`${g.server}\u0000${g.service}\u0000${g.level}`, (seen.get(`${g.server}\u0000${g.service}\u0000${g.level}`) ?? 0) + g.count);
    const lineKey = (g: { server: string; service: string; level: string }): string => `${g.server}\u0000${g.service}\u0000${g.level}`;
    const estimate = (g: { server: string; service: string; level: string; count: number }): number => {
      const all = exact.get(lineKey(g));
      const got = seen.get(lineKey(g)) ?? 0;
      return partial && all !== undefined && got > 0 && all > got ? Math.max(g.count, Math.round((g.count * all) / got)) : g.count;
    };
    const inSample = new Map(groups.map((g) => [g.key + lineKey(g), g.count]));
    const top = topPatterns(groups.map((g) => ({ ...g, count: estimate(g) })), args.top);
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
      ...(partial ? { sampled: true, in_sample: inSample.get(g.key + lineKey(g)) ?? g.count, service_lines: exact.get(lineKey(g)) } : {}),
    }));
    const total = counts.reduce((n, r) => n + r.count, 0);
    const services = new Set(counts.map((r) => `${r.server}/${r.service}`)).size;
    const notes = [window.clamped ? "window capped at 7d" : "", sampleWindow.clamped ? "patterns from the last 24h" : "", partial ? `patterns sampled across services: newest ${sampled} of ${sampleTotal} lines` : "", groups.skipped > 0 ? `patterns sampled: ${groups.skipped} lines skipped (time budget)` : "", groups.length > top.length ? `${groups.length - top.length} more patterns not shown` : "", counts.length > MAX_COUNT_ROWS ? `${counts.length - MAX_COUNT_ROWS} more service rows not shown` : ""].filter(Boolean);
    return {
      summary: `${total} line${total === 1 ? "" : "s"} at ${args.level_min}+ across ${services} service${services === 1 ? "" : "s"}, ${patterns.length} pattern${patterns.length === 1 ? "" : "s"}${notes.length ? ` (${notes.join(", ")})` : ""}`,
      items: [...patterns, ...counts.slice(0, MAX_COUNT_ROWS)],
      truncated: counts.length > MAX_COUNT_ROWS,
      window,
    };
  },
});
