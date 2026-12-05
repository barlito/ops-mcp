import { test } from "node:test";
import assert from "node:assert/strict";
import { LokiClient } from "../logs/LokiClient";
import { FakeLoki, type FakeLine } from "../test-support/loki";
import { connect, textOf } from "../test-support/mcp";
import { logsSection } from "../overview/logsSection";
import { sampleEntries } from "../logs/fetch";
import { overviewTool } from "./opsOverview";
import { opsLogsContext } from "./opsLogsContext";
import { opsLogsQuery } from "./opsLogsQuery";
import { opsLogsQueryRaw } from "./opsLogsQueryRaw";
import { opsLogsSummary } from "./opsLogsSummary";
import { testRegistry } from "../test-support/fixtures";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const ns = (agoMs: number): bigint => BigInt(NOW - agoMs) * 1_000_000n;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const lines = (n: number, mk: (i: number) => string = (i) => `line number ${i}`): FakeLine[] =>
  Array.from({ length: n }, (_, i) => ({ ns: ns((n - i) * 1000), line: mk(i) }));

const items = (r: { structuredContent?: unknown }) => (r.structuredContent as { items: Array<Record<string, any>> }).items;
const env = (r: { structuredContent?: unknown }) => r.structuredContent as { items: Array<Record<string, any>>; truncated: boolean; next_cursor?: string; summary: string; window: { from: string; to: string } };

test("ops_logs_query clamps the window to 24h and builds an escaped selector", async () => {
  const loki = new FakeLoki(lines(3));
  const { call } = await connect([opsLogsQuery], { loki });
  const r = await call("ops_logs_query", { server: "ovh-prod-1", service: "carapp_php", since: "7d", contains: 'a"b\\', level: "error" });
  assert.ok(!r.isError, textOf(r));
  const q = loki.ranges[0]!;
  assert.equal(q.query, '{server="ovh-prod-1", service_name="carapp_php"} |= "a\\"b\\\\" | detected_level=~"error"');
  assert.equal(q.end - q.start, BigInt(DAY) * 1_000_000n);
  assert.match(env(r).summary, /window capped at 24h/);
});

test("ops_logs_query redacts and truncates lines", async () => {
  const loki = new FakeLoki([{ ns: ns(1000), line: `connect postgres://u:pw123456@db/x ${"z".repeat(600)}` }]);
  const { call } = await connect([opsLogsQuery], { loki });
  const line = items(await call("ops_logs_query", {}))[0]!.line as string;
  assert.ok(!line.includes("pw123456"));
  assert.ok(line.length <= 400);
});

test("ops_logs_query pages without loss or duplicates, even when the byte cap cuts a page short", async () => {
  const all = lines(40, (i) => `entry ${String(i).padStart(3, "0")} ${"p".repeat(80)}`);
  for (const direction of ["backward", "forward"] as const) {
    const { call } = await connect([opsLogsQuery], { loki: new FakeLoki(all) });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await call("ops_logs_query", { limit: 15, direction, max_bytes: 2048, ...(cursor ? { cursor } : {}) });
      assert.ok(!r.isError, textOf(r));
      seen.push(...items(r).map((i) => i.line as string));
      cursor = env(r).next_cursor;
      pages++;
      assert.ok(pages < 50);
    } while (cursor);
    const expected = all.map((l) => l.line);
    assert.deepEqual(seen, direction === "forward" ? expected : [...expected].reverse());
    assert.ok(pages > 3, "the byte cap should have forced several pages");
  }
});

test("ops_logs_query: unknown server, bad cursor and control characters are rejected", async () => {
  const { call } = await connect([opsLogsQuery], { loki: new FakeLoki() });
  assert.match(textOf(await call("ops_logs_query", { server: "nope" })), /unknown_server/);
  assert.match(textOf(await call("ops_logs_query", { cursor: "!!" })), /invalid_cursor/);
  assert.match(textOf(await call("ops_logs_query", { service: 'a"} or {x="y' })), /plain name/);
  assert.match(textOf(await call("ops_logs_query", { contains: "a\u0000b" })), /invalid_param/);
  assert.match(textOf(await call("ops_logs_query", { regex: "(?=x)" })), /invalid_param/);
});

