import { test } from "node:test";
import assert from "node:assert/strict";
import type { PromSeries } from "../metrics/PromClient";
import { connect, fakeProm, textOf } from "../test-support/mcp";
import { opsHostMetrics } from "./opsHostMetrics";

const s = (labels: Record<string, string>, values: number[]): PromSeries => ({ labels, points: values.map((v, i): [number, number] => [1780315200 - (values.length - i) * 75, v]) });

type Item = { metric: string; host: string | null; mountpoint?: string; last: number | null; days_until_full?: number | null; note?: string };

test("disks carry the days until full parsed from predict_linear, null when not filling", async () => {
  const queries: string[] = [];
  const { call } = await connect([opsHostMetrics], {
    prom: fakeProm({
      queryRange: async (q) => (q.includes("node_filesystem") ? [s({ host_name: "h1", mountpoint: "/" }, [50, 51]), s({ host_name: "h1", mountpoint: "/data" }, [10, 10])] : q.includes("node_load1") && !q.startsWith("count(") ? [s({ host_name: "h1" }, [0.5, 1.5])] : []),
      query: async (q) => (q.includes("count_over_time") ? [] : (queries.push(q), [{ labels: { host_name: "h1", mountpoint: "/" }, value: 12.3456 }])),
    }),
  });
  const r = await call("ops_host_metrics", { server: "ovh-prod-1", host: "h1" });
  assert.ok(!r.isError);
  const items = r.structuredContent?.items as Item[];
  const disks = items.filter((i) => i.metric === "disk_used");
  assert.deepEqual(disks.map((d) => [d.host, d.mountpoint, d.days_until_full]), [["h1", "/", 12.3], ["h1", "/data", null]]);
  assert.equal(items.find((i) => i.metric === "load1")?.last, 1.5);
  const cpu = items.find((i) => i.metric === "cpu")!;
  assert.equal(cpu.last, null);
  assert.equal(cpu.host, "h1");
  assert.match(cpu.note ?? "", /no data/);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!, /predict_linear\(/);
  assert.match(queries[0]!, /host_name="h1"/);
  assert.match(textOf(r), /h1: \/ disk_used \(%\) .* days_until_full=12.3/);
  assert.match(textOf(r), /days_until_full=none/);
});

test("without any series every metric is null with a note and disks have no prediction", async () => {
  const { call } = await connect([opsHostMetrics]);
  const items = (await call("ops_host_metrics", { server: "ovh-prod-1" })).structuredContent?.items as Item[];
  assert.equal(items.length, 9);
  assert.equal(items.find((i) => i.metric === "disk_used")?.days_until_full, undefined);
});

test("host and service names are plain names: selector injection is refused before any query", async () => {
  let queried = false;
  const { call } = await connect([opsHostMetrics], { prom: fakeProm({ queryRange: async () => ((queried = true), []) }) });
  assert.ok((await call("ops_host_metrics", { server: "ovh-prod-1", host: 'h1"} or up{a="' })).isError);
  assert.equal(queried, false);
});

test("a window the data does not cover is summarised on the covered part, with the start said, and a non-filling disk is noted", async () => {
  const end = 1780315200;
  const steps: number[] = [];
  const { call } = await connect([opsHostMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({
      queryRange: async (q, _w, step) => {
        if (q.startsWith("count(")) return [{ labels: {}, points: [[end - 7200, 1]] as Array<[number, number]> }];
        steps.push(step);
        return q.includes("node_filesystem") ? [{ labels: { host_name: "h1", mountpoint: "/data" }, points: [[end - 60, 10], [end, 10]] as Array<[number, number]> }] : [];
      },
      query: async () => [],
    }),
  });
  const r = await call("ops_host_metrics", { server: "ovh-prod-1", since: "7d" });
  assert.match(r.structuredContent?.summary as string, /; metrics only from 2026-06-01T10:00Z$/);
  assert.ok(steps.every((s) => s === 135), `${steps}`);
  const disk = (r.structuredContent?.items as Array<{ metric: string; note?: string; days_until_full?: number | null }>).find((i) => i.metric === "disk_used")!;
  assert.match(disk.note!, /not filling within a year/);
  assert.equal(disk.days_until_full, null);
  const empty = (r.structuredContent?.items as Array<{ metric: string; note?: string }>).find((i) => i.metric === "cpu")!;
  assert.match(empty.note!, /metrics only from/);
});

test("the first sample is found precisely, not on the coarse grid, and a short peak comes from a fine subquery", async () => {
  const end = 1780315200;
  const first = end - 7 * 3600 + 20;
  const asked: Array<[string, number]> = [];
  const peakQueries: string[] = [];
  const { call } = await connect([opsHostMetrics], {
    now: () => new Date(end * 1000),
    prom: fakeProm({
      queryRange: async (q, w, step) => {
        asked.push([q, step]);
        if (!q.startsWith("count(")) return q.includes("node_cpu") ? [{ labels: { host_name: "h1" }, points: [[end - 600, 25], [end, 26]] as Array<[number, number]> }] : [];
        // The coarse grid (10 260 s) sees the series at its first grid point; the 60 s grid finds the real start.
        return step === 60 ? [{ labels: {}, points: [[first, 1]] as Array<[number, number]> }] : [{ labels: {}, points: [[first + 8000, 1]] as Array<[number, number]> }];
      },
      query: async (q) => (peakQueries.push(q), q.startsWith("max_over_time((100 * (1 - avg") ? [{ labels: { host_name: "h1" }, value: 75 }] : []),
    }),
  });
  const r = await call("ops_host_metrics", { server: "ovh-prod-1", since: "7d" });
  assert.match(r.structuredContent?.summary as string, /; metrics only from 2026-06-01T05:00Z$/);
  assert.ok(asked.some(([q, step]) => q.startsWith("count(") && step === 60));
  const cpu = (r.structuredContent?.items as Array<{ metric: string; max: number | null }>).find((i) => i.metric === "cpu")!;
  assert.equal(cpu.max, 75);
  // The peak is a rate over a fine range (60 s), not over the 135 s of the coarse grid.
  const peak = peakQueries.find((q) => q.startsWith("max_over_time((100 * (1 - avg"))!;
  assert.match(peak, /\[60s\]\)\)\)\)\[\d+s:60s\]\)$/);
  assert.ok(!peak.includes("[135s]"));
});
