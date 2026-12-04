import { z } from "zod";
import type { TimeWindow } from "../tools/contract";
import { ToolError } from "../tools/contract";
import type { PromApi, PromSample, PromSeries } from "./PromClient";

export const MAX_POINTS = 60;
export const SPARKLINE_POINTS = 30;
export const MAX_WINDOW_MS = 7 * 86_400_000;
// Prometheus is scraped every 15 s: finer steps add nothing.
const SCRAPE_SECONDS = 15;
const BARS = "▁▂▃▄▅▆▇█";

// Smallest step (a multiple of the scrape interval) that keeps a window within MAX_POINTS.
export function minStepSeconds(window: TimeWindow): number {
  const span = (window.to.getTime() - window.from.getTime()) / 1000;
  return Math.max(SCRAPE_SECONDS, Math.ceil(span / (MAX_POINTS - 1) / SCRAPE_SECONDS) * SCRAPE_SECONDS);
}

// Small values keep 4 significant digits; large ones keep every integer digit and round only the decimals.
export const sig = (v: number): number => (Math.abs(v) >= 1000 ? Number(v.toFixed(2)) : Number(v.toPrecision(4)));

// Mean of consecutive buckets, to at most `max` values.
export function downsample(values: number[], max: number): number[] {
  if (values.length <= max) return values;
  return Array.from({ length: max }, (_, i) => {
    const bucket = values.slice(Math.floor((i * values.length) / max), Math.floor(((i + 1) * values.length) / max));
    return bucket.reduce((a, b) => a + b, 0) / bucket.length;
  });
}

export function sparkline(values: number[]): string {
  if (values.length < 2) return "";
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  if (hi === lo) return BARS[3]!.repeat(values.length);
  return values.map((v) => BARS[Math.round(((v - lo) / (hi - lo)) * (BARS.length - 1))]).join("");
}

