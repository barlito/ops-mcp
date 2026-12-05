import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanLine, fingerprint, groupPatterns, distinctDisplay, shorten, type LogEntry, type PatternGroup } from "./fingerprint";

test("lines differing by ids, addresses, numbers and timestamps share a pattern", () => {
  const lines = [
    '2026-06-01T12:00:01.123Z level=error msg="payment failed" order=1234 user=8f14e45f-ceea-467a-9575-1f2d2a6ab6ba ip=10.0.0.5:4431 trace=deadbeefcafe0001',
    '2026-06-01T12:05:09Z level=error msg="payment failed" order=99 user=00000000-0000-4000-8000-000000000000 ip=192.168.1.20:80 trace=0123456789abcdef',
  ];
  assert.equal(fingerprint(lines[0]!), fingerprint(lines[1]!));
  assert.match(fingerprint(lines[0]!), /<ts>.*<uuid>.*<ip>.*<hex>/);
});

test("IPv6, quoted tokens and plain numbers are normalised, messages with spaces are kept", () => {
  assert.equal(fingerprint('conn from 2001:db8::ff00:42:8329 user="bob" retry 3'), 'conn from <ip> user="<str>" retry <n>');
  assert.equal(fingerprint('{"level":"error","msg":"db is down"}'), '{"<str>":"<str>","<str>":"db is down"}');
  assert.notEqual(fingerprint("disk full on /var"), fingerprint("cache miss on /var"));
});

test("cleanLine redacts before truncating at 400 characters", () => {
  const out = cleanLine(`${"x".repeat(390)} password=hunter2hunter2`);
  assert.ok(out.length <= 400);
  assert.ok(!out.includes("hunter2"));
  assert.equal(cleanLine("y".repeat(1000)).length, 400);
  assert.ok(cleanLine("y".repeat(1000)).endsWith("…"));
  assert.equal(cleanLine("short"), "short");
});

test("groupPatterns counts, tracks first/last seen and keeps the latest redacted example", () => {
  const e = (ns: bigint, line: string, service = "carapp_php"): LogEntry => ({ ns, server: "s", service, level: "error", line });
  const groups = groupPatterns([
    e(30n, "order 3 failed token=abc12345"),
    e(10n, "order 1 failed token=zzz99999"),
    e(20n, "order 2 failed token=qqq77777"),
    e(15n, "order 2 failed token=qqq77777", "other"),
  ]);
  assert.equal(groups.length, 2);
  const g = groups.find((x) => x.service === "carapp_php")!;
  assert.deepEqual([g.count, g.first, g.last], [3, 10n, 30n]);
  assert.equal(g.example, "order 3 failed token=[REDACTED]");
  assert.equal(g.pattern, "order <n> failed token=[REDACTED]");
});

test("digits glued to letters are normalised too", () => {
  assert.equal(fingerprint("unknown column c12 on worker-3"), "unknown column c<n> on worker-<n>");
  assert.equal(fingerprint("unknown column c7 on worker-41"), fingerprint("unknown column c12 on worker-3"));
});

test("dotted versions collapse to one token", () => {
  assert.equal(fingerprint("deploy v1.4.3 failed on build 2.10"), "deploy v<n> failed on build <n>");
});

test("a clock time is not an IPv6: the same SFTP failure with another time, address and user is one pattern", () => {
  const line = (t: string, ip: string, user: string) => `[Dec 4 ${t}] sftp login failed for user "${user}" from ${ip}: permission denied`;
  const a = fingerprint(line("11:12:13.658", "10.0.0.5", "alice"));
  assert.equal(a, fingerprint(line("23:01:59.102", "192.168.4.77", "bob")));
  assert.equal(a, fingerprint(line("07:00:00", "2001:db8::ff00:42:8329", "carol")));
  assert.equal(a, '[<ts>] sftp login failed for user "<str>" from <ip>: permission denied');
  assert.equal(fingerprint("started at 11:12:13.658 sharp"), "started at <time> sharp");
  assert.equal(fingerprint("Mon Dec  4 11:12:13 job done"), "Mon <ts> job done");
});