test("ops_logs_context returns lines around the instant, oldest first", async () => {
  const loki = new FakeLoki(lines(21)); // line i at NOW-(21-i)s
  const { call } = await connect([opsLogsContext], { loki });
  const at = new Date(NOW - 11_000).toISOString(); // line 10
  const r = await call("ops_logs_context", { server: "ovh-prod-1", service: "carapp_php", ts: at, before: 2, after: 3 });
  assert.ok(!r.isError, textOf(r));
  assert.deepEqual(items(r).map((i) => i.line), ["line number 8", "line number 9", "line number 10", "line number 11", "line number 12", "line number 13"]);
  assert.match(textOf(await call("ops_logs_context", { server: "ovh-prod-1", service: "x", ts: "yesterday" })), /ts must be an RFC 3339/);
  // Both sides hit their cap: the window stops at the outermost lines.
  assert.deepEqual(env(r).window, { from: new Date(NOW - 13_000).toISOString(), to: new Date(NOW - 8_000 + 1).toISOString() });
});

test("ops_logs_context reports the span really covered and never a window in the future", async () => {
  const { call } = await connect([opsLogsContext], { loki: new FakeLoki(lines(21)) });
  const at = new Date(NOW - 11_000).toISOString();
  const wide = await call("ops_logs_context", { server: "ovh-prod-1", service: "carapp_php", ts: at, before: 50, after: 50 });
  assert.equal(env(wide).window.from, new Date(NOW - 11_000 - DAY).toISOString());
  assert.equal(env(wide).window.to, new Date(NOW).toISOString());
  const empty = await call("ops_logs_context", { server: "ovh-prod-1", service: "carapp_php", ts: new Date(NOW - 3 * HOUR).toISOString() });
  assert.ok(Date.parse(env(empty).window.to) <= NOW);
});

test("ops_logs_summary: counts query, window caps, pattern grouping and size", async () => {
  const errs = lines(30, (i) => `level=error order ${1000 + i} failed for user ${crypto.randomUUID()} from 10.0.0.${i}`);
  const loki = new FakeLoki(errs);
  loki.instant = {
    type: "series",
    series: [
      { labels: { server: "ovh-prod-1", service_name: "carapp_php", detected_level: "error" }, points: [[1, "30"]] },
      { labels: { server: "ovh-prod-1", service_name: "carapp_php", detected_level: "warn" }, points: [[1, "4"]] },
      { labels: { server: "ovh-prod-1", service_name: "carapp_nginx", detected_level: "warn" }, points: [[1, "0"]] },
    ],
  };
  const { call } = await connect([opsLogsSummary], { loki });
  const r = await call("ops_logs_summary", { since: "10d" });
  assert.ok(!r.isError, textOf(r));
  assert.match(loki.instants[0]!.query, /^sum by \(server, service_name, detected_level\) \(count_over_time\(\{server=~"\.\+"\} \[604800s\]\)\)$/);
  const sample = loki.ranges[0]!;
  assert.equal(sample.end - sample.start, BigInt(DAY) * 1_000_000n);
  const out = items(r);
  const pattern = out.find((i) => i.kind === "pattern")!;
  assert.equal(pattern.count, 30);
  assert.equal(pattern.pattern, "level=error order <n> failed for user <uuid> from <ip>");
  assert.deepEqual(out.filter((i) => i.kind === "count").map((i) => [i.level, i.count]), [["error", 30], ["warn", 4]]);
  assert.match(env(r).summary, /34 lines at warn\+ across 1 service, 1 pattern \(window capped at 7d, patterns from the last 24h, patterns sampled across services: newest 30 of 34 lines \(newest-first sample\)\)/);
  assert.ok(Buffer.byteLength(JSON.stringify(r.structuredContent)) < 4096);
});

