import { test } from "node:test";
import assert from "node:assert/strict";
import type { PromSeries } from "../metrics/PromClient";
import { connect, fakeProm, stubSource, textOf } from "../test-support/mcp";
import { opsServiceMetrics } from "./opsServiceMetrics";

const series = (values: number[]): PromSeries => ({ labels: {}, points: values.map((v, i): [number, number] => [1780315200 - (values.length - i) * 75, v]) });
const ramp = (n: number) => Array.from({ length: n }, (_, i) => i);

test("returns stats and a sparkline per metric, null with a note when a series is missing", async () => {
  const { call } = await connect([opsServiceMetrics], {
    prom: fakeProm({
      queryRange: async (q) => (q.includes("container_cpu_usage_seconds_total") ? [series(ramp(49))] : []),
      query: async () => [{ labels: {}, value: 2 }],
    }),
  });
  const r = await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php" });
  assert.ok(!r.isError);
  const items = r.structuredContent?.items as Array<{ metric: string; last: number | null; max: number | null; points: number[]; sparkline: string; note?: string }>;
  assert.deepEqual(items.map((i) => i.metric), ["cpu", "memory_working_set", "memory_of_limit", "container_starts", "network_rx", "network_tx", "traefik_requests", "traefik_5xx", "traefik_p95_latency", "traefik_requests_total", "traefik_5xx_total"]);
  const cpu = items[0]!;
  assert.equal(cpu.max, 48);
  assert.equal(cpu.last, 48);
  assert.ok(cpu.points.length <= 30);
  assert.equal(cpu.sparkline.length, cpu.points.length);
  assert.equal(items[1]!.last, null);
  assert.match(items[1]!.note ?? "", /no data/);
  assert.equal(items[3]!.last, 2);
  assert.equal(r.structuredContent?.summary, "carapp_php on ovh-prod-1: 4 of 11 metrics have data, step 75s");
  assert.match(textOf(r), /^cpu \(cores\) [▁-█]+ min=0 max=48 avg=24 last=48$/m);
  assert.match(textOf(r), /^memory_working_set \(MiB\) min=n\/a max=n\/a avg=n\/a last=n\/a \[no data/m);
});

test("every query is scoped by label and Traefik is matched on service and stack", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], {
    prom: fakeProm({
      queryRange: async (q) => (seen.push(q), []),
      query: async (q) => (seen.push(q), []),
    }),
  });
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php" });
  assert.equal(seen.length, 15);
  for (const q of seen.filter((q) => !q.includes("traefik") && !q.startsWith("count(") && !q.includes("count_over_time"))) assert.match(q, /server="ovh-prod-1",service_name="carapp_php"/);
  const traefik = seen.filter((q) => q.includes("traefik_service") && !q.startsWith("count("));
  assert.equal(traefik.length, 6);
  for (const q of traefik) assert.match(q, /service=~"(?:[^"\\]|\\.)*@\.\+"[,}]/, q);
});

test("a service without underscore is matched on its own name and the auto-generated variant only", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ queryRange: async (q) => (seen.push(q), []) }) });
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "traefik" });
  assert.ok(seen.some((q) => q.includes('service=~"(traefik)@.+"')));
  seen.length = 0;
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php" });
  assert.ok(seen.some((q) => q.includes(String.raw`service=~"(carapp_php|carapp|carapp\\-php)@.+"`)));
});

test("a note says when only the stack-level Traefik service matched", async () => {
  const withTraffic = (matched: string[]) =>
    fakeProm({
      queryRange: async (q) => (q.includes("traefik") && !q.startsWith("count(") ? [series([1, 2, 3])] : []),
      query: async (q) => (q.startsWith("count by (service)") ? matched.map((service) => ({ labels: { service }, value: 1 })) : []),
    });
  const run = async (matched: string[]) => {
    const { call } = await connect([opsServiceMetrics], { prom: withTraffic(matched) });
    return (await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  };
  const stackLevel = await run(["carapp@swarm"]);
  assert.match(stackLevel.find((i) => i.metric === "traefik_requests")?.note ?? "", /carapp@swarm is shared by the whole stack/);
  assert.equal(stackLevel.find((i) => i.metric === "cpu")?.note, "no data for this metric");
  const exact = await run(["carapp_php@swarm"]);
  assert.equal(exact.find((i) => i.metric === "traefik_requests")?.note, "Traefik names guessed");
});

test("a stale last sample is flagged", async () => {
  const old = { labels: {}, points: [[1, 1], [2, 2]] as Array<[number, number]> };
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ queryRange: async (q) => (q.includes("container_cpu") ? [old] : []) }) });
  const cpu = ((await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b" })).structuredContent?.items as Array<{ metric: string; note?: string }>)[0]!;
  assert.match(cpu.note ?? "", /older than the end of the window/);
});