test("real IPv6 addresses are still normalised, a clock time next to one is not swallowed", () => {
  assert.equal(fingerprint("from ::1 and fe80::1:2:3 and 2001:db8:0:0:0:0:0:1"), "from <ip> and <ip> and <ip>");
  assert.equal(fingerprint("at 12:30:45 from 2001:db8::1"), "at <time> from <ip>");
  assert.equal(fingerprint("link aa:bb:cc:dd:ee:ff up"), "link <mac> up");
});

test("durations with any unit merge into one placeholder", () => {
  assert.equal(fingerprint("took 1.6s"), "took <dur>");
  assert.equal(fingerprint("took 57ms"), "took <dur>");
  assert.equal(fingerprint("took 57ms"), fingerprint("took 1.6s"));
  assert.equal(fingerprint("retry in 5m, ttl 2h, 300µs"), "retry in <dur>, ttl <dur>, <dur>");
  assert.equal(fingerprint("worker 12 started"), "worker <n> started");
});

test("access-log lines collapse query strings and random segments but keep distinct routes apart", () => {
  const get = (path: string) => `10.0.0.1 - "GET ${path} HTTP/1.1" 200 512`;
  assert.equal(fingerprint(get("/api/search?q=foo&page=2")), fingerprint(get("/api/search?q=bar&page=9&x=1")));
  assert.equal(fingerprint(get("/files/9f8e7d6c5b4a39281706f5e4d3c2b1a0/download")), fingerprint(get("/files/0a1b2c3d4e5f60718293a4b5c6d7e8f9/download")));
  assert.equal(fingerprint(get("/files/aZ3kQ9xLmN2pR7vT5wYb")), fingerprint(get("/files/Qw8eRt6yUi4oPa2sDf0g")));
  assert.notEqual(fingerprint(get("/api/users")), fingerprint(get("/api/orders")));
  assert.notEqual(fingerprint(get("/api/search?q=1")), fingerprint(get("/api/search")));
  assert.equal(fingerprint(get("/api/very-long-readable-route-name/list")), get("/api/very-long-readable-route-name/list").replace(/10\.0\.0\.1/, "<ip>").replace("200 512", "<n> <n>").replace("1.1", "<n>"));
});

test("fingerprinting stays linear on adversarial input", () => {
  const inputs = ["a:".repeat(2000), "/".repeat(4000), "1:".repeat(2000), "?".repeat(4000), `${"a".repeat(3000)}/`, "0123456789".repeat(400), "/ab".repeat(1300), '{a="'.repeat(2000), "ab,".repeat(4000), "ab, ".repeat(4000), "a-b ".repeat(4000), 'No route found for "'.repeat(600), `"${"x".repeat(1900)}`, "(from \"".repeat(1000)];
  const t = performance.now();
  for (const input of inputs) fingerprint(input);
  assert.ok(performance.now() - t < 1000, `took ${performance.now() - t} ms`);
});

test("shorten keeps the head and the tail so the trailing cause survives", () => {
  const long = `${"A".repeat(300)} connection failed: ${"B".repeat(50)} permission denied by policy`;
  const out = shorten(long, 160);
  assert.equal(out.length, 160);
  assert.ok(out.startsWith("AAAA") && out.includes("…") && out.endsWith("permission denied by policy"));
  assert.equal(shorten("short", 160), "short");
});

test("groupPatterns keeps the cause at the end of a long line in the pattern and the example", () => {
  const e = (ns: bigint, n: number): LogEntry => ({ ns, server: "s", service: "x", level: "error", line: `${"context ".repeat(60)}request ${n} failed: no space left on device` });
  const [g] = groupPatterns([e(1n, 1), e(2n, 2)]);
  assert.equal(groupPatterns([e(1n, 1), e(2n, 2)]).length, 1);
  assert.ok(g!.pattern.length <= 160 && g!.pattern.endsWith("no space left on device"));
  assert.ok(g!.example.length <= 160 && g!.example.endsWith("no space left on device"));
});