test("ops_logs_summary counts unknown lines apart and flags services above 20% unclassified", async () => {
  const loki = new FakeLoki(lines(3));
  const row = (service_name: string, detected_level: string, n: string) => ({ labels: { server: "ovh-prod-1", service_name, detected_level }, points: [[1, n]] as Array<[number, string]> });
  loki.instant = {
    type: "series",
    series: [row("ytcg", "unknown", "90"), row("ytcg", "info", "8"), row("ytcg", "error", "2"), row("carapp", "unknown", "1"), row("carapp", "warn", "9"), row("carapp", "debug", "90"), { labels: { server: "ovh-prod-1", service_name: "old" }, points: [[1, "5"]] }],
  };
  const { call } = await connect([opsLogsSummary], { loki });
  const r = await call("ops_logs_summary", { since: "1h" });
  const counts = items(r).filter((i) => i.kind === "count");
  const unknown = (service: string) => counts.find((i) => i.service === service && i.level === "unknown")!;
  assert.equal(unknown("ytcg").count, 90);
  assert.equal(unknown("ytcg").unclassified_pct, 90);
  assert.equal(unknown("ytcg").unreliable, true);
  assert.equal(unknown("carapp").unclassified_pct, 1);
  assert.equal(unknown("carapp").unreliable, undefined);
  assert.equal(unknown("old").count, 5);
  assert.equal(unknown("old").unreliable, true);
  assert.ok(!counts.some((i) => i.level === "debug" || i.level === "info"));
  assert.equal(counts[0]!.service, "ytcg");
  assert.match(env(r).summary, /^2 services with >20% unclassified lines, their error counts are unreliable\. 11 lines at warn\+ across 2 services, 96 unclassified \(unknown\)/);
  assert.match(textOf(r), /ytcg unknown x90 \(90% of the service's lines, error counts unreliable\)/);
});

test("ops_logs_query can select unknown lines and does not hide them by default", async () => {
  const loki = new FakeLoki([{ ns: ns(1000), line: "plain text", labels: { detected_level: "unknown" } }]);
  const { call } = await connect([opsLogsQuery], { loki });
  const all = await call("ops_logs_query", {});
  assert.equal(loki.ranges[0]!.query, '{server=~".+"}');
  assert.equal(items(all)[0]!.level, "unknown");
  const only = await call("ops_logs_query", { level: "unknown" });
  assert.ok(!only.isError, textOf(only));
  assert.equal(loki.ranges[1]!.query, '{server=~".+"} | detected_level=~"unknown|"');
});

test("ops_logs_summary pages the sample past Loki's 1000-line page", async () => {
  const loki = new FakeLoki(lines(2300, (i) => `level=error boom ${i}`));
  const { call } = await connect([opsLogsSummary], { loki });
  const r = await call("ops_logs_summary", { since: "24h" });
  assert.equal(items(r).find((i) => i.kind === "pattern")!.count, 2300);
  assert.equal(loki.ranges.length, 3);
});

test("ops_logs_summary shares the 5000-line budget among the busiest services, pages each share, queries the others once and says it is sampled", async () => {
  const counts: Array<[string | undefined, string]> = [["svc_big", "20000"], ["svc_mid", "3000"], ["svc_small", "500"], [undefined, "100"]];
  const requests: string[] = [];
  const loki = new FakeLoki();
  loki.instant = { type: "series", series: counts.map(([service_name, n]) => ({ labels: { server: "ovh-prod-1", ...(service_name ? { service_name } : {}), detected_level: "error" }, points: [[1, n]] as Array<[number, string]> })) };
  loki.queryRange = async (p) => {
    requests.push(p.query);
    const service = /service_name="([^"]+)"/.exec(p.query)?.[1] ?? "others";
    const n = Math.min(p.limit ?? 1000, 1000);
    return { type: "streams", streams: [{ labels: { server: "ovh-prod-1", service_name: service, detected_level: "error" }, values: Array.from({ length: n }, (_, i): [bigint, string] => [p.end - BigInt(i + 1), `${service} failure kind ${service}`]) }] };
  };
  const { call } = await connect([opsLogsSummary], { loki });
  const r = await call("ops_logs_summary", { since: "24h", top: 10 });
  assert.ok(!r.isError, textOf(r));
  assert.ok(!requests.some((q) => q.includes('service_name="?"')));
  assert.equal(requests.filter((q) => q.includes("service_name!~")).length > 0, true);
  assert.match(requests.find((q) => q.includes("service_name!~"))!, /service_name!~"svc_big\|svc_mid\|svc_small"/);
  const patterns = items(r).filter((i) => i.kind === "pattern");
  assert.deepEqual(patterns.map((i) => i.service).sort(), ["others", "svc_big", "svc_mid", "svc_small"]);
  assert.ok(patterns.every((i) => i.sampled === true));
  const used = patterns.reduce((n, i) => n + (i.count as number), 0);
  assert.ok(used > 4500 && used <= 5200, `${used} lines`);
  assert.match(env(r).summary, /patterns sampled across services: newest \d+ of 23600 lines/);
  assert.ok(patterns.find((i) => i.service === "svc_big")!.count > 1000, "a share above one page is paged");
  // `count` is the sample's own count (it ranks); the bounds and the estimate come from the exact per-service line counts.
  const by = new Map(patterns.map((i) => [i.service as string, i]));
  assert.equal(by.get("svc_big")!.service_lines, 20000);
  for (const name of ["svc_big", "svc_mid", "svc_small"]) {
    const p = by.get(name)!;
    assert.ok(p.count <= p.estimate && p.estimate <= p.count_max, name);
  }
  assert.equal(by.get("svc_mid")!.count_max, 3000);
  assert.equal(by.get("svc_mid")!.estimate, 3000);
  assert.match(env(r).summary, /\(newest-first sample\)/);
});