test("the window is clamped to 7 days and the step stays within 60 points", async () => {
  const steps: number[] = [];
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ queryRange: async (_q, w, step) => (steps.push(step), (w.to.getTime() - w.from.getTime()) / 1000 / step + 1 <= 60 ? [] : assert.fail("too many points")) }) });
  const r = await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b", since: "30d" });
  assert.match(r.structuredContent?.summary as string, /window clamped to 7d/);
  assert.equal((r.structuredContent?.window as { from: string }).from, "2026-05-25T12:00:00.000Z");
  assert.ok(steps.every((s) => s === 10260));
});

test("unknown server and missing parameters are errors", async () => {
  const { call } = await connect([opsServiceMetrics]);
  const unknown = await call("ops_service_metrics", { server: "nope", service: "a_b" });
  assert.match(textOf(unknown), /unknown_server/);
  assert.ok((await call("ops_service_metrics", { server: "ovh-prod-1" })).isError);
});

test("a service name that is not a plain name is refused before any query", async () => {
  let queried = false;
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ queryRange: async () => ((queried = true), []) }) });
  assert.ok((await call("ops_service_metrics", { server: "ovh-prod-1", service: 'carapp_php"} or up{a="' })).isError);
  assert.equal(queried, false);
});

test("the declared Traefik service name is the matcher, the heuristics only when the service cannot be read", async () => {
  const seenWith = async (getService: () => Promise<unknown>) => {
    const seen: string[] = [];
    const { call } = await connect([opsServiceMetrics], {
      cluster: () => stubSource({ getService: getService as never }),
      prom: fakeProm({ queryRange: async (q) => (seen.push(q), []), query: async (q) => (seen.push(q), []) }),
    });
    const r = await call("ops_service_metrics", { server: "ovh-prod-1", service: "youl_coin_web" });
    assert.ok(!r.isError);
    return seen.filter((q) => q.includes("traefik_service") && !q.startsWith("count(server") && !q.startsWith("count(traefik"));
  };
  const declared = await seenWith(async () => ({ traefik_services: ["youlcoin", "youlcoin-api"] }));
  assert.equal(declared.length, 6);
  for (const q of declared) assert.ok(q.includes(String.raw`service=~"(youlcoin|youlcoin\\-api)@.+"`), q);
  for (const failing of [async () => { throw new Error("proxy down"); }, async () => ({ traefik_services: [] })]) {
    const guessed = await seenWith(failing);
    for (const q of guessed) assert.ok(q.includes(String.raw`service=~"(youl_coin_web|youl|youl\\-coin\\-web)@.+"`), q);
  }
});

