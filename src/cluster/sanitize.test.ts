import { test } from "node:test";
import assert from "node:assert/strict";
import { REDACTION_CASES } from "../test-support/redactionCases";
import { failedImage, filterLabels, parseImage, redactArgs, redactText, sanitizeNode, sanitizeServiceDetail, sanitizeServiceSummary, sanitizeTask, sanitizeUpdate, traefikRoutes, traefikServices } from "./sanitize";
import { groupStacks, isDegraded } from "./swarm";
import { FIXTURE_SECRETS, rawFixtures } from "../test-support/dockerStub";

const names = new Map(rawFixtures.services.map((s) => [s.ID, s.Spec?.Name ?? ""]));
const nodes = new Map(rawFixtures.nodes.map((n) => [n.ID, n.Description?.Hostname ?? ""]));

test("no sanitizer output contains a fixture secret", () => {
  const outputs = [
    rawFixtures.nodes.map(sanitizeNode),
    rawFixtures.services.map((s) => sanitizeServiceSummary(s)),
    sanitizeServiceDetail(rawFixtures.inspect, { RunningTasks: 0, DesiredTasks: 1 }),
    sanitizeUpdate(rawFixtures.inspect),
    rawFixtures.tasks.map((t) => sanitizeTask(t, names, nodes)),
    groupStacks(rawFixtures.services.map((s) => sanitizeServiceSummary(s))),
  ];
  const json = JSON.stringify(outputs);
  for (const secret of FIXTURE_SECRETS) assert.ok(!json.includes(secret), `leaked ${secret}`);
});

test("the fixtures really contain the secrets the sanitizer must drop", () => {
  const raw = JSON.stringify(rawFixtures);
  for (const secret of FIXTURE_SECRETS) assert.ok(raw.includes(secret), `fixture lacks ${secret}`);
});

test("service detail keeps names of secrets and configs, never their ids", () => {
  const d = sanitizeServiceDetail(rawFixtures.inspect);
  assert.deepEqual(d.secrets, ["shop_db_password"]);
  assert.deepEqual(d.configs, ["shop_ini_v3"]);
});

test("service detail maps the spec to explicit fields", () => {
  const d = sanitizeServiceDetail(rawFixtures.inspect, { RunningTasks: 0, DesiredTasks: 1 });
  assert.deepEqual(d.image, { name: "ghcr.io/barlito/shop", tag: "1.4.2", digest: "sha256:222222222222" });
  assert.equal(d.previous_image, undefined);
  assert.deepEqual([d.mode, d.desired, d.running, d.stack], ["replicated", 1, 0, "shop"]);
  assert.deepEqual(d.update_status, { state: "rollback_completed", message: "rollback completed; password=[REDACTED]", started_at: "2026-06-01T11:40:02.001Z", completed_at: "2026-06-01T11:42:10.552Z" });
  assert.deepEqual(d.constraints, ["node.role == worker", "node.labels.apikey=[REDACTED]"]);
  assert.deepEqual(d.command, ["sh", "-c", "psql postgresql://[REDACTED]@db/app -c select1"]);
  assert.deepEqual(d.routes, [{ router: "shop", hosts: ["shop.barlito.fr", "www.shop.barlito.fr"] }]);
  assert.deepEqual(d.limits, { nano_cpus: 500000000, memory_bytes: 536870912 });
  assert.deepEqual(d.reservations, { memory_bytes: 134217728 });
  assert.deepEqual(d.ports, [{ protocol: "tcp", target: 8080, published: 8080, mode: "ingress" }]);
  assert.deepEqual(d.networks, ["net-shop-def"]);
  assert.deepEqual(d.routes, [{ router: "shop", hosts: ["shop.barlito.fr", "www.shop.barlito.fr"] }]);
  assert.deepEqual(d.args, ["--port=8080", "--password=[REDACTED]", "--token", "[REDACTED]"]);
});