test("ops_logs_summary says how many service rows and patterns are not shown", async () => {
  const errs = Array.from({ length: 12 }, (_, i): FakeLine => ({ ns: ns(i + 1), line: `kind ${"abcdefghijkl"[i]} failed`.replace(/\d/g, "x") + ` ${"q".repeat(i + 1)}` }));
  const loki = new FakeLoki(errs);
  loki.instant = { type: "series", series: Array.from({ length: 25 }, (_, i) => ({ labels: { server: "ovh-prod-1", service_name: `svc${i}`, detected_level: "error" }, points: [[1, "1"]] as Array<[number, string]> })) };
  const { call } = await connect([opsLogsSummary], { loki });
  const r = await call("ops_logs_summary", { since: "24h", top: 1 });
  assert.match(env(r).summary, /5 more service rows not shown/);
  assert.match(env(r).summary, /\d+ more patterns not shown/);
});

test("ops_logs_query_raw: log queries are capped to 24h, metric queries to 7d and 20 series x 60 points", async () => {
  const loki = new FakeLoki(lines(5));
  loki.instant = { type: "series", series: [] };
  const { call } = await connect([opsLogsQueryRaw], { loki });
  const logs = await call("ops_logs_query_raw", { logql: '{server="ovh-prod-1"} |= "x"', since: "7d", limit: 2 });
  assert.equal(items(logs).length, 2);
  assert.equal(env(logs).truncated, true);
  assert.equal(loki.ranges[0]!.end - loki.ranges[0]!.start, BigInt(DAY) * 1_000_000n);

  const series = Array.from({ length: 25 }, (_, i) => ({ labels: { n: String(i) }, points: Array.from({ length: 80 }, (_, p): [number, string] => [p, "1"]) }));
  const metric: typeof loki.queryRange = async (p) => {
    loki.ranges.push(p);
    return { type: "series", series };
  };
  loki.queryRange = metric;
  const m = await call("ops_logs_query_raw", { logql: "sum by (n) (rate({server=~\".+\"}[5m]))", since: "7d", max_bytes: 48 * 1024 });
  const last = loki.ranges.at(-1)!;
  assert.equal(last.end - last.start, BigInt(7 * DAY) * 1_000_000n);
  assert.equal(last.step, 10080);
  assert.equal(items(m).length, 20);
  assert.equal(items(m)[0]!.points.length, 60);
  assert.equal(env(m).truncated, true);
});

