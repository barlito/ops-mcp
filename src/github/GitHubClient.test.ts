import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../tools/contract";
import { writeTemp } from "../test-support/fixtures";
import { gqlNode, gqlPartialForbidden, gqlReply, GH_TOKEN, restDeployment, startGitHubStub } from "../test-support/github";
import { GitHubClient, githubFromEnv } from "./GitHubClient";

const T0 = "2026-06-01T11:40:00Z";
const since = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-02T00:00:00Z") };
const REST = "/repos/barlito/carapp/deployments";
const routes = (rest: unknown[], statuses: unknown[]) => ({ [REST]: { body: rest }, "/graphql": gqlReply(statuses) });
const asError = async (p: Promise<unknown>): Promise<ToolError> => p.then(() => assert.fail("expected an error"), (e: unknown) => e as ToolError);

test("the list comes from REST with its refs, the latest statuses from one GraphQL query without ref, joined by id", async () => {
  const stub = await startGitHubStub(routes([restDeployment(2, "v1.4.3", T0), restDeployment(1, "v1.4.2", "2026-05-20T10:00:00Z")], [gqlNode(2, { state: "IN_PROGRESS" }), gqlNode(1)]));
  try {
    const list = await new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("carapp", since);
    assert.deepEqual(list, [{ id: 2, ref: "v1.4.3", rollback: false, sha: "9fceb02d0ae598e95dc970b74767f19372d61af8", created_at: T0, creator: "github-actions[bot]", status: "in_progress", run_url: "https://github.com/barlito/carapp/actions/runs/2" }]);
    assert.equal(stub.seen.length, 2);
    const rest = stub.seen.find((r) => r.path.startsWith("/repos"))!;
    assert.equal(rest.path, `${REST}?environment=production&per_page=30`);
    assert.equal(rest.headers.authorization, `Bearer ${GH_TOKEN}`);
    const gql = stub.seen.find((r) => r.path === "/graphql")!;
    const sent = JSON.parse(gql.body) as { query: string; variables: unknown };
    assert.deepEqual(sent.variables, { o: "barlito", r: "carapp" });
    assert.match(sent.query, /^query\(\$o:String!,\$r:String!\)\{repository\(owner:\$o,name:\$r\)\{deployments\(last:30,environments:\["production"\]\)/);
    assert.ok(!/ref\b|mutation/i.test(sent.query), sent.query);
  } finally {
    await stub.close();
  }
});

test("the real private-repo shape (HTTP 200, partial FORBIDDEN errors, ref null on every node) never fails the repository", async () => {
  const stub = await startGitHubStub({
    [REST]: { body: [restDeployment(7, "v1.4.3", T0), restDeployment(6, "master", "2026-06-01T11:00:00Z")] },
    "/graphql": gqlPartialForbidden([gqlNode(7, { state: "SUCCESS" }), gqlNode(6, { state: "FAILURE" })]),
  });
  try {
    const list = await new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("carapp", since);
    assert.deepEqual(list.map((d) => [d.id, d.ref, d.status, d.rollback]), [[7, "v1.4.3", "success", false], [6, "master", "failure", true]]);
  } finally {
    await stub.close();
  }
});

test("tags are semver-like refs with or without v; a null ref is neither a tag nor a rollback; statuses that cannot be read give unknown", async () => {
  const stub = await startGitHubStub({
    [REST]: { body: [restDeployment(4, "1.3.0", T0), restDeployment(3, null, "2026-06-01T11:10:00Z"), restDeployment(2, "main", "2026-06-01T11:00:00Z")] },
    "/graphql": { status: 500 },
  });
  try {
    const list = await new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("carapp", since);
    assert.deepEqual(list.map((d) => [d.id, d.ref, d.rollback, d.status]), [[4, "1.3.0", false, "unknown"], [3, "", false, "unknown"], [2, "main", true, "unknown"]]);
  } finally {
    await stub.close();
  }
});

test("a run url is redacted and kept under 300 characters", async () => {
  const long = `https://github.com/barlito/carapp/actions/runs/1?token=abcdef123456&x=${"y".repeat(400)}`;
  const stub = await startGitHubStub({ [REST]: { body: [restDeployment(1, "v1.0.0", T0)] }, "/graphql": gqlReply([{ databaseId: 1, latestStatus: { state: "SUCCESS", logUrl: long } }]) });
  try {
    const [d] = await new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("carapp", since);
    assert.ok(d!.run_url!.length <= 300 && !d!.run_url!.includes("abcdef123456"));
  } finally {
    await stub.close();
  }
});

test("a deployment is looked up in the same list, and an old one is said to be older than the last 30", async () => {
  const stub = await startGitHubStub({ "/repos/acme/web/deployments": { body: [restDeployment(7, "master", T0), restDeployment(6, "v1.4.2", "2026-04-01T10:00:00Z")] }, "/graphql": gqlReply([gqlNode(7, { state: "FAILURE" })]) });
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url });
    const d = await client.deployment("acme/web", 7);
    assert.deepEqual([d.id, d.ref, d.status, d.rollback], [7, "master", "failure", true]);
    assert.equal(JSON.parse(stub.seen.find((r) => r.path === "/graphql")!.body).variables.o, "acme");
    const before = stub.seen.length;
    const err = await asError(client.deployment("acme/web", 99));
    assert.equal(err.code, "not_found");
    assert.match(err.message, /not among the last 30 production deployments/);
    assert.equal(stub.seen.length, before);
  } finally {
    await stub.close();
  }
});