test("labels are whitelisted: com.docker.* only", () => {
  assert.deepEqual(
    filterLabels({ "com.docker.stack.namespace": "shop", "fr.barlito.dsn": "postgres://u:p@h/d", "traefik.enable": "true", "traefik.http.middlewares.a.basicauth.users": "admin:$apr1$x", "my.com.docker.x": "no" }),
    { "com.docker.stack.namespace": "shop" },
  );
});

test("the stale com.docker.stack.image label is dropped", () => {
  assert.deepEqual(filterLabels({ "com.docker.stack.image": "old:1", "com.docker.stack.namespace": "shop" }), { "com.docker.stack.namespace": "shop" });
  assert.equal(sanitizeServiceSummary(rawFixtures.inspect).labels["com.docker.stack.image"], undefined);
});

test("exit_code is only reported once the task has exited", () => {
  const task = (State: string) => sanitizeTask({ ID: "t", ServiceID: "s", Status: { State, ContainerStatus: { ExitCode: 0 } } }, new Map(), new Map());
  for (const state of ["running", "starting", "pending", "ready"]) assert.equal(task(state).exit_code, undefined, state);
  for (const state of ["complete", "failed", "shutdown"]) assert.equal(task(state).exit_code, 0, state);
});

test("traefik: only router names and hosts survive", () => {
  assert.deepEqual(
    traefikRoutes({
      "traefik.http.routers.api.rule": "Host(`a.example.com`) && PathPrefix(`/v1`)",
      "traefik.http.routers.api.middlewares": "auth",
      "traefik.http.middlewares.auth.basicauth.users": "admin:$apr1$hash",
      "traefik.enable": "true",
    }),
    [{ router: "api", hosts: ["a.example.com"] }],
  );
});

test("redactText masks url credentials and secret-looking key=value pairs", () => {
  assert.equal(redactText("psql postgresql://app:fake-pass@db:5432/app"), "psql postgresql://[REDACTED]@db:5432/app");
  assert.equal(redactText("run --api-key=zzz TOKEN=abc plain=ok"), "run --api-key=[REDACTED] TOKEN=[REDACTED] plain=ok");
  assert.equal(redactText("task: non-zero exit (1)"), "task: non-zero exit (1)");
});

test("redactArgs masks the value following a bare sensitive flag", () => {
  assert.deepEqual(redactArgs(["serve", "--password", "hunter2", "--port", "80"]), ["serve", "--password", "[REDACTED]", "--port", "80"]);
});

test("parseImage handles tags, digests and registry ports", () => {
  assert.deepEqual(parseImage("registry.example.com:5000/team/app"), { name: "registry.example.com:5000/team/app" });
  assert.deepEqual(parseImage("registry.example.com:5000/team/app:edge"), { name: "registry.example.com:5000/team/app", tag: "edge" });
  assert.deepEqual(parseImage("alpine@sha256:0123456789abcdef0123"), { name: "alpine", digest: "sha256:0123456789ab" });
});

test("tasks carry the error, exit code and resolved names, newest data first-class", () => {
  const t = sanitizeTask(rawFixtures.tasks[0]!, names, nodes);
  assert.deepEqual(t, {
    id: "t4sk0000000000000000fail1",
    service: "shop_web",
    slot: 1,
    node: "ovh-prod-1",
    image: "ghcr.io/barlito/shop:1.5.0",
    state: "failed",
    desired_state: "shutdown",
    error: "task: non-zero exit (1)",
    exit_code: 1,
    created_at: "2026-06-01T11:58:00.000Z",
    updated_at: "2026-06-01T11:58:04.500Z",
  });
});

test("nodes drop TLS info", () => {
  assert.deepEqual(sanitizeNode(rawFixtures.nodes[1]!), { id: "node2worker00000000000000b", hostname: "ovh-prod-2", role: "worker", availability: "active", state: "down", leader: false });
});

test("degraded means running < desired, except for job modes", () => {
  const [web, worker, alloy, loose] = rawFixtures.services.map((s) => sanitizeServiceSummary(s));
  assert.deepEqual([web, worker, alloy, loose].map((s) => isDegraded(s!)), [true, false, false, false]);
  assert.equal(isDegraded({ ...web!, mode: "replicated-job" }), false);
  assert.equal(isDegraded({ ...alloy!, running: 1 }), true);
});

