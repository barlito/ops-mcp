import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServiceDetail, TaskInfo } from "../cluster/types";
import { ghDeployment } from "../test-support/github";
import type { LokiApi, LokiData } from "../logs/LokiClient";
import type { PromApi } from "../metrics/PromClient";
import { connect, fakeProm, stubSource, textOf } from "../test-support/mcp";
import { ToolError } from "./contract";
import { opsDeployImpact } from "./opsDeployImpact";

const TS = "2026-06-01T11:30:00Z";
const ts = Date.parse(TS);

const detail = (updated = "2026-06-01T11:31:00.000Z", status?: ServiceDetail["update_status"], tag = "v1.4.3"): ServiceDetail => ({
  id: "carapp_php",
  name: "carapp_php",
  stack: "carapp",
  mode: "replicated",
  desired: 2,
  running: 2,
  image: { name: "barlito/carapp", tag },
  ...(status ? { update_status: status } : {}),
  labels: {},
  created_at: "2026-05-01T00:00:00.000Z",
  updated_at: updated,
  networks: [],
  constraints: [],
  ports: [],
  routes: [],
  traefik_services: [],
  secrets: [],
  configs: [],
});

const task = (state: string, updated: string, error?: string): TaskInfo => ({ id: updated, service: "carapp_php", state, desired_state: "running", error, created_at: updated, updated_at: updated });

const cluster = (over: { updated?: string; tasks?: TaskInfo[]; status?: ServiceDetail["update_status"]; tag?: string } = {}) => () =>
  stubSource({ getService: async () => detail(over.updated, over.status, over.tag), listTasks: async () => over.tasks ?? [task("failed", "2026-06-01T11:36:00Z", "task: non-zero exit (1)"), task("failed", "2026-06-01T11:40:00Z", "task: non-zero exit (1)"), task("failed", "2026-06-01T10:00:00Z")] });

const isAfter = (ns: bigint | number, instant = ts, strict = false): boolean => {
  const ms = typeof ns === "bigint" ? Number(ns / 1_000_000n) : ns * 1000;
  return strict ? ms > instant : ms >= instant;
};

const logs = (before: string[], after: string[], instant = ts): LokiApi => ({
  query: async (p): Promise<LokiData> => ({ type: "series", series: [{ labels: {}, points: [[0, String(isAfter(p.time, instant, true) ? after.length : before.length)]] }] }),
  queryRange: async (p): Promise<LokiData> => {
    const lines = isAfter(p.start, instant) ? after : before;
    return { type: "streams", streams: [{ labels: { server: "ovh-prod-1", service_name: "carapp_php", detected_level: "error" }, values: lines.map((l, i): [bigint, string] => [p.end - BigInt(i + 1) * 1000n, l]) }] };
  },
});

const rep = (line: string, n: number): string[] => Array.from({ length: n }, (_, i) => line.replace("#", String(i)));
const OLD = rep("timeout talking to db host 10.0.0.#", 2);
const AFTER = [
  ...OLD,
  ...rep("SQLSTATE[42S22]: Column not found: unknown column # in users", 20),
  ...rep("Undefined index payload at line #", 10),
  ...rep("Cache pool unreachable after # retries", 6),
  ...rep("Rare failure code #", 3),
  "Single oddity happened once",
];

const prom = (rows: { rate: [number, number]; p95: [number, number]; starts: [number, number]; matched?: string[] }, seen: string[] = [], instant = ts): PromApi =>
  fakeProm({
    query: async (q, at) => {
      seen.push(q);
      const i = at.getTime() > instant ? 1 : 0;
      if (q.startsWith("count by (service)")) return (rows.matched ?? ["carapp_php@docker"]).map((service) => ({ labels: { service }, value: 1 }));
      if (q.includes("histogram_quantile")) return [{ labels: {}, value: rows.p95[i]! }];
      if (q.includes("container_start_time_seconds")) return [{ labels: {}, value: rows.starts[i]! }];
      return [{ labels: {}, value: rows.rate[i]! }];
    },
  });
const fullProm = (seen?: string[]) => prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, seen);

type Item = Record<string, any>;
const metrics = (r: { structuredContent?: Record<string, unknown> }) => new Map((r.structuredContent?.items as Item[]).filter((i) => i.kind === "metric").map((i) => [i.metric, i]));