test("a repo that only deploys from a branch never has rollbacks, and the decision uses the whole list, not the window", async () => {
  const branchOnly = await startGitHubStub({ "/repos/barlito/obs/deployments": { body: [restDeployment(3, "master", T0), restDeployment(2, "master", "2026-05-30T10:00:00Z")] }, "/graphql": gqlReply([]) });
  const mixed = await startGitHubStub({ [REST]: { body: [restDeployment(7, "main", T0), restDeployment(6, "v1.4.2", "2026-04-01T10:00:00Z")] }, "/graphql": gqlReply([]) });
  try {
    assert.deepEqual((await new GitHubClient(GH_TOKEN, { baseUrl: branchOnly.url }).recentDeployments("obs", since)).map((d) => [d.id, d.rollback]), [[3, false]]);
    assert.deepEqual((await new GitHubClient(GH_TOKEN, { baseUrl: mixed.url }).recentDeployments("carapp", since)).map((d) => [d.id, d.ref, d.rollback]), [[7, "main", true]]);
  } finally {
    await branchOnly.close();
    await mixed.close();
  }
});

test("answers are cached, both requests of a repository", async () => {
  const stub = await startGitHubStub(routes([restDeployment(2, "v1.4.3", T0)], [gqlNode(2)]));
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url, cacheMs: 40 });
    await client.recentDeployments("carapp", since);
    await client.recentDeployments("carapp", since);
    assert.equal(stub.seen.length, 2);
    await new Promise((r) => setTimeout(r, 60));
    await client.recentDeployments("carapp", since);
    assert.equal(stub.seen.length, 4);
  } finally {
    await stub.close();
  }
});

test("HTTP failures become distinct coded errors that never echo the upstream body", async () => {
  const leak = `Bad credentials ${GH_TOKEN}`;
  const answers: Array<[number, unknown, Record<string, string>?]> = [
    [401, { message: leak }],
    [403, { message: leak }, { "x-ratelimit-remaining": "4990" }],
    [403, { message: "limit" }, { "x-ratelimit-remaining": "0" }],
    [500, { message: leak }],
    [200, { message: "not a list" }],
  ];
  let n = 0;
  const stub = await startGitHubStub({ [REST]: () => { const [status, body, headers] = answers[n++]!; return { status, body, headers }; }, "/graphql": gqlReply([]) });
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url, cacheMs: 0 });
    const errors: ToolError[] = [];
    for (let i = 0; i < answers.length; i++) errors.push(await asError(client.recentDeployments("carapp", since)));
    assert.deepEqual(errors.map((e) => e.code), ["backend_auth", "backend_auth", "backend_unavailable", "backend_unavailable", "backend_unavailable"]);
    assert.match(errors[2]!.message, /rate limit/);
    for (const e of errors) assert.ok(!e.message.includes("Bad credentials") && !e.message.includes(GH_TOKEN));
  } finally {
    await stub.close();
  }
});