test("Traefik notes name the queried services, the other services declaring them, and guessed names", async () => {
  const sum = (name: string, traefik: string[]) => ({ id: name, name, mode: "replicated", desired: 1, running: 1, image: { name: "x" }, labels: {}, traefik_services: traefik, created_at: "", updated_at: "" });
  const prom = fakeProm({ queryRange: async (q) => (q.includes("traefik") && !q.startsWith("count(") ? [series([1, 2])] : []) });
  const run = async (traefik: string[], others: string[]) => {
    const { call } = await connect([opsServiceMetrics], {
      cluster: () => stubSource({ getService: (async () => ({ ...sum("youl_coin_web", traefik), networks: [] })) as never, listServices: async () => [sum("youl_coin_web", traefik), ...others.map((o) => sum(o, traefik))] }),
      prom,
    });
    return (await call("ops_service_metrics", { server: "ovh-prod-1", service: "youl_coin_web" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  };
  const shared = await run(["youlcoin"], ["youl_coin_worker"]);
  assert.match(shared.find((i) => i.metric === "traefik_requests")!.note!, /also declared by youl_coin_worker/);
  const alone = await run(["youlcoin"], []);
  assert.equal(alone.find((i) => i.metric === "traefik_requests")!.note, undefined);
  const guessed = await run([], []);
  assert.match(guessed.find((i) => i.metric === "traefik_requests")!.note!, /Traefik names guessed/);
});

test("a note says when the other services could not be listed to check name sharing", async () => {
  const detail = { traefik_services: ["youlcoin"], networks: [] };
  const { call } = await connect([opsServiceMetrics], {
    cluster: () => stubSource({ getService: (async () => detail) as never, listServices: async () => Promise.reject(new Error("proxy down")) }),
    prom: fakeProm({ queryRange: async (q) => (q.includes("traefik") && !q.startsWith("count(") ? [series([1, 2])] : []) }),
  });
  const items = (await call("ops_service_metrics", { server: "ovh-prod-1", service: "youl_coin_web" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  assert.match(items.find((i) => i.metric === "traefik_requests")!.note!, /could not be checked/);
});

test("a p95 at the first histogram bucket is flagged as an upper bound, and a sample is stale only beyond two scrapes plus the step", async () => {
  const seen: string[] = [];
  const end = 1780315200;
  const at = (lag: number): PromSeries => ({ labels: {}, points: [[end - 600, 1], [end - lag, 2]] });
  const run = async (lag: number) => {
    const { call } = await connect([opsServiceMetrics], {
      now: () => new Date(end * 1000),
      prom: fakeProm({ queryRange: async (q) => (seen.push(q), q.includes("histogram_quantile") ? [{ labels: {}, points: [[end, 0.1]] }] : q.includes("container_cpu") ? [at(lag)] : []) }),
    });
    return (await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b", since: "1h" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  };
  const fresh = await run(100);
  assert.equal(fresh.find((i) => i.metric === "cpu")!.note, undefined);
  assert.match(fresh.find((i) => i.metric === "traefik_p95_latency")!.note!, /below 100 ms \(first histogram bucket, assuming Traefik default buckets\): upper bound/);
  assert.ok(seen.some((q) => q.startsWith("clamp_min(histogram_quantile(0.95")));
  assert.match((await run(7200)).find((i) => i.metric === "cpu")!.note!, /last sample is 2 h older than the end of the window/);
});

test("a service whose only Traefik service is a dummy gets no sharing note", async () => {
  const sum = (name: string) => ({ id: name, name, mode: "replicated", desired: 1, running: 1, image: { name: "x" }, labels: {}, traefik_services: ["dummy-svc"], created_at: "", updated_at: "" });
  const { call } = await connect([opsServiceMetrics], {
    cluster: () => stubSource({ getService: (async () => ({ ...sum("a_b"), networks: [] })) as never, listServices: async () => [sum("a_b"), sum("c_d")] }),
    prom: fakeProm({ queryRange: async (q) => (q.includes("traefik") && !q.startsWith("count(") ? [series([1, 2])] : []) }),
  });
  const items = (await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  assert.equal(items.find((i) => i.metric === "traefik_requests")!.note, undefined);
});

test("the p95 upper-bound note also appears when only the minimum sits on the first bucket", async () => {
  const end = 1780315200;
  const { call } = await connect([opsServiceMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({ queryRange: async (q) => (q.includes("histogram_quantile") ? [{ labels: {}, points: [[end - 60, 0.1], [end, 0.8]] as Array<[number, number]> }] : []) }),
  });
  const items = (await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b", since: "1h" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  assert.match(items.find((i) => i.metric === "traefik_p95_latency")!.note!, /upper bound/);
});

test("rate ranges span four scrapes of the real interval (30 s here, so 120 s), and the window totals sit next to the rates", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], {
    prom: fakeProm({
      queryRange: async (q) => (seen.push(q), []),
      // 10 samples in 5 minutes: a 30 s scrape interval; the totals answer 2.
      query: async (q) => (seen.push(q), q.includes("count_over_time") ? [{ labels: {}, value: 10 }] : q.includes("last_over_time(") && !q.includes("5..") ? [{ labels: {}, value: 2.0000001 }] : []),
    }),
  });
  const r = await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php", since: "5m" });
  const rates = seen.filter((q) => q.includes("rate(") && !q.includes("count_over_time"));
  assert.ok(rates.length > 0 && rates.every((q) => q.includes("[120s]")), rates.join("\n"));
  const items = r.structuredContent?.items as Array<{ metric: string; last: number | null }>;
  assert.equal(items.find((i) => i.metric === "traefik_requests_total")!.last, 2);
  assert.ok(seen.some((q) => q.startsWith("(((sum(((last_over_time(traefik_service_requests_total{") && q.includes("[300s]") && q.includes("resets(") && q.includes("increase(") && q.includes("unless ignoring(__name__) last_over_time(")));
});

test("when the scrape interval cannot be read, rates use four 15 s scrapes", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ queryRange: async (q) => (seen.push(q), []), query: async () => Promise.reject(new Error("down")) }) });
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php", since: "5m" });
  assert.ok(seen.filter((q) => q.includes("rate(")).every((q) => q.includes("[60s]")));
});

test("when the data starts after the window, stats use the covered part and nothing is concluded from the gap", async () => {
  const end = 1780315200;
  const steps: number[] = [];
  const { call } = await connect([opsServiceMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({
      queryRange: async (q, w, step) => {
        if (q.startsWith("count(")) return [{ labels: {}, points: [[end - 3600, 1], [end, 1]] as Array<[number, number]> }];
        steps.push(step);
        return [];
      },
    }),
  });
  const r = await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php", since: "7d" });
  const items = r.structuredContent?.items as Array<{ metric: string; last: number | null; note?: string }>;
  assert.match(r.structuredContent?.summary as string, /; metrics only from 2026-06-01T11:00Z$/);
  assert.ok(items.filter((i) => i.last === null).every((i) => /metrics only from 2026-06-01T11:00Z/.test(i.note ?? "") && !/no Traefik traffic|no data/.test(i.note ?? "")), JSON.stringify(items.map((i) => i.note)));
  assert.ok(steps.every((s) => s === 75), `${steps}`);
});

test("a failed coverage probe is never taken as covered: the notes say coverage unknown", async () => {
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ queryRange: async (q) => (q.startsWith("count(") ? Promise.reject(new Error("proxy down")) : []) }) });
  const r = await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php" });
  const items = r.structuredContent?.items as Array<{ metric: string; last: number | null; note?: string }>;
  assert.match(r.structuredContent?.summary as string, /; coverage unknown$/);
  assert.ok(items.filter((i) => i.last === null).every((i) => /coverage unknown/.test(i.note ?? "") && !/no Traefik traffic|no data/.test(i.note ?? "")));
});