test("ops_logs_query_raw: series are cut in a deterministic order (last value, then labels) and the total is reported", async () => {
  const loki = new FakeLoki(lines(1));
  const mk = (n: number, last: string) => ({ labels: { n: String(n) }, points: [[0, "1"], [1, last]] as Array<[number, string]> });
  const series = [...Array.from({ length: 22 }, (_, i) => mk(i, "1")), mk(100, "50"), mk(101, "7")];
  const run = async (list: typeof series) => {
    loki.queryRange = async () => ({ type: "series", series: list });
    return call("ops_logs_query_raw", { logql: "sum by (n) (rate({server=~\".+\"}[5m]))", max_bytes: 48 * 1024 });
  };
  const { call } = await connect([opsLogsQueryRaw], { loki });
  const a = await run(series);
  const b = await run([...series].reverse());
  assert.deepEqual(items(a).map((i) => i.labels.n), items(b).map((i) => i.labels.n));
  assert.deepEqual(items(a).slice(0, 4).map((i) => i.labels.n), ["100", "101", "0", "1"]);
  assert.match(env(a).summary, /^20 of 24 series/);
  assert.equal(env(a).truncated, true);
});

test("ops_logs_query_raw rejects queries over 2000 characters", async () => {
  const { call } = await connect([opsLogsQueryRaw], { loki: new FakeLoki() });
  const r = await call("ops_logs_query_raw", { logql: `{server="a"} |= "${"x".repeat(2000)}"` });
  assert.ok(r.isError);
  assert.match(textOf(r), /2000/);
});

test("logs overview section: top error patterns per server, errors degrade to a note", async () => {
  const loki = new FakeLoki(lines(6, (i) => `level=error db down after ${i}s`));
  const { deps } = await connect([], { loki });
  const ctx = { ...deps, signal: new AbortController().signal, auth: { credentialId: "c", name: "n", kind: "token" as const, clientIp: "x" }, now: () => new Date(NOW) };
  const servers = testRegistry().servers;
  const parts = await logsSection.collect(ctx, servers, { from: new Date(NOW - HOUR), to: new Date(NOW) });
  assert.deepEqual(parts.get("ovh-prod-1")!.patterns.map((p) => [p.service, p.count, p.pattern]), [["carapp_php", 6, "level=error db down after <dur>"]]);
  assert.match(logsSection.summarize(parts), /ovh-prod-1: 1 error pattern, top carapp_php x6/);

  const broken = await logsSection.collect({ ...ctx, loki: new LokiClient({ url: "http://127.0.0.1:1" }) }, servers, { from: new Date(NOW - HOUR), to: new Date(NOW) });
  assert.match(broken.get("lab")!.error ?? "", /unreachable/);
});

test("ops_overview carries the logs part of every server", async () => {
  const loki = new FakeLoki(lines(4, (i) => `level=error cache miss ${i}`));
  const { call } = await connect([overviewTool([logsSection])], { loki });
  const r = await call("ops_overview");
  assert.ok(!r.isError, textOf(r));
  const first = items(r)[0]!;
  assert.equal(first.server, "ovh-prod-1");
  assert.deepEqual(first.logs.patterns.map((p: { count: number; pattern: string }) => [p.count, p.pattern]), [[4, "level=error cache miss <n>"]]);
  assert.match(env(r).summary, /ovh-prod-1: 1 error pattern/);
});

test("ops_logs_query: lines sharing a timestamp are neither lost nor repeated across pages", async () => {
  const same = Array.from({ length: 23 }, (_, i): FakeLine => ({ ns: ns(5000), line: `same ts ${String(i).padStart(2, "0")}` }));
  const all = [...lines(5), ...same, { ns: ns(100), line: "newest" }];
  for (const direction of ["backward", "forward"] as const) {
    const { call } = await connect([opsLogsQuery], { loki: new FakeLoki(all) });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await call("ops_logs_query", { limit: 4, direction, ...(cursor ? { cursor } : {}) });
      assert.ok(!r.isError, textOf(r));
      seen.push(...items(r).map((i) => i.line as string));
      cursor = env(r).next_cursor;
    } while (cursor && ++pages < 40);
    assert.equal(seen.length, all.length);
    assert.equal(new Set(seen).size, all.length);
  }
});

test("ops_logs_query: a page always keeps at least one line, even with a long line and the smallest max_bytes", async () => {
  const loki = new FakeLoki([{ ns: ns(2000), line: '"quoted" \\ '.repeat(60) }, { ns: ns(1000), line: "second" }]);
  const { call } = await connect([opsLogsQuery], { loki });
  const r = await call("ops_logs_query", { server: "ovh-prod-1", service: "carapp_php", direction: "forward", max_bytes: 1024 });
  assert.ok(!r.isError, textOf(r));
  assert.ok(items(r).length >= 1);
  assert.ok(Buffer.byteLength(JSON.stringify(r.structuredContent)) <= 1024);
});