test("a missing repository is remembered: the second lookup costs no request", async () => {
  const stub = await startGitHubStub({ "/graphql": gqlReply([]) });
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url });
    for (let i = 0; i < 3; i++) assert.equal((await asError(client.recentDeployments("ghost", since))).code, "not_found");
    assert.equal(stub.seen.filter((r) => r.path.startsWith("/repos")).length, 1);
  } finally {
    await stub.close();
  }
});

test("a rate limit, a 5xx or a timeout serves the stale cache entry when there is one", async () => {
  for (const failure of [{ status: 403, headers: { "retry-after": "30" } }, { status: 502 }, { delayMs: 300 }]) {
    let broken = false;
    const stub = await startGitHubStub({ [REST]: () => (broken ? failure : { body: [restDeployment(2, "v1.4.3", T0)] }), "/graphql": gqlReply([gqlNode(2)]) });
    try {
      const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url, cacheMs: 20, timeoutMs: 100 });
      await client.recentDeployments("carapp", since);
      broken = true;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal((await client.recentDeployments("carapp", since))[0]?.id, 2, JSON.stringify(failure));
    } finally {
      await stub.close();
    }
  }
});

test("an oversized answer is reported for what it is, without advice meant for other backends", async () => {
  const stub = await startGitHubStub({ [REST]: { body: [restDeployment(1, "v1.0.0", T0)], headers: {} }, "/graphql": gqlReply([]) });
  const big = new GitHubClient(GH_TOKEN, { baseUrl: stub.url });
  try {
    const err = await asError(
      (async () => {
        const original = globalThis.fetch;
        globalThis.fetch = async () => new Response("x".repeat(5 * 1024 * 1024), { status: 200 });
        try {
          return await big.recentDeployments("carapp", since);
        } finally {
          globalThis.fetch = original;
        }
      })(),
    );
    assert.equal(err.message, "GitHub answer too large.");
  } finally {
    await stub.close();
  }
});

test("a slow GitHub times out and a caller signal cancels", async () => {
  const stub = await startGitHubStub({ "/repos/barlito/slow/deployments": { body: [], delayMs: 500 }, "/graphql": { ...gqlReply([]), delayMs: 500 } });
  try {
    await assert.rejects(new GitHubClient(GH_TOKEN, { baseUrl: stub.url, timeoutMs: 50 }).recentDeployments("slow", since), (e) => e instanceof ToolError && e.code === "backend_timeout");
    const ac = new AbortController();
    const p = new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("slow", since, { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(p, (e) => e instanceof ToolError && e.code === "cancelled");
  } finally {
    await stub.close();
  }
});

test("repository names are validated before any request", async () => {
  const stub = await startGitHubStub({});
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url });
    for (const bad of ["../x", "a/b/c", "a b", "x?y=1", "", "a/..", "x".repeat(101), "a#b", "a%2fb", 'a"}){x'])
      await assert.rejects(client.recentDeployments(bad, since), (e) => e instanceof ToolError && e.code === "invalid_param", bad);
    assert.equal(stub.seen.length, 0);
  } finally {
    await stub.close();
  }
});

test("githubFromEnv: off without a file, a client with a token file, a warning when unreadable or empty, quiet for the unset placeholder", () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    assert.equal(githubFromEnv({}), undefined);
    assert.ok(githubFromEnv({ GH_DEPLOYMENTS_TOKEN_FILE: writeTemp("gh", `${GH_TOKEN}\n`) }) instanceof GitHubClient);
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(githubFromEnv({ GH_DEPLOYMENTS_TOKEN_FILE: writeTemp("gh", "unset") }), undefined);
    assert.equal(warn.mock.callCount(), 0);
    assert.equal(githubFromEnv({ GH_DEPLOYMENTS_TOKEN_FILE: "/nonexistent/token" }), undefined);
    assert.equal(githubFromEnv({ GH_DEPLOYMENTS_TOKEN_FILE: writeTemp("gh", "  \n") }), undefined);
    assert.equal(warn.mock.callCount(), 2);
    assert.ok(!JSON.stringify(warn.mock.calls.map((c) => c.arguments)).includes(GH_TOKEN));
  } finally {
    warn.mock.restore();
  }
});