test("compares equal windows around the deploy: deltas, top 3 new error patterns, task failures", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: fullProm(seen) });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.ok(!r.isError, textOf(r));
  const m = metrics(r);
  assert.deepEqual([m.get("error_logs")!.before, m.get("error_logs")!.after, m.get("error_logs")!.delta], [2, 42, 40]);
  assert.deepEqual([m.get("traefik_5xx")!.before, m.get("traefik_5xx")!.after, m.get("traefik_5xx")!.delta], [0.1, 3.2, 3.1]);
  assert.deepEqual([m.get("traefik_p95_latency")!.before, m.get("traefik_p95_latency")!.after, m.get("traefik_p95_latency")!.delta], [180, 950, 770]);
  assert.deepEqual([m.get("container_starts")!.before, m.get("container_starts")!.after], [0, 2]);
  assert.deepEqual([m.get("swarm_failed_tasks")!.before, m.get("swarm_failed_tasks")!.after], [0, 2]);
  assert.match(m.get("swarm_failed_tasks")!.note, /latest after: task: non-zero exit \(1\)/);
  const patterns = (r.structuredContent?.items as Item[]).filter((i) => i.kind === "pattern");
  assert.deepEqual(patterns.map((p) => p.count), [20, 10, 6]);
  assert.ok(patterns.every((p) => !p.pattern.includes("timeout talking") && !p.pattern.includes("Single oddity")));
  assert.equal(r.structuredContent?.summary, "carapp_php v1.4.3: errors 2→42, 5xx 0.1%→3.2% of 0.1→3.2 req, p95 180→950 ms, 3 new error patterns, 2 failed tasks after");
  assert.deepEqual(r.structuredContent?.window, { from: "2026-06-01T11:00:00.000Z", to: "2026-06-01T12:00:00.000Z" });
  assert.ok(seen.some((q) => q.includes(String.raw`service=~"(carapp_php|carapp|carapp\\-php)@.+"`) && q.includes('server="ovh-prod-1"')));
  assert.match(textOf(r), /^error_logs \(lines\) 2 -> 42 \(\+40\)/m);
});

test("deploy_id takes the instant from the Swarm rollout of that deployment and labels the version", async () => {
  const asked: Array<[string, number]> = [];
  const github = { recentDeployments: async () => [], deployment: async (repo: string, id: number) => (asked.push([repo, id]), ghDeployment({ id, ref: "v1.4.3", created_at: "2026-06-01T11:29:00Z" })) };
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER, ts + 60_000), prom: prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, [], ts + 60_000), github });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 10, window: "15m" });
  assert.ok(!r.isError, textOf(r));
  assert.deepEqual(asked, [["carapp", 10]]);
  assert.deepEqual(r.structuredContent?.window, { from: "2026-06-01T11:16:00.000Z", to: "2026-06-01T11:46:00.000Z" });
  assert.match(r.structuredContent?.summary as string, /^carapp_php v1\.4\.3: errors 2→42/);
});

test("a rollback deployment has no tag of its own: the version comes from Swarm", async () => {
  const github = { recentDeployments: async () => [], deployment: async () => ghDeployment({ id: 9, ref: "main", created_at: "2026-06-01T11:29:00Z", creator: "github-actions" }) };
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs([], [], ts + 60_000), prom: fullProm(), github });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 9 });
  assert.match(r.structuredContent?.summary as string, /^carapp_php v1\.4\.3: /);
});

test("a deploy less than a window ago shortens both windows and says so", async () => {
  const instant = Date.parse("2026-06-01T11:45:00Z");
  const { call } = await connect([opsDeployImpact], { cluster: cluster({ updated: "2026-06-01T11:46:00.000Z" }), loki: logs(OLD, AFTER, instant), prom: prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, [], instant) });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: "2026-06-01T11:45:00Z" });
  assert.ok(!r.isError, textOf(r));
  assert.deepEqual(r.structuredContent?.window, { from: "2026-06-01T11:30:00.000Z", to: "2026-06-01T12:00:00.000Z" });
  assert.match(r.structuredContent?.summary as string, /^carapp_php v1\.4\.3: errors.*\(after-window partial: 15 of 30 min\)$/);
  assert.ok(Buffer.byteLength(r.structuredContent?.summary as string) <= 240);
});

