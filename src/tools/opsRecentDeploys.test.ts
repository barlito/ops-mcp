import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServiceSummary } from "../cluster/types";
import { GitHubClient, type GhDeployment, type GitHubApi } from "../github/GitHubClient";
import { apiDeployment, apiStatus, ghDeployment, GH_TOKEN, startGitHubStub } from "../test-support/github";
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

test("attaches the GitHub deployment with the same tag; Swarm updates come first, then deployments with no matching Swarm update", async () => {
  const r = await run(github);
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => [i.service, i.repo, i.github?.deployment_id, i.github?.kind, i.github_only ?? false]), [
    ["carapp_worker", undefined, 10, "deploy", false],
    ["carapp_php", undefined, 10, "deploy", false],
    ["shop_web", undefined, 20, "rollback", false],
    ["obs_alloy", undefined, undefined, undefined, false],
    [undefined, "barlito/carapp", 11, "deploy", true],
  ]);
  assert.deepEqual(items.find((i) => i.service === "carapp_php")?.github, {
    deployment_id: 10,
    kind: "deploy",
    tag: "v1.4.3",
    sha: "9fceb02",
    status: "success",
    run_url: "https://github.com/barlito/carapp/actions/runs/10",
    creator: "github-actions[bot]",
    created_at: "2026-06-01T11:40:00Z",
  });
  const only = items[4]!;
  assert.deepEqual([only.github.tag, only.github.status, only.image, only.stack], ["v1.4.4", "failure", undefined, "carapp"]);
  assert.deepEqual(items.find((i) => i.service === "shop_web")?.github, { ...items[2]!.github, tag: "v2.0.1", ref: "main", creator: "github-actions", sha: "9fceb02", kind: "rollback" });
  assert.equal(r.structuredContent?.summary, "4 service updates in the window, 1 GitHub deployment without a matching Swarm update (1 failed)");
  assert.match(textOf(r), /barlito\/carapp \(no matching current Swarm update\)/);
});

test("the previous image tag counts as reached Swarm: no github_only entry for it", async () => {
  const r = await run(github);
  assert.ok(!(r.structuredContent?.items as Item[]).some((i) => i.github?.deployment_id === 12));
});

test("github_only items never evict Swarm updates from the limit", async () => {
  const r = await run(github, { limit: 2 });
  const items = r.structuredContent?.items as Item[];
  assert.deepEqual(items.map((i) => i.service), ["carapp_worker", "carapp_php", undefined]);
  assert.equal(r.structuredContent?.truncated, true);
});

test("repositories are queried for services that resolve to one (stack name as a last resort), and the budget and repo cap are reported", async () => {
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

test("the request budget of one call is shared by every repository and reported", async () => {
  let taken = 0;
  const greedy: GitHubApi = {
    ...github,
    recentDeployments: async (_repo, _w, opts) => {
      while (opts?.budget?.take()) taken++;
      throw new ToolError("backend_unavailable", "GitHub request budget of this call reached.");
    },
  };
  const r = await run(greedy);
  assert.equal(taken, 30);
  assert.match(r.structuredContent?.summary as string, /GitHub request budget \(30\) reached, results partial$/);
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
    "/repos/barlito/carapp/deployments": { body: [apiDeployment(10, "v1.4.3", "2026-06-01T11:40:00Z")] },
    "/repos/barlito/carapp/deployments/10/statuses": { body: [apiStatus("success", 902, "2026-06-01T11:41:00Z")] },
    "/repos/barlito/shop/deployments": { status: 401, body: { message: `Bad credentials ${GH_TOKEN}` } },
    "/repos/barlito/observability-stack/deployments": { body: [] },
  });
  try {
    const { call, stores } = await connect([opsRecentDeploys], { cluster, github: new GitHubClient(GH_TOKEN, { baseUrl: stub.url }) });
    const r = await call("ops_recent_deploys", { server: "ovh-prod-1" });
    assert.equal(((r.structuredContent?.items as Item[]).find((i) => i.service === "carapp_php")?.github as Item).run_url, "https://github.com/barlito/carapp/actions/runs/902");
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
    cluster: () => stubSource({ listServices: async () => unlabelled, serviceUpdateHistory: async (id) => { const s = unlabelled.find((x) => x.id === id)!; return { service: s.name, stack: s.stack, created_at: s.created_at, updated_at: s.updated_at, image: s.image }; } }),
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
  assert.deepEqual([items[0]!.github.deployment_id, items[0]!.repo_guess], [10, true]);
  assert.deepEqual([items[1]!.github_only, items[1]!.repo_guess], [true, true]);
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
  assert.match(r.structuredContent?.summary as string, /^6 service updates in the window \(3 unchanged hidden: same image or not deployed\)/);
  const all = await call("ops_recent_deploys", { server: "ovh-prod-1", limit: 20, include_unchanged: true });
  assert.equal((all.structuredContent?.items as Item[]).length, 6);
  assert.doesNotMatch(all.structuredContent?.summary as string, /hidden/);
});

test("lookups continue past hidden updates until the limit is filled, and next_cursor walks the rest without gaps or repeats", async () => {
  const source = many(12, (i) => i < 5 || i === 8);
  const { call } = await connect([opsRecentDeploys], { cluster: source });
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const r = await call("ops_recent_deploys", { server: "ovh-prod-1", limit: 2, ...(cursor ? { cursor } : {}) });
    assert.ok(!r.isError, textOf(r));
    seen.push(...(r.structuredContent?.items as Item[]).map((i) => i.service));
    cursor = r.structuredContent?.next_cursor as string | undefined;
    assert.equal(r.structuredContent?.truncated, cursor !== undefined);
  } while (cursor && ++pages < 10);
  assert.deepEqual(seen, ["s5_web", "s6_web", "s7_web", "s9_web", "s10_web", "s11_web"]);
  assert.ok(!(await call("ops_recent_deploys", { server: "ovh-prod-1", cursor: "garbage!" })).structuredContent);
});