test("ops_logs_query: a forged cursor cannot widen the 24h window", async () => {
  const loki = new FakeLoki(lines(3));
  const { call } = await connect([opsLogsQuery], { loki });
  const cursor = (nsValue: bigint) => Buffer.from(JSON.stringify({ ns: String(nsValue), seen: 0 })).toString("base64url");
  await call("ops_logs_query", { since: "7d", cursor: cursor(ns(7 * DAY - 1000)), direction: "forward" });
  assert.ok(loki.ranges[0]!.start >= ns(DAY));
  // Backward from before the window: nothing to ask Loki.
  const before = loki.ranges.length;
  const r = await call("ops_logs_query", { since: "7d", cursor: cursor(ns(3 * DAY)), direction: "backward" });
  assert.equal(items(r).length, 0);
  assert.equal(loki.ranges.length, before);
});

test("ops_logs_query_raw returns only the known stream labels of log lines and masks sensitive metric labels", async () => {
  const loki = new FakeLoki([{ ns: ns(1000), line: "x", labels: { password: "hunter2", user: "bob", container: "c1" } }]);
  const { call } = await connect([opsLogsQueryRaw], { loki });
  const logs = await call("ops_logs_query_raw", { logql: '{server="ovh-prod-1"} | json' });
  assert.deepEqual(items(logs)[0]!.labels, { server: "ovh-prod-1", service_name: "carapp_php", container: "c1", detected_level: "error" });
  assert.ok(!JSON.stringify(logs).includes("hunter2"));

  loki.queryRange = async () => ({ type: "series", series: [{ labels: { password: "hunter2", api_key: "k", user: "bob", dsn: "postgres://u:pw@h/db", long: "z".repeat(1000) }, points: [[1, "1"]] }] });
  const metric = await call("ops_logs_query_raw", { logql: "sum by (password, user) (count_over_time({server=~\".+\"} | json [5m]))" });
  const labels = items(metric)[0]!.labels;
  assert.deepEqual([labels.password, labels.api_key, labels.user], ["[REDACTED]", "[REDACTED]", "bob"]);
  assert.ok(!JSON.stringify(metric).includes("hunter2") && !JSON.stringify(metric).includes(":pw@"));
  assert.ok(labels.long!.length <= 200);

  loki.queryRange = async () => ({ type: "series", series: [{ labels: { x: `ghp_${"a".repeat(36)}`, y: "token=abc12345", z: "fine" }, points: [[1, "1"]] }] });
  const neutral = items(await call("ops_logs_query_raw", { logql: 'sum by (x, y, z) (count_over_time({server=~".+"} [5m]))' }))[0]!.labels;
  assert.deepEqual(neutral, { x: "[REDACTED]", y: "[REDACTED]", z: "fine" });
});

test("ops_logs_query_raw refuses line_format/label_format and long lookbacks, ignores comments and string contents", async () => {
  const loki = new FakeLoki(lines(2));
  const { call } = await connect([opsLogsQueryRaw], { loki });
  for (const bad of ['{a="b"} | line_format "{{.x}}"', '{a="b"} | label_format x=y', '{a="b"} # c\n | line_format "x"', 'rate({a="b"}[8d])', 'rate({a="b"}[1d] offset 2w)', 'sum_over_time({a="b"} | unwrap x [14d:1h])', 'sum by (x) (count_over_time({a="b"} | regexp "token=(?P<x>\\\\S+)" [5m]))', 'sum by (x) (count_over_time({a="b"} | pattern "<_> <x>" [5m]))']) {
    const r = await call("ops_logs_query_raw", { logql: bad });
    assert.match(textOf(r), /invalid_param/, bad);
  }
  assert.equal(loki.ranges.length, 0);
  // A comment must not turn a log query into a metric one, and strings may contain the words.
  const ok = await call("ops_logs_query_raw", { logql: '# note\n{server="ovh-prod-1"} |= "line_format [30d] #x"', since: "7d" });
  assert.ok(!ok.isError, textOf(ok));
  assert.equal(loki.ranges[0]!.query, '\n{server="ovh-prod-1"} |= "line_format [30d] #x"');
  assert.equal(loki.ranges[0]!.end - loki.ranges[0]!.start, BigInt(DAY) * 1_000_000n);
  assert.ok((await call("ops_logs_query_raw", { logql: 'rate({a="b"}[7d])' })).isError !== true);
  assert.ok((await call("ops_logs_query_raw", { logql: '{a="b"} | regexp "x=(?P<x>\\\\S+)"' })).isError !== true);
});

