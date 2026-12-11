// The blocking-domains record and its free list (src/blocking-domains.js,
// GET /api/blocking-domains, off unless BLOCKING_DOMAINS=on). Offline: the
// record is driven through its own middleware on a local express app (port 0)
// and the route through a free-mode boot, on and off. Every domain below is
// made up.
//
//   node scripts/test-blocking-domains.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { bootServer } from "./lib/boot-server.js";

const dir = mkdtempSync(join(tmpdir(), "blocking-domains-"));
const FILE = join(dir, "blocking-domains.json");
process.env.BLOCKING_DOMAINS_FILE = FILE;
process.env.BLOCKING_DOMAINS_SALT = "test-salt-not-a-secret";
delete process.env.BLOCKING_DOMAINS_MIN_CALLERS;
delete process.env.BLOCKING_DOMAINS_MAX_ENTRIES;

const M = await import("../src/blocking-domains.js");
const { blockedPagesOf, blockedDomainOf, foldNotes, noteBlockedPages, flushBlockingDomains, blockingDomainsList, callerDigest, windowOf, blockingDomainsMiddleware, __resetBlockingDomainsForTest } = M;

let failed = 0, passed = 0;
const ok = (cond, name, extra = "") => { if (cond) passed++; else { failed++; console.log(`FAIL ${name}${extra ? `: ${extra}` : ""}`); } };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, `${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
const DAY = 86_400_000;

// ---- what an answer names -----------------------------------------------------
eq(blockedDomainOf("https://shop.www.example-hotel.co.uk/rooms/suite?id=4#x"), "example-hotel.co.uk", "registrable domain under a country second level, path and query dropped");
eq(blockedDomainOf("https://a.b.example.com/x"), "example.com", "registrable domain of a deep host");
eq(blockedDomainOf("https://93.184.216.34/x"), null, "an IP address is not recorded");
eq(blockedDomainOf("http://localhost/x"), null, "a bare name is not recorded");
eq(blockedDomainOf("ftp://example.com/x"), null, "only http(s)");
eq(blockedDomainOf("not a url"), null, "an unreadable URL names nothing");

eq(blockedPagesOf(422, { error: "x", pageStatus: "blocked", blockedReason: "bot_check" }, "https://rooms.example-inn.com/p?q=1"), [{ domain: "example-inn.com", reason: "bot_check" }], "422 blocked: the input url's domain");
eq(blockedPagesOf(403, { error: "x", pageStatus: "blocked", blockedReason: "robots_txt", robotsTxt: "https://www.example-robots.org/robots.txt" }, "https://elsewhere.example.net/a"), [{ domain: "example-robots.org", reason: "robots_txt" }], "robots_txt: the robots.txt address wins");
eq(blockedPagesOf(422, { pageStatus: "blocked", blockedReason: "made_up" }, "https://example.com/"), [], "control: a reason outside BLOCKED_REASONS names nothing");
eq(blockedPagesOf(422, { pageStatus: "rate_limited" }, "https://example.com/"), [], "control: a rate limit is not a block");
eq(blockedPagesOf(402, { pageStatus: "blocked", blockedReason: "http_403" }, "https://example.com/"), [], "a 402 names nothing");
eq(blockedPagesOf(429, { pageStatus: "blocked", blockedReason: "http_403" }, "https://example.com/"), [], "a 429 names nothing");
eq(blockedPagesOf(502, { pageStatus: "blocked", blockedReason: "http_403" }, "https://example.com/"), [], "a 5xx names nothing");
const multi = { pages: [
  { url: "https://a.example-one.com/1", pageStatus: "blocked", blockedReason: "http_403" },
  { url: "https://b.example-one.com/2", pageStatus: "blocked", blockedReason: "http_403" },
  { url: "https://example-two.com/1", pageStatus: "ok" },
  { url: "https://example-three.com/1", pageStatus: "not_reached", reason: "site-blocked" },
] };
eq(blockedPagesOf(200, multi), [{ domain: "example-one.com", reason: "http_403" }], "200 pages: one row per domain and reason, ok and not_reached pages left out");
eq(blockedPagesOf(200, { pageStatus: "blocked", blockedReason: "http_403" }, "https://example.com/"), [], "a 200 top level names nothing");
eq(blockedPagesOf(422, multi), [], "a 4xx pages list is not read");

// ---- the fold: threshold, digests dropped, window turn, retention, cap --------
const now = Date.UTC(2026, 11, 11, 12);
const w = windowOf(now);
const note = (domain, who, at = now, reason = "http_403") => ({ domain, reason, digest: callerDigest(who, windowOf(at)), day: new Date(at).toISOString().slice(0, 10), window: windowOf(at) });
let body = foldNotes(null, [note("example.com", "ip:a"), note("example.com", "ip:a"), note("example.com", "ip:b")], { now, min: 3 });
let e = body.entries["example.com|http_403"];
ok(!e.p && e.c.length === 2, "the same caller twice counts once; two of three");
body = foldNotes(body, [note("example.com", "ip:c", now + DAY)], { now: now + DAY, min: 3 });
e = body.entries["example.com|http_403"];
ok(e.p === true && !("c" in e), "third separate caller publishes it and the digests are dropped");
eq([e.f, e.l], ["2026-12-11", "2026-12-12"], "first and last seen are dates");
// Window turn: an unpublished set is cleared.
let pend = foldNotes(null, [note("example.org", "ip:a"), note("example.org", "ip:b")], { now, min: 3 });
const nextWindowAt = (w + 1) * 30 * DAY + 1000;
pend = foldNotes(pend, [note("example.org", "ip:c", nextWindowAt)], { now: nextWindowAt, min: 3 });
ok(!pend.entries["example.org|http_403"].p && pend.entries["example.org|http_403"].c.length === 1, "a new window clears the old window's digests");
ok(callerDigest("ip:a", w) !== callerDigest("ip:a", w + 1), "the salt rotates with the window");
// A note from an old window is not folded into a new one.
const stale = foldNotes(null, [note("example.biz", "ip:a", now)], { now: nextWindowAt, min: 3 });
ok(!stale.entries["example.biz|http_403"], "a note from an earlier window is dropped");
// Retention: 30 days with no new block drops it.
const aged = foldNotes(body, [], { now: now + 32 * DAY, min: 3 });
ok(!aged.entries["example.com|http_403"], "dropped after 30 days with no new block");
const kept = foldNotes(body, [], { now: now + 20 * DAY, min: 3 });
ok(!!kept.entries["example.com|http_403"], "control: kept inside 30 days");
// Cap: oldest unpublished go first, a published entry stays.
let capBody = foldNotes(null, [note("pub.com", "ip:a", now - 5 * DAY), note("pub.com", "ip:b", now - 5 * DAY)], { now, min: 2, cap: 100 });
const flood = [];
for (let i = 0; i < 150; i++) flood.push(note(`flood${i}.com`, "ip:z", now));
capBody = foldNotes(capBody, flood, { now, min: 2, cap: 100 });
ok(Object.keys(capBody.entries).length === 100, "held entries never pass the cap");
ok(capBody.entries["pub.com|http_403"]?.p === true, "a flood of unpublished names does not evict a published one");
// Stored garbage is not carried.
const dirty = foldNotes({ window: w, entries: { "x.com|http_403": { d: "x.com", r: "http_403", f: "2026-12-11", l: "2026-12-11", c: ["zz", "0123456789abcdef"], ip: "1.2.3.4" }, "bad|key": { d: "../", r: "x" } } }, [], { now, min: 3 });
eq(dirty.entries, { "x.com|http_403": { d: "x.com", r: "http_403", f: "2026-12-11", l: "2026-12-11", c: ["0123456789abcdef"] } }, "a stored entry keeps only its own fields");

// ---- the middleware on a local app: final answer only, no raw identity stored --
__resetBlockingDomainsForTest();
const app = express();
app.use(express.json());
const callers = ["ip:198.51.100.7", "payer:0xabcabcabcabcabcabcabcabcabcabcabcabcabca", "credits:ck_live_SECRETKEYID99"];
app.use(blockingDomainsMiddleware({
  defOf: (req) => (req.path.startsWith("/tool/") ? { slug: "t" } : null),
  inputUrlOf: (req) => req.body?.url,
  isOurs: (req) => req.get("x-ours") === "1",
  callerKeyOf: (req) => callers[Number(req.get("x-caller"))],
}));
// A gate that turns a handler's 200 into a 402 (a settlement that failed), as @x402/express does.
// The handler's res.json runs (and is observed); its bytes are held and a 402 goes out instead.
app.use("/tool/settle-fails", (req, res, next) => {
  const end = res.end.bind(res);
  res.end = () => {
    const out = JSON.stringify({ error: "settlement failed" });
    res.statusCode = 402;
    res.setHeader("Content-Length", Buffer.byteLength(out));
    return end(out);
  };
  next();
});
app.post("/tool/blocked", (req, res) => res.status(422).json({ error: "blocked", pageStatus: "blocked", blockedReason: "http_403" }));
app.post("/tool/settle-fails", (req, res) => res.status(200).json({ pages: [{ url: req.body.url, pageStatus: "blocked", blockedReason: "bot_check" }] }));
app.post("/tool/multi", (req, res) => res.status(200).json({ pages: [{ url: req.body.url, pageStatus: "blocked", blockedReason: "bot_check" }] }));
app.post("/other", (req, res) => res.status(422).json({ pageStatus: "blocked", blockedReason: "http_403" }));
const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const base = `http://127.0.0.1:${srv.address().port}`;
const call = (path, caller, url, headers = {}) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-caller": String(caller), ...headers }, body: JSON.stringify({ url }) }).then((r) => r.text());
const settle = () => new Promise((r) => setTimeout(r, 50));
const SECRET_PATH = "https://deep.example-blocker.com/private/path?token=QUERYSECRET";
for (let i = 0; i < 3; i++) await call("/tool/blocked", i, SECRET_PATH);
for (let i = 0; i < 3; i++) await call("/tool/settle-fails", i, "https://example-settle.com/x");
for (let i = 0; i < 2; i++) await call("/tool/multi", i, "https://example-two-callers.com/x");
for (let i = 0; i < 3; i++) await call("/tool/multi", 0, "https://example-one-caller.com/x");
for (let i = 0; i < 3; i++) await call("/tool/blocked", i, "https://example-ours.com/x", { "x-ours": "1" });
for (let i = 0; i < 3; i++) await call("/other", i, "https://example-not-catalog.com/x");
await settle();
const fl = await flushBlockingDomains();
ok(fl.ok && fl.flushed, "the notes were written", JSON.stringify(fl));
const listed = await blockingDomainsList({ now: Date.now() });
eq(listed.rows.map((r) => [r.domain, r.reason]), [["example-blocker.com", "http_403"]], "only the domain three separate callers met is published");
const today = new Date().toISOString().slice(0, 10);
eq(listed.rows[0], { domain: "example-blocker.com", reason: "http_403", firstSeen: today, lastSeen: today }, "a row is domain, reason and two dates");
eq([listed.returned, listed.matched, listed.complete, listed.truncated], [1, 1, true, false], "the list says it is complete");
const capped = await blockingDomainsList({ limit: 1 });
ok(capped.complete === true, "limit at the row count is complete");