const walk = async (cluster: () => ReturnType<typeof stubSource>, args: Record<string, unknown>, gh?: GitHubApi) => {
  const { call } = await connect([opsRecentDeploys], { cluster, github: gh, registry: mapped });
  const pages: Array<{ items: Item[]; summary: string; truncated: boolean }> = [];
  let cursor: string | undefined;
  do {
    const r = await call("ops_recent_deploys", { server: "ovh-prod-1", ...args, ...(cursor ? { cursor } : {}) });
    assert.ok(!r.isError, textOf(r));
    const env = r.structuredContent as { items: Item[]; summary: string; truncated: boolean; next_cursor?: string };
    pages.push(env);
    cursor = env.next_cursor;
  } while (cursor && pages.length < 40);
  assert.ok(pages.length < 40, "paging must terminate");
  return pages;
};

test("updates sharing the same millisecond are paged without loss or repeat", async () => {
  const list = Array.from({ length: 7 }, (_, i) => service(`s${i}_web`, "v2", minute(50), `s${i}`));
  const source = () => stubSource({ listServices: async () => list, serviceUpdateHistory: async (id) => ({ service: id, created_at: "", updated_at: minute(50), update_status: { state: "completed" }, image: { name: "x", tag: "v2" } }) });
  const pages = await walk(source, { limit: 2 });
  assert.deepEqual(pages.flatMap((p) => p.items.map((i) => i.service)), list.map((s) => s.name));
});

test("failing lookups still advance the cursor and the walk ends, reporting the failure", async () => {
  const list = Array.from({ length: 150 }, (_, i) => service(`s${i}_web`, "v2", minute(10 + (i % 40)), `s${i}`));
  const source = () => stubSource({ listServices: async () => list, serviceUpdateHistory: async () => Promise.reject(new ToolError("server_unreachable", "docker down")) });
  const pages = await walk(source, { limit: 5 });
  assert.equal(pages.length, 30);
  assert.match(pages[0]!.summary, /5 lookups failed, stopped/);
  assert.equal(pages[0]!.truncated, true);
});

test("a cancelled lookup aborts the call", async () => {
  const source = () => stubSource({ listServices: async () => services, serviceUpdateHistory: async () => Promise.reject(new ToolError("cancelled", "The request was cancelled.")) });
  const { call } = await connect([opsRecentDeploys], { cluster: source });
  assert.match(textOf(await call("ops_recent_deploys", { server: "ovh-prod-1" })), /^Error \[cancelled\]/);
});

test("deployments without a Swarm update are listed on the first page only, capped, and never repeated", async () => {
  const many: Record<string, GhDeployment[]> = { "barlito/carapp": Array.from({ length: 5 }, (_, i) => ghDeployment({ id: 100 + i, ref: `v9.0.${i}`, created_at: `2026-06-01T11:${String(50 - i).padStart(2, "0")}:00Z`, status: "failure" })) };
  const gh: GitHubApi = { recentDeployments: async (repo) => many[repo] ?? [], deployment: async () => ghDeployment({ id: 1 }) };
  const source = () => stubSource({ listServices: async () => services, serviceUpdateHistory: async (id) => {
    const s = services.find((x) => x.id === id)!;
    return { service: s.name, stack: s.stack, created_at: s.created_at, updated_at: s.updated_at, update_status: { state: "completed" }, image: s.image };
  } });
  const pages = await walk(source, { limit: 2 }, gh);
  const only = pages.flatMap((p) => p.items.filter((i) => i.github_only));
  assert.equal(only.length, 2);
  assert.deepEqual(pages.slice(1).flatMap((p) => p.items.filter((i) => i.github_only)), []);
  assert.match(pages[0]!.summary, /2 GitHub deployments without a matching Swarm update \(2 failed\), 3 more not listed/);
  const ids = pages.flatMap((p) => p.items.flatMap((i) => (i.github ? [`${i.service}:${i.github.deployment_id}`] : [])));
  assert.equal(new Set(ids).size, ids.length);
});

test("a service Swarm touched long after its update completed is not a deploy: hidden, counted, no started_at", async () => {
  const touched = () =>
    stubSource({
      listServices: async () => [service("x_web", "v2", "2026-06-01T11:50:00.000Z", "x")],
      serviceUpdateHistory: async () => ({ service: "x_web", created_at: "", updated_at: "2026-06-01T11:50:00.000Z", update_status: { state: "completed", started_at: "2026-06-01T10:00:00.000Z", completed_at: "2026-06-01T10:01:00.000Z" }, image: { name: "x", tag: "v2" }, previous_image: { name: "x", tag: "v1" } }),
    });
  const { call } = await connect([opsRecentDeploys], { cluster: touched });
  const hidden = await call("ops_recent_deploys", { server: "ovh-prod-1" });
  assert.deepEqual(hidden.structuredContent?.items, []);
  assert.match(hidden.structuredContent?.summary as string, /1 unchanged hidden/);
  const shown = (await call("ops_recent_deploys", { server: "ovh-prod-1", include_unchanged: true })).structuredContent?.items as Item[];
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.started_at, undefined);
});