test("a series counts as born only when it was not seen for a long lookback, nor in the first two scrapes of the window, and starts small", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ query: async (q) => (seen.push(q), []) }) });
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php", since: "30m" });
  const total = seen.find((q) => q.startsWith("(((sum(((last_over_time(traefik_service_requests_total{"))!;
  assert.match(total, /\(min_over_time\(.*?\[1800s\]\) <= 10\) unless ignoring\(__name__\) last_over_time\(.*?\[21600s\] offset 1800s\)/);
});

test("a p95 at the last finite bucket is flagged as a lower bound, scoped to its points", async () => {
  const end = 1780315200;
  const { call } = await connect([opsServiceMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({ queryRange: async (q) => (q.includes("histogram_quantile") ? [{ labels: {}, points: [[end - 120, 0.4], [end - 60, 5], [end, 5]] as Array<[number, number]> }] : []) }),
  });
  const items = (await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b", since: "1h" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  assert.match(items.find((i) => i.metric === "traefik_p95_latency")!.note!, /2 of 3 points at or above 5 s \(last histogram bucket, assuming Traefik default buckets\): lower bounds/);
});

test("no memory limit set is kept next to the partial-coverage note", async () => {
  const end = 1780315200;
  const { call } = await connect([opsServiceMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({ queryRange: async (q) => (q.startsWith("count(") ? [{ labels: {}, points: [[end - 3600, 1]] as Array<[number, number]> }] : []) }),
  });
  const items = (await call("ops_service_metrics", { server: "ovh-prod-1", service: "a_b", since: "7d" })).structuredContent?.items as Array<{ metric: string; note?: string }>;
  assert.match(items.find((i) => i.metric === "memory_of_limit")!.note!, /^no memory limit set; metrics only from/);
});

test("window totals are last minus first per series without resets, increase() only for series that reset", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], { prom: fakeProm({ query: async (q) => (seen.push(q), []) }) });
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php", since: "30m" });
  const total = seen.find((q) => q.startsWith("(((sum(((last_over_time(traefik_service_requests_total{"))!;
  assert.match(total, /last_over_time\(.*?\[1800s\]\) - min_over_time\(.*?\[1800s\]\)\) and \(resets\(.*?\[1800s\]\) == 0\)\) or \(increase\(.*?\[1800s\]\) and \(resets\(.*?\[1800s\]\) > 0\)\)/);
});

test("totals start at the coverage start of the service's own Traefik series, with no tolerance", async () => {
  const end = 1780315200;
  const seen: string[] = [];
  const { call } = await connect([opsServiceMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({
      // The service's Traefik series start 600 s into a 1 h window: within the two-step tolerance of the coarse grid (150 s).
      queryRange: async (q) => (q.startsWith("count(traefik_service_requests_total") ? [{ labels: {}, points: [[end - 3000, 1]] as Array<[number, number]> }] : []),
      query: async (q) => (seen.push(q), []),
    }),
  });
  await call("ops_service_metrics", { server: "ovh-prod-1", service: "carapp_php", since: "1h" });
  const total = seen.find((q) => q.startsWith("(((sum(((last_over_time(traefik_service_requests_total{"))!;
  assert.match(total, /last_over_time\(.*?\[3000s\]\) - min_over_time/);
});