// Built at run time: no secret-shaped literal in the repository.
const jwt = [["eyJ", "hbGciOiJIUzI1NiJ9"], ["eyJ", "zdWIiOiIxMjM0In0"], ["c2ln", "bmF0dXJl"]].map((p) => p.join("")).join(".");
const SECRETS: Array<[string, string, string]> = [
  ["github token", `token ghp_${"a1b2".repeat(9)} end`, "ghp_a"],
  ["jwt", `auth ${jwt} end`, "eyJhbGci"],
  ["dsn", "dsn postgres://app:hunter2pass@db:5432/app end", "hunter2"],
  ["bearer", "Authorization: Bearer abcdefgh12345678abcdefgh end", "abcdefgh12"],
  ["basic", "Authorization: Basic dXNlcjpwYXNzd29yZA== end", "dXNlcj"],
  ["cookie", "Cookie: sid=hunter2cookie; other=1", "hunter2"],
  ["x-api-key", "x-api-key: hunter2apikey end", "hunter2"],
  ["double quoted words", 'password="hunter2 multi word secret" end', "hunter2"],
  ["single quoted words", "secret='hunter2 multi word secret' end", "hunter2"],
  ["json", '{"user":"bob","password":"hunter2 with spaces","x":1}', "hunter2"],
  ["escaped quotes", 'password="hunter2 \\"quoted\\" more words" end', "hunter2"],
  ["emoji", 'token="hunter2 \u{1F600} secret words" end', "hunter2"],
];

test("no secret survives the raw prefix bounds, around 4 KB and around 16 KB, in patterns, examples and cleaned lines", () => {
  for (const [name, secret, marker] of SECRETS) {
    for (const [from, to] of [[3500, 4500], [16384 - 600, 16384 + 600]] as const) {
      for (let offset = from; offset <= to; offset += 3) {
        const filler = `${"word ".repeat(Math.ceil(offset / 5)).slice(0, offset - 1)} `;
        const line = `${filler}${secret} ${"tail ".repeat(200)}`;
        const [g] = groupPatterns([{ ns: 1n, server: "s", service: "x", level: "error", line }], 4000);
        for (const shown of [g!.pattern, g!.example, cleanLine(line), cleanLine(line, Infinity)]) assert.ok(!shown.includes(marker), `${name} at ${offset}`);
      }
    }
  }
});

test("an unclosed quoted secret (truncated line) is masked to the end of the text", () => {
  assert.ok(!cleanLine('start password="hunter2 multi word secret and the rest').includes("hunter2"));
  assert.ok(!cleanLine("start secret='hunter2 multi word").includes("hunter2"));
  assert.ok(!cleanLine('{"password":"hunter2 and more').includes("hunter2"));
});

test("escaped-quote tokens merge into one pattern", () => {
  const line = (u: string) => `login failed for \\"${u}\\" from 10.0.0.1: denied`;
  assert.equal(fingerprint(line("bob")), fingerprint(line("carol")));
  assert.equal(fingerprint(line("bob")), "login failed for <qstr> from <ip>: denied");
});

test("hostile long lines stay within a bounded time", () => {
  const hostile = [`"${"\\\"".repeat(8000)}`, `${"a:".repeat(8000)}`, `${'x="'.repeat(5000)}`, "/".repeat(16000), `${"1m".repeat(8000)}`];
  const entries = Array.from({ length: 5000 }, (_, i) => ({ ns: BigInt(i), server: "s", service: "x", level: "error", line: hostile[i % hostile.length]! }));
  const t = performance.now();
  const groups = groupPatterns(entries);
  assert.ok(performance.now() - t < 4000, `took ${performance.now() - t} ms`);
  assert.ok(groups.skipped >= 0);
});

