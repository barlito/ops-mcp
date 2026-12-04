import { readFileSync } from "node:fs";
import { z } from "zod";
import { backendJson } from "../metrics/http";
import { SlotLimiter } from "../platform/slotLimiter";
import { redactAll } from "../platform/redact/secrets";
import { errorMessage } from "../platform/util";
import { ToolError } from "../tools/contract";

const DEFAULT_OWNER = "barlito";
const API_URL = "https://api.github.com";
const LIST_SIZE = 30;
const MAX_CACHE_ENTRIES = 200;
const QUEUE_WAIT_MS = 5000;
const QUEUE_POLL_MS = 25;
const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;
const MISSING_MS = 10 * 60_000;
const MAX_RUN_URL = 300;

// The only GraphQL query ever sent: read-only, parameterised by validated owner and name. It leaves `ref` out: reading a
// ref needs Contents access, which the token does not have (the REST list gives the ref with Deployments access).
const STATUS_QUERY = `query($o:String!,$r:String!){repository(owner:$o,name:$r){deployments(last:${LIST_SIZE},environments:["production"]){nodes{databaseId createdAt commitOid creator{login} latestStatus{state logUrl}}}}}`;

// swarm-deploy runs with --ref vX.Y.Z; other tag styles (1.3.0) look the same.
export const isTagRef = (ref: string): boolean => /^v?\d+\.\d+/.test(ref);

export const isRepoName = (name: string): boolean => REPO_PART.test(name) && name !== "." && name !== "..";
const RUN_URL = /^https:\/\/github\.com\//;

export interface GhDeployment {
  id: number;
  ref: string;
  sha: string;
  created_at: string;
  creator?: string;
  // A non-tag ref of a repo that also deploys tags: a swarm-rollback run. Branch-only repos always deploy from the branch.
  rollback: boolean;
  // Latest status state, lower case: success, failure, error, inactive, in_progress, queued, pending; unknown when statuses could not be read.
  status: string;
  run_url?: string;
}

export interface GhCallOptions {
  signal?: AbortSignal;
}

export interface GitHubApi {
  // Owner of the repositories given by bare name.
  readonly owner?: string;
  // `repo` is a name or owner/name. Newest first, created inside the window, among the last 30 production deployments.
  recentDeployments(repo: string, window: { from: Date; to: Date }, opts?: GhCallOptions): Promise<GhDeployment[]>;
  deployment(repo: string, id: number, opts?: GhCallOptions): Promise<GhDeployment>;
}

const RestSchema = z.array(
  z.object({ id: z.number(), ref: z.string().nullish(), sha: z.string().nullish(), created_at: z.string(), creator: z.object({ login: z.string() }).nullish() }),
);
type Rest = z.infer<typeof RestSchema>;

const NodeSchema = z.object({
  databaseId: z.number(),
  creator: z.object({ login: z.string() }).nullish(),
  latestStatus: z.object({ state: z.string(), logUrl: z.string().nullish() }).nullish(),
});
const ReplySchema = z.object({
  data: z.object({ repository: z.object({ deployments: z.object({ nodes: z.array(NodeSchema.nullable()) }) }).nullable() }).nullish(),
  errors: z.array(z.object({ type: z.string().nullish(), message: z.string().nullish() })).nullish(),
});
type Statuses = Map<number, z.infer<typeof NodeSchema>>;

interface CacheEntry {
  at: number;
  value: unknown;
}

const STALE_OK = new Set(["backend_unavailable", "backend_timeout"]);

export class GitHubClient implements GitHubApi {
  private readonly limiter: SlotLimiter;
  private readonly cache = new Map<string, CacheEntry>();
  // Repositories that answered not found, remembered so a guessed repository costs one request per period.
  private readonly missing = new Map<string, number>();
  readonly owner: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly cacheMs: number;

  constructor(
    private readonly token: string,
    config: { owner?: string; baseUrl?: string; timeoutMs?: number; slots?: number; cacheMs?: number } = {},
  ) {
    this.owner = config.owner ?? DEFAULT_OWNER;
    this.baseUrl = (config.baseUrl ?? API_URL).replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.cacheMs = config.cacheMs ?? 60_000;
    this.limiter = new SlotLimiter(config.slots ?? 4);
  }