test("missing series and a failing Loki give nulls with notes, not errors", async () => {
  const loki: LokiApi = { query: () => Promise.reject(new ToolError("backend_unavailable", "Loki is unreachable.")), queryRange: () => Promise.reject(new ToolError("backend_unavailable", "Loki is unreachable.")) };
  const { call } = await connect([opsDeployImpact], { cluster: cluster({ tasks: [] }), loki, prom: fakeProm() });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.ok(!r.isError, textOf(r));
  const m = metrics(r);
  for (const name of ["error_logs", "traefik_5xx", "traefik_p95_latency", "container_starts"]) {
    assert.deepEqual([m.get(name)!.before, m.get(name)!.after, m.get(name)!.delta], [null, null, null], name);
    assert.ok(m.get(name)!.note, name);
  }
  assert.match(m.get("error_logs")!.note, /Loki is unreachable/);
  assert.match(m.get("traefik_5xx")!.note, /no Traefik traffic/);
  assert.deepEqual([m.get("swarm_failed_tasks")!.before, m.get("swarm_failed_tasks")!.after], [0, 0]);
  assert.equal(r.structuredContent?.summary, "carapp_php v1.4.3: no comparable data");
});

test("a note says when only the stack-level Traefik service matched", async () => {
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2], matched: ["carapp@docker"] }) });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.match(metrics(r).get("traefik_5xx")!.note, /shared by the whole stack/);
});

test("argument errors", async () => {
  const github = { recentDeployments: async () => [], deployment: async () => ghDeployment({ id: 1 }) };
  const withGh = await connect([opsDeployImpact], { cluster: cluster(), github });
  const without = await connect([opsDeployImpact], { cluster: cluster() });
  const base = { server: "ovh-prod-1", service: "carapp_php" };
  const errorOf = async (c: typeof withGh, args: Record<string, unknown>) => textOf(await c.call("ops_deploy_impact", { ...base, ...args }));
  assert.match(await errorOf(withGh, {}), /^Error \[invalid_arguments\]/);
  assert.match(await errorOf(withGh, { ts: TS, deploy_id: 3 }), /^Error \[invalid_arguments\]/);
  assert.match(await errorOf(without, { deploy_id: 3 }), /^Error \[backend_unavailable\].*pass ts/);
  assert.match(await errorOf(withGh, { ts: TS, window: "3h" }), /^Error \[invalid_window\]/);
  assert.match(await errorOf(withGh, { ts: "2026-06-01T13:00:00Z" }), /^Error \[invalid_window\].*future/);
  assert.match(await errorOf(withGh, { ts: "2026-06-01T11:59:30Z" }), /^Error \[invalid_window\].*too recent/);
});

test("the instant is the start of the Swarm update, not its completion", async () => {
  const instant = Date.parse("2026-06-01T11:28:00Z");
  const github = { recentDeployments: async () => [], deployment: async () => ghDeployment({ id: 4, ref: "v1.4.3", created_at: "2026-06-01T11:25:00Z" }) };
  const status = { state: "completed", started_at: "2026-06-01T11:28:00.000Z" };
  const { call } = await connect([opsDeployImpact], { cluster: cluster({ status }), loki: logs(OLD, AFTER, instant), prom: prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, [], instant), github });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 4 });
  assert.deepEqual(r.structuredContent?.window, { from: "2026-06-01T10:58:00.000Z", to: "2026-06-01T11:58:00.000Z" });
});

test("after a Swarm rollback the instant is the deployment, the version is the failed one and the summary says it rolled back", async () => {
  const status = { state: "rollback_completed", started_at: "2026-06-01T11:31:00.000Z" };
  const github = { recentDeployments: async () => [], deployment: async () => ghDeployment({ id: 4, ref: "v1.5.0", created_at: "2026-06-01T11:29:00Z" }) };
  const c = await connect([opsDeployImpact], { cluster: cluster({ status, tag: "v1.4.2" }), loki: logs(OLD, AFTER, Date.parse("2026-06-01T11:29:00Z")), prom: fullProm(), github });
  const r = await c.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 4 });
  assert.match(r.structuredContent?.summary as string, /^carapp_php v1\.5\.0: errors.*\(Swarm rolled back to v1\.4\.2\)$/);
  assert.equal((r.structuredContent?.window as { from: string }).from, "2026-06-01T10:59:00.000Z");
  const byTs = await c.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.match(byTs.structuredContent?.summary as string, /^carapp_php: .*\(Swarm rolled back to v1\.4\.2\)$/);
});

