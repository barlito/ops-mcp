import { z } from "zod";
import { eq } from "../metrics/labels";
import { rateRange } from "../metrics/serviceQueries";
import { cpuPct, diskDaysUntilFull, diskUsedPct, ramPct } from "../metrics/nodeQueries";
import type { PromSeries } from "../metrics/PromClient";
import { coverageNote, coverageStart, fineStep, peaksOf, sig, coveredWindow, formatMetric, freshness, scrapeSeconds, MAX_WINDOW_MS, metricItem, MetricItemSchema, type MetricItem, minStepSeconds, NO_DATA } from "../metrics/series";
import { clampWindow, nameParam, defineTool, envelopeSchema, resolveServers, resolveWindow, scopeShape } from "./contract";

const inputSchema = z.object({
  server: nameParam.describe("Server slug (see ops_list_servers)."),
  host: nameParam.optional().describe("Node hostname (label host_name). Omit for every node of the server."),
  since: scopeShape.since,
  until: scopeShape.until,
});

const ItemSchema = MetricItemSchema.extend({
  host: z.string().nullable(),
  mountpoint: z.string().optional(),
  days_until_full: z.number().nullable().optional(),
});
type Item = z.infer<typeof ItemSchema>;

const formatItem = (i: Item): string =>
  [i.host ? `${i.host}:` : "", i.mountpoint ?? "", formatMetric(i), i.days_until_full !== undefined ? `days_until_full=${i.days_until_full ?? "none"}` : ""].filter(Boolean).join(" ");

export const opsHostMetrics = defineTool({
  name: "ops_host_metrics",
  description:
    "Node metrics of a server over a window of at most 7 days: CPU %, load 1/5/15, RAM %, disk usage per mountpoint with the days left until full at the recent trend (null when it is not filling within a year), and disk I/O. One item per host and metric (per mountpoint for disks), each with min/max/avg/last and a sparkline (max 30 points). Where the series only start later than the window, stats cover the part with data and the summary says: metrics only from <ts>.",
  inputSchema,
  outputSchema: envelopeSchema(ItemSchema),
  formatItem,
  async handler(args, ctx) {
    resolveServers(ctx.registry, args.server);
    const requested = clampWindow(resolveWindow(args, ctx.now()), MAX_WINDOW_MS);
    const step0 = minStepSeconds(requested);
    const sel = [eq("server", args.server), ...(args.host ? [eq("host_name", args.host)] : [])].join(",");
    // Stats and steps are computed where the data exists: a series that began recently would otherwise be summarised on a few points.
    const [start, scrape] = await Promise.all([coverageStart(ctx.prom, `count(node_load1{${sel}})`, requested, step0, ctx.signal), scrapeSeconds(ctx.prom, `node_load1{${sel}}`, requested.to, ctx.signal)]);
    const window = coveredWindow(requested, start, step0);
    const step = minStepSeconds(window);
    const range = rateRange(step, scrape);
    const span = (window.to.getTime() - window.from.getTime()) / 1000;
    const partial = coverageNote(start, requested.from, step0);

    const withPeak = (i: MetricItem, top: number | undefined): MetricItem => (top !== undefined && i.max !== null && top > i.max ? { ...i, max: sig(top) } : i);
    const perHost = async (metric: string, unit: string, build: string | ((range: string) => string), byMountpoint = false, peak = false): Promise<Item[]> => {
      const promql = typeof build === "string" ? build : build(range);
      const series: PromSeries[] = await ctx.prom.queryRange(promql, window, step, { signal: ctx.signal });
      // A short peak is averaged away on the coarse grid of a long window: the max comes from a fine subquery.
      const peaks = peak && series.length > 0 ? new Map((await peaksOf(ctx.prom, typeof build === "string" ? promql : build(rateRange(fineStep(window), scrape)), window, ctx.signal)).map((p) => [`${p.labels.host_name}|${p.labels.mountpoint ?? ""}`, p.value])) : new Map<string, number>();
      if (series.length === 0) return [{ ...metricItem(metric, unit, undefined, partial ?? NO_DATA), host: args.host ?? null }];
      return series.map((s) => ({ ...withPeak(metricItem(metric, unit, s, NO_DATA, freshness(window.to, step)), peaks.get(`${s.labels.host_name}|${s.labels.mountpoint ?? ""}`)), host: s.labels.host_name ?? null, ...(byMountpoint ? { mountpoint: s.labels.mountpoint ?? "" } : {}) }));
    };

    const lookback = `${Math.round(Math.min(MAX_WINDOW_MS / 1000, Math.max(span, 6 * 3600)))}s`;
    const [groups, fill] = await Promise.all([
      Promise.all([
        perHost("cpu", "%", (r) => cpuPct(sel, r), false, true),
        perHost("load1", "load", `max by (host_name) (node_load1{${sel}})`),
        perHost("load5", "load", `max by (host_name) (node_load5{${sel}})`),
        perHost("load15", "load", `max by (host_name) (node_load15{${sel}})`),
        perHost("ram", "%", `max by (host_name) (${ramPct(sel)})`),
        perHost("disk_used", "%", diskUsedPct(sel), true),
        perHost("disk_io_util", "%", (r) => `100 * max by (host_name) (rate(node_disk_io_time_seconds_total{${sel},device!~"loop.*|ram.*"}[${r}]))`, false, true),
        perHost("disk_read", "B/s", `sum by (host_name) (rate(node_disk_read_bytes_total{${sel},device!~"loop.*|ram.*"}[${range}]))`),
        perHost("disk_write", "B/s", `sum by (host_name) (rate(node_disk_written_bytes_total{${sel},device!~"loop.*|ram.*"}[${range}]))`),
      ]),
      ctx.prom.query(diskDaysUntilFull(sel, lookback), window.to, { signal: ctx.signal }),
    ]);

    const days = new Map(fill.map((s) => [`${s.labels.host_name}|${s.labels.mountpoint}`, Math.round(s.value * 10) / 10]));
    const withNote = (i: Item, note: string): Item => ({ ...i, note: [i.note, note].filter(Boolean).join("; ") });
    const items = groups.flat().map((i): Item => {
      const covered = partial && i.last !== null ? withNote(i, partial) : i;
      if (i.mountpoint === undefined) return covered;
      const d = i.last === null ? null : (days.get(`${i.host}|${i.mountpoint}`) ?? null);
      return { ...(d === null && i.last !== null ? withNote(covered, "not filling within a year") : covered), days_until_full: d };
    });
    const withData = items.filter((i: MetricItem) => i.last !== null).length;
    return {
      summary: `${args.host ?? args.server}: ${withData} of ${items.length} metrics have data, step ${step}s${requested.clamped ? " (window clamped to 7d)" : ""}${partial ? `; ${partial}` : ""}`,
      items,
      window: { from: requested.from, to: requested.to },
      scope: { server: args.server },
    };
  },
});
