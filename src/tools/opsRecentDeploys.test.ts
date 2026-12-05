import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServiceSummary } from "../cluster/types";
import { GitHubClient, type GhDeployment, type GitHubApi } from "../github/GitHubClient";
import { ghDeployment, gqlNode, gqlReply, GH_TOKEN, restDeployment, startGitHubStub } from "../test-support/github";
import { testRegistry } from "../test-support/fixtures";
import { connect, stubSource, textOf } from "../test-support/mcp";
import { ToolError } from "./contract";
import { opsRecentDeploys } from "./opsRecentDeploys";

const service = (name: string, tag: string, updated: string, stack = name.split("_")[0]!): ServiceSummary => ({
  id: name,
  name,
  stack,
  mode: "replicated",
  desired: 1,
  running: 1,
  image: { name: `barlito/${stack}`, tag },
  labels: {},
  traefik_services: [],
  created_at: "2026-05-01T00:00:00.000Z",
  updated_at: updated,
});

const services = [
  service("carapp_php", "v1.4.3", "2026-06-01T11:45:00.000Z"),
  service("carapp_worker", "v1.4.3", "2026-06-01T11:46:00.000Z"),
  service("shop_web", "v2.0.1", "2026-06-01T11:30:00.000Z"),
  service("obs_alloy", "v1.0.0", "2026-06-01T11:20:00.000Z"),
];

const mapped = { ...testRegistry(), stack_projects: { obs: "observability-stack", carapp: "barlito/carapp", shop: "barlito/shop" } };

const cluster = () =>
  stubSource({
    listServices: async () => services,
    listTasks: async () => [],
    serviceUpdateHistory: async (id) => {
      const s = services.find((x) => x.id === id)!;
      return { service: s.name, stack: s.stack, created_at: s.created_at, updated_at: s.updated_at, update_status: { state: "completed" }, image: s.image, ...(id === "carapp_php" ? { previous_image: { name: s.image.name, tag: "v1.4.1" } } : {}) };
    },
  });

const deployments: Record<string, GhDeployment[]> = {
  "barlito/carapp": [
    ghDeployment({ id: 11, ref: "v1.4.4", created_at: "2026-06-01T11:50:00Z", status: "failure" }),
    ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T11:40:00Z" }),
    ghDeployment({ id: 12, ref: "v1.4.1", created_at: "2026-06-01T11:10:00Z" }),
    ghDeployment({ id: 1, ref: "v1.4.2", created_at: "2026-05-20T10:00:00Z", status: "inactive" }),
  ],
  "barlito/shop": [ghDeployment({ id: 20, ref: "main", created_at: "2026-06-01T11:25:00Z", creator: "github-actions" })],
  "observability-stack": [],
};
const github: GitHubApi = {
  recentDeployments: async (repo) => deployments[repo] ?? [],
  deployment: async () => ghDeployment({ id: 1 }),
};

type Item = Record<string, any>;
const run = async (gh: GitHubApi | undefined, args: Record<string, unknown> = {}) => {
  const { call } = await connect([opsRecentDeploys], { cluster, github: gh, registry: mapped });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1", ...args });
  assert.ok(!r.isError, JSON.stringify(r.content));
  return r;
};

test("attaches the GitHub deployment with the same tag; failed deployments first, then Swarm updates, then the other deployments with no matching Swarm update", async () => {
  const r = await run(github);
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => [i.service, i.repo, i.github?.deployment_id, i.github?.kind, i.github_only ?? false]), [
    [undefined, "barlito/carapp", 11, "deploy", true],
    ["carapp_worker", undefined, 10, "deploy", false],
    ["carapp_php", undefined, 10, "deploy", false],
    ["shop_web", undefined, 20, "rollback", false],
    ["obs_alloy", undefined, undefined, undefined, false],
    [undefined, "barlito/carapp", 12, "deploy", true],
  ]);
  assert.deepEqual(items.find((i) => i.service === "carapp_php")?.github, {
    deployment_id: 10,
    kind: "deploy",
    tag: "v1.4.3",
    status: "success",
    run_url: "https://github.com/barlito/carapp/actions/runs/10",
  });
  const only = items[0]!;
  assert.deepEqual([only.github.tag, only.github.status, only.image, only.stack], ["v1.4.4", "failure", undefined, "carapp"]);
  assert.deepEqual(items.find((i) => i.service === "shop_web")?.github, { ...items.find((i) => i.service === "shop_web")!.github, tag: "v2.0.1", ref: "main", kind: "rollback" });
  assert.equal(r.structuredContent?.summary, "1 failed deploy; 4 service updates in the window, 2 GitHub deployments with no current Swarm update in the window (Swarm keeps only the last update)");
  assert.match(textOf(r), /barlito\/carapp \(no matching current Swarm update\)/);
});

test("a tag an update used to run (previous_image) does not hide its deployment: it is listed alone", async () => {
  const r = await run(github);
  assert.ok((r.structuredContent?.items as Item[]).some((i) => i.github?.deployment_id === 12 && i.github_only));
});

test("github_only items never evict Swarm updates from the limit", async () => {
  const r = await run(github, { limit: 2 });
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => i.service), [undefined, "carapp_worker", "carapp_php", undefined]);
  assert.equal(r.structuredContent?.truncated, true);
});