test("grouping uses the full fingerprint: lines differing only after the display cut stay apart", () => {
  const e = (ns: bigint, cause: string): LogEntry => ({ ns, server: "s", service: "x", level: "error", line: `${"context ".repeat(40)}failed: ${cause}` });
  const groups = groupPatterns([e(1n, "disk full"), e(2n, "disk full"), e(3n, "permission denied")]);
  assert.equal(groups.length, 2);
  assert.ok(groups.every((g) => /^[0-9a-f]{32}$/.test(g.key)));
});

test("quoted values with spaces do not shift the pairing of later quotes", () => {
  assert.equal(fingerprint('name="John Smith","id":"7","note":"a b"'), 'name="John Smith","<str>":"<str>","<str>":"a b"');
  assert.equal(fingerprint('a "x y","z" b'), 'a "x y","<str>" b');
});

test("only random-looking path segments become ids", () => {
  const f = (p: string) => fingerprint(`GET ${p} HTTP/1.1`);
  assert.match(f("/u/01ARZ3NDEKTSV4RRFFQ69G5FAV/x"), /\/<id>\/x/);
  assert.match(f("/s/aZ3kQ9xLmN2pR7vT5wYb"), /\/<id>/);
  for (const keep of ["/static/application-bundle-2026-06-01.min.js", "/assets/app.9f8e7d6c5b4a.js", "/docs/getting-started-with-the-api-v2", "/api/versions/ABCDEFGHIJKLMNOPQRST"]) assert.ok(!f(keep).includes("<id>"), keep);
});

test("composed durations, uppercase units, Zulu clock times and null-safe calls", () => {
  assert.equal(fingerprint("took 1m30s and 1h2m3.5s"), "took <dur> and <dur>");
  assert.equal(fingerprint("max 512M, took 5min"), "max <n>M, took <dur>");
  assert.equal(fingerprint("at 11:12:13Z done"), "at <time> done");
  assert.equal(fingerprint("call $user?->getName() failed"), "call $user?->getName() failed");
});

test("shorten does not split surrogate pairs", () => {
  const text = "😀".repeat(200);
  for (const max of [20, 21, 33, 100]) assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(shorten(text, max)), `max ${max}`);
});

test("lines embedding other log lines group by cause: selector blocks and quoted entries collapse", () => {
  const loki = (labels: string, ts: string) => `entry for stream '{${labels}}' has timestamp too old: ${ts}, oldest acceptable timestamp is: 2026-12-02T10:00:00Z`;
  assert.equal(fingerprint(loki('service_name="a_php", server="x", detected_level="error"', "2026-12-03T10:00:00Z")), fingerprint(loki('server="y", service_name="b_db"', "2026-12-01T01:02:03Z")));
  const alloy = (stream: string, n: number) => `level=error ts=2026-12-03T10:00:0${n}Z msg="final error sending batch" status=400 error="server returned HTTP status 400 Bad Request (400): entry for stream '{service_name=\\"${stream}\\", server=\\"x\\"}' has timestamp too old: 2026-12-03T09:00:00Z, oldest acceptable timestamp is: 2026-12-02T10:00:00Z"`;
  assert.equal(fingerprint(alloy("a_php", 1)), fingerprint(alloy("zzz_worker", 2)));
});

test("404 scans of NotFoundHttpException collapse to one pattern whatever the URL", () => {
  const line = (url: string) => `Symfony\\Component\\HttpKernel\\Exception\\NotFoundHttpException: No route found for "GET ${url}" (from "https://ref.example.com/a")`;
  const a = fingerprint(line("https://ytcg.example.com/wp-login.php"));
  assert.equal(a, fingerprint(line("https://ytcg.example.com/.env?x=1")));
  assert.equal(a, fingerprint(line("/admin/config.php")));
  assert.match(a, /No route found for GET <url> \(from <url>\)/);
});

