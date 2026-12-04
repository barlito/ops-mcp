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

// Container starts inside the window, counted from the start-time values themselves: every change of a series' value is
// a restart, and a series whose first start time lies inside the window is one more start. cAdvisor start times are whole
// seconds: the window is [floor(from), floor(to)) so an instant at 04:20:19.194 puts a container started at 04:20:19 on the
// after side only. Empty when the series is absent.
export function containerStartsQuery(server: string, service: string, window: TimeWindow): string {
  const x = `container_start_time_seconds{${eq("server", server)},${eq("service_name", service)}}`;
  const span = `${spanSeconds(window)}s`;
  const from = Math.floor(window.from.getTime() / 1000);
  const to = Math.floor(window.to.getTime() / 1000);
  return `((sum(changes(${x}[${span}])) or vector(0)) + (count((min_over_time(${x}[${span}]) >= ${from}) < ${to}) or vector(0))) and on() count(max_over_time(${x}[${span}]))`;
}

// Traefik's default histogram has 0.1 s as its first bucket: a p95 inside it is only known to be below that.
export const FIRST_BUCKET_S = 0.1;
export const FIRST_BUCKET_LABEL = "below 100 ms (first histogram bucket, assuming Traefik default buckets)";
export const LAST_BUCKET_S = 5;
export const LAST_BUCKET_LABEL = "at or above 5 s (last histogram bucket, assuming Traefik default buckets)";
export const FIRST_BUCKET_NOTE = `${FIRST_BUCKET_LABEL}: upper bound`;
// Rates need at least four scrapes in their range to see a counter that moves rarely.
export const rateRange = (step: number, scrape = 15): string => `${Math.max(step, 4 * scrape)}s`;
// Interpolating inside the first bucket would invent a precise value: report its upper bound instead.
export const p95Query = (buckets: string): string => `clamp_min(histogram_quantile(0.95, sum by (le) (${buckets})), ${FIRST_BUCKET_S})`;

// Increase of a counter over the last `span` seconds, without extrapolation, including series born inside it.
// - A series without resets counts last minus first in the window (increase() stretches a sparse counter toward the window
//   start); only a series that reset falls back to increase().
// - Traefik creates code="500" at 1, which increase() never sees. A series is born when it starts small (<= 10) and has no sample
//   in a lookback before the window (at least 6 h) NOR in the first two scrape intervals of the window: a series that is there
//   from the start of the window's coverage (relabelled, carrying old cumulative values) is not new. The caller starts the
//   window at the coverage start of the job, with no tolerance.
const BORN_MAX_FIRST_VALUE = 10;
const MIN_LOOKBACK_SECONDS = 6 * 3600;
export function increaseWithBirths(x: string, spanSeconds: number, scrape = 15, cropped = false): string {
  const span = `${spanSeconds}s`;
  // The grace only covers a window start that was moved to the coverage start; at a real window start a series created seconds
  // in (a 500 right after a rollout starts) is born.
  const grace = cropped ? 2 * scrape : 0;
  const lookback = Math.max(spanSeconds, MIN_LOOKBACK_SECONDS) + grace;
  const born =
    spanSeconds > grace || !cropped
      ? `sum((min_over_time(${x}[${span}]) <= ${BORN_MAX_FIRST_VALUE}) unless ignoring(__name__) last_over_time(${x}[${lookback}s] offset ${spanSeconds - grace}s))`
      : "vector(0) * 0";
  const plain = `((last_over_time(${x}[${span}]) - min_over_time(${x}[${span}])) and (resets(${x}[${span}]) == 0))`;
  const reset = `(increase(${x}[${span}]) and (resets(${x}[${span}]) > 0))`;
  return `((sum(${plain} or ${reset}) or vector(0)) + (${born} or vector(0)))`;
}

// Empty when `guard` (the series the question is about) has no sample in the window.
export const totalQuery = (x: string, guard: string, spanSeconds: number, scrape = 15, cropped = false): string => `(${increaseWithBirths(x, spanSeconds, scrape, cropped)} and on() count(max_over_time(${guard}[${spanSeconds}s])))`;