ok(existsSync(FILE), "the store file was written");
const stored = readFileSync(FILE, "utf8");
const parsed = JSON.parse(stored);
ok(!!parsed.entries["example-settle.com|bot_check"] === false, "a 200 that became a 402 at settlement is not recorded");
ok(!parsed.entries["example-ours.com|http_403"], "our own traffic is not recorded");
ok(!parsed.entries["example-not-catalog.com|http_403"], "a route outside the catalog is not recorded");
ok(parsed.entries["example-one-caller.com|bot_check"]?.c?.length === 1, "one caller three times is one digest");
for (const raw of ["198.51.100.7", "0xabcabcabcabcabcabcabcabcabcabcabcabcabca", "abcabcabcabcabcabcabcabcabcabcabcabcabca", "SECRETKEYID99", "ck_live", "private/path", "QUERYSECRET", "token=", "deep.example-blocker.com", "ip:", "payer:", "credits:", "test-salt"]) {
  ok(!stored.includes(raw), `no raw identity, path, query or salt stored (${raw})`);
}
for (const e2 of Object.values(parsed.entries)) {
  ok(Object.keys(e2).every((k) => ["d", "r", "f", "l", "c", "p"].includes(k)), "an entry holds only domain, reason, dates, digests and the published mark");
  for (const d of e2.c || []) ok(/^[0-9a-f]{16}$/.test(d), "a kept digest is 16 hex");
}
await new Promise((r) => srv.close(r));
__resetBlockingDomainsForTest();