  async recentDeployments(repo: string, window: { from: Date; to: Date }, opts?: GhCallOptions): Promise<GhDeployment[]> {
    return (await this.list(repo, opts)).filter((d) => Date.parse(d.created_at) >= window.from.getTime() && Date.parse(d.created_at) <= window.to.getTime());
  }

  async deployment(repo: string, id: number, opts?: GhCallOptions): Promise<GhDeployment> {
    const found = (await this.list(repo, opts)).find((d) => d.id === id);
    if (!found) throw new ToolError("not_found", `GitHub deployment ${id} is not among the last ${LIST_SIZE} production deployments of the repository (older, or not a production deployment): pass ts instead.`);
    return found;
  }

  // Two requests per repository: the list (REST, with the refs) and the latest statuses (GraphQL, joined by id).
  private async list(repo: string, opts?: GhCallOptions): Promise<GhDeployment[]> {
    const [owner, name] = this.repoParts(repo);
    const key = `${owner}/${name}`;
    const [rest, statuses] = await Promise.all([
      this.cached(`rest:${key}`, key, opts?.signal, () => this.fetchRest(owner, name, opts?.signal)),
      this.cached(`gql:${key}`, key, opts?.signal, () => this.fetchStatuses(owner, name, opts?.signal)).catch((err: unknown) => {
        // The deployments are still worth showing without their statuses; a missing repository or a cancel is not.
        if (err instanceof ToolError && (err.code === "cancelled" || err.code === "not_found")) throw err;
        return undefined;
      }),
    ]);
    return this.join(rest, statuses);
  }

  private join(rest: Rest, statuses: Statuses | undefined): GhDeployment[] {
    // Decided on the whole fetched list: a repo that deploys tags deploys rollbacks from a branch.
    const tagged = rest.some((d) => isTagRef(d.ref ?? ""));
    return rest
      .map((d): GhDeployment => {
        const ref = d.ref ?? "";
        const node = statuses?.get(d.id);
        const url = node?.latestStatus?.logUrl;
        const creator = d.creator?.login ?? node?.creator?.login;
        return {
          id: d.id,
          ref: redactAll(ref),
          // An unknown ref (null) is neither a tag nor a rollback.
          rollback: tagged && ref !== "" && !isTagRef(ref),
          sha: d.sha ?? "",
          created_at: d.created_at,
          ...(creator ? { creator: redactAll(creator) } : {}),
          status: statuses === undefined ? "unknown" : redactAll((node?.latestStatus?.state ?? "pending").toLowerCase()),
          ...(typeof url === "string" && RUN_URL.test(url) ? { run_url: redactAll(url).slice(0, MAX_RUN_URL) } : {}),
        };
      })
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }

  private async fetchRest(owner: string, name: string, signal?: AbortSignal): Promise<Rest> {
    const { status, body, headers } = await this.send(`${this.baseUrl}/repos/${owner}/${name}/deployments?environment=production&per_page=${LIST_SIZE}`, { method: "GET", signal });
    if (status !== 200 || body === undefined) throw failure(status, headers);
    const parsed = RestSchema.safeParse(body);
    if (!parsed.success) throw unexpected();
    return parsed.data;
  }

  private async fetchStatuses(owner: string, name: string, signal?: AbortSignal): Promise<Statuses> {
    const { status, body, headers } = await this.send(`${this.baseUrl}/graphql`, { method: "POST", body: JSON.stringify({ query: STATUS_QUERY, variables: { o: owner, r: name } }), signal });
    if (status !== 200 || body === undefined) throw failure(status, headers);
    const reply = ReplySchema.safeParse(body);
    if (!reply.success) throw unexpected();
    const nodes = reply.data.data?.repository?.deployments.nodes;
    // Partial errors (a field the token cannot read) never fail the repository: the data that came is used.
    if (!nodes) {
      const type = reply.data.errors?.[0]?.type;
      if (type === "NOT_FOUND" || !reply.data.errors?.length) throw notFound();
      if (type === "RATE_LIMITED") throw new ToolError("backend_unavailable", "GitHub rate limit exceeded, retry later.");
      if (type === "FORBIDDEN") throw new ToolError("backend_auth", "GitHub refused the token (needs Deployments and Metadata read access on the repository).");
      throw new ToolError("backend_unavailable", `GitHub answered with a GraphQL error (${/^[A-Z_]{1,40}$/.test(type ?? "") ? type : "UNKNOWN"}).`);
    }
    return new Map(nodes.flatMap((n) => (n ? [[n.databaseId, n] as const] : [])));
  }

