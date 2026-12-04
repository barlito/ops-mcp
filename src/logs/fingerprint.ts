import { redactAll } from "../platform/redact/secrets";

export const MAX_LINE_CHARS = 400;
const REDACT_INPUT_CHARS = 4000;

// Redacts first, then truncates, so a secret is never cut in half; the pre-slice bounds regex work.
export function cleanLine(line: string, max = MAX_LINE_CHARS): string {
  const out = redactAll(line.slice(0, REDACT_INPUT_CHARS));
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const DURATION = String.raw`(?<![\w.])\d+(?:\.\d+)?(?:ns|us|µs|ms|s|sec|secs|seconds|m|min|mins|minutes|h|hr|hrs|hours|d|days)(?!\w)`;

// Order matters: clock times go before IPv6, whose shape they share; queries and random path segments before the generic rules.
const RULES: [RegExp, string][] = [
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>"],
  [new RegExp(String.raw`\b${MONTH}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:[.,]\d+)?`, "g"), "<ts>"],
  [/(?<=[\w/.~%-])\?[^\s"']+/g, "?<q>"],
  [/\/(?=[A-Za-z0-9_-]{20})(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+/g, "/<id>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/(?<![\w:.])\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?![\w:])/g, "<time>"],
  [/\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, "<mac>"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>"],
  // A real IPv6 has `::` or all eight groups; `11:12:13` is not one.
  [/(?<![\w:])(?=[0-9a-f:]*(?:::|(?:[0-9a-f]{1,4}:){7}))(?=[0-9a-f:]*[0-9a-f])(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{1,4}|(?<=::))(?!\w|:[\w:])/gi, "<ip>"],
  [new RegExp(DURATION, "gi"), "<dur>"],
  [/\b(?:0x)?[0-9a-f]{8,}\b/gi, "<hex>"],
  [/"[^"\s]*"/g, '"<str>"'],
  [/(?<![\d.])\d+(?:\.\d+)*/g, "<n>"],
];

// Lines that differ only by ids, addresses, numbers, timestamps or quoted tokens share a pattern.
export function fingerprint(line: string): string {
  let out = line;
  for (const [re, label] of RULES) out = out.replace(re, label);
  return out.replace(/\s+/g, " ").trim();
}

export interface LogEntry {
  ns: bigint;
  server: string;
  service: string;
  level: string;
  line: string;
}

export interface PatternGroup {
  server: string;
  service: string;
  level: string;
  pattern: string;
  count: number;
  first: bigint;
  last: bigint;
  example: string;
}

const PATTERN_CHARS = 160;

// Keeps the head and the tail: the cause of an error is usually the last words of the line.
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor((max - 1) * 0.4);
  return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`;
}

// One group per (server, service, level, pattern); the example is the most recent redacted line.
export function groupPatterns(entries: LogEntry[], exampleChars = PATTERN_CHARS): PatternGroup[] {
  const groups = new Map<string, PatternGroup>();
  for (const e of entries) {
    const clean = cleanLine(e.line, REDACT_INPUT_CHARS);
    const pattern = shorten(fingerprint(clean), PATTERN_CHARS);
    const key = [e.server, e.service, e.level, pattern].join("\u0000");
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { server: e.server, service: e.service, level: e.level, pattern, count: 1, first: e.ns, last: e.ns, example: shorten(clean, exampleChars) });
    } else {
      g.count++;
      if (e.ns < g.first) g.first = e.ns;
      if (e.ns > g.last) {
        g.last = e.ns;
        g.example = shorten(clean, exampleChars);
      }
    }
  }
  return [...groups.values()];
}
