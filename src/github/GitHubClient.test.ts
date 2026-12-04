import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../tools/contract";
import { writeTemp } from "../test-support/fixtures";
import { gqlNode, gqlReply, GH_TOKEN, startGitHubStub } from "../test-support/github";
import { GitHubClient, githubFromEnv } from "./GitHubClient";

const T0 = "2026-06-01T11:40:00Z";
const since = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-02T00:00:00Z") };
const graphql = (nodes: unknown[]) => ({ "/graphql": gqlReply(nodes) });
const asError = async (p: Promise<unknown>): Promise<ToolError> => p.then(() => assert.fail("expected an error"), (e: unknown) => e as ToolError);

test("one GraphQL query per repository gives the deployments of the window with their latest status", async () => {
  const stub = await startGitHubStub(graphql([gqlNode(2, "v1.4.3", T0, { state: "IN_PROGRESS" }), gqlNode(1, "v1.4.2", "2026-05-20T10:00:00Z")]));
  try {
    const list = await new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("carapp", since);
    assert.deepEqual(list, [{ id: 2, ref: "v1.4.3", rollback: false, sha: "9fceb02d0ae598e95dc970b74767f19372d61af8", created_at: T0, creator: "github-actions[bot]", status: "in_progress", run_url: "https://github.com/barlito/carapp/actions/runs/2" }]);
    assert.equal(stub.seen.length, 1);
    const [req] = stub.seen;
    assert.equal(req!.path, "/graphql");
    assert.equal(req!.headers.authorization, `Bearer ${GH_TOKEN}`);
    const sent = JSON.parse(req!.body) as { query: string; variables: unknown };
    assert.deepEqual(sent.variables, { o: "barlito", r: "carapp" });
    assert.match(sent.query, /^query\(\$o:String!,\$r:String!\)\{repository\(owner:\$o,name:\$r\)\{deployments\(last:30,environments:\["production"\]\)/);
    assert.ok(!/mutation/i.test(sent.query));
  } finally {
    await stub.close();
  }
});

test("a null ref, a null creator and a null status are tolerated", async () => {
  const stub = await startGitHubStub(graphql([gqlNode(5, null, T0, { state: null, creator: null }), null]));
  try {
    const [d] = await new GitHubClient(GH_TOKEN, { baseUrl: stub.url }).recentDeployments("carapp", since);
    assert.deepEqual([d!.id, d!.ref, d!.status, d!.creator, d!.run_url, d!.rollback], [5, "", "pending", undefined, undefined, false]);
  } finally {
    await stub.close();
  }
});

test("a deployment is looked up in the same list, and an old one is said to be older than the last 30", async () => {
  const stub = await startGitHubStub(graphql([gqlNode(7, "master", T0, { state: "FAILURE" }), gqlNode(6, "v1.4.2", "2026-04-01T10:00:00Z")]));
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url });
    const d = await client.deployment("acme/web", 7);
    assert.deepEqual([d.id, d.ref, d.status, d.rollback], [7, "master", "failure", true]);
    assert.equal(stub.seen.length, 1);
    assert.equal(JSON.parse(stub.seen[0]!.body).variables.o, "acme");
    const err = await asError(client.deployment("acme/web", 99));
    assert.equal(err.code, "not_found");
    assert.match(err.message, /not among the last 30 production deployments/);
    assert.equal(stub.seen.length, 1);
  } finally {
    await stub.close();
  }
});

test("a repo that only deploys from a branch never has rollbacks, and the decision uses the whole list, not the window", async () => {
  const branchOnly = await startGitHubStub(graphql([gqlNode(3, "master", T0), gqlNode(2, "master", "2026-05-30T10:00:00Z")]));
  const mixed = await startGitHubStub(graphql([gqlNode(7, "main", T0), gqlNode(6, "v1.4.2", "2026-04-01T10:00:00Z")]));
  try {
    assert.deepEqual((await new GitHubClient(GH_TOKEN, { baseUrl: branchOnly.url }).recentDeployments("observability-stack", since)).map((d) => [d.id, d.rollback]), [[3, false]]);
    assert.deepEqual((await new GitHubClient(GH_TOKEN, { baseUrl: mixed.url }).recentDeployments("carapp", since)).map((d) => [d.id, d.ref, d.rollback]), [[7, "main", true]]);
  } finally {
    await branchOnly.close();
    await mixed.close();
  }
});

