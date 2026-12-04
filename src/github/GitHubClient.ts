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

// The only query ever sent: read-only, parameterised by validated owner and name.
const DEPLOYMENTS_QUERY = `query($o:String!,$r:String!){repository(owner:$o,name:$r){deployments(last:${LIST_SIZE},environments:["production"]){nodes{databaseId createdAt commitOid ref{name prefix} creator{login} latestStatus{state logUrl}}}}}`;

// swarm-deploy runs with --ref vX.Y.Z.
export const isTagRef = (ref: string): boolean => /^v\d/.test(ref);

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
  // Latest status state, lower case: success, failure, error, inactive, in_progress, queued, pending.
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

const NodeSchema = z.object({
  databaseId: z.number(),
  createdAt: z.string(),
  commitOid: z.string().nullish(),
  ref: z.object({ name: z.string(), prefix: z.string().nullish() }).nullish(),
  creator: z.object({ login: z.string() }).nullish(),
  latestStatus: z.object({ state: z.string(), logUrl: z.string().nullish() }).nullish(),
});
const ReplySchema = z.object({
  data: z.object({ repository: z.object({ deployments: z.object({ nodes: z.array(NodeSchema.nullable()) }) }).nullable() }).nullish(),
  errors: z.array(z.object({ type: z.string().nullish(), message: z.string().nullish() })).nullish(),
});

interface CacheEntry {
  at: number;
  list: GhDeployment[];
}

export class GitHubClient implements GitHubApi {
  private readonly limiter: SlotLimiter;
  private readonly cache = new Map<string, CacheEntry>();
  // Repositories that answered NOT_FOUND, remembered so a guessed repository costs one request per period.
  private readonly missing = new Map<string, number>();
  readonly owner: string;
  private readonly graphqlUrl: string;
  private readonly timeoutMs: number;
  private readonly cacheMs: number;

  constructor(
    private readonly token: string,
    config: { owner?: string; baseUrl?: string; timeoutMs?: number; slots?: number; cacheMs?: number } = {},
  ) {
    this.owner = config.owner ?? DEFAULT_OWNER;
    this.graphqlUrl = `${(config.baseUrl ?? API_URL).replace(/\/+$/, "")}/graphql`;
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

  // One query per repository gives the deployments and their latest status.
  private async list(repo: string, opts?: GhCallOptions): Promise<GhDeployment[]> {
    const [owner, name] = this.repoParts(repo);
    const key = `${owner}/${name}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < this.cacheMs) return cached.list;
    if ((this.missing.get(key) ?? 0) > Date.now()) throw notFound();
    const release = await this.acquire(opts?.signal);
    try {
      const { status, body, headers } = await backendJson("GitHub", this.graphqlUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", "content-type": "application/json", "user-agent": "ops-mcp" },
        body: JSON.stringify({ query: DEPLOYMENTS_QUERY, variables: { o: owner, r: name } }),
        timeoutMs: this.timeoutMs,
        signal: opts?.signal,
      });
      try {
        if (status !== 200 || body === undefined) throw failure(status, headers);
        const list = this.parse(body, key);
        this.remember(key, { at: Date.now(), list });
        return list;
      } catch (err) {
        // Rate limit and 5xx: a stale answer beats none.
        if (cached && err instanceof ToolError && err.code === "backend_unavailable") return cached.list;
        throw err;
      }
    } finally {
      release();
    }
  }

  private parse(body: unknown, key: string): GhDeployment[] {
    const reply = ReplySchema.safeParse(body);
    if (!reply.success) throw unexpected();
    const error = reply.data.errors?.[0];
    if (error) {
      const type = /^[A-Z_]{1,40}$/.test(error.type ?? "") ? error.type! : "UNKNOWN";
      if (type === "NOT_FOUND") {
        this.missing.set(key, Date.now() + MISSING_MS);
        throw notFound();
      }
      if (type === "RATE_LIMITED") throw new ToolError("backend_unavailable", "GitHub rate limit exceeded, retry later.");
      if (type === "FORBIDDEN") throw new ToolError("backend_auth", "GitHub refused the token (needs Deployments and Metadata read access on the repository).");
      throw new ToolError("backend_unavailable", `GitHub answered with a GraphQL error (${type}).`);
    }
    const nodes = reply.data.data?.repository?.deployments.nodes;
    if (!nodes) throw notFound();
    const present = nodes.flatMap((n) => (n ? [n] : []));
    // Decided on the whole fetched list: a repo that deploys tags deploys rollbacks from a branch.
    const tagged = present.some((n) => n.ref?.prefix === "refs/tags/" || isTagRef(n.ref?.name ?? ""));
    return present
      .map((n): GhDeployment => {
        const ref = n.ref?.name ?? "";
        const url = n.latestStatus?.logUrl;
        return {
          id: n.databaseId,
          ref: redactAll(ref),
          rollback: tagged && !(n.ref?.prefix === "refs/tags/" || isTagRef(ref)),
          sha: n.commitOid ?? "",
          created_at: n.createdAt,
          ...(n.creator ? { creator: redactAll(n.creator.login) } : {}),
          status: redactAll((n.latestStatus?.state ?? "pending").toLowerCase()),
          ...(typeof url === "string" && RUN_URL.test(url) ? { run_url: url } : {}),
        };
      })
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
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

  private remember(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
    if (this.cache.size > MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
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
