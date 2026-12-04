import type { ServiceDetail } from "../cluster/types";
import { traefikScope } from "../metrics/serviceQueries";
import { ToolError, type ToolContext } from "./contract";
import type { ServerEntry } from "../registry";

export interface TraefikNames {
  matcher: string;
  stack?: string;
  // Names the series are matched on, for notes.
  names: string[];
  // Other Swarm services declaring one of the same Traefik names.
  sharedWith: string[];
  // The Swarm service could not be read: names are guessed.
  guessed: boolean;
  // The other services could not be listed: sharing is unknown.
  sharingUnknown: boolean;
}

const MAX_SHARED = 3;

// The Traefik names come from the Swarm labels; any failure to read them (cluster source down) falls back to guessing.
export async function resolveTraefikNames(ctx: ToolContext, server: ServerEntry, service: string, known?: ServiceDetail): Promise<TraefikNames> {
  const source = ctx.cluster(server);
  const tolerant = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ToolError && err.code === "cancelled") throw err;
      return undefined;
    }
  };
  const detail = known ?? (await tolerant(() => source.getService(service, { signal: ctx.signal })));
  const declared = detail?.traefik_services ?? [];
  const scope = traefikScope(server.slug, service, declared);
  let sharedWith: string[] = [];
  let sharingUnknown = false;
  // Placeholder services (dummy-svc) exist only to satisfy Traefik: sharing them means nothing.
  if (declared.some((n) => !/^dummy([-_]|$)/i.test(n))) {
    const all = await tolerant(() => source.listServices({}, { signal: ctx.signal }));
    sharingUnknown = all === undefined;
    sharedWith = (all ?? []).filter((s) => s.name !== service && s.traefik_services?.some((n) => declared.includes(n))).map((s) => s.name).slice(0, MAX_SHARED);
  }
  return { ...scope, sharedWith, guessed: declared.length === 0, sharingUnknown };
}