test("long comma-separated lists collapse, short ones and plain sentences stay", () => {
  const algos = (list: string) => `Unsupported algorithm. Supported: ${list}`;
  assert.equal(fingerprint(algos("aes128-ctr, aes192-ctr, aes256-ctr, chacha20-poly1305@openssh.com, hmac-sha2-256, hmac-sha2-512")), "Unsupported algorithm. Supported: <list>");
  assert.equal(fingerprint(algos("aes128-ctr,aes192-ctr,aes256-ctr,hmac-sha1,hmac-sha2-256,none")), "Unsupported algorithm. Supported: <list>");
  assert.equal(fingerprint("tried a, b and c in order"), "tried a, b and c in order");
  assert.equal(fingerprint("disk full on the data volume right now"), "disk full on the data volume right now");
});

test("distinct causes that display the same are made distinct, never merged", () => {
  const g = (key: string, full: string): PatternGroup => ({ server: "s", service: "x", level: "error", pattern: shorten(full, 40), key, full, count: 1, first: 1n, last: 1n, example: "e" });
  const head = "same head ".repeat(10);
  const tail = " same tail".repeat(5);
  const a = g("k1", `${head}cause A in the middle${tail}`);
  const b = g("k2", `${head}cause B in the middle${tail}`);
  assert.equal(a.pattern, b.pattern);
  const out = distinctDisplay([a, b, { ...g("k3", "other"), service: "y" }]);
  assert.equal(out.length, 3);
  assert.notEqual(out[0]!.pattern, out[1]!.pattern);
  assert.ok(out[0]!.pattern.includes("cause A") && out[1]!.pattern.includes("cause B"));
  const same = distinctDisplay([g("k1", "z".repeat(5000)), g("k2", `${"z".repeat(2500)}y${"z".repeat(2499)}`)]);
  assert.match(same[0]!.pattern, /\(variant 1\)$/);
  assert.match(same[1]!.pattern, /\(variant 2\)$/);
});

test("embedded entries: only a value that starts with a log line collapses, the cause of a message mentioning one stays", () => {
  const alloy = (cause: string) => `level=error ts=2026-12-03T10:00:00Z msg="final error sending batch" error="server returned HTTP status ${cause} entry for stream '{service_name=\\"a\\"}' reason follows ${"padding ".repeat(15)}"`;
  const tooOld = fingerprint(alloy("400 Bad Request (400): has timestamp too old"));
  const tooBig = fingerprint(alloy("400 Bad Request (400): Max entry size exceeded"));
  assert.notEqual(tooOld, tooBig);
  assert.match(tooOld, /timestamp too old/);
  assert.match(tooBig, /Max entry size exceeded/);
  const loki = (c: string) => `Loki error: ${c}`;
  assert.notEqual(fingerprint(loki("400 entry too far behind, oldest acceptable timestamp is: 2026-12-02T10:00:00Z")), fingerprint(loki("429 Ingestion rate limit exceeded for user fake (limit: 4194304 bytes/sec)")));
  const php = (date: string) => `RuntimeException: Cannot process invoice on ${date} for the customer account because the ledger is locked ${"x ".repeat(60)}`;
  assert.equal(fingerprint(php("2026-12-03")), fingerprint(php("2026-11-01")).replace(/<n>/g, "<n>"));
  const wrapped = (n: string) => `msg="retry" detail="level=error msg=boom ${n} ${"y".repeat(100)}"`;
  assert.match(fingerprint(wrapped("1")), /detail=<entry>/);
});

test("fingerprinting stays linear at 16 KB and 64 KB", () => {
  const unit = ['{a="', "ab,", "ab, ", "a-b ", 'No route found for "', "(from \"", "/ab", "a:", "1m", 'x="', "\\", "?"];
  for (const size of [16 * 1024, 64 * 1024]) {
    const t = performance.now();
    for (const u of unit) fingerprint(u.repeat(Math.ceil(size / u.length)));
    assert.ok(performance.now() - t < 3000, `${size}: ${performance.now() - t} ms`);
  }
});