test("a sample capped at 5000 lines is flagged and a window under one minute is refused", async () => {
  const many = Array.from({ length: 5000 }, (_, i) => `request ${i} failed with code E${i % 3}`);
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, many), prom: fullProm() });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.match(metrics(r).get("error_logs")!.note, /sampled from the newest 5000 lines/);
  assert.match(textOf(await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS, window: "0m" })), /^Error \[invalid_window\]/);
});

test("a deploy_id of a branch deployment is labelled with the running image tag", async () => {
  const github = { recentDeployments: async () => [], deployment: async () => ghDeployment({ id: 5, ref: "master", rollback: false, created_at: "2026-06-01T11:29:00Z" }) };
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER, ts + 60_000), prom: fullProm(), github });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 5 });
  assert.match(r.structuredContent?.summary as string, /^carapp_php v1\.4\.3: /);
  assert.doesNotMatch(r.structuredContent?.summary as string, /rolled back/);
});

test("a ts inside the current rollout is moved to its start and the summary says so", async () => {
  const start = Date.parse("2026-06-01T11:28:00Z");
  const status = { state: "completed", started_at: "2026-06-01T11:28:00.000Z", completed_at: "2026-06-01T11:31:00.000Z" };
  const { call } = await connect([opsDeployImpact], { cluster: cluster({ status }), loki: logs(OLD, AFTER, start), prom: prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, [], start) });
  const inside = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: "2026-06-01T11:31:00Z" });
  assert.deepEqual(inside.structuredContent?.window, { from: "2026-06-01T10:58:00.000Z", to: "2026-06-01T11:58:00.000Z" });
  assert.match(inside.structuredContent?.summary as string, /ts inside the rollout: using its start 2026-06-01T11:28:00Z/);
  const exact = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: "2026-06-01T11:28:00Z" });
  assert.doesNotMatch(exact.structuredContent?.summary as string, /inside the rollout/);
  const outside = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: "2026-06-01T11:32:00Z" });
  assert.doesNotMatch(outside.structuredContent?.summary as string, /inside the rollout/);
  assert.equal((outside.structuredContent?.window as { from: string }).from, "2026-06-01T11:04:00.000Z");
});

test("the Traefik note names the side without traffic, and none appears when both have data", async () => {
  const oneSided = fakeProm({
    query: async (q, at) => {
      if (q.startsWith("count by (service)")) return [{ labels: { service: "carapp_php@docker" }, value: 1 }];
      if (q.includes("container_start_time_seconds")) return [{ labels: {}, value: 1 }];
      return at.getTime() > ts ? [{ labels: {}, value: 2 }] : [];
    },
  });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: oneSided });
  const m = metrics(await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS }));
  assert.match(m.get("traefik_5xx")!.note, /no Traefik traffic before the deploy/);
  assert.doesNotMatch(m.get("traefik_5xx")!.note, /for this service name/);
  const full = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: fullProm() });
  assert.doesNotMatch(metrics(await full.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).get("traefik_5xx")!.note ?? "", /no Traefik traffic/);
});

