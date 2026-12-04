import { z } from "zod";
import { eq } from "../metrics/labels";
import { containerStartsQuery, FIRST_BUCKET_LABEL, FIRST_BUCKET_S, LAST_BUCKET_LABEL, LAST_BUCKET_S, p95Query, rateRange, requestsSeries, spanSeconds, stackLevelOnly, totalQuery } from "../metrics/serviceQueries";
import { coverageNote, coverageStart, fineStep, peakOf, coveredWindow, type Bounds, freshness, NO_DATA, scrapeSeconds, sig, formatMetric, MAX_WINDOW_MS, metricItem, MetricItemSchema, type MetricItem, minStepSeconds } from "../metrics/series";
import { resolveTraefikNames } from "./traefikNames";
import { clampWindow, nameParam, defineTool, envelopeSchema, resolveServers, resolveWindow, scopeShape } from "./contract";

const inputSchema = z.object({
  server: nameParam.describe("Server slug (see ops_list_servers)."),
  service: nameParam.describe("Full Swarm service name, e.g. carapp_php (label service_name)."),
  since: scopeShape.since,
  until: scopeShape.until,
});

export const opsServiceMetrics = defineTool({
  name: "ops_service_metrics",
  description:
    "Resource metrics of one service over a window of at most 7 days: CPU (cores), memory working set and % of its limit, container starts, network rx/tx, and from Traefik requests/s, 5xx/s and p95 latency, plus the request and 5xx totals over the window (low-traffic services). Stats cover the whole covered window; where the series only start later, the summary and notes say: metrics only from <ts>, instead of concluding no data. Each metric gives min/max/avg/last and a sparkline (max 30 points). A metric without series is null with a note, not an error. Traefik names its services after the traefik.http.services.<name> label, so its series are matched on the service names declared by the Swarm labels (traefik.http.services.<name>), or, when the service cannot be read, on the Swarm service name, its stack prefix (carapp_php -> carapp) or the auto-generated name (carapp-php); a note says when only the stack-level Traefik service matched.",
  inputSchema,
  outputSchema: envelopeSchema(MetricItemSchema),
  formatItem: formatMetric,
  async handler(args, ctx) {
    const [server] = resolveServers(ctx.registry, args.server);
    const requested = clampWindow(resolveWindow(args, ctx.now()), MAX_WINDOW_MS);
    const step0 = minStepSeconds(requested);
    const probe = (promql: string) => coverageStart(ctx.prom, promql, requested, step0, ctx.signal);
    const probeMetric = `container_memory_working_set_bytes{${eq("server", args.server)}}`;
    const { matcher: traefik, stack, names, sharedWith, guessed, sharingUnknown } = await resolveTraefikNames(ctx, server!, args.service);
    // The Traefik probe follows the service's own series: other services of the server may have been there much longer.
    const [containerStart, trafficStart, scrape] = await Promise.all([
      probe(`count(${probeMetric})`),
      probe(`count(${requestsSeries(traefik)})`),
      scrapeSeconds(ctx.prom, probeMetric, requested.to, ctx.signal),
    ]);
    // Stats and steps are computed where the data exists, not on a mostly empty window.
    const window = coveredWindow(requested, containerStart, step0);
    const step = minStepSeconds(window);
    const range = rateRange(step, scrape);
    const span = `${spanSeconds(window)}s`;
    // Totals start at the coverage start of the Traefik series themselves, with no tolerance: a relabelled series carries old
    // cumulative values from there and must not be taken for a new one.
    const totalFrom = trafficStart.start !== undefined && trafficStart.start.getTime() > window.from.getTime() ? trafficStart.start : window.from;
    const totalSpan = Math.max(0, spanSeconds({ from: totalFrom, to: window.to }));
    const sel = `${eq("server", args.server)},${eq("service_name", args.service)}`;
    const requests = requestsSeries(traefik);
    const containerPartial = coverageNote(containerStart, requested.from, step0);
    const trafficPartial = coverageNote(trafficStart, requested.from, step0);

    const noTraffic = trafficPartial ?? `no Traefik traffic for ${names.join(", ")}${guessed ? " (names guessed)" : ""}`;
    const ranged = (metric: string, unit: string, build: string | ((range: string) => string), emptyNote?: string, bounds?: Bounds, peak = false): Promise<MetricItem> => {
      const promql = typeof build === "string" ? build : build(range);
      return ctx.prom.queryRange(promql, window, step, { signal: ctx.signal }).then(async (series) => {
        const item = metricItem(metric, unit, series[0], emptyNote, freshness(window.to, step), bounds);
        if (!peak || item.max === null) return item;
        // A short peak is averaged away on the coarse grid of a long window: the max comes from a fine subquery.
        const top = await peakOf(ctx.prom, typeof build === "string" ? promql : build(rateRange(fineStep(window), scrape)), window, ctx.signal);
        return top !== undefined && top > item.max ? { ...item, max: sig(top) } : item;
      });
    };
    const total = (metric: string, promql: string): Promise<MetricItem> =>
      ctx.prom.query(promql, window.to, { signal: ctx.signal }).then((s) => scalarItem(metric, "requests", s[0]?.value, noTraffic));

    const [cpu, memory, memoryPct, restarts, rx, tx, rps, errors, p95, reqTotal, errTotal, matched] = await Promise.all([
      ranged("cpu", "cores", (r) => `sum(rate(container_cpu_usage_seconds_total{${sel}}[${r}]))`, undefined, undefined, true),
      ranged("memory_working_set", "MiB", `sum(container_memory_working_set_bytes{${sel}}) / 1048576`),
      ranged("memory_of_limit", "%", `100 * sum(container_memory_working_set_bytes{${sel}}) / (sum(container_spec_memory_limit_bytes{${sel}}) > 0)`, "no memory limit set"),
      ctx.prom.query(containerStartsQuery(args.server, args.service, window), window.to, { signal: ctx.signal }).then((s) => scalarItem("container_starts", "count", s[0]?.value)),
      ranged("network_rx", "B/s", (r) => `sum(rate(container_network_receive_bytes_total{${sel}}[${r}]))`, undefined, undefined, true),
      ranged("network_tx", "B/s", (r) => `sum(rate(container_network_transmit_bytes_total{${sel}}[${r}]))`, undefined, undefined, true),
      ranged("traefik_requests", "req/s", (r) => `sum(rate(${requests}[${r}]))`, noTraffic, undefined, true),
      ranged("traefik_5xx", "req/s", `sum(rate(traefik_service_requests_total{${traefik},code=~"5.."}[${range}])) or (sum(rate(${requests}[${range}])) * 0)`, noTraffic),
      ranged("traefik_p95_latency", "s", p95Query(`rate(traefik_service_request_duration_seconds_bucket{${traefik}}[${range}])`), noTraffic, { floor: { value: FIRST_BUCKET_S, label: FIRST_BUCKET_LABEL }, ceil: { value: LAST_BUCKET_S, label: LAST_BUCKET_LABEL } }),
      total("traefik_requests_total", totalQuery(requests, requests, totalSpan, scrape, totalFrom !== window.from)),
      total("traefik_5xx_total", totalQuery(`traefik_service_requests_total{${traefik},code=~"5.."}`, requests, totalSpan, scrape, totalFrom !== window.from)),
      ctx.prom.query(`count by (service) (max_over_time(${requests}[${span}]))`, window.to, { signal: ctx.signal }),
    ]);

    const matchedServices = matched.flatMap((s) => (s.labels.service ? [s.labels.service] : []));
    const traefikNotes = [
      trafficPartial ?? "",
      stackLevelOnly(stack, matchedServices) ? `Traefik service ${matchedServices.join(", ")} is shared by the whole stack` : "",
      sharedWith.length ? `Traefik service names also declared by ${sharedWith.join(", ")}` : "",
      sharingUnknown ? "other services' Traefik names could not be checked" : "",
      guessed ? "Traefik names guessed" : "",
    ].filter(Boolean);
    const shared = (i: MetricItem): MetricItem => (traefikNotes.length && i.last !== null ? { ...i, note: [...(i.note ? [i.note] : []), ...traefikNotes].join("; ") } : i);
    // Where the data does not cover the window, an empty answer is not "no data".
    const covered = (i: MetricItem): MetricItem => (containerPartial && !i.note?.includes(containerPartial) && !i.metric.startsWith("traefik") ? { ...i, note: i.last === null && i.note !== "no memory limit set" ? containerPartial : [i.note, containerPartial].filter(Boolean).join("; ") } : i);
    const all = [cpu, memory, memoryPct, restarts, rx, tx, shared(rps), shared(errors), shared(p95), shared(reqTotal), shared(errTotal)].map(covered);
    const withData = all.filter((i) => i.last !== null).length;
    // The generic "not running / not scraped" hint only makes sense when nothing at all was found.
    const items = withData === 0 ? all : all.map((i) => (i.note === NO_DATA ? { ...i, note: "no data for this metric" } : i));
    const clamped = requested.clamped ? " (window clamped to 7d)" : "";
    const from = containerPartial ? `; ${containerPartial}` : "";
    return {
      summary: `${args.service} on ${args.server}: ${withData} of ${items.length} metrics have data, step ${step}s${clamped}${from}`,
      items,
      window: { from: requested.from, to: requested.to },
      scope: { server: args.server, service: args.service },
    };
  },
});

// A single value (a count over the window) as a metric item; null with the note when the query had no series.
function scalarItem(metric: string, unit: string, value: number | undefined, emptyNote = NO_DATA): MetricItem {
  if (value === undefined) return metricItem(metric, unit, undefined, emptyNote);
  const v = sig(value);
  return { metric, unit, min: v, max: v, avg: v, last: v, points: [v], sparkline: "" };
}