test("a line cut short by its source stays its own pattern: distinct causes are never merged", () => {
  const full = `level=error msg="final error sending batch" error="server returned HTTP status 400 Bad Request (400): entry for stream has timestamp too old"`;
  const cut = `level=error msg="final error sending batch" error="server returned HTTP status 400 Bad Request (400): entry for stream has timest"`;
  const groups = groupPatterns([full, cut].map((line, i): LogEntry => ({ ns: BigInt(i + 1), server: "s", service: "alloy", level: "error", line })));
  assert.equal(groups.length, 2);
});

test("an HTTP-like status after code stays in the pattern, other numbers are still normalised", () => {
  assert.equal(fingerprint("error code: 400 after 12 tries"), "error code: 400 after <n> tries");
  assert.notEqual(fingerprint("error code: 400"), fingerprint("error code: 429"));
  assert.equal(fingerprint("error code=502 on 7"), "error code=502 on <n>");
  assert.equal(fingerprint("exit code: 12345"), "exit code: <n>");
  assert.equal(fingerprint("took 400 ms and 400 items"), "took <n> ms and <n> items");
});

test("every quoting of a Symfony 404 gives one pattern per shape, whatever the URL", () => {
  const shapes: Array<(url: string) => string> = [
    (u) => `NotFoundHttpException: No route found for "GET ${u}"`,
    (u) => `NotFoundHttpException: No route found for "GET ${u}" (from "https://ref.example.com/${u.length}")`,
    (u) => String.raw`{"message":"NotFoundHttpException: "No route found for "GET ${u}"" at /app/x.php line 45"}`,
    (u) => `request.CRITICAL: NotFoundHttpException: "No route found for "GET ${u}"" at /app/x.php line 144`,
    (u) => `No route found for "HEAD ${u}"`,
  ];
  for (const shape of shapes) {
    const a = fingerprint(shape("https://doghelp.example.com/wp-login.php"));
    assert.equal(a, fingerprint(shape("http://1.2.3.4:8080/.env?x=1")), shape("u"));
    assert.equal(a, fingerprint(shape("/a/b/c.php")), shape("u"));
    assert.ok(a.includes("<url>"));
  }
});

test("only a quoted URL after No route found for is normalised, and the method keeps its case", () => {
  assert.equal(fingerprint('No route found for "GET /a/b"'), "No route found for GET <url>");
  assert.equal(fingerprint("no route found for the thing in the config file"), "no route found for the thing in the config file");
  assert.equal(fingerprint("No route found for the thing"), "No route found for the thing");
});

test("JSON lines are grouped by channel and message, whatever their context", () => {
  const monolog = (id: number, uri: string): LogEntry => ({
    ns: BigInt(id), server: "s", service: "carapp_php", level: "error",
    line: JSON.stringify({ message: "Uncaught PHP Exception NotFoundHttpException", context: { id, uri }, level: 400, level_name: "ERROR", channel: "request", datetime: `2026-12-05T10:00:0${id}+00:00`, extra: { user: `u${id}` } }),
  });
  const groups = groupPatterns([monolog(1, "/.env"), monolog(2, "/wp-admin/setup.php")]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.count, 2);
  assert.equal(groups[0]!.full, "request: Uncaught PHP Exception NotFoundHttpException");
  assert.match(groups[0]!.example, /"extra"/);
  const msg = groupPatterns([{ ns: 1n, server: "s", service: "x", level: "info", line: '{"msg":"job 12 done","level":"info"}' }]);
  assert.equal(msg[0]!.full, "job <n> done");
});

test("non-JSON and malformed JSON lines keep the whole-line pattern", () => {
  const entry = (line: string): LogEntry => ({ ns: 1n, server: "s", service: "x", level: "error", line });
  assert.equal(groupPatterns([entry("disk full on /var")])[0]!.full, "disk full on /var");
  const broken = '{"message":"boom","context":{"id":12';
  assert.equal(groupPatterns([entry(broken)])[0]!.full, fingerprint(broken));
  const noMessage = '{"level":"error","code":5}';
  assert.equal(groupPatterns([entry(noMessage)])[0]!.full, fingerprint(noMessage));
});