test("the container_starts note only claims the rollout containers when the rollout starts in the after window", async () => {
  const status = { state: "completed", started_at: "2026-06-01T11:00:00.000Z", completed_at: "2026-06-01T11:05:00.000Z" };
  const early = await connect([opsDeployImpact], { cluster: cluster({ status }), loki: logs(OLD, AFTER), prom: fullProm() });
  assert.equal(metrics(await early.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).get("container_starts")!.note, undefined);
  const onTime = await connect([opsDeployImpact], { cluster: cluster({ status: { state: "completed", started_at: "2026-06-01T11:31:00.000Z" } }), loki: logs(OLD, AFTER), prom: fullProm() });
  assert.match(metrics(await onTime.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).get("container_starts")!.note, /rollout's own containers/);
});

test("Traefik series are matched on the service names declared by the labels, then the heuristics", async () => {
  const seenFor = async (declared: string[] | "unreadable") => {
    const seen: string[] = [];
    const base = detail();
    const source = () => stubSource({ getService: async () => ({ ...base, name: "youl_coin_web", stack: "youl_coin", traefik_services: declared === "unreadable" ? [] : declared }), listTasks: async () => [] });
    const { call } = await connect([opsDeployImpact], { cluster: source, loki: logs(OLD, AFTER), prom: fullProm(seen) });
    await call("ops_deploy_impact", { server: "ovh-prod-1", service: "youl_coin_web", ts: TS });
    return seen.filter((q) => q.includes("traefik_service_requests_total"));
  };
  const declared = await seenFor(["youlcoin"]);
  assert.ok(declared.length > 0 && declared.every((q) => q.includes('service=~"(youlcoin)@.+"')), declared[0]);
  const guessed = await seenFor("unreadable");
  assert.ok(guessed.every((q) => q.includes(String.raw`service=~"(youl_coin_web|youl|youl\\-coin\\-web)@.+"`)), guessed[0]);
});

test("snapping a ts to the rollout start depends on how the rollout ended", async () => {
  const run = async (status: ServiceDetail["update_status"], at: string, updated?: string) => {
    const { call } = await connect([opsDeployImpact], { cluster: cluster({ status, updated }), loki: logs([], []), prom: fullProm() });
    const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: at });
    return { moved: /inside the rollout/.test(r.structuredContent?.summary as string), from: (r.structuredContent?.window as { from: string } | undefined)?.from };
  };
  const paused = { state: "paused", started_at: "2026-06-01T11:00:00.000Z" };
  assert.equal((await run(paused, "2026-06-01T11:20:00Z", "2026-06-01T11:50:00.000Z")).moved, true);
  assert.equal((await run(paused, "2026-06-01T11:45:00Z", "2026-06-01T11:50:00.000Z")).moved, false);
  const updating = { state: "updating", started_at: "2026-06-01T11:50:00.000Z" };
  assert.equal((await run(updating, "2026-06-01T11:55:00Z", "2026-06-01T11:50:00.000Z")).moved, true);
  const noEnd = { state: "completed", started_at: "2026-06-01T11:00:00.000Z" };
  assert.equal((await run(noEnd, "2026-06-01T11:20:00Z", "2026-06-01T11:00:00.000Z")).moved, false);
  const done = { state: "completed", started_at: "2026-06-01T11:28:00.000Z", completed_at: "2026-06-01T11:31:00.000Z" };
  assert.equal((await run(done, "2026-06-01T11:31:04Z")).moved, true);
  assert.equal((await run(done, "2026-06-01T11:31:10Z")).moved, false);
  const rollback = { state: "rollback_completed", started_at: "2026-06-01T11:28:00.000Z", completed_at: "2026-06-01T11:31:00.000Z" };
  const rolled = await run(rollback, "2026-06-01T11:30:00Z");
  assert.deepEqual([rolled.moved, rolled.from], [false, "2026-06-01T11:00:00.000Z"]);
});

test("no Traefik traffic is concluded only from an empty answer, never from a failed query", async () => {
  const failing = fakeProm({
    query: async (q, at) => {
      if (q.startsWith("count by (service)")) return [];
      if (q.includes("traefik") && at.getTime() > ts) throw new ToolError("backend_unavailable", "Prometheus is unreachable.");
      return q.includes("container_start_time_seconds") ? [{ labels: {}, value: 1 }] : [];
    },
  });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: failing });
  const note = metrics(await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).get("traefik_5xx")!.note as string;
  assert.match(note, /Prometheus is unreachable/);
  assert.match(note, /no Traefik traffic before the deploy/);
  assert.doesNotMatch(note, /no Traefik traffic after/);
});

