import { createHash } from "node:crypto";
import { redactAll } from "../platform/redact/secrets";

export const MAX_LINE_CHARS = 400;
// Redaction runs on this much raw text before anything is shortened, so a secret is only ever cut after being masked.
const RAW_PREFIX_CHARS = 16 * 1024;
// A secret cut by the raw prefix may be only half masked: the end of the prefix is never shown.
const SAFETY_MARGIN = 512;

const safeEnd = (text: string, end: number): number => (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "") ? end - 1 : end);

export function cleanLine(line: string, max = MAX_LINE_CHARS): string {
  let out = redactAll(line.slice(0, RAW_PREFIX_CHARS));
  if (line.length > RAW_PREFIX_CHARS) out = out.slice(0, safeEnd(out, Math.max(0, out.length - SAFETY_MARGIN)));
  return out.length > max ? `${out.slice(0, safeEnd(out, max - 1))}…` : out;
}

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
// One or more number+unit pairs (1m30s); units are case-sensitive, 512M is not a duration.
const DURATION = String.raw`(?<![\w.])(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|seconds|secs|sec|s|minutes|mins|min|m|hours|hrs|hr|h|days|d))+(?!\w)`;

// Order matters: clock times go before IPv6, whose shape they share; queries and random path segments before the generic rules.
const RULES: [RegExp, string | ((m: string, offset: number, whole: string) => string)][] = [
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>"],
  [new RegExp(String.raw`\b${MONTH}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:[.,]\d+)?`, "g"), "<ts>"],
  // Log lines embedding other log lines: stream selectors ({a="b", c="d"}, also with escaped quotes) are one placeholder.
  [/\{[A-Za-z_]\w*=~?\\?"[^{}]{0,1000}\}/g, "<selector>"],
  // A 404 scan: the URL (and its referer) never splits a pattern.
  [/(No route found for\s+\\?"(?:[A-Z]+\s+)?)[^"\\]{0,2000}(\\?")/g, "$1<url>$2"],
  [/\(from \\?"[^"\\]{0,2000}\\?"\)/g, "(from <url>)"],
  // Long comma-separated lists (algorithms, hosts, ...), or space-separated algorithm-like names.
  [/(?:[\w@.+-]{2,40},\s*){5,}[\w@.+-]{2,40}/g, "<list>"],
  [/(?<![a-z0-9@.-])(?:[a-z0-9]+(?:-[a-z0-9@.]+)+ ){5,}[a-z0-9]+(?:-[a-z0-9@.]+)+/g, "<list>"],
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
  // A long quoted value that IS another log line (it starts with level=, msg=, ts= or a timestamp): the whole entry is noise.
  // A message that merely mentions one keeps its cause; its selectors and timestamps are already placeholders.
  [/"(?:level=|msg=|ts=|time=|<ts>)(?:[^"\\\n]|\\.){80,2000}"/g, "<entry>"],
  // A token quoted with escaped quotes (\"bob\") first, so the quotes never pair up with the next ones.
  [/\\"[^"\\\s]{0,512}\\"/g, "<qstr>"],
  // Quoted tokens without whitespace; a quoted message keeps its words. Whole strings are matched so quotes never pair up wrongly.
  [/"(?:[^"\\\n]|\\.){0,512}"/g, (m) => (/\s/.test(m) ? m : '"<str>"')],
  // An HTTP-like status after "code" (error code: 400) tells failures apart: it stays.
  [/(?<![\d.])\d+(?:\.\d+)*/g, (m, offset, whole) => (/^\d{3}$/.test(m) && /\bcode[:= ]{1,3}$/i.test(whole.slice(Math.max(0, offset - 12), offset)) ? m : "<n>")],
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
  // Hash of the full fingerprint, what groups and compares; `pattern` is its shortened display form.
  key: string;
  full: string;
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

// Two different causes can display the same shortened text: widen the display until they differ, else number the variants.
export function distinctDisplay(groups: PatternGroup[]): PatternGroup[] {
  const byDisplay = new Map<string, PatternGroup[]>();
  for (const g of groups) {
    const key = [g.server, g.service, g.level, g.pattern].join("\u0000");
    byDisplay.set(key, [...(byDisplay.get(key) ?? []), g]);
  }
  return [...byDisplay.values()].flatMap((same) => {
    if (same.length === 1) return same;
    for (const width of [320, 640, 1280]) {
      const widened = same.map((g) => shorten(g.full, width));
      if (new Set(widened).size === same.length) return same.map((g, i) => ({ ...g, pattern: widened[i]! }));
    }
    return same.map((g, i) => ({ ...g, pattern: `${g.pattern} (variant ${i + 1})` }));
  });
}

const MIN_TRUNCATED_PREFIX = 60;
const MAX_MERGE_GROUPS = 1500;

// A line cut short by its source (Alloy: `...has timest"`) is the beginning of the full one: when, minus its cut last word,
// it is a prefix (of at least 60 characters) of another pattern of the same service and level, it counts there.
function mergeTruncated(groups: PatternGroup[]): PatternGroup[] {
  if (groups.length > MAX_MERGE_GROUPS) return groups;
  const out: PatternGroup[] = [];
  for (const g of [...groups].sort((a, b) => b.full.length - a.full.length)) {
    const base = g.full.replace(/\S*$/, "").trimEnd();
    const host = base.length >= MIN_TRUNCATED_PREFIX ? out.find((o) => o.server === g.server && o.service === g.service && o.level === g.level && o.full.length > g.full.length && o.full.startsWith(base)) : undefined;
    if (!host) {
      out.push(g);
      continue;
    }
    host.count += g.count;
    if (g.first < host.first) host.first = g.first;
    if (g.last > host.last) {
      host.last = g.last;
      host.example = g.example;
    }
  }
  return out;
}

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);
// Fingerprinting is linear but a flood of very long lines is not free: past the budget the rest is skipped.
const GROUP_BUDGET_MS = 1500;

// `skipped`: lines left out by the time budget; `capped`: the sample did not hold every line (cap or time).
export type PatternGroups = PatternGroup[] & { skipped: number; capped: boolean };

// One group per (server, service, level, pattern); the example is the most recent redacted line.
export function groupPatterns(entries: LogEntry[] & { truncated?: boolean }, exampleChars = PATTERN_CHARS, budgetMs = GROUP_BUDGET_MS): PatternGroups {
  const groups = new Map<string, PatternGroup>();
  const started = performance.now();
  let skipped = 0;
  for (const [i, e] of entries.entries()) {
    if (i % 16 === 0 && performance.now() - started > budgetMs) {
      skipped = entries.length - i;
      break;
    }
    const clean = cleanLine(e.line, Infinity);
    const full = fingerprint(clean);
    const key = [e.server, e.service, e.level, hashOf(full)].join("\u0000");
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { server: e.server, service: e.service, level: e.level, pattern: shorten(full, PATTERN_CHARS), key: hashOf(full), full, count: 1, first: e.ns, last: e.ns, example: shorten(clean, exampleChars) });
    } else {
      g.count++;
      if (e.ns < g.first) g.first = e.ns;
      if (e.ns > g.last) {
        g.last = e.ns;
        g.example = shorten(clean, exampleChars);
      }
    }
  }
  return Object.assign(mergeTruncated([...groups.values()]), { skipped, capped: skipped > 0 || entries.truncated === true });
}
