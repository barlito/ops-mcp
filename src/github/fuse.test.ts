import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRegistry } from "../registry";
import { testRegistry } from "../test-support/fixtures";
import { ghDeployment } from "../test-support/github";
import { linkOf, matchDeployment, ownsImage, repoName, resolveRepo, resolveRepoRef, type SwarmFacts } from "./fuse";

const at = (iso: string) => Date.parse(iso);

test("the repo is the registry stack_projects entry, else the stack name as a guess", () => {
  const registry = testRegistry();
  assert.equal(resolveRepo({ stack: "obs" }, registry), "observability-stack");
  assert.deepEqual(resolveRepoRef({ stack: "obs" }, registry), { repo: "observability-stack", guess: false });
  assert.deepEqual(resolveRepoRef({ stack: "shop" }, registry), { repo: "shop", guess: true });
  assert.equal(resolveRepo({ stack: "bad stack/../x" }, registry), undefined);
  assert.equal(resolveRepo({ stack: ".." }, registry), undefined);
  assert.equal(resolveRepo({}, registry), undefined);
  assert.equal(resolveRepo({}, parseRegistry("tenants: [{slug: a}]\nservers: [{slug: s, env: e, kind: swarm, tenant: a, source: {type: local, url: 'tcp://x:1'}}]\nstack_projects: {constructor: boom}")), undefined);
  assert.equal(repoName("barlito/carapp"), "carapp");
  assert.equal(repoName("carapp"), "carapp");
});

const own = { name: "ghcr.io/barlito/carapp" };
const facts = (iso: string, images: SwarmFacts["images"], over: Partial<SwarmFacts> = {}): SwarmFacts => ({ at: at(iso), images, changed: true, hasState: true, ...over });
const REPO = "barlito/carapp";

test("matches the deployment whose tag equals the tag of an own image, nearest in time, ignoring a leading v", () => {
  const old = ghDeployment({ id: 1, ref: "v1.4.3", created_at: "2026-05-01T10:00:00Z" });
  const recent = ghDeployment({ id: 2, ref: "v1.4.3", created_at: "2026-06-01T11:40:00Z" });
  const other = ghDeployment({ id: 3, ref: "v1.4.4", created_at: "2026-06-01T11:41:00Z" });
  const f = facts("2026-06-01T11:45:00Z", [{ ...own, tag: "1.4.3" }]);
  assert.equal(matchDeployment(f, [old, other, recent], REPO)?.id, 2);
  assert.equal(matchDeployment(facts("2026-06-01T11:45:00Z", [{ ...own, tag: "1.9.9" }]), [old, other, recent], REPO), undefined);
});

test("a shared image never matches a tag, a rollback or a branch deploy of the app", () => {
  const tag = ghDeployment({ id: 1, ref: "v3.12", created_at: "2026-06-01T11:40:00Z" });
  const rollback = ghDeployment({ id: 2, ref: "main", created_at: "2026-06-01T11:40:00Z" });
  for (const image of [{ name: "postgres", tag: "v3.12" }, { name: "rabbitmq", tag: "v3.12" }, { name: "docker.io/library/adminer", tag: "v3.12" }, { name: "ghcr.io/other/carapp", tag: "v3.12" }]) {
    assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [image]), [tag, rollback], REPO), undefined, image.name);
  }
});

test("after an automatic rollback the failed image tag still matches its deployment", () => {
  const failed = ghDeployment({ id: 5, ref: "v1.5.0", status: "success" });
  assert.equal(matchDeployment(facts("2026-06-01T11:50:00Z", [{ ...own, tag: "v1.4.2" }, { ...own, tag: "v1.5.0" }]), [failed], REPO)?.id, 5);
});

