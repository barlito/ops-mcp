import type { TimeWindow } from "../tools/contract";
import { fetchEntries, PAGE_LINES, sampleEntries, SAMPLE_LINES } from "./fetch";
import { type PatternGroup, type PatternGroups, groupPatterns, distinctDisplay } from "./fingerprint";
import type { LokiApi } from "./LokiClient";
import { LEVELS, type Level, levelFilter, levelsFrom, logQuery, type LogScope, selector } from "./selector";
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

// Patterns of the newest lines. When the window holds more than the sample budget, the budget is shared among the
// busiest services in proportion to their line counts (one request each), so a dominant service does not hide the others.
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
  const top = services.slice(0, MAX_SERVICE_QUERIES);
  const covered = top.reduce((n, r) => n + r.count, 0);
  const entries = await Promise.all(
    top.map((r) => {
      const share = Math.min(PAGE_LINES, Math.max(MIN_SHARE, Math.round((SAMPLE_LINES * r.count) / covered)));
      const query = logQuery(selector({ ...scope, server: r.server, service: r.service }), levelFilter(levelsFrom(min)));
      return fetchEntries(loki, { query, start: toNs(window.from), end: toNs(window.to), limit: share, direction: "backward" });
    }),
  );
  const flat = entries.flat();
  return { groups: groupPatterns(flat), sampled: flat.length, total };
}
