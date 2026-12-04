import { test } from "node:test";
import assert from "node:assert/strict";
import type { PromSeries } from "../metrics/PromClient";
import { connect, fakeProm, textOf } from "../test-support/mcp";
import { opsMetricsQuery } from "./opsMetricsQuery";

const many = (n: number, points: number): PromSeries[] =>
  Array.from({ length: n }, (_, i) => ({ labels: { i: String(i) }, points: Array.from({ length: points }, (_, p): [number, number] => [p, p]) }));

test("caps the result at 20 series and 60 points", async () => {
  const { call } = await connect([opsMetricsQuery], { prom: fakeProm({ queryRange: async () => many(25, 80) }) });
  const r = await call("ops_metrics_query", { promql: "up", max_bytes: 48 * 1024 });
  assert.ok(!r.isError);
  const items = r.structuredContent?.items as Array<{ samples: unknown[]; sparkline: string }>;
  assert.equal(items.length, 20);
  assert.ok(items.every((i) => i.samples.length === 60 && i.sparkline.length === 30));
  assert.equal(r.structuredContent?.truncated, true);
  assert.match(r.structuredContent?.summary as string, /^20 series.*25 series in all, showing the 20 with the highest last value/);
});

test("the step is raised to keep 60 points and the request is passed through unchanged", async () => {
  let call_: { q: string; step: number } | undefined;
  const { call } = await connect([opsMetricsQuery], { prom: fakeProm({ queryRange: async (q, _w, step) => ((call_ = { q, step }), []) }) });
  const r = await call("ops_metrics_query", { promql: 'rate(x{a="b"}[5m])', since: "7d", step: "15s" });
  assert.deepEqual(call_, { q: 'rate(x{a="b"}[5m])', step: 10260 });
  assert.match(r.structuredContent?.summary as string, /step raised from 15s to 10260s/);
  await call("ops_metrics_query", { promql: "up", since: "1h", step: "5m" });
  assert.equal(call_?.step, 300);
});

test("a window beyond 7 days is clamped; bad input is rejected", async () => {
  const { call } = await connect([opsMetricsQuery]);
  assert.match((await call("ops_metrics_query", { promql: "up", since: "30d" })).structuredContent?.summary as string, /window clamped to 7d/);
  assert.ok((await call("ops_metrics_query", { promql: "x".repeat(2001) })).isError);
  assert.ok((await call("ops_metrics_query", { promql: "" })).isError);
  assert.ok((await call("ops_metrics_query", { promql: "up", step: "soon" })).isError);
});

test("backend failures come back as coded errors", async () => {
  const { ToolError } = await import("./contract");
  const { call } = await connect([opsMetricsQuery], { prom: fakeProm({ queryRange: async () => Promise.reject(new ToolError("query_rejected", "Prometheus rejected the query: parse error")) }) });
  assert.match(textOf(await call("ops_metrics_query", { promql: "x(" })), /^Error \[query_rejected\]/);
});

test("the request's abort signal reaches Prometheus and cancels the query", async () => {
  let signal: AbortSignal | undefined;
  const { call } = await connect([opsMetricsQuery], {
    prom: fakeProm({
      queryRange: async (_q, _w, _s, opts) => {
        signal = opts?.signal;
        return [];
      },
    }),
  });
  await call("ops_metrics_query", { promql: "up" });
  assert.ok(signal instanceof AbortSignal);
  const ac = new AbortController();
  const aborted = await connect([opsMetricsQuery], { prom: fakeProm({ queryRange: async (_q, _w, _s, opts) => new Promise((_, reject) => opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")))) }) });
  const pending = aborted.client.callTool({ name: "ops_metrics_query", arguments: { promql: "up" } }, undefined, { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(pending);
});

test("series are ordered by last value then labels, whatever order Prometheus answers in, and the total is reported", async () => {
  const mk = (id: string, last: number): PromSeries => ({ labels: { id }, points: [[0, 1], [1, last]] });
  const list = [...Array.from({ length: 24 }, (_, i) => mk(`s${String(i).padStart(2, "0")}`, 1)), mk("hot", 9), mk("warm", 5)];
  const run = async (order: PromSeries[]) => {
    const { call } = await connect([opsMetricsQuery], { prom: fakeProm({ queryRange: async () => order }) });
    return call("ops_metrics_query", { promql: "up", max_bytes: 48 * 1024 });
  };
  const ids = (r: Awaited<ReturnType<typeof run>>) => (r.structuredContent?.items as Array<{ labels: { id: string } }>).map((i) => i.labels.id);
  const a = await run(list);
  assert.deepEqual(ids(a), ids(await run([...list].reverse())));
  assert.deepEqual(ids(a).slice(0, 4), ["hot", "warm", "s00", "s01"]);
  assert.match(a.structuredContent?.summary as string, /26 series in all/);
});

test("past 500 series the summary says the cut is among the first 500 returned and points to topk()", async () => {
  const { call } = await connect([opsMetricsQuery], { prom: fakeProm({ queryRange: async () => many(501, 3) }) });
  const r = await call("ops_metrics_query", { promql: "up", max_bytes: 48 * 1024 });
  assert.match(r.structuredContent?.summary as string, /more than 500 series.*among the first 500 returned, use topk\(\)/);
});