test("a swarm-rollback deployment matches an own image starting within 5 minutes after it, and takes the Swarm tag", () => {
  const rollback = ghDeployment({ id: 9, ref: "main", created_at: "2026-06-01T11:40:00Z", creator: "github-actions" });
  const f = facts("2026-06-01T11:43:00Z", [{ ...own, tag: "v1.4.2" }]);
  const d = matchDeployment(f, [rollback], REPO)!;
  assert.deepEqual(linkOf(d, "v1.4.2"), { deployment_id: 9, kind: "rollback", tag: "v1.4.2", ref: "main", sha: "9fceb02", status: "success", run_url: "https://github.com/barlito/carapp/actions/runs/9", creator: "github-actions", created_at: "2026-06-01T11:40:00Z" });
  assert.equal(matchDeployment(facts("2026-06-01T11:46:00Z", [{ ...own, tag: "v1.4.2" }]), [rollback], REPO), undefined);
  assert.equal(matchDeployment(facts("2026-06-01T11:39:00Z", [{ ...own, tag: "v1.4.2" }]), [rollback], REPO), undefined);
  assert.equal(linkOf(d).tag, undefined);
});

test("a deployment from a branch in a repo without tags is a plain deploy that exposes its ref, and needs a real update", () => {
  const d = ghDeployment({ id: 4, ref: "master", rollback: false, created_at: "2026-06-01T11:40:00Z" });
  assert.deepEqual(linkOf(d, "v1.4.0"), { deployment_id: 4, kind: "deploy", tag: "v1.4.0", ref: "master", sha: "9fceb02", status: "success", run_url: "https://github.com/barlito/carapp/actions/runs/4", creator: "github-actions[bot]", created_at: "2026-06-01T11:40:00Z" });
  assert.equal(linkOf(d).tag, undefined);
  const obs = { name: "grafana/alloy", tag: "v1" };
  assert.equal(matchDeployment(facts("2026-06-01T11:40:20Z", [obs]), [d], "barlito/obs")?.id, 4);
  assert.equal(matchDeployment(facts("2026-06-01T11:39:20Z", [obs]), [d], "barlito/obs")?.id, undefined);
  assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [obs], { changed: false, hasState: false }), [d], "barlito/obs"), undefined);
});

test("v1.0.0, v1.1.0, then a rollback to v1.0.0: the update links to the rollback deployment, not the old tagged one", () => {
  const v100 = ghDeployment({ id: 1, ref: "v1.0.0", created_at: "2026-06-01T11:20:00Z" });
  const v110 = ghDeployment({ id: 2, ref: "v1.1.0", created_at: "2026-06-01T11:30:00Z" });
  const rollback = ghDeployment({ id: 3, ref: "main", created_at: "2026-06-01T11:40:00Z", creator: "github-actions" });
  const d = matchDeployment(facts("2026-06-01T11:41:00Z", [{ ...own, tag: "v1.0.0" }]), [v100, v110, rollback], REPO)!;
  assert.deepEqual([d.id, linkOf(d, "v1.0.0").kind, linkOf(d, "v1.0.0").tag], [3, "rollback", "v1.0.0"]);
  const closerTag = ghDeployment({ id: 4, ref: "v1.0.0", created_at: "2026-06-01T11:40:50Z" });
  assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [{ ...own, tag: "v1.0.0" }]), [v100, rollback, closerTag], REPO)?.id, 4);
});

test("a tagged deployment is only matched when created shortly before the update", () => {
  const old = ghDeployment({ id: 1, ref: "v1.0.0", created_at: "2026-06-01T09:00:00Z" });
  assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [{ ...own, tag: "v1.0.0" }]), [old], REPO), undefined);
});

