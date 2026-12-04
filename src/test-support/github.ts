import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { GhDeployment } from "../github/GitHubClient";

export const GH_TOKEN = "github_pat_11AAAAAAA0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab";

// An item of the REST deployments list (trimmed to what is read).
export const restDeployment = (id: number, ref: string | null, createdAt: string, sha = "9fceb02d0ae598e95dc970b74767f19372d61af8") => ({
  id,
  sha,
  ref,
  environment: "production",
  creator: { login: "github-actions[bot]" },
  created_at: createdAt,
});

// A node of the GraphQL statuses query (no ref: the token cannot read it).
export const gqlNode = (id: number, over: { state?: string | null; creator?: string | null } = {}) => ({
  databaseId: id,
  creator: over.creator === null ? null : { login: over.creator ?? "github-actions[bot]" },
  latestStatus: over.state === null ? null : { state: over.state ?? "SUCCESS", logUrl: `https://github.com/barlito/carapp/actions/runs/${id}` },
});

export const gqlReply = (nodes: unknown[]) => ({ body: { data: { repository: { deployments: { nodes } } } } });

// What GitHub really answers for a private repository with a Deployments-only token: partial FORBIDDEN errors, ref null.
export const gqlPartialForbidden = (nodes: unknown[]) => ({
  body: {
    data: { repository: { deployments: { nodes: nodes.map((n) => ({ ...(n as object), ref: null })) } } },
    errors: Array.from({ length: 6 }, (_, i) => ({ type: "FORBIDDEN", path: ["repository", "deployments", "nodes", i, "ref"], message: "Resource not accessible by personal access token" })),
  },
});

export interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
}

export interface Seen {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

// Routes are matched on the path without the query string.
export async function startGitHubStub(routes: Record<string, Reply | ((seen: Seen) => Reply)>) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry: Seen = { path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      const route = routes[entry.path.split("?")[0]!];
      const reply: Reply = typeof route === "function" ? route(entry) : (route ?? { status: 404, body: { message: "Not Found" } });
      setTimeout(() => {
        res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
        res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
      }, reply.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

export const ghDeployment = (over: Partial<GhDeployment> & { id: number }): GhDeployment => ({
  ref: "v1.4.3",
  rollback: over.ref !== undefined && !/^v\d/.test(over.ref),
  sha: "9fceb02d0ae598e95dc970b74767f19372d61af8",
  created_at: "2026-06-01T11:40:00Z",
  creator: "github-actions[bot]",
  status: "success",
  run_url: `https://github.com/barlito/carapp/actions/runs/${over.id}`,
  ...over,
});