test("notes name the Traefik services queried, those shared with other services, and guessed names", async () => {
  const base = detail();
  const shared = () =>
    stubSource({
      getService: async () => ({ ...base, traefik_services: ["youlcoin"] }),
      listServices: async () => [{ ...base, traefik_services: ["youlcoin"] }, { ...base, name: "youl_coin_worker", traefik_services: ["youlcoin"] }],
      listTasks: async () => [],
    });
  const empty = fakeProm({ query: async (q) => (q.includes("container_start_time_seconds") ? [{ labels: {}, value: 1 }] : []) });
  const a = metrics(await (await connect([opsDeployImpact], { cluster: shared, loki: logs(OLD, AFTER), prom: empty })).call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).get("traefik_5xx")!.note as string;
  assert.match(a, /no Traefik traffic for youlcoin/);
  assert.match(a, /also declared by youl_coin_worker/);
  assert.doesNotMatch(a, /guessed/);
  const b = metrics(await (await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: empty })).call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).get("traefik_5xx")!.note as string;
  assert.match(b, /Traefik names guessed/);
});

test("new patterns are compared on the full fingerprint, so two causes behind a long common prefix are told apart", async () => {
  const prefix = "request handler context ".repeat(12);
  const before = rep(`${prefix}failed: disk full #`, 3);
  const after = [...before, ...rep(`${prefix}failed: permission denied #`, 4)];
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(before, after), prom: fullProm() });
  const patterns = ((await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS })).structuredContent?.items as Item[]).filter((i) => i.kind === "pattern");
  assert.equal(patterns.length, 1);
  assert.match(patterns[0]!.pattern, /permission denied/);
});

test("a p95 inside the first histogram bucket is an upper bound, and the request count sits next to the 5xx rate", async () => {
  const seen: string[] = [];
  const bounded = fakeProm({
    query: async (q, at) => {
      seen.push(q);
      if (q.startsWith("count by (service)")) return [{ labels: { service: "carapp_php@docker" }, value: 1 }];
      if (q.includes("histogram_quantile")) return [{ labels: {}, value: at.getTime() > ts ? 400 : 100 }];
      if (q.includes("container_start_time_seconds")) return [{ labels: {}, value: 1 }];
      if (q.includes('code=~"5.."')) return [{ labels: {}, value: at.getTime() > ts ? 2 : 0 }];
      return [{ labels: {}, value: at.getTime() > ts ? 1500 : 1200 }];
    },
  });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: bounded });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  const m = metrics(r);
  assert.match(m.get("traefik_p95_latency")!.note, /below 100 ms \(first histogram bucket, assuming Traefik default buckets\): upper bound/);
  assert.deepEqual([m.get("traefik_requests")!.before, m.get("traefik_requests")!.after], [1200, 1500]);
  assert.match(r.structuredContent?.summary as string, /5xx .*% of 1200→1500 req, p95 <100→400 ms/);
  assert.ok(seen.some((q) => q.includes("clamp_min(histogram_quantile(0.95") && q.includes(", 0.1)")));
});

test("when the metrics start after the before-window, no traffic or starts are concluded: the notes say from when they exist", async () => {
  const start = ts - 10 * 60_000;
  const empty = fakeProm({
    queryRange: async (q) => (q.startsWith("count(") ? [{ labels: {}, points: [[start / 1000, 1]] as Array<[number, number]> }] : []),
    query: async (q, at) => (q.startsWith("count by (service)") ? [] : q.includes("container_start_time_seconds") ? [{ labels: {}, value: 0 }] : at.getTime() > ts ? [{ labels: {}, value: 5 }] : []),
  });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: empty });
  const m = metrics(await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS }));
  assert.match(m.get("traefik_5xx")!.note, /metrics only from 2026-06-01T11:20Z/);
  assert.doesNotMatch(m.get("traefik_5xx")!.note, /no Traefik traffic/);
  assert.match(m.get("container_starts")!.note, /metrics only from 2026-06-01T11:20Z/);
});

test("container starts are counted from the start-time values: changes plus series first seen in the window", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: fakeProm({ query: async (q) => (seen.push(q), []) }) });
  await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  const starts = seen.filter((q) => q.includes("container_start_time_seconds"));
  assert.equal(starts.length, 2);
  for (const q of starts) assert.match(q, /sum\(changes\(container_start_time_seconds\{server="ovh-prod-1",service_name="carapp_php"\}\[1800s\]\)\).*count\(\(min_over_time\(container_start_time_seconds\{[^}]*\}\[1800s\]\) >= \d+\) < \d+\)/);
});

