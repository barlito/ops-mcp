import type { TimeWindow } from "../tools/contract";
import { sampleEntries, SAMPLE_LINES } from "./fetch";
import { type PatternGroup, type PatternGroups, groupPatterns, distinctDisplay } from "./fingerprint";
import type { LokiApi } from "./LokiClient";
import { LEVELS, type Level, levelFilter, levelsFrom, logQuery, type LogScope, quote, selector } from "./selector";
import { toNs } from "./time";

export const DAY_MS = 86_400_000;
const rank = (level: string): number => LEVELS.indexOf(level as Level);

// Most severe first, then most frequent.
export function topPatterns(groups: PatternGroup[], n: number): PatternGroup[] {
  return distinctDisplay(groups).sort((a, b) => rank(b.level) - rank(a.level) || b.count - a.count).slice(0, n);
}

export async function levelPatterns(loki: LokiApi, scope: LogScope, min: Level, window: TimeWindow): Promise<PatternGroups> {
  const query = logQuery(selector(scope), levelFilter(levelsFrom(min)));
  return groupPatterns(await sampleEntries(loki, query, toNs(window.from), toNs(window.to)));
}

export interface PatternSample {
  groups: PatternGroups;
  // Lines the patterns come from, and the lines the window holds at that level.
  sampled: number;
  total: number;
}

const MAX_SERVICE_QUERIES = 4;
const MIN_SHARE = 100;
const escapeRe = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, (c) => `\\${c}`);

// Patterns of the newest lines. When the window holds more than the sample budget, the budget is shared in proportion to
// line counts among the busiest services (each paged up to its share) and one query for all the others, so a dominant
// service does not hide the rest.
export async function samplePatterns(loki: LokiApi, scope: LogScope, min: Level, window: TimeWindow, rows: Array<{ server: string; service: string; count: number }>): Promise<PatternSample> {
  const per = new Map<string, { server: string; service: string; count: number }>();
  for (const r of rows) {
    const key = `${r.server}\u0000${r.service}`;
    per.set(key, { ...r, count: r.count + (per.get(key)?.count ?? 0) });
  }
  const services = [...per.values()].sort((a, b) => b.count - a.count);
  const total = services.reduce((n, r) => n + r.count, 0);
  if (total <= SAMPLE_LINES || services.length <= 1) {
    const groups = await levelPatterns(loki, scope, min, window);
    return { groups, sampled: groups.reduce((n, g) => n + g.count, 0) + groups.skipped, total };
  }
  // A line without service_name has no stream to select by name: it falls in the "others" query.
  const named = services.filter((r) => r.service !== "?");
  const top = named.slice(0, MAX_SERVICE_QUERIES);
  const restCount = total - top.reduce((n, r) => n + r.count, 0);
  const share = (count: number): number => Math.min(SAMPLE_LINES, Math.max(MIN_SHARE, Math.round((SAMPLE_LINES * count) / total)));
  const base = levelFilter(levelsFrom(min));
  const [start, end] = [toNs(window.from), toNs(window.to)];
  const queries = top.map((r) => ({ query: logQuery(selector({ ...scope, server: r.server, service: r.service }), base), max: share(r.count) }));
  if (restCount > 0) {
    const others = top.map((r) => escapeRe(r.service)).join("|");
    const sel = selector(scope);
    queries.push({ query: logQuery(top.length ? `${sel.slice(0, -1)}, service_name!~${quote(others, "services")}}` : sel, base), max: share(restCount) });
  }
  const samples = await Promise.all(queries.map((q) => sampleEntries(loki, q.query, start, end, q.max)));
  const flat = samples.flat();
  return { groups: groupPatterns(Object.assign(flat, { truncated: samples.some((s) => s.truncated) })), sampled: flat.length, total };
}