  private async send(url: string, req: { method: string; body?: string; signal?: AbortSignal }): ReturnType<typeof backendJson> {
    try {
      return await backendJson("GitHub", url, {
        method: req.method,
        headers: { authorization: `Bearer ${this.token}`, accept: req.method === "POST" ? "application/json" : "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "ops-mcp", ...(req.body ? { "content-type": "application/json" } : {}) },
        body: req.body,
        timeoutMs: this.timeoutMs,
        signal: req.signal,
      });
    } catch (err) {
      // The generic cap message talks about queries of other backends.
      if (err instanceof ToolError && err.code === "query_rejected") throw new ToolError("backend_unavailable", "GitHub answer too large.");
      throw err;
    }
  }

  // Fresh entries are served as is; on a rate limit, a 5xx, a timeout or an unreachable GitHub a stale one beats none.
  private async cached<T>(key: string, repoKey: string, signal: AbortSignal | undefined, fetcher: () => Promise<T>): Promise<T> {
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < this.cacheMs) return cached.value as T;
    if ((this.missing.get(repoKey) ?? 0) > Date.now()) throw notFound();
    const release = await this.acquire(signal);
    try {
      const value = await fetcher();
      this.cache.delete(key);
      this.cache.set(key, { at: Date.now(), value });
      if (this.cache.size > MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
      return value;
    } catch (err) {
      if (err instanceof ToolError && err.code === "not_found") this.missing.set(repoKey, Date.now() + MISSING_MS);
      if (cached && err instanceof ToolError && STALE_OK.has(err.code)) return cached.value as T;
      throw err;
    } finally {
      release();
    }
  }

  private repoParts(repo: string): [string, string] {
    const parts = repo.split("/");
    const [owner, name] = parts.length === 2 ? parts : [this.owner, repo];
    if (parts.length > 2 || ![owner!, name!].every(isRepoName)) {
      throw new ToolError("invalid_param", "Repository must be a name or owner/name (letters, digits, _ . -).");
    }
    return [owner!, name!];
  }

  // Waits a few seconds for a free slot instead of failing at once.
  private async acquire(signal?: AbortSignal): Promise<() => void> {
    const deadline = Date.now() + QUEUE_WAIT_MS;
    for (;;) {
      if (signal?.aborted) throw new ToolError("cancelled", "Request cancelled.");
      const release = this.limiter.acquire([]);
      if (release) return release;
      if (Date.now() >= deadline) throw new ToolError("backend_unavailable", "Too many concurrent GitHub requests, retry shortly.");
      await new Promise((r) => setTimeout(r, QUEUE_POLL_MS));
    }
  }
}

const unexpected = (): ToolError => new ToolError("backend_unavailable", "GitHub returned an unexpected answer.");
const notFound = (): ToolError => new ToolError("not_found", "GitHub repository not found, or not visible to the token.");

// Upstream bodies are never echoed: they can carry token details.
function failure(status: number, headers: Headers): ToolError {
  const remaining = headers.get("x-ratelimit-remaining");
  if (status === 429 || (status === 403 && (headers.has("retry-after") || remaining === null || remaining === "0"))) return new ToolError("backend_unavailable", "GitHub rate limit exceeded, retry later.");
  if (status === 401 || status === 403) return new ToolError("backend_auth", "GitHub refused the token (needs Deployments and Metadata read access on the repository).");
  if (status === 404) return notFound();
  return new ToolError("backend_unavailable", `GitHub answered HTTP ${status}.`);
}

// No token file configured: feature off. A configured but unreadable or empty file warns once; the literal `unset` is the compose placeholder.
export function githubFromEnv(env: NodeJS.ProcessEnv): GitHubApi | undefined {
  const file = env.GH_DEPLOYMENTS_TOKEN_FILE?.trim();
  if (!file) return undefined;
  try {
    const token = readFileSync(file, "utf8").trim();
    if (token === "unset") return undefined;
    if (!token) throw new Error("empty token file");
    return new GitHubClient(token, { owner: env.GITHUB_OWNER?.trim() || undefined });
  } catch (err) {
    console.warn(`GitHub deployments disabled: cannot read GH_DEPLOYMENTS_TOKEN_FILE (${redactAll(errorMessage(err))})`);
    return undefined;
  }
}
