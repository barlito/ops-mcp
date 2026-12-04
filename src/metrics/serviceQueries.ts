import type { TimeWindow } from "../tools/contract";
import { anyOf, eq } from "./labels";

// Traefik names its services after the traefik.http.services.<name> label. The declared names (read from the
// Swarm labels) come first and are exact; without them, guess: the Swarm service name, its stack prefix
// (carapp_php -> carapp) or the auto-generated name (carapp-php).
export function traefikScope(server: string, service: string, declared: string[] = []): { matcher: string; stack?: string; names: string[] } {
  if (declared.length > 0) return { matcher: `${eq("server", server)},${anyOf("service", declared, "@.+")}`, names: declared };
  const stack = service.includes("_") ? service.slice(0, service.indexOf("_")) : undefined;
  const names = [...new Set([service, ...(stack ? [stack] : []), service.replace(/[^a-zA-Z0-9]/g, "-")])];
  return { matcher: `${eq("server", server)},${anyOf("service", names, "@.+")}`, stack, names };
}

export const requestsSeries = (matcher: string): string => `traefik_service_requests_total{${matcher}}`;

// True when every matched Traefik service is the stack-level one, so the series are shared by the whole stack.
export const stackLevelOnly = (stack: string | undefined, matched: string[]): boolean => stack !== undefined && matched.length > 0 && matched.every((m) => m.split("@")[0] === stack);

export const spanSeconds = (window: TimeWindow): number => Math.round((window.to.getTime() - window.from.getTime()) / 1000);

// Containers of the service that started inside the window (instant query at window.to).
export function containerStartsQuery(server: string, service: string, window: TimeWindow): string {
  const started = `max_over_time(container_start_time_seconds{${eq("server", server)},${eq("service_name", service)}}[${spanSeconds(window)}s])`;
  return `count(${started} > ${Math.floor(window.from.getTime() / 1000)}) or (count(${started}) * 0)`;
}

// Traefik's default histogram has 0.1 s as its first bucket: a p95 inside it is only known to be below that.
export const FIRST_BUCKET_S = 0.1;
export const FIRST_BUCKET_NOTE = "below 100 ms (first histogram bucket, assuming Traefik default buckets): upper bound";
// Interpolating inside the first bucket would invent a precise value: report its upper bound instead.
export const p95Query = (buckets: string): string => `clamp_min(histogram_quantile(0.95, sum by (le) (${buckets})), ${FIRST_BUCKET_S})`;