test("answers are cached", async () => {
  const stub = await startGitHubStub(graphql([gqlNode(2, "v1.4.3", T0)]));
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url, cacheMs: 40 });
    await client.recentDeployments("carapp", since);
    await client.recentDeployments("carapp", since);
    assert.equal(stub.seen.length, 1);
    await new Promise((r) => setTimeout(r, 60));
    await client.recentDeployments("carapp", since);
    assert.equal(stub.seen.length, 2);
  } finally {
    await stub.close();
  }
});

test("HTTP failures and GraphQL errors become distinct coded errors that never echo the upstream body", async () => {
  const leak = `Bad credentials ${GH_TOKEN}`;
  const answers: Array<[number, unknown, Record<string, string>?]> = [
    [401, { message: leak }],
    [403, { message: leak }, { "x-ratelimit-remaining": "4990" }],
    [403, { message: "limit" }, { "x-ratelimit-remaining": "0" }],
    [500, { message: leak }],
    [200, { errors: [{ type: "RATE_LIMITED", message: leak }] }],
    [200, { errors: [{ type: "FORBIDDEN", message: leak }] }],
    [200, { errors: [{ type: "SOMETHING_ELSE", message: leak }] }],
    [200, { errors: [{ type: "bad type with spaces", message: leak }] }],
    [200, { data: { repository: { deployments: { nodes: "nope" } } } }],
  ];
  let n = 0;
  const stub = await startGitHubStub({ "/graphql": () => { const [status, body, headers] = answers[n++]!; return { status, body, headers }; } });
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url, cacheMs: 0 });
    const errors: ToolError[] = [];
    for (let i = 0; i < answers.length; i++) errors.push(await asError(client.recentDeployments("carapp", since)));
    assert.deepEqual(errors.map((e) => e.code), ["backend_auth", "backend_auth", "backend_unavailable", "backend_unavailable", "backend_unavailable", "backend_auth", "backend_unavailable", "backend_unavailable", "backend_unavailable"]);
    assert.match(errors[2]!.message, /rate limit/);
    assert.match(errors[4]!.message, /rate limit/);
    assert.match(errors[6]!.message, /GraphQL error \(SOMETHING_ELSE\)/);
    assert.match(errors[7]!.message, /GraphQL error \(UNKNOWN\)/);
    for (const e of errors) assert.ok(!e.message.includes("Bad credentials") && !e.message.includes(GH_TOKEN));
  } finally {
    await stub.close();
  }
});

test("NOT_FOUND is a missing repository, remembered so the second lookup costs no request", async () => {
  const stub = await startGitHubStub({ "/graphql": { body: { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] } } });
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url });
    for (let i = 0; i < 3; i++) assert.equal((await asError(client.recentDeployments("ghost", since))).code, "not_found");
    assert.equal(stub.seen.length, 1);
  } finally {
    await stub.close();
  }
});

test("a rate limit or a 5xx serves the stale cache entry when there is one", async () => {
  let limited = false;
  const stub = await startGitHubStub({ "/graphql": () => (limited ? { status: 403, headers: { "retry-after": "30" } } : gqlReply([gqlNode(2, "v1.4.3", T0)])) });
  try {
    const client = new GitHubClient(GH_TOKEN, { baseUrl: stub.url, cacheMs: 20 });
    await client.recentDeployments("carapp", since);
    limited = true;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await client.recentDeployments("carapp", since))[0]?.id, 2);
  } finally {
    await stub.close();
  }
});

test("a slow GitHub times out and a caller signal cancels", async () => {
  const stub = await startGitHubStub({ "/graphql": { ...gqlReply([]), delayMs: 500 } });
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