// Deterministic order for a list that gets cut: highest last value first (no value last), then labels.
export function sortSeries<T>(list: T[], labels: (t: T) => Record<string, string>, last: (t: T) => number | undefined): T[] {
  const key = (t: T): string => JSON.stringify(Object.entries(labels(t)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const value = (t: T): number => {
    const v = last(t);
    return v === undefined || Number.isNaN(v) ? -Infinity : v;
  };
  return list
    .map((t) => ({ t, k: key(t), v: value(t) }))
    .sort((a, b) => (a.v === b.v ? (a.k < b.k ? -1 : a.k > b.k ? 1 : 0) : b.v - a.v))
    .map((x) => x.t);
}

export const MetricItemSchema = z.object({
  metric: z.string(),
  unit: z.string(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  avg: z.number().nullable(),
  last: z.number().nullable(),
  points: z.array(z.number()),
  sparkline: z.string(),
  note: z.string().optional(),
});
export type MetricItem = z.infer<typeof MetricItemSchema>;

export const NO_DATA = "no data: series not found (not running, not scraped, or name mismatch)";

export interface Stats {
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | null;
}

export function stats(values: number[]): Stats {
  if (values.length === 0) return { min: null, max: null, avg: null, last: null };
  return {
    min: sig(Math.min(...values)),
    max: sig(Math.max(...values)),
    avg: sig(values.reduce((a, b) => a + b, 0) / values.length),
    last: sig(values[values.length - 1]!),
  };
}

const age = (seconds: number): string => (seconds < 120 ? `${Math.round(seconds)} s` : seconds < 7200 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`);

// Stale when the last sample is older than the window end by more than `tolerance` seconds (2 scrape intervals + the step).
export interface Freshness {
  end: number;
  tolerance: number;
}

export const freshness = (windowEnd: Date, step: number): Freshness => ({ end: windowEnd.getTime() / 1000, tolerance: step + 2 * SCRAPE_SECONDS });

// Values at or below `value` are only known to be below it (a histogram's first bucket): they are upper bounds.
export interface Floor {
  value: number;
  label: string;
}

// Bounds of a histogram quantile: points at the first bucket are upper bounds, points at the last finite bucket lower bounds.
export interface Bounds {
  floor?: Floor;
  ceil?: Floor;
}

export function metricItem(metric: string, unit: string, series: PromSeries | undefined, emptyNote = NO_DATA, fresh?: Freshness, bounds: Bounds = {}): MetricItem {
  const { floor, ceil } = bounds;
  const values = series?.points.map(([, v]) => v) ?? [];
  if (values.length === 0) return { metric, unit, ...stats(values), points: [], sparkline: "", note: emptyNote };
  const clamped = floor ? values.filter((v) => v <= floor.value) : [];
  const topped = ceil ? values.filter((v) => v >= ceil.value) : [];
  const floorNote = [
    clamped.length > 0 ? `${clamped.length} of ${values.length} points ${floor!.label}: upper bounds, so the avg is one too` : "",
    topped.length > 0 ? `${topped.length} of ${values.length} points ${ceil!.label}: lower bounds` : "",
  ].filter(Boolean).join("; ") || undefined;
  const shown = downsample(values, SPARKLINE_POINTS).map(sig);
  const lag = fresh === undefined ? 0 : fresh.end - series!.points[series!.points.length - 1]![0];
  const staleNote = fresh !== undefined && lag > fresh.tolerance ? `last sample is ${age(lag)} older than the end of the window` : undefined;
  const notes = [staleNote, floorNote].filter(Boolean).join("; ");
  return { metric, unit, ...stats(values), points: shown, sparkline: sparkline(shown), ...(notes ? { note: notes } : {}) };
}

const fmt = (v: number | null): string => (v === null ? "n/a" : String(v));

export function formatMetric(i: MetricItem): string {
  const parts = [`${i.metric} (${i.unit})`, i.sparkline, `min=${fmt(i.min)} max=${fmt(i.max)} avg=${fmt(i.avg)} last=${fmt(i.last)}`, i.note ? `[${i.note}]` : ""];
  return parts.filter(Boolean).join(" ");
}

// ---- coverage ----------------------------------------------------------------

// Where a metric starts inside the window (the first sample of a probe query). `start` is undefined when the metric has no
// data; `unknown` when the probe itself failed, in which case nothing may be concluded from a gap.
export interface Coverage {
  start?: Date;
  unknown: boolean;
}

const FINE_STEP_SECONDS = 60;

// The coarse grid only says the series exists by then: a second query at 60 s over the step before it finds the first sample.
export async function coverageStart(prom: PromApi, promql: string, window: TimeWindow, step: number, signal?: AbortSignal): Promise<Coverage> {
  try {
    const coarse = (await prom.queryRange(promql, window, step, { signal }))[0]?.points[0]?.[0];
    if (coarse === undefined) return { unknown: false };
    let first = coarse;
    if (step > FINE_STEP_SECONDS && coarse * 1000 > window.from.getTime()) {
      const from = new Date(Math.max(window.from.getTime(), (coarse - step) * 1000));
      first = (await prom.queryRange(promql, { from, to: new Date(coarse * 1000) }, FINE_STEP_SECONDS, { signal }))[0]?.points[0]?.[0] ?? coarse;
    }
    return { start: new Date(first * 1000), unknown: false };
  } catch (err) {
    if (err instanceof ToolError && err.code === "cancelled") throw err;
    return { unknown: true };
  }
}

// The series starts more than two steps after the window does: the window is not covered.
export const notCovered = (c: Coverage, from: Date, step: number): c is Coverage & { start: Date } => c.start !== undefined && c.start.getTime() > from.getTime() + 2 * step * 1000;

// What to say instead of concluding from a gap: where the data starts, or that coverage could not be checked.
export function coverageNote(c: Coverage, from: Date, step: number): string | undefined {
  if (c.unknown) return "coverage unknown";
  return notCovered(c, from, step) ? `metrics only from ${c.start.toISOString().slice(0, 16)}Z` : undefined;
}

// The part of the window the data covers: stats and steps are computed there, not on a mostly empty window.
export function coveredWindow(window: TimeWindow, c: Coverage, step: number): TimeWindow {
  return notCovered(c, window.from, step) ? { from: c.start, to: window.to } : window;
}

const DEFAULT_SCRAPE_SECONDS = 15;

// The scrape interval seen in the data (samples per 5 minutes of a probe metric); 15 s when it cannot be read.
export async function scrapeSeconds(prom: PromApi, selector: string, at: Date, signal?: AbortSignal): Promise<number> {
  try {
    const n = (await prom.query(`max(count_over_time(${selector}[300s]))`, at, { signal }))[0]?.value;
    return n !== undefined && n >= 2 ? Math.min(300, Math.max(5, Math.round(300 / n))) : DEFAULT_SCRAPE_SECONDS;
  } catch (err) {
    if (err instanceof ToolError && err.code === "cancelled") throw err;
    return DEFAULT_SCRAPE_SECONDS;
  }
}

// Resolution of the peak subquery: fine enough for a short peak, bounded to 2000 points per window.
export function fineStep(window: TimeWindow): number {
  const span = Math.round((window.to.getTime() - window.from.getTime()) / 1000);
  return Math.max(FINE_STEP_SECONDS, Math.ceil(span / 2000 / 15) * 15);
}

// The highest value inside the window on a fine grid: the coarse step of a long window averages a short peak away. For rate
// metrics the caller builds `promql` with a range of the fine step, not the coarse one.
export async function peaksOf(prom: PromApi, promql: string, window: TimeWindow, signal?: AbortSignal): Promise<PromSample[]> {
  const span = Math.round((window.to.getTime() - window.from.getTime()) / 1000);
  try {
    return await prom.query(`max_over_time((${promql})[${span}s:${fineStep(window)}s])`, window.to, { signal });
  } catch (err) {
    if (err instanceof ToolError && err.code === "cancelled") throw err;
    return [];
  }
}

export async function peakOf(prom: PromApi, promql: string, window: TimeWindow, signal?: AbortSignal): Promise<number | undefined> {
  return (await peaksOf(prom, promql, window, signal))[0]?.value;
}