test("repositories are queried for services that resolve to one (stack name as a last resort), and the repo cap is reported", async () => {
  const calls: string[] = [];
  const spy: GitHubApi = { ...github, recentDeployments: async (repo) => (calls.push(repo), []) };
  const { call } = await connect([opsRecentDeploys], { cluster: () => stubSource({ listServices: async () => [service("x_web", "v1", "2026-06-01T11:30:00.000Z", "x")], serviceUpdateHistory: async () => ({ service: "x_web", created_at: "", updated_at: "2026-06-01T11:30:00.000Z", image: { name: "x", tag: "v1" } }) }), github: spy });
  await call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.deepEqual(calls, ["x"]);

  const many = Array.from({ length: 25 }, (_, i) => service(`s${i}_web`, "v1", "2026-06-01T11:30:00.000Z", `s${i}`));
  calls.length = 0;
  const wide = await connect([opsRecentDeploys], { cluster: () => stubSource({ listServices: async () => many, serviceUpdateHistory: async (id) => ({ service: id, created_at: "", updated_at: "2026-06-01T11:30:00.000Z", image: { name: "x", tag: "v1" } }) }), github: spy });
  const r = await wide.call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.equal(calls.length, 20);
  assert.match(r.structuredContent?.summary as string, /; 5 repositories not queried \(limit 20\)$/);
});

test("Swarm fields are unchanged and GitHub is additive: without a client the output has no github field", async () => {
  const r = await run(undefined);
  const items = r.structuredContent?.items as Item[];
  assert.equal(items.length, 4);
  assert.ok(items.every((i) => i.github === undefined && i.github_only === undefined));
  assert.deepEqual(items[0], { server: "ovh-prod-1", service: "carapp_worker", stack: "carapp", at: "2026-06-01T11:46:00.000Z", state: "completed", image: "barlito/carapp:v1.4.3" });
  assert.equal(r.structuredContent?.summary, "4 service updates in the window; GitHub not configured");
  assert.doesNotMatch((await run(github)).structuredContent?.summary as string, /not configured/);
});

test("a failing GitHub lookup only costs a note; other repos still fuse", async () => {
  const flaky: GitHubApi = { ...github, recentDeployments: async (repo, since) => (repo === "barlito/shop" ? Promise.reject(new ToolError("backend_auth", "GitHub refused the token")) : github.recentDeployments(repo, since)) };
  const r = await run(flaky);
  const items = r.structuredContent?.items as Item[];
  assert.equal(items.find((i) => i.service === "carapp_php")?.github?.deployment_id, 10);
  assert.equal(items.find((i) => i.service === "shop_web")?.github, undefined);
  assert.match(r.structuredContent?.summary as string, /; GitHub unavailable \(backend_auth\)$/);
});

test("with the real client against a stub GitHub, no output or audit row holds the token", async () => {
  const stub = await startGitHubStub({
    "/repos/barlito/carapp/deployments": { body: [restDeployment(10, "v1.4.3", "2026-06-01T11:40:00Z")] },
    "/repos/barlito/shop/deployments": { status: 401, body: { message: `Bad credentials ${GH_TOKEN}` } },
    "/repos/barlito/observability-stack/deployments": { body: [] },
    "/graphql": gqlReply([gqlNode(10)]),
  });
  try {
    const { call, stores } = await connect([opsRecentDeploys], { cluster, github: new GitHubClient(GH_TOKEN, { baseUrl: stub.url }) });
    const r = await call("ops_recent_deploys", { server: "ovh-prod-1" });
    assert.equal(((r.structuredContent?.items as Item[]).find((i) => i.service === "carapp_php")?.github as Item).run_url, "https://github.com/barlito/carapp/actions/runs/10");
    assert.match(r.structuredContent?.summary as string, /GitHub unavailable \(backend_auth\)/);
    const logged = JSON.stringify([r, stores.audit.query({}).rows]);
    assert.ok(!logged.includes(GH_TOKEN) && !logged.includes("Bad credentials"));
  } finally {
    await stub.close();
  }
});

test("a repository guessed from the stack name is flagged, and its 404 is silent", async () => {
  const guessing: GitHubApi = {
    ...github,
    recentDeployments: async (repo, w, o) => {
      if (repo === "shop") throw new ToolError("not_found", "GitHub repository or deployment not found, or not visible to the token.");
      return github.recentDeployments(repo === "carapp" ? "barlito/carapp" : repo, w, o);
    },
  };
  const unlabelled = [service("shop_web", "v2.0.1", "2026-06-01T11:30:00.000Z"), service("carapp_php", "v1.4.3", "2026-06-01T11:45:00.000Z"), service("api_web", "v1.4.3", "2026-06-01T11:46:00.000Z")];
  const { call } = await connect([opsRecentDeploys], {
    cluster: () => stubSource({ listServices: async () => unlabelled, listTasks: async () => [], serviceUpdateHistory: async (id) => { const s = unlabelled.find((x) => x.id === id)!; return { service: s.name, stack: s.stack, created_at: s.created_at, updated_at: s.updated_at, image: s.image }; } }),
    github: guessing,
  });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.doesNotMatch(r.structuredContent?.summary as string, /unavailable|not_found/);
  const items = r.structuredContent?.items as Item[];
  assert.equal(items.find((i) => i.service === "carapp_php")?.repo_guess, true);
  assert.equal(items.find((i) => i.service === "carapp_php")?.github?.deployment_id, 10);
  assert.ok(items.find((i) => i.service === "shop_web")?.github === undefined);
});

test("a deployment matched through a guessed repository carries repo_guess", async () => {
  const guessed = [service("carapp_php", "v1.4.3", "2026-06-01T11:45:00.000Z")];
  const { call } = await connect([opsRecentDeploys], {
    cluster: () => stubSource({ listServices: async () => guessed, serviceUpdateHistory: async () => ({ service: "carapp_php", stack: "carapp", created_at: "", updated_at: "2026-06-01T11:45:00.000Z", image: guessed[0]!.image }) }),
    github: { ...github, recentDeployments: async (repo) => deployments[repo === "carapp" ? "barlito/carapp" : repo] ?? [] },
  });
  const items = (await call("ops_recent_deploys", { server: "ovh-prod-1" })).structuredContent?.items as Item[];
  assert.deepEqual([items[1]!.github.deployment_id, items[1]!.repo_guess], [10, true]);
  assert.deepEqual([items[0]!.github_only, items[0]!.repo_guess], [true, true]);
});