test("the traffic note names the partial coverage even when both sides have a reading", async () => {
  const start = ts - 10 * 60_000;
  const partial = prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, []);
  const withProbe = fakeProm({
    query: partial.query,
    queryRange: async (q) => (q.startsWith("count(") ? [{ labels: {}, points: [[start / 1000, 1]] as Array<[number, number]> }] : []),
  });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: withProbe });
  const m = metrics(await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS }));
  assert.match(m.get("traefik_5xx")!.note, /metrics only from 2026-06-01T11:20Z/);
  assert.deepEqual([m.get("traefik_5xx")!.before, m.get("traefik_5xx")!.after], [0.1, 3.2]);
});

test("a failed coverage probe says coverage unknown instead of concluding no traffic", async () => {
  const empty = fakeProm({ queryRange: async () => Promise.reject(new Error("down")), query: async (q) => (q.includes("container_start_time_seconds") ? [{ labels: {}, value: 1 }] : []) });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: empty });
  const m = metrics(await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS }));
  assert.match(m.get("traefik_5xx")!.note, /coverage unknown/);
  assert.doesNotMatch(m.get("traefik_5xx")!.note, /no Traefik traffic/);
});

test("request counts include the series born inside the window", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: fakeProm({ query: async (q) => (seen.push(q), []) }) });
  await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  const counts = seen.filter((q) => q.includes("last_over_time(traefik_service_requests_total") && q.includes("resets("));
  assert.ok(seen.some((q) => q.startsWith("100 * (((sum(((last_over_time(") && q.includes(") / (((sum(((last_over_time(")), "the guards are parenthesised: `and` binds looser than `/`");
  assert.ok(counts.length >= 4 && counts.every((q) => q.includes("unless ignoring(__name__) last_over_time(") && q.includes("offset 1800s") && !q.includes("offset 1770s")), counts[0]);
});

test("whole-second cAdvisor start times: an instant inside a second counts the container on the after side only", async () => {
  const instant = "2026-06-01T11:30:00.194Z";
  const sec = Math.floor(Date.parse(instant) / 1000);
  const seen: string[] = [];
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER, Date.parse(instant)), prom: fakeProm({ query: async (q) => (seen.push(q), []) }) });
  await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: instant });
  const starts = seen.filter((q) => q.includes("min_over_time(container_start_time_seconds"));
  assert.equal(starts.length, 2);
  const [before, after] = starts.sort((a, b) => Number(a.match(/< (\d+)\)/)![1]) - Number(b.match(/< (\d+)\)/)![1]));
  assert.match(before!, new RegExp(`\\) < ${sec}\\) or vector`), "before ends before the floored instant");
  assert.match(after!, new RegExp(`>= ${sec}\\)`), "after starts at the floored instant, inclusive");
});

test("a deployment the linking rules do not attach to the current rollout uses its own creation time and says no rollout is linked", async () => {
  const github = { recentDeployments: async () => [], deployment: async () => ghDeployment({ id: 7, ref: "v1.4.2", created_at: "2026-06-01T11:20:00Z" }) };
  const c = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER, Date.parse("2026-06-01T11:20:00Z")), prom: prom({ rate: [0.1, 3.2], p95: [180, 950], starts: [0, 2] }, [], Date.parse("2026-06-01T11:20:00Z")), github });
  const r = await c.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 7 });
  assert.equal((r.structuredContent?.window as { from: string }).from, "2026-06-01T10:50:00.000Z");
  assert.match(r.structuredContent?.summary as string, /no Swarm rollout linked to this deployment, using its creation time/);
  assert.match(r.structuredContent?.summary as string, /^carapp_php v1\.4\.2: /);
});

test("a p95 at the last finite bucket is a lower bound", async () => {
  const top = fakeProm({ query: async (q) => (q.includes("histogram_quantile") ? [{ labels: {}, value: 5000 }] : q.includes("container_start_time_seconds") ? [{ labels: {}, value: 1 }] : [{ labels: {}, value: 1 }]) });
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: top });
  const r = await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.match(metrics(r).get("traefik_p95_latency")!.note, /before and after p95 at or above 5 s \(last histogram bucket, assuming Traefik default buckets\): lower bound/);
  assert.match(r.structuredContent?.summary as string, /p95 ≥5000→≥5000 ms/);
});