test("sampling stops paging when its time budget is spent", async () => {
  const loki = new FakeLoki(lines(2500, (i) => `level=error boom ${i}`));
  const got = await sampleEntries(loki, "q", 0n, ns(0) + 1n, 5000, 0);
  assert.equal(got.length, 1000);
  assert.equal(loki.ranges.length, 1);
});

test("the overview marks error patterns sampled when the newest 5000 lines were all used", async () => {
  const loki = new FakeLoki(lines(5200, (i) => `level=error boom ${i}`));
  const { call } = await connect([overviewTool([logsSection])], { loki });
  const r = await call("ops_overview", { server: "ovh-prod-1", since: "24h" });
  assert.equal(items(r)[0]!.logs.sampled, true);
  assert.match(env(r).summary, /top carapp_php x5000 \(sampled from the newest 5000 lines\)/);
});

test("ops_logs_query keeps the first line whole when it fits and only shortens it, with an ellipsis, when it does not", async () => {
  const long = `${"é".repeat(399)}!`;
  const { call } = await connect([opsLogsQuery], { loki: new FakeLoki([{ ns: ns(1000), line: long }]) });
  const roomy = items(await call("ops_logs_query", {}))[0]!.line as string;
  assert.equal(roomy, long);
  const tight = items(await call("ops_logs_query", { max_bytes: 1024 }))[0]!.line as string;
  assert.ok(tight.endsWith("…") && tight.length < long.length);
});

test("sampling says whether lines were left out: exactly 5000 lines are complete, one more is capped", async () => {
  const { sampleEntries: sample } = await import("../logs/fetch");
  assert.equal((await sample(new FakeLoki(lines(5000)), "q", 0n, ns(0) + 1n)).truncated, false);
  assert.equal((await sample(new FakeLoki(lines(5001)), "q", 0n, ns(0) + 1n)).truncated, true);
});

test("the first line of a page never overflows: a budget smaller than the ellipsis gives an empty line", async () => {
  const { call } = await connect([opsLogsQuery], { loki: new FakeLoki([{ ns: ns(1000), line: "é".repeat(300) }]) });
  const line = items(await call("ops_logs_query", { max_bytes: 1024 }))[0]!.line as string;
  assert.ok(Buffer.byteLength(JSON.stringify(line)) < 1024);
});

test("ops_logs_query_raw: metric points never exceed until", async () => {
  const until = "2026-06-01T11:00:00Z";
  const endSec = Date.parse(until) / 1000;
  const loki = new FakeLoki(lines(1));
  loki.queryRange = async () => ({ type: "series", series: [{ labels: { n: "a" }, points: [[endSec - 60, "1"], [endSec, "2"], [endSec + 60, "3"], [endSec + 120, "4"]] as Array<[number, string]> }] });
  const { call } = await connect([opsLogsQueryRaw], { loki });
  const r = await call("ops_logs_query_raw", { logql: 'sum by (n) (rate({server=~".+"}[1m]))', since: "30m", until });
  assert.deepEqual(items(r)[0]!.points.map((p: [number, string]) => p[0]), [endSec - 60, endSec]);
  // A series whose every point lies past `until` disappears.
  loki.queryRange = async () => ({ type: "series", series: [{ labels: { n: "late" }, points: [[endSec + 60, "1"]] as Array<[number, string]> }] });
  assert.equal(items(await call("ops_logs_query_raw", { logql: 'sum by (n) (rate({server=~".+"}[1m]))', since: "30m", until })).length, 0);
});