test("deployments of a stack without an image build (branch ref) are deploys, not rollbacks", async () => {
  const obs = [service("obs_alloy", "v1.4.0", "2026-06-01T11:45:00.000Z", "obs")];
  const { call } = await connect([opsRecentDeploys], {
    cluster: () => stubSource({ listServices: async () => obs, serviceUpdateHistory: async () => ({ service: "obs_alloy", stack: "obs", created_at: "", updated_at: "2026-06-01T11:45:00.000Z", image: obs[0]!.image }) }),
    github: { ...github, recentDeployments: async () => [ghDeployment({ id: 30, ref: "master", rollback: false, created_at: "2026-06-01T11:40:00Z" })] },
  });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1" });
  const g = (r.structuredContent?.items as Item[])[0]!.github;
  assert.deepEqual([g.kind, g.ref, g.tag], ["deploy", "master", "v1.4.0"]);
  assert.match(textOf(r), /\[github #30 deploy v1\.4\.0 /);
});

test("each update carries started_at, the start of the rollout, next to at", async () => {
  const withStart = () =>
    stubSource({
      listServices: async () => [service("x_web", "v2", "2026-06-01T11:30:00.000Z", "x")],
      serviceUpdateHistory: async () => ({ service: "x_web", created_at: "", updated_at: "2026-06-01T11:30:00.000Z", update_status: { state: "completed", started_at: "2026-06-01T11:27:00.000Z", completed_at: "2026-06-01T11:30:00.000Z" }, image: { name: "x", tag: "v2" }, previous_image: { name: "x", tag: "v1" } }),
    });
  const { call } = await connect([opsRecentDeploys], { cluster: withStart });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1" });
  const [item] = r.structuredContent?.items as Item[];
  assert.deepEqual([item!.at, item!.started_at], ["2026-06-01T11:30:00.000Z", "2026-06-01T11:27:00.000Z"]);
  const withoutStatus = await run(undefined);
  assert.equal((withoutStatus.structuredContent?.items as Item[])[0]!.started_at, undefined);
});

const minute = (m: number): string => `2026-06-01T11:${String(m).padStart(2, "0")}:00.000Z`;
const many = (n: number, unchanged: (i: number) => boolean) => {
  const list = Array.from({ length: n }, (_, i) => service(`s${i}_web`, "v2", minute(59 - i), `s${i}`));
  return () =>
    stubSource({
      listServices: async () => list,
      serviceUpdateHistory: async (id) => {
        const i = list.findIndex((x) => x.id === id);
        const s = list[i]!;
        return { service: s.name, stack: s.stack, created_at: s.created_at, updated_at: s.updated_at, image: s.image, previous_image: unchanged(i) ? s.image : { ...s.image, tag: "v1" }, ...(unchanged(i) ? {} : { update_status: { state: "completed" } }) };
      },
    });
};

test("updates with the same image and no update state are hidden and counted, include_unchanged shows them", async () => {
  const source = many(6, (i) => i % 2 === 0);
  const { call } = await connect([opsRecentDeploys], { cluster: source });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1", limit: 20 });
  assert.deepEqual((r.structuredContent?.items as Item[]).map((i) => i.service), ["s1_web", "s3_web", "s5_web"]);
  assert.match(r.structuredContent?.summary as string, /^6 service updates in the window \(3 unchanged hidden: same image or only touched\)/);
  const all = await call("ops_recent_deploys", { server: "ovh-prod-1", limit: 20, include_unchanged: true });
  assert.equal((all.structuredContent?.items as Item[]).length, 6);
  assert.doesNotMatch(all.structuredContent?.summary as string, /hidden/);
});

test("a cancelled lookup aborts the call", async () => {
  const source = () => stubSource({ listServices: async () => services, serviceUpdateHistory: async () => Promise.reject(new ToolError("cancelled", "The request was cancelled.")) });
  const { call } = await connect([opsRecentDeploys], { cluster: source });
  assert.match(textOf(await call("ops_recent_deploys", { server: "ovh-prod-1" })), /^Error \[cancelled\]/);
});

test("every update fits one page up to the limit, same-millisecond ones included, the rest is counted", async () => {
  const same = Array.from({ length: 7 }, (_, i) => service(`s${i}_web`, "v2", minute(50), `s${i}`));
  const source = (list: ServiceSummary[]) => () => stubSource({ listServices: async () => list, serviceUpdateHistory: async (id) => ({ service: id, created_at: "", updated_at: minute(50), update_status: { state: "completed" }, image: { name: "x", tag: "v2" } }) });
  const all = await (await connect([opsRecentDeploys], { cluster: source(same) })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.deepEqual((all.structuredContent?.items as Item[]).map((i) => i.service), same.map((s) => s.name));
  assert.equal(all.structuredContent?.next_cursor, undefined);
  const cut = await (await connect([opsRecentDeploys], { cluster: source(same) })).call("ops_recent_deploys", { server: "ovh-prod-1", limit: 3 });
  assert.equal((cut.structuredContent?.items as Item[]).length, 3);
  assert.match(cut.structuredContent?.summary as string, /4 more updates not shown, raise limit or narrow since\/until/);
  assert.equal(cut.structuredContent?.truncated, true);
});

test("failing lookups are counted and stop the walk, the rest is reported", async () => {
  const list = Array.from({ length: 150 }, (_, i) => service(`s${i}_web`, "v2", minute(10 + (i % 40)), `s${i}`));
  const source = () => stubSource({ listServices: async () => list, serviceUpdateHistory: async () => Promise.reject(new ToolError("server_unreachable", "docker down")) });
  const r = await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.match(r.structuredContent?.summary as string, /10 lookups failed, stopped/);
  assert.match(r.structuredContent?.summary as string, /140 updates not looked up/);
});

test("deployments without a Swarm update are capped at 20 with the omitted count, and none is both linked and listed alone", async () => {
  const many: Record<string, GhDeployment[]> = {
    "barlito/carapp": [
      ...Array.from({ length: 25 }, (_, i) => ghDeployment({ id: 100 + i, ref: `v9.0.${i}`, created_at: `2026-06-01T11:${String(50 - (i % 40)).padStart(2, "0")}:00Z` })),
      ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T11:40:00Z" }),
      ghDeployment({ id: 12, ref: "v1.4.1", created_at: "2026-06-01T11:10:00Z" }),
    ],
  };
  const gh: GitHubApi = { recentDeployments: async (repo) => many[repo] ?? [], deployment: async () => ghDeployment({ id: 1 }) };
  const r = await (await connect([opsRecentDeploys], { cluster, github: gh, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1", limit: 50 });
  const items = r.structuredContent?.items as Item[];
  const only = items.filter((i) => i.github_only);
  assert.equal(only.length, 20);
  assert.match(r.structuredContent?.summary as string, /20 GitHub deployments with no current Swarm update in the window \(Swarm keeps only the last update\), 6 more not listed/);
  assert.doesNotMatch(r.structuredContent?.summary as string, /failed/);
  const linked = new Set(items.filter((i) => !i.github_only && i.github).map((i) => i.github.deployment_id));
  assert.ok(linked.has(10));
  assert.ok(only.every((i) => !linked.has(i.github.deployment_id)));
});

test("a rollout completed inside the window is shown at its completion even if Swarm touched the service later; one completed before it is hidden", async () => {
  const history = (completed: string) => () =>
    stubSource({
      listServices: async () => [service("x_web", "v2", "2026-06-01T11:50:00.000Z", "x")],
      serviceUpdateHistory: async () => ({ service: "x_web", created_at: "", updated_at: "2026-06-01T11:50:00.000Z", update_status: { state: "completed", started_at: "2026-06-01T11:20:00.000Z", completed_at: completed }, image: { name: "x", tag: "v2" }, previous_image: { name: "x", tag: "v1" } }),
    });
  const inside = (await (await connect([opsRecentDeploys], { cluster: history("2026-06-01T11:25:00.000Z") })).call("ops_recent_deploys", { server: "ovh-prod-1", since: "1h" })).structuredContent?.items as Item[];
  assert.deepEqual([inside[0]!.at, inside[0]!.started_at], ["2026-06-01T11:25:00.000Z", "2026-06-01T11:20:00.000Z"]);
  const before = await (await connect([opsRecentDeploys], { cluster: history("2026-06-01T09:25:00.000Z") })).call("ops_recent_deploys", { server: "ovh-prod-1", since: "1h" });
  assert.deepEqual(before.structuredContent?.items, []);
  assert.match(before.structuredContent?.summary as string, /1 unchanged hidden/);
  const shown = (await (await connect([opsRecentDeploys], { cluster: history("2026-06-01T09:25:00.000Z") })).call("ops_recent_deploys", { server: "ovh-prod-1", since: "1h", include_unchanged: true })).structuredContent?.items as Item[];
  assert.equal(shown[0]!.started_at, undefined);
});

test("an unchanged update that matches a GitHub deployment stays visible", async () => {
  const unchanged = () =>
    stubSource({
      listServices: async () => [service("carapp_php", "v1.4.3", "2026-06-01T11:41:00.000Z")],
      serviceUpdateHistory: async () => ({ service: "carapp_php", stack: "carapp", created_at: "", updated_at: "2026-06-01T11:41:00.000Z", image: { name: "barlito/carapp", tag: "v1.4.3" }, previous_image: { name: "barlito/carapp", tag: "v1.4.3" } }),
    });
  const r = await (await connect([opsRecentDeploys], { cluster: unchanged, github, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const items = r.structuredContent?.items as Item[];
  assert.equal(items.find((i) => !i.github_only)!.github?.deployment_id, 10);
  assert.doesNotMatch(r.structuredContent?.summary as string, /hidden/);
});

test("a rollout completed in the window is listed even when Swarm touched the service after the window end", async () => {
  const source = () =>
    stubSource({
      listServices: async () => [service("x_web", "v2", "2026-06-01T11:50:00.000Z", "x")],
      serviceUpdateHistory: async () => ({ service: "x_web", created_at: "", updated_at: "2026-06-01T11:50:00.000Z", update_status: { state: "completed", started_at: "2026-06-01T11:20:00.000Z", completed_at: "2026-06-01T11:25:00.000Z" }, image: { name: "x", tag: "v2" }, previous_image: { name: "x", tag: "v1" } }),
    });
  const { call } = await connect([opsRecentDeploys], { cluster: source });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1", since: "30m", until: "2026-06-01T11:40:00Z" });
  assert.deepEqual((r.structuredContent?.items as Item[]).map((i) => i.at), ["2026-06-01T11:25:00.000Z"]);
  assert.match(r.structuredContent?.summary as string, /^1 service update in the window/);
  const outside = await call("ops_recent_deploys", { server: "ovh-prod-1", since: "10m", until: "2026-06-01T11:40:00Z" });
  assert.deepEqual(outside.structuredContent?.items, []);
  assert.match(outside.structuredContent?.summary as string, /^0 service updates/);
});

test("a service only touched in the window is matched to GitHub at its completion: a branch deployment at the touch stays alone", async () => {
  const source = () =>
    stubSource({
      listServices: async () => [service("carapp_php", "v1.4.3", "2026-06-01T11:50:00.000Z")],
      serviceUpdateHistory: async () => ({ service: "carapp_php", stack: "carapp", created_at: "", updated_at: "2026-06-01T11:50:00.000Z", update_status: { state: "completed", started_at: "2026-06-01T09:20:00.000Z", completed_at: "2026-06-01T09:25:00.000Z" }, image: { name: "barlito/carapp", tag: "v1.4.3" }, previous_image: { name: "barlito/carapp", tag: "v1.4.2" } }),
    });
  const gh: GitHubApi = { recentDeployments: async () => [ghDeployment({ id: 50, ref: "main", created_at: "2026-06-01T11:49:00Z", status: "failure" })], deployment: async () => ghDeployment({ id: 1 }) };
  const r = await (await connect([opsRecentDeploys], { cluster: source, github: gh, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => [i.github_only ?? false, i.github?.deployment_id]), [[true, 50]]);
  assert.match(r.structuredContent?.summary as string, /1 unchanged hidden/);
});

test("up to 150 updates are looked up, and the hint for the rest points to server= or since", async () => {
  const list = Array.from({ length: 160 }, (_, i) => service(`s${i}_web`, "v2", minute(10 + (i % 40)), `s${i}`));
  const source = () => stubSource({ listServices: async () => list, serviceUpdateHistory: async (id) => ({ service: id, created_at: "", updated_at: list.find((s) => s.id === id)!.updated_at, update_status: { state: "completed" }, image: { name: "x", tag: "v2" } }) });
  const r = await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1", limit: 50 });
  assert.match(r.structuredContent?.summary as string, /10 updates not looked up \(max 150\), use server= or since/);
});

test("a full stack deploy links the app's own service only: shared images touched right after link to nothing", async () => {
  const reg = { ...testRegistry(), stack_projects: { ytcg: "barlito/youl-tcg" } };
  const mk = (name: string, image: string, tag: string, updated: string) => ({ ...service(name, tag, updated, "ytcg"), image: { name: image, tag } });
  const list = [mk("ytcg_php", "ghcr.io/barlito/youl-tcg-php", "v1.16.2", "2026-12-03T14:24:57.000Z"), mk("ytcg_db", "postgres", "16", "2026-12-03T14:24:58.000Z"), mk("ytcg_rabbitmq", "rabbitmq", "3.13", "2026-12-03T14:24:59.000Z")];
  const source = () =>
    stubSource({
      listServices: async () => list,
      serviceUpdateHistory: async (id) => {
        const s = list.find((x) => x.id === id)!;
        const app = id === "ytcg_php";
        return { service: s.name, stack: "ytcg", created_at: "", updated_at: s.updated_at, update_status: { state: "completed", started_at: s.updated_at, completed_at: s.updated_at }, image: s.image, previous_image: app ? { ...s.image, tag: "v1.16.1" } : s.image };
      },
    });
  const gh: GitHubApi = {
    recentDeployments: async () => [
      ghDeployment({ id: 4, ref: "v1.16.2", created_at: "2026-12-03T14:24:31Z" }),
      ghDeployment({ id: 3, ref: "v1.16.2", created_at: "2026-12-03T14:09:45Z" }),
      ghDeployment({ id: 2, ref: "master", created_at: "2026-12-03T14:08:16Z", rollback: true }),
    ],
    deployment: async () => ghDeployment({ id: 1 }),
  };
  const { call } = await connect([opsRecentDeploys], { cluster: source, github: gh, registry: reg, now: () => new Date("2026-12-03T15:00:00Z") });
  const items = (await call("ops_recent_deploys", { server: "ovh-prod-1", include_unchanged: true })).structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => [i.service, i.github?.deployment_id, i.github_only ?? false]).sort(), [["ytcg_db", undefined, false], ["ytcg_php", 4, false], ["ytcg_rabbitmq", undefined, false], [undefined, 2, true], [undefined, 3, true]].sort());
});

const day = (hhmmss: string): string => `2026-12-03T${hhmmss}Z`;
const NOW_D = () => new Date("2026-12-03T20:00:00Z");

test("real timelines: superseded and older-tag deployments of the window appear, linked or alone, never silently dropped", async () => {
  const reg = { ...testRegistry(), stack_projects: { "ops-mcp": "barlito/ops-mcp", carapp: "barlito/carapp", youl: "barlito/youl-coin-api" } };
  const mk = (name: string, stack: string, image: string, tag: string, updated: string, previousTag: string) => ({ s: { ...service(name, tag, updated, stack), image: { name: image, tag } }, previousTag });
  const defs = [
    mk("ops-mcp_ops-mcp", "ops-mcp", "barlito/ops-mcp", "v0.1.4", day("15:30:00.000"), "v0.1.3"),
    mk("carapp_php", "carapp", "barlito/carapp", "v0.7.4", day("19:00:00.000"), "v0.7.3"),
    mk("youl_api", "youl", "barlito/youl-coin-api", "v1.0.3", day("14:26:40.000"), "v1.0.3"),
  ];
  const source = () =>
    stubSource({
      listServices: async () => defs.map((d) => d.s),
      serviceUpdateHistory: async (id) => {
        const d = defs.find((x) => x.s.id === id)!;
        return { service: d.s.name, stack: d.s.stack, created_at: "", updated_at: d.s.updated_at, update_status: { state: "completed", started_at: d.s.updated_at, completed_at: d.s.updated_at }, image: d.s.image, previous_image: { ...d.s.image, tag: d.previousTag } };
      },
    });
  const gh: GitHubApi = {
    recentDeployments: async (repo) =>
      repo === "barlito/ops-mcp"
        ? [ghDeployment({ id: 30, ref: "v0.1.4", created_at: day("15:29:50") }), ghDeployment({ id: 31, ref: "v0.1.3", created_at: day("04:41:57") })]
        : repo === "barlito/carapp"
          ? [ghDeployment({ id: 40, ref: "v0.7.4", created_at: day("18:59:50") }), ghDeployment({ id: 41, ref: "v0.7.3", created_at: day("18:19:33") })]
          : [ghDeployment({ id: 50, ref: "v1.0.3", created_at: day("14:26:30") }), ghDeployment({ id: 51, ref: "v1.0.3", created_at: day("14:16:00") }), ghDeployment({ id: 52, ref: "v1.0.3", created_at: day("14:08:00") })],
    deployment: async () => ghDeployment({ id: 1 }),
  };
  const r = await (await connect([opsRecentDeploys], { cluster: source, github: gh, registry: reg, now: NOW_D })).call("ops_recent_deploys", { server: "ovh-prod-1", since: "24h" });
  const items = r.structuredContent?.items as Item[];
  const linked = items.filter((i) => !i.github_only).map((i) => i.github?.deployment_id).sort();
  const alone = items.filter((i) => i.github_only).map((i) => i.github.deployment_id).sort();
  assert.deepEqual(linked, [30, 40, 50]);
  assert.deepEqual(alone, [31, 41, 51, 52]);
  assert.match(r.structuredContent?.summary as string, /4 GitHub deployments with no current Swarm update in the window \(Swarm keeps only the last update\)/);
});

test("a rollout that ends after until is still the deploy of a deployment created inside the window", async () => {
  const s = service("carapp_php", "v1.4.3", "2026-06-01T12:30:00.000Z");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: "carapp_php", stack: "carapp", created_at: "", updated_at: "2026-06-01T12:30:00.000Z", update_status: { state: "completed", started_at: "2026-06-01T11:00:30.000Z", completed_at: "2026-06-01T12:30:00.000Z" }, image: s.image, previous_image: { ...s.image, tag: "v1.4.2" } }) });
  const gh: GitHubApi = { recentDeployments: async () => [ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T10:59:40Z" })], deployment: async () => ghDeployment({ id: 1 }) };
  const r = await (await connect([opsRecentDeploys], { cluster: source, github: gh, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1", since: "3h", until: "2026-06-01T12:00:00Z" });
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => [i.service ?? "alone", i.github?.deployment_id]), [["carapp_php", 10]]);
});

test("a real update of the same version is shown as redeployed, same version", async () => {
  const s = service("carapp_message_worker", "v1.4.3", "2026-06-01T11:45:00.000Z", "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed", started_at: "2026-06-01T11:44:00.000Z", completed_at: s.updated_at }, image: s.image, previous_image: s.image }) });
  const r = await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const [item] = r.structuredContent?.items as Item[];
  assert.equal(item!.same_version, true);
  assert.match(textOf(r), /redeployed, same version/);
});

test("same tag with another image digest is not the same version: it reports the new image", async () => {
  const s = service("carapp_php", "v1.4.3", "2026-06-01T11:45:00.000Z", "carapp");
  const withDigest = (digest: string) => ({ ...s.image, digest });
  const source = (previous: ReturnType<typeof withDigest>, current: ReturnType<typeof withDigest>) => () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed", started_at: "2026-06-01T11:44:00.000Z", completed_at: s.updated_at }, image: current, previous_image: previous }) });
  const r = await (await connect([opsRecentDeploys], { cluster: source(withDigest("sha256:aaaaaaaaaaaa"), withDigest("sha256:bbbbbbbbbbbb")) })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const [item] = r.structuredContent?.items as Item[];
  assert.equal(item!.same_version, undefined);
  assert.equal(item!.image_change, "same tag, new image (digest aaaaaaaaaaaa → bbbbbbbbbbbb)");
  assert.match(textOf(r), /same tag, new image \(digest aaaaaaaaaaaa → bbbbbbbbbbbb\)/);
  assert.doesNotMatch(textOf(r), /same version/);
  const same = await (await connect([opsRecentDeploys], { cluster: source(withDigest("sha256:aaaaaaaaaaaa"), withDigest("sha256:aaaaaaaaaaaa")) })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.equal((same.structuredContent?.items as Item[])[0]!.same_version, true);
});

test("a slow build: a tag deployment created long before the rollout is not claimed absent when an unlinked update runs that tag; a previous_image tag still is", async () => {
  const s = service("carapp_php", "v1.4.3", "2026-06-01T11:50:00.000Z");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: "carapp_php", stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed", started_at: "2026-06-01T11:49:00.000Z", completed_at: s.updated_at }, image: s.image, previous_image: { ...s.image, tag: "v1.4.2" } }) });
  const gh: GitHubApi = {
    recentDeployments: async () => [ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T10:30:00Z" }), ghDeployment({ id: 9, ref: "v1.4.2", created_at: "2026-06-01T10:00:00Z" })],
    deployment: async () => ghDeployment({ id: 1 }),
  };
  const r = await (await connect([opsRecentDeploys], { cluster: source, github: gh, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1" , since: "3h" });
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.filter((i) => i.github_only).map((i) => i.github.deployment_id), [9]);
});

test("failed deployments are always listed, before the other github_only items, beyond the cap and the limit", async () => {
  const mixed: Record<string, GhDeployment[]> = {
    "barlito/carapp": [
      ...Array.from({ length: 25 }, (_, i) => ghDeployment({ id: 100 + i, ref: `v9.0.${i}`, created_at: `2026-06-01T11:${String(50 - i).padStart(2, "0")}:00Z` })),
      ghDeployment({ id: 300, ref: "v8.0.0", created_at: "2026-06-01T11:05:00Z", status: "failure" }),
      ghDeployment({ id: 301, ref: "v8.0.1", created_at: "2026-06-01T11:04:00Z", status: "error" }),
      ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T11:40:00Z" }),
    ],
  };
  const gh: GitHubApi = { recentDeployments: async (repo) => mixed[repo] ?? [], deployment: async () => ghDeployment({ id: 1 }) };
  const r = await (await connect([opsRecentDeploys], { cluster, github: gh, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1", limit: 1 });
  const only = (r.structuredContent?.items as Item[]).filter((i) => i.github_only);
  assert.deepEqual(only.slice(0, 2).map((i) => i.github.deployment_id), [300, 301]);
  assert.equal(only.length, 22);
  assert.match(r.structuredContent?.summary as string, /^2 failed deploys; .*22 GitHub deployments .*, 5 more not listed/);
});

test("a failed deployment survives a low max_bytes: it comes first in items and the summary starts with the count", async () => {
  const r = await (await connect([opsRecentDeploys], { cluster, github, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1", limit: 50, max_bytes: 1024 });
  const items = r.structuredContent?.items as Item[];
  assert.equal(items[0]!.github.deployment_id, 11);
  assert.ok(items.length < 6);
  assert.match(r.structuredContent?.summary as string, /^1 failed deploy; /);
});

test("a failed deployment linked to a Swarm update is listed once, with that update", async () => {
  const gh: GitHubApi = { recentDeployments: async (repo) => (repo === "barlito/carapp" ? [ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T11:40:00Z", status: "failure" })] : []), deployment: async () => ghDeployment({ id: 1 }) };
  const r = await run(gh);
  const items = r.structuredContent?.items as Item[];
  assert.equal(items.filter((i) => i.github?.deployment_id === 10).length, 2);
  assert.ok(items.filter((i) => i.github?.deployment_id === 10).every((i) => !i.github_only));
  assert.match(r.structuredContent?.summary as string, /^1 failed deploy; /);
  assert.equal(items[0]!.github.deployment_id, 10);
});

test("every failed deployment is counted once, linked or alone, and the updates whose deployment failed come first", async () => {
  const gh: GitHubApi = {
    recentDeployments: async (repo) =>
      repo === "barlito/carapp"
        ? [ghDeployment({ id: 10, ref: "v1.4.3", created_at: "2026-06-01T11:40:00Z", status: "error" }), ghDeployment({ id: 11, ref: "v1.4.4", created_at: "2026-06-01T11:50:00Z", status: "failure" })]
        : repo === "barlito/shop"
          ? [ghDeployment({ id: 20, ref: "main", created_at: "2026-06-01T11:25:00Z", creator: "github-actions" })]
          : [],
    deployment: async () => ghDeployment({ id: 1 }),
  };
  const r = await run(gh, { limit: 1 });
  const items = r.structuredContent?.items as Item[];
  assert.match(r.structuredContent?.summary as string, /^2 failed deploys; /);
  assert.deepEqual(items.slice(0, 2).map((i) => [i.github.deployment_id, i.github_only ?? false]), [[11, true], [10, false]]);
});

test("started_at is never after at, and a task start outside [window.from, at + 5 min] is omitted", async () => {
  const startOf = async (created: string) => {
    const r = await (await connect([opsRecentDeploys], { cluster: workerSource([task("barlito/carapp:v1.5.0", created)]) })).call("ops_recent_deploys", { server: "ovh-prod-1" });
    return (r.structuredContent?.items as Item[])[0]!;
  };
  assert.equal((await startOf(minute(58))).started_at, undefined);
  assert.equal((await startOf(minute(42))).started_at, minute(42));
});

test("same tag with a digest on one side only is neither same_version nor silent", async () => {
  const s = service("carapp_php", "v1.4.3", "2026-06-01T11:45:00.000Z", "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed", started_at: "2026-06-01T11:44:00.000Z", completed_at: s.updated_at }, image: { ...s.image, digest: "sha256:bbbbbbbbbbbb" }, previous_image: s.image }) });
  const r = await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const [item] = r.structuredContent?.items as Item[];
  assert.equal(item!.same_version, undefined);
  assert.equal(item!.image_change, "same tag, digest unknown on one side");
});

const task = (image: string, created: string) => ({ id: `t-${created}`, service: "carapp_message_worker", image, state: "running", desired_state: "running", created_at: created, updated_at: created });
const workerSource = (tasks: ReturnType<typeof task>[], calls: unknown[][] = []) => () => {
  const s = service("carapp_message_worker", "v1.5.0", minute(45), "carapp");
  return stubSource({
    listServices: async () => [s],
    // Swarm's PreviousSpec is unreliable for workers: it says the image did not change.
    serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, image: s.image, previous_image: s.image }),
    listTasks: async (...args) => (calls.push(args), tasks),
  });
};

test("a worker's previous_image and start come from its task history, not from PreviousSpec", async () => {
  const calls: unknown[][] = [];
  const tasks = [task("barlito/carapp:v1.5.0", minute(40)), task("barlito/carapp:v1.5.0", minute(30)), task("barlito/carapp:v1.4.9", minute(10))];
  const r = await (await connect([opsRecentDeploys], { cluster: workerSource(tasks, calls) })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const [item] = r.structuredContent?.items as Item[];
  assert.deepEqual([item!.service, item!.image, item!.previous_image, item!.started_at], ["carapp_message_worker", "barlito/carapp:v1.5.0", "barlito/carapp:v1.4.9", minute(30)]);
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0]![0] as object), {});
});

test("a service only touched today whose image changed long ago is a touch, hidden, never matched on an old start", async () => {
  const tasks = [task("barlito/carapp:v1.5.0", "2026-05-22T10:00:00.000Z"), task("barlito/carapp:v1.4.9", "2026-05-01T10:00:00.000Z")];
  const { call } = await connect([opsRecentDeploys], { cluster: workerSource(tasks) });
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.equal((r.structuredContent?.items as Item[]).length, 0);
  assert.match(r.structuredContent?.summary as string, /1 unchanged hidden/);
  const [item] = (await call("ops_recent_deploys", { server: "ovh-prod-1", include_unchanged: true })).structuredContent?.items as Item[];
  assert.deepEqual([item!.previous_image, item!.started_at, item!.note], ["barlito/carapp:v1.5.0", undefined, "touched by the stack deploy, image unchanged"]);
});

test("a rollback never uses the task history", async () => {
  const s = service("carapp_php", "v1.4.3", minute(45), "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "rollback_completed" }, image: s.image, previous_image: { name: s.image.name, tag: "v1.4.1" }, failed_image: { name: s.image.name, tag: "v1.4.4" } }), listTasks: async () => [{ ...task("barlito/carapp:v1.4.3", minute(40)), service: "carapp_php" }, { ...task("barlito/carapp:v1.4.4", minute(30)), service: "carapp_php" }] });
  const [item] = (await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" })).structuredContent?.items as Item[];
  assert.deepEqual([item!.previous_image, item!.started_at], ["barlito/carapp:v1.4.1", undefined]);
});

test("without task history there is no touched note, and the failure is counted", async () => {
  const s = service("carapp_message_worker", "v1.5.0", minute(45), "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, image: s.image, previous_image: s.image }), listTasks: async () => Promise.reject(new ToolError("server_unreachable", "x")) });
  const r = await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1", include_unchanged: true });
  const [item] = r.structuredContent?.items as Item[];
  assert.equal(item!.note, undefined);
  assert.match(r.structuredContent?.summary as string, /task history unavailable for 1 server/);
});

test("a registry-only change is reported as such", async () => {
  const s = service("carapp_php", "v1.4.3", minute(45), "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed" }, image: { name: "ghcr.io/barlito/carapp", tag: "v1.4.3" }, previous_image: { name: "registry.example.com/barlito/carapp", tag: "v1.4.3" } }), listTasks: async () => [] });
  const [item] = (await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" })).structuredContent?.items as Item[];
  assert.equal(item!.image_change, "registry changed");
});

test("a worker whose current image already ran before the window is touched, image unchanged", async () => {
  const tasks = [task("barlito/carapp:v1.5.0", minute(40)), task("barlito/carapp:v1.5.0", minute(30)), task("barlito/carapp:v1.5.0", "2026-05-20T10:00:00.000Z")];
  const { call } = await connect([opsRecentDeploys], { cluster: workerSource(tasks) });
  assert.equal(((await call("ops_recent_deploys", { server: "ovh-prod-1" })).structuredContent?.items as Item[]).length, 0);
  const r = await call("ops_recent_deploys", { server: "ovh-prod-1", include_unchanged: true });
  const [item] = r.structuredContent?.items as Item[];
  assert.equal(item!.note, "touched by the stack deploy, image unchanged");
  assert.match(textOf(r), /touched by the stack deploy, image unchanged/);
});

test("a worker whose current image first appears in the window with no older task is a deploy, previous version unknown", async () => {
  const tasks = [task("barlito/carapp:v1.5.0", minute(40)), task("barlito/carapp:v1.5.0", minute(30))];
  const r = await (await connect([opsRecentDeploys], { cluster: workerSource(tasks) })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const [item] = r.structuredContent?.items as Item[];
  assert.deepEqual([item!.service, item!.previous_image, item!.started_at, item!.note], ["carapp_message_worker", undefined, minute(30), "redeployed; previous version not in task history"]);
  assert.match(textOf(r), /previous version not in task history/);
});

test("a worker whose only known task starts within 5 minutes of the update is a deploy, previous version unknown", async () => {
  const tasks = [task("barlito/carapp:v1.5.0", "2026-05-31T09:42:00.000Z")];
  const s = service("carapp_message_worker", "v1.5.0", "2026-05-31T09:45:00.000Z", "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, image: s.image, previous_image: s.image }), listTasks: async () => tasks });
  const [item] = (await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1", since: "48h" })).structuredContent?.items as Item[];
  assert.deepEqual([item!.previous_image, item!.started_at, item!.note], [undefined, "2026-05-31T09:42:00.000Z", "redeployed; previous version not in task history"]);
});

test("a failing task lookup falls back to the Swarm data", async () => {
  const s = service("carapp_php", "v1.4.3", minute(45), "carapp");
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed" }, image: s.image, previous_image: { name: s.image.name, tag: "v1.4.1" } }), listTasks: async () => Promise.reject(new ToolError("server_unreachable", "x")) });
  const [item] = (await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" })).structuredContent?.items as Item[];
  assert.equal(item!.previous_image, "barlito/carapp:v1.4.1");
});

test("items are compact: registry dropped, short digests, minimal github link", async () => {
  const s = { ...service("carapp_php", "v1.4.3", minute(45), "carapp"), image: { name: "registry.example.com:5000/barlito/carapp", tag: "v1.4.3", digest: "sha256:bbbbbbbbbbbb" } };
  const source = () => stubSource({ listServices: async () => [s], serviceUpdateHistory: async () => ({ service: s.name, stack: "carapp", created_at: "", updated_at: s.updated_at, update_status: { state: "completed" }, image: s.image, previous_image: { ...s.image, digest: "sha256:aaaaaaaaaaaa" } }), listTasks: async () => [] });
  const r = await (await connect([opsRecentDeploys], { cluster: source, github, registry: mapped })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  const item = (r.structuredContent?.items as Item[]).find((i) => i.service === "carapp_php")!;
  assert.equal(item.image, "barlito/carapp:v1.4.3");
  assert.equal(item.image_change, "same tag, new image (digest aaaaaaaaaaaa → bbbbbbbbbbbb)");
  assert.deepEqual(Object.keys(item.github).sort(), ["deployment_id", "kind", "run_url", "status", "tag"]);
});

test("the default limit is 30, and the cut says how many are not shown and how to see them", async () => {
  const source = many(40, () => false);
  const r = await (await connect([opsRecentDeploys], { cluster: source })).call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.equal((r.structuredContent?.items as Item[]).length, 30);
  assert.match(r.structuredContent?.summary as string, /10 more updates not shown, raise limit or narrow since\/until/);
  const bytes = await (await connect([opsRecentDeploys], { cluster: many(40, () => false) })).call("ops_recent_deploys", { server: "ovh-prod-1", limit: 50, max_bytes: 1024 });
  assert.match(bytes.structuredContent?.summary as string, /max_bytes \(up to 49152\)/);
});
