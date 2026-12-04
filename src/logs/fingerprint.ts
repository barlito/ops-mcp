import { redactAll } from "../platform/redact/secrets";

export const MAX_LINE_CHARS = 400;
const REDACT_INPUT_CHARS = 4000;

// Redacts first, then truncates, so a secret is never cut in half; the pre-slice bounds regex work.
export function cleanLine(line: string, max = MAX_LINE_CHARS): string {
  const out = redactAll(line.slice(0, REDACT_INPUT_CHARS));
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

const SAFETY_MARGIN = 256;
const OVERSIZED = "[line too long, not shown]";

// Like cleanLine for a line that is fingerprinted: past the redaction bound the line is cut raw at a whitespace
// well before it, so a secret straddling the bound is never half-redacted and shown.
export function cleanForPattern(line: string): string {
  if (line.length <= REDACT_INPUT_CHARS) return redactAll(line);
  const head = line.slice(0, REDACT_INPUT_CHARS - SAFETY_MARGIN);
  const cut = head.search(/\s\S*$/);
  return cut > 0 ? `${redactAll(head.slice(0, cut))} …` : OVERSIZED;
}

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
// One or more number+unit pairs (1m30s); units are case-sensitive, 512M is not a duration.
const DURATION = String.raw`(?<![\w.])(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|seconds|secs|sec|s|minutes|mins|min|m|hours|hrs|hr|h|days|d))+(?!\w)`;

// Order matters: clock times go before IPv6, whose shape they share; queries and random path segments before the generic rules.
const RULES: [RegExp, string | ((m: string) => string)][] = [
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>"],
  [new RegExp(String.raw`\b${MONTH}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:[.,]\d+)?`, "g"), "<ts>"],
  // A query string; `?->` is a PHP null-safe call.
  [/(?<=[\w/.~%-])\?(?!->)[^\s"']+/g, "?<q>"],
  // Random-looking path segments only: ULIDs, or 16+ base62 characters with several digits and no separator or extension.
  [/\/(?:[0-9A-HJKMNP-TV-Z]{26}|(?=[A-Za-z0-9]{16,}(?![\w.-]))(?=(?:[A-Za-z]*\d){3})[A-Za-z0-9]+)(?![\w.-])/g, "/<id>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/(?<![\w:.])\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?Z?(?![\w:])/g, "<time>"],
  [/\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, "<mac>"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<ip>"],
  // A real IPv6 has `::` or all eight groups; `11:12:13` is not one.
  [/(?<![\w:])(?=[0-9a-f:]*(?:::|(?:[0-9a-f]{1,4}:){7}))(?=[0-9a-f:]*[0-9a-f])(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{1,4}|(?<=::))(?!\w|:[\w:])/gi, "<ip>"],
  [new RegExp(DURATION, "g"), "<dur>"],
  [/\b(?:0x)?[0-9a-f]{8,}\b/gi, "<hex>"],
  // Quoted tokens without whitespace; a quoted message keeps its words. Whole strings are matched so quotes never pair up wrongly.
  [/"(?:[^"\\\n]|\\.)*"/g, (m) => (/\s/.test(m) ? m : '"<str>"')],
  [/(?<![\d.])\d+(?:\.\d+)*/g, "<n>"],
];

// Lines that differ only by ids, addresses, numbers, timestamps or quoted tokens share a pattern.
export function fingerprint(line: string): string {
  let out = line;
  for (const [re, label] of RULES) out = typeof label === "string" ? out.replace(re, label) : out.replace(re, label);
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
  // Full fingerprint, what groups and compares; `pattern` is its shortened display form.
  key: string;
  count: number;
  first: bigint;
  last: bigint;
  example: string;
}

const PATTERN_CHARS = 160;

// Display only (never a grouping key). Keeps the head and the tail: the cause of an error is usually the last words of the line.
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  let head = Math.floor((max - 1) * 0.4);
  let tail = text.length - (max - 1 - head);
  if (/[\uD800-\uDBFF]/.test(text[head - 1] ?? "")) head--;
  if (/[\uDC00-\uDFFF]/.test(text[tail] ?? "")) tail++;
  return `${text.slice(0, head)}…${text.slice(tail)}`;
}

// One group per (server, service, level, pattern); the example is the most recent redacted line.
export function groupPatterns(entries: LogEntry[], exampleChars = PATTERN_CHARS): PatternGroup[] {
  const groups = new Map<string, PatternGroup>();
  for (const e of entries) {
    const clean = cleanForPattern(e.line);
    const full = fingerprint(clean);
    const key = [e.server, e.service, e.level, full].join("\u0000");
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { server: e.server, service: e.service, level: e.level, pattern: shorten(full, PATTERN_CHARS), key: full, count: 1, first: e.ns, last: e.ns, example: shorten(clean, exampleChars) });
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