test("deploy_id only uses the rollout that matchDeployment attaches to THAT deployment among all of the repo's", async () => {
  const status = { state: "completed", started_at: "2026-06-01T11:32:00.000Z", completed_at: "2026-06-01T11:33:00.000Z" };
  const run = async (picked: number, all: Array<ReturnType<typeof ghDeployment>>) => {
    const github = { recentDeployments: async () => all, deployment: async (_r: string, id: number) => all.find((d) => d.id === id)! };
    const { call } = await connect([opsDeployImpact], { cluster: cluster({ status, updated: "2026-06-01T11:33:00.000Z" }), loki: logs(OLD, AFTER, Date.parse("2026-06-01T11:32:00Z")), prom: fullProm(), github });
    return (await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: picked })).structuredContent?.summary as string;
  };
  // Two branch deployments 2 minutes apart: the rollout belongs to the nearer, newer one.
  const branches = [ghDeployment({ id: 2, ref: "master", rollback: false, created_at: "2026-06-01T11:31:30Z" }), ghDeployment({ id: 1, ref: "master", rollback: false, created_at: "2026-06-01T11:29:30Z" })];
  assert.doesNotMatch(await run(2, branches), /no Swarm rollout linked/);
  assert.match(await run(1, branches), /no Swarm rollout linked to this deployment/);
  // The same tag deployed twice 12 minutes apart: only the later one is linked to the rollout.
  const tags = [ghDeployment({ id: 4, ref: "v1.4.3", created_at: "2026-06-01T11:31:00Z" }), ghDeployment({ id: 3, ref: "v1.4.3", created_at: "2026-06-01T11:19:00Z" })];
  assert.doesNotMatch(await run(4, tags), /no Swarm rollout linked/);
  assert.match(await run(3, tags), /no Swarm rollout linked to this deployment/);
});

test("after a Swarm rollback only the nearest deployment before the rollout is its deployment", async () => {
  const rb = { state: "rollback_completed", started_at: "2026-06-01T11:31:00.000Z" };
  const all = [ghDeployment({ id: 6, ref: "v1.5.1", created_at: "2026-06-01T11:30:00Z" }), ghDeployment({ id: 5, ref: "v1.5.0", created_at: "2026-06-01T11:20:00Z" })];
  const github = { recentDeployments: async () => all, deployment: async (_r: string, id: number) => all.find((d) => d.id === id)! };
  const { call } = await connect([opsDeployImpact], { cluster: cluster({ status: rb, tag: "v1.4.2" }), loki: logs(OLD, AFTER, Date.parse("2026-06-01T11:30:00Z")), prom: fullProm(), github });
  assert.match((await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 5 })).structuredContent?.summary as string, /no Swarm rollout linked/);
  assert.doesNotMatch((await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", deploy_id: 6 })).structuredContent?.summary as string, /no Swarm rollout linked/);
});

test("a 5xx series born twenty seconds into the after-window is counted: the two-scrape grace only applies at a cropped coverage start", async () => {
  const seen: string[] = [];
  const { call } = await connect([opsDeployImpact], { cluster: cluster(), loki: logs(OLD, AFTER), prom: fakeProm({ query: async (q) => (seen.push(q), []) }) });
  await call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  const born = seen.filter((q) => q.includes("<= 10) unless ignoring(__name__) last_over_time("));
  assert.ok(born.length >= 4);
  // Presence is looked up before the window start itself (offset = the whole span), so a series created 20 s in stays born.
  assert.ok(born.every((q) => q.includes("offset 1800s)") && !q.includes("offset 1770s")), born[0]);
  // Cropped at the coverage start: the grace applies.
  const start = ts - 10 * 60_000;
  const seenCropped: string[] = [];
  const cropped = await connect([opsDeployImpact], {
    cluster: cluster(),
    loki: logs(OLD, AFTER),
    prom: fakeProm({ queryRange: async (q) => (q.startsWith("count(traefik") ? [{ labels: {}, points: [[start / 1000, 1]] as Array<[number, number]> }] : []), query: async (q) => (seenCropped.push(q), []) }),
  });
  await cropped.call("ops_deploy_impact", { server: "ovh-prod-1", service: "carapp_php", ts: TS });
  assert.ok(seenCropped.some((q) => q.includes("<= 10) unless ignoring(__name__) last_over_time(") && /offset 570s\)/.test(q)), "the cropped before-window keeps the 30 s grace");
});