test("groupStacks ignores services outside a stack and sorts by name", () => {
  assert.deepEqual(groupStacks(rawFixtures.services.map((s) => sanitizeServiceSummary(s))).map((s) => [s.name, s.services.length]), [["obs", 1], ["shop", 2]]);
});

test("redaction stays fast on adversarial input", () => {
  const inputs = ["a".repeat(10_000), "password".repeat(1_250), `${"-".repeat(5_000)}key${"-".repeat(5_000)}`, "x://".repeat(2_500), `${"a:".repeat(5_000)}@`];
  for (const input of inputs) {
    const start = performance.now();
    redactText(input);
    redactArgs([input, input]);
    assert.ok(performance.now() - start < 500, `slow on ${input.slice(0, 12)}`);
  }
});

test("emitted text fields are bounded", () => {
  const long = "e".repeat(5_000);
  const task = sanitizeTask({ ID: "t", ServiceID: "s", Status: { State: "failed", Err: long } }, new Map(), new Map());
  assert.equal(task.error?.length, 300);
  const labels = filterLabels(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`com.docker.l${i}`, long])));
  assert.equal(Object.keys(labels).length, 15);
  assert.ok(Object.values(labels).every((v) => v.length <= 120));
});

test("failedImage picks the newest failed task running another image than the current one", () => {
  const task = (id: string, state: string, at: string, image: string) => ({ ID: id, UpdatedAt: at, Status: { State: state, Timestamp: at }, Spec: { ContainerSpec: { Image: image } } });
  const current = parseImage("app:1.4.2@sha256:" + "2".repeat(64));
  assert.deepEqual(
    failedImage([task("a", "failed", "2026-06-01T10:00:00Z", "app:1.4.2"), task("b", "failed", "2026-06-01T11:00:00Z", "app:1.5.0"), task("c", "failed", "2026-06-01T09:00:00Z", "app:1.3.0"), task("d", "running", "2026-06-01T12:00:00Z", "app:1.6.0")], current),
    { name: "app", tag: "1.5.0" },
  );
  assert.equal(failedImage([task("a", "failed", "2026-06-01T10:00:00Z", "app:1.4.2")], current), undefined);
});

test("a task of an unlisted service or node falls back to short ids", () => {
  const t = sanitizeTask({ ID: "t", ServiceID: "abcdefghijklmnop", NodeID: "zyxwvutsrqponm" }, new Map(), new Map());
  assert.deepEqual([t.service, t.node], ["abcdefghijkl", "zyxwvutsrqpo"]);
});

test("redactText satisfies the shared redaction table", () => {
  for (const c of REDACTION_CASES) {
    const out = redactText(c.input);
    for (const leak of c.leaks) assert.ok(!out.includes(leak), `${c.input} -> ${out}`);
    for (const keep of c.keeps ?? []) assert.ok(out.includes(keep), `${c.input} -> ${out}`);
  }
});

test("traefik service names come from the port label keys only, never from values or other keys", () => {
  assert.deepEqual(d(), ["shop", "shop-api"]);
  assert.deepEqual(
    traefikServices({
      "traefik.http.services.youlcoin.loadbalancer.server.port": "3000",
      "traefik.http.services.youlcoin.loadbalancer.healthcheck.path": "/fake-health-secret",
      "traefik.http.services.bad name.loadbalancer.server.port": "80",
      "traefik.http.services.a.b.loadbalancer.server.port": "80",
      "traefik.http.routers.api.service": "fake-router-secret",
      "traefik.tcp.services.db.loadbalancer.server.port": "5432",
    }),
    ["youlcoin"],
  );
  assert.deepEqual(traefikServices(undefined), []);
  assert.ok(!JSON.stringify(sanitizeServiceDetail(rawFixtures.inspect)).includes("fake-svc"));
});

function d(): string[] {
  return sanitizeServiceDetail(rawFixtures.inspect).traefik_services;
}