test("real data of a full deploy: the php service links to the last tag deployment, the db touched right after to nothing", () => {
  const youl = "barlito/youl-tcg";
  const list = [
    ghDeployment({ id: 4, ref: "v1.16.2", created_at: "2026-12-03T14:24:31Z" }),
    ghDeployment({ id: 3, ref: "v1.16.2", created_at: "2026-12-03T14:09:45Z" }),
    ghDeployment({ id: 2, ref: "master", created_at: "2026-12-03T14:08:16Z", rollback: true }),
    ghDeployment({ id: 1, ref: "v1.16.2", created_at: "2026-12-03T14:06:13Z" }),
  ];
  const php = facts("2026-12-03T14:24:57Z", [{ name: "ghcr.io/barlito/youl-tcg-php", tag: "v1.16.2" }]);
  assert.equal(matchDeployment(php, list, youl)?.id, 4);
  assert.equal(matchDeployment(facts("2026-12-03T14:24:58Z", [{ name: "postgres", tag: "16" }], { changed: false, hasState: false }), list, youl), undefined);
  assert.equal(matchDeployment(facts("2026-12-03T14:24:58Z", [{ name: "rabbitmq", tag: "3.13" }]), list, youl), undefined);
  assert.equal(matchDeployment(facts("2026-12-03T14:08:36Z", [{ name: "ghcr.io/barlito/youl-tcg-php", tag: "v1.16.1" }]), list, youl)?.id, 2);
});

test("ownsImage strips the registry and compares the owner", () => {
  assert.equal(ownsImage("ghcr.io/barlito/carapp", "carapp"), true);
  assert.equal(ownsImage("barlito/carapp", "acme/web"), false);
  assert.equal(ownsImage("localhost:5000/acme/web", "acme/web"), true);
  assert.equal(ownsImage("postgres", "carapp"), false);
});

test("real production images: any image of the owner is the app's own, shared images never are", () => {
  for (const [image, repo] of [
    ["barlito/doghelp", "barlito/dog-help-scheduler"],
    ["barlito/doghelp-worker", "barlito/dog-help-scheduler"],
    ["barlito/youl-coin-worker", "barlito/youl-coin-api"],
    ["ghcr.io/barlito/youls-analytics", "barlito/youls-analytics"],
    ["barlito/carapp-worker", "carapp"],
  ] as const) assert.equal(ownsImage(image, repo), true, image);
  for (const image of ["postgres", "rabbitmq", "docker.io/library/adminer", "ghcr.io/other/carapp", "traefik"]) assert.equal(ownsImage(image, "barlito/carapp"), false, image);
});

test("each service of a stack links to the stack's tag deployment, the shared ones to nothing", () => {
  const deploy = ghDeployment({ id: 1, ref: "v2.0.0", created_at: "2026-06-01T11:40:00Z" });
  for (const [image, repo] of [["barlito/doghelp", "barlito/dog-help-scheduler"], ["barlito/doghelp-worker", "barlito/dog-help-scheduler"], ["barlito/youl-coin-worker", "barlito/youl-coin-api"], ["ghcr.io/barlito/youls-analytics", "barlito/youls-analytics"], ["barlito/carapp-worker", "barlito/carapp"]] as const) {
    assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [{ name: image, tag: "v2.0.0" }]), [deploy], repo)?.id, 1, image);
  }
  for (const image of ["postgres", "rabbitmq"]) assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [{ name: image, tag: "v2.0.0" }]), [deploy], "barlito/carapp"), undefined, image);
});

test("a rollback needs a real update and gets the same 30 s tolerance as a branch deploy; refs without v are tags; an unknown ref never matches", () => {
  const rollback = ghDeployment({ id: 3, ref: "main", created_at: "2026-06-01T11:40:00Z", rollback: true });
  const img = [{ ...own, tag: "v1.0.0" }];
  assert.equal(matchDeployment(facts("2026-06-01T11:39:40Z", img), [rollback], REPO)?.id, 3);
  assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", img, { changed: false, hasState: false }), [rollback], REPO), undefined);
  const plain = ghDeployment({ id: 4, ref: "1.3.0", created_at: "2026-06-01T11:40:00Z" });
  assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", [{ ...own, tag: "1.3.0" }]), [plain], REPO)?.id, 4);
  assert.equal(matchDeployment(facts("2026-06-01T11:41:00Z", img), [ghDeployment({ id: 5, ref: "", rollback: false })], REPO), undefined);
});