// ---- the route, on and off, and where it is listed ------------------------------
async function boot(on) {
  return bootServer({ env: { FREE_MODE: "true", ...(on ? { BLOCKING_DOMAINS: "on" } : { BLOCKING_DOMAINS: "" }) }, stores: `blocking-domains-${on ? "on" : "off"}` });
}
{
  const s = await boot(true);
  try {
    const r = await fetch(`${s.url}/api/blocking-domains`);
    const j = await r.json();
    ok(r.status === 200, "on: the route answers 200", String(r.status));
    // The booted server reads the store the record above wrote (BLOCKING_DOMAINS_FILE).
    eq([j.domains, j.minCallers, j.windowDays, j.complete, j.truncated, j.returned, j.matched], [[{ domain: "example-blocker.com", reason: "http_403", firstSeen: today, lastSeen: today }], 3, 30, true, false, 1, 1], "on: the stored list with its fields");
    const one = await (await fetch(`${s.url}/api/blocking-domains?limit=1`)).json();
    ok(one.returned === 1 && one.complete === true, "limit=1 on one row is complete");
    console.log(`sample answer: ${JSON.stringify(j)}`);
    const bad = await fetch(`${s.url}/api/blocking-domains?limit=abc`);
    ok(bad.status === 400, "a limit that is not a number is a 400");
    const spec = await (await fetch(`${s.url}/openapi.json`)).json();
    ok(!!spec.paths["/api/blocking-domains"]?.get, "on: listed on /openapi.json");
    const full = await (await fetch(`${s.url}/llms-full.txt`)).text();
    ok(full.includes("/api/blocking-domains"), "on: listed on /llms-full.txt");
    const short = await (await fetch(`${s.url}/llms.txt`)).text();
    ok(Buffer.byteLength(short) <= 15000, "on: /llms.txt stays within 15,000 bytes", String(Buffer.byteLength(short)));
  } finally { await s.stop(); }
}
{
  const s = await boot(false);
  try {
    const r = await fetch(`${s.url}/api/blocking-domains`);
    ok(r.status === 404, "off: the route is an unknown 404", String(r.status));
    const spec = await (await fetch(`${s.url}/openapi.json`)).json();
    ok(!spec.paths["/api/blocking-domains"], "off: not on /openapi.json");
    const full = await (await fetch(`${s.url}/llms-full.txt`)).text();
    ok(!full.includes("/api/blocking-domains"), "off: not on /llms-full.txt");
  } finally { await s.stop(); }
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
