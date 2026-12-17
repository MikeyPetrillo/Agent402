// The blocking-domains record and its operator-only list (src/blocking-domains.js,
// GET /__operator/blocking-domains.json, off unless BLOCKING_DOMAINS=on). The
// list is never public: no /api route, no listing on /openapi.json or the
// llms files, and the operator route answers 404 without the token. Offline:
// the record is driven through its own middleware on a local express app
// (port 0) and the route through a free-mode boot, on and off. Every domain
// below is made up.
//
//   node scripts/test-blocking-domains.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { bootServer } from "./lib/boot-server.js";
import { oneUtcDay } from "./lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(120_000);

const dir = mkdtempSync(join(tmpdir(), "blocking-domains-"));
const FILE = join(dir, "blocking-domains.json");
process.env.BLOCKING_DOMAINS_FILE = FILE;
process.env.BLOCKING_DOMAINS_SALT = "test-salt-not-a-secret";
delete process.env.BLOCKING_DOMAINS_MIN_CALLERS;
delete process.env.BLOCKING_DOMAINS_MAX_ENTRIES;

const M = await import("../src/blocking-domains.js");
const { blockedPagesOf, blockedDomainOf, foldNotes, noteBlockedPages, flushBlockingDomains, blockingDomainsList, callerDigest, windowOf, blockingDomainsMiddleware, __resetBlockingDomainsForTest, PAGE_URL_FIELDS, pageUrlOf, requestCallerKey, connectorCallerKey, noteConnectorAnswer } = M;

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
eq(blockedPagesOf(422, { error: "x", pageStatus: "blocked", blockedReason: "http_403", refusedUrl: "https://www.example-wall.com/landing" }, "https://short.example-link.net/a"), [{ domain: "example-wall.com", reason: "http_403" }], "a redirect that ended on another site: the site that refused is named, not the input's");
eq(blockedPagesOf(422, { error: "x", pageStatus: "blocked", blockedReason: "http_403", refusedUrl: 42 }, "https://short.example-link.net/a"), [{ domain: "example-link.net", reason: "http_403" }], "control: no readable refusing address falls back to the input's");
{
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const f = toolErrorFields(Object.assign(new Error("x"), { statusCode: 422, pageStatus: "blocked", upstreamStatus: 403, refusedUrl: "https://www.example-wall.com/landing" }));
  eq([f.pageStatus, f.blockedReason, f.refusedUrl], ["blocked", "http_403", "https://www.example-wall.com/landing"], "a blocked error's answer carries the refusing page's address");
  const bad = toolErrorFields(Object.assign(new Error("x"), { statusCode: 422, pageStatus: "blocked", upstreamStatus: 403, refusedUrl: "javascript:alert(1)" }));
  const notBlocked = toolErrorFields(Object.assign(new Error("x"), { statusCode: 502, pageStatus: "server_error", refusedUrl: "https://www.example-wall.com/" }));
  ok(!("refusedUrl" in bad) && !("refusedUrl" in notBlocked), "controls: a non-http address, or a page that was not blocked, carries no refusedUrl");
  const src = readFileSync(new URL("../src/tools/page-images.js", import.meta.url), "utf8");
  ok(/refusedUrl = String\(page\.url\(\)/.test(src) && /pageStatus, \.\.\.\(refusedUrl \? \{ refusedUrl \} : \{\}\)/.test(src), "page-images names the page its load ended on as the one that refused");
}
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
eq(blockedPagesOf(422, multi), [{ domain: "example-one.com", reason: "http_403" }], "a 4xx answer's page list is read too");
eq(blockedPagesOf(502, multi), [], "control: a 5xx answer's list is not read");

// ---- every list a page-reading tool names pages in --------------------------
// policy-finder's notReached (200 and its all-pages 422), with the reason each page was refused with.
const pf = { notReached: [
  { url: "https://www.example-policy.com/terms", reason: "blocked", blockedReason: "http_403" },
  { url: "https://example-policy.com/faq", reason: "robots_disallowed", blockedReason: "robots_txt" },
  { url: "https://example-policy.com/x", reason: "site-blocked" },
  { url: "https://example-policy.com/y", reason: "not_found" },
  { url: "https://example-policy.com/z", reason: "blocked" },
] };
eq(blockedPagesOf(200, pf), [{ domain: "example-policy.com", reason: "http_403" }, { domain: "example-policy.com", reason: "robots_txt" }], "policy-finder notReached: blocked and robots_disallowed pages with their blockedReason; a page not reached after the block, a 404 and a block with no reason are not");
eq(blockedPagesOf(422, pf).length, 2, "policy-finder's all-pages 422 carries the same list");
// room-types-batch: pages (200) and pageStatuses (its 422), robots_disallowed included.
eq(blockedPagesOf(422, { pageStatuses: [{ url: "https://example-rooms.com/a", pageStatus: "robots_disallowed", blockedReason: "robots_txt" }, { url: "https://example-rooms.com/b", pageStatus: "not_found" }] }), [{ domain: "example-rooms.com", reason: "robots_txt" }], "room-types-batch pageStatuses: a robots_disallowed page is recorded, a 404 is not");
eq(blockedPagesOf(200, { pages: [{ url: "https://example-rooms.org/a", pageStatus: "robots_disallowed", blockedReason: "robots_txt" }] }), [{ domain: "example-rooms.org", reason: "robots_txt" }], "room-types-batch pages: robots_disallowed is recorded");
// A skill pack: a 200's failed steps and an error's failedSteps name the step's page.
eq(blockedPagesOf(200, { pack: "p", steps: [{ slug: "page-images", ok: false, pageStatus: "blocked", blockedReason: "bot_check", url: "https://example-pack.com/r" }, { slug: "meta", ok: true, result: { url: "https://example-ok.com/" } }] }), [{ domain: "example-pack.com", reason: "bot_check" }], "a pack's 200: the failed step's page, never an ok step's");
eq(blockedPagesOf(422, { pageStatus: "blocked", blockedReason: "http_403", failedSteps: [{ slug: "page-images", pageStatus: "blocked", blockedReason: "http_403", url: "https://example-step.com/p" }] }, null), [{ domain: "example-step.com", reason: "http_403" }], "a pack's error: failedSteps names the page when the pack's own input names none");

// ---- the named list of tools whose input names the page in another field ------
eq(Object.keys(PAGE_URL_FIELDS).sort(), ["image-describe", "images-to-pdf", "pdf-merge", "room-types-batch", "skill-content-extraction"], "the named list is exactly these tools");
eq(pageUrlOf("image-describe", { imageUrl: "https://img.example-cdn.com/a.jpg" }), "https://img.example-cdn.com/a.jpg", "image-describe: imageUrl");
eq(pageUrlOf("image-describe", { imageUrls: ["https://img.example-cdn.com/b.jpg"] }), "https://img.example-cdn.com/b.jpg", "image-describe: a one-address imageUrls");
eq(pageUrlOf("pdf-merge", { urls: ["https://a.example.com/1.pdf", "https://b.example.com/2.pdf"] }), null, "control: a list of two names no one page");
eq(pageUrlOf("room-types-batch", { urls: ["https://example-r.com/1"] }), "https://example-r.com/1", "room-types-batch: a one-address urls");
eq(pageUrlOf("extract", { imageUrl: "https://example.com/x" }), null, "control: a tool off the list reads url only");
eq(pageUrlOf("extract", { url: "https://example.com/x" }), "https://example.com/x", "control: a tool off the list reads url");
eq(pageUrlOf("image-describe", { url: "https://example.com/x" }), null, "control: a listed tool reads only its named fields");
eq(blockedPagesOf(422, { pageStatus: "blocked", blockedReason: "http_403" }, pageUrlOf("image-describe", { imageUrl: "https://img.example-pics.com/a.jpg" })), [{ domain: "example-pics.com", reason: "http_403" }], "a listed tool's block is recorded for a reason other than robots_txt");

// ---- policy-finder's notReached entries carry their blockedReason -------------
{
  const { notReachedOf } = await import("../src/tools/policy-finder-kit.js");
  const { robotsRefusal } = await import("../src/tools/robots-gate.js");
  eq(notReachedOf("https://example.com/a", Object.assign(new Error("403"), { upstreamStatus: 403 })), { url: "https://example.com/a", reason: "blocked", blockedReason: "http_403" }, "policy-finder: a 403 read is blocked with http_403");
  eq(notReachedOf("https://example.com/a", Object.assign(new Error("401"), { upstreamStatus: 401 })).blockedReason, "http_401", "policy-finder: a 401 read is http_401");
  eq(notReachedOf("https://example.com/a", robotsRefusal({ robotsUrl: "https://example.com/robots.txt", rule: "Disallow: /" })), { url: "https://example.com/a", reason: "robots_disallowed", blockedReason: "robots_txt" }, "policy-finder: a robots refusal is robots_txt");
  eq(notReachedOf("https://example.com/a", Object.assign(new Error("404"), { upstreamStatus: 404 })), { url: "https://example.com/a", reason: "not_found" }, "control: a 404 carries no blockedReason");
  eq(notReachedOf("https://example.com/a", Object.assign(new Error("429"), { upstreamStatus: 429 })), { url: "https://example.com/a", reason: "rate_limited" }, "control: a 429 carries no blockedReason");
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const fields = toolErrorFields(Object.assign(new Error("none read"), { statusCode: 422, notReached: [notReachedOf("https://www.example-pf.com/t", Object.assign(new Error("x"), { upstreamStatus: 403 })), { url: "javascript:alert(1)", reason: "blocked", blockedReason: "http_403" }] }));
  eq(fields.notReached, [{ url: "https://www.example-pf.com/t", reason: "blocked", blockedReason: "http_403" }], "the 422's answer carries notReached, each entry checked");
  eq(blockedPagesOf(422, fields), [{ domain: "example-pf.com", reason: "http_403" }], "and the record reads it");
  eq(toolErrorFields(Object.assign(new Error("x"), { statusCode: 502, notReached: pf.notReached })).notReached, undefined, "control: only a 422 carries the list");
}

// ---- a skill pack's failed steps carry the step's page and reason --------------
{
  const { __test: runner } = await import("../src/tools/skill-runner.js");
  const { ALL_SKILL_PACKS } = await import("../src/skills.js");
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const packIndex = new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p]));
  const blocked = () => Object.assign(new Error("refused"), { statusCode: 422, pageStatus: "blocked", upstreamStatus: 403 });
  const okH = async () => ({ ok: true });
  const part = await runner.runPack("launch-pack", { url: "https://shop.example-launch.com/" }, { packIndex, catalog: {}, inlineHandlers: { "launch-check": async () => { throw blocked(); }, "page-speed": okH, meta: okH, "http-headers": okH } });
  const st = part.steps.find((x) => x.slug === "launch-check");
  eq([st.ok, st.pageStatus, st.blockedReason, st.url], [false, "blocked", "http_403", "https://shop.example-launch.com/"], "a pack's 200: the blocked step names its page and reason");
  ok(part.steps.filter((x) => x.ok).every((x) => !("blockedReason" in x)), "control: a step that answered carries no block");
  eq(blockedPagesOf(200, part), [{ domain: "example-launch.com", reason: "http_403" }], "and the record reads it from the 200");
  let err = null;
  try { await runner.runPack("launch-pack", { url: "https://shop.example-launch2.com/" }, { packIndex, catalog: {}, inlineHandlers: { "launch-check": async () => { throw blocked(); }, "page-speed": async () => { throw blocked(); }, meta: async () => { throw blocked(); }, "http-headers": async () => { throw blocked(); } } }); } catch (e) { err = e; }
  const ef = err ? toolErrorFields(err) : {};
  ok(Array.isArray(ef.failedSteps) && ef.failedSteps.every((x) => x.url === "https://shop.example-launch2.com/" && x.blockedReason === "http_403"), "a pack's error: every failed step carries its page and reason", JSON.stringify(ef.failedSteps));
  eq(blockedPagesOf(err?.statusCode || 0, ef), [{ domain: "example-launch2.com", reason: "http_403" }], "and the record reads it from the error");
  const plain = await runner.runPack("launch-pack", { url: "https://shop.example-launch3.com/" }, { packIndex, catalog: {}, inlineHandlers: { "launch-check": async () => { throw Object.assign(new Error("down"), { statusCode: 502 }); }, "page-speed": okH, meta: okH, "http-headers": okH } });
  ok(!("url" in plain.steps.find((x) => x.slug === "launch-check")), "control: a step that failed for another reason names no page");
}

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
// Who counts: the server's own check, a payer proven to have settled here
// (src/paid-record.js paidRecordProven) or a credits key that has spent.
const PR = await import("../src/paid-record.js");
const SETTLED_LEDGER = "0xabcabcabcabcabcabcabcabcabcabcabcabcabca"; // a paid sale on the loaded ledger
const SETTLED_HERE = "0x5e7713d0000000000000000000000000000000aa"; // a settlement this process saw
const SPENT_KEYS = new Set(["ck_live_SECRETKEYID99"]);
let ledgerLoaded = true;
PR.setPaidRecordLedger({ payerHasPaidSale: (a) => a === SETTLED_LEDGER, salesLedgerLoaded: () => ledgerLoaded });
PR.notePaidSettlement(SETTLED_HERE);
M.setBlockingDomainsCallerCheck({ payer: (a) => PR.paidRecordProven(a), credits: async (k) => SPENT_KEYS.has(k) });
const callers = [
  `payer:${SETTLED_HERE}`, `payer:${SETTLED_LEDGER}`, "credits:ck_live_SECRETKEYID99", // 0-2: settled or spent
  "payer:0x1111111111111111111111111111111111111111", "payer:0x2222222222222222222222222222222222222222", "payer:0x3333333333333333333333333333333333333333", // 3-5: throwaway wallets, never settled
  "ip:198.51.100.7", "credits:ck_live_NEVERSPENT", // 6-7: an address only, a key that has not spent
];
eq(await Promise.all(callers.map((c) => M.callerCounts(c))), [true, true, true, false, false, false, false, false], "who counts: settled payers and a spent key; throwaway wallets, an address and an unspent key do not");
ledgerLoaded = false;
eq([await M.callerCounts(`payer:${SETTLED_LEDGER}`), await M.callerCounts(`payer:${SETTLED_HERE}`)], [false, true], "a ledger not yet loaded proves nobody (no err toward paid); a settlement this process saw still counts");
ledgerLoaded = true;
M.setBlockingDomainsCallerCheck(null);
eq(await M.callerCounts(`payer:${SETTLED_HERE}`), false, "with no check set nobody counts");
M.setBlockingDomainsCallerCheck({ payer: () => { throw new Error("read failed"); }, credits: async () => { throw new Error("read failed"); } });
eq([await M.callerCounts(`payer:${SETTLED_HERE}`), await M.callerCounts("credits:ck_live_SECRETKEYID99")], [false, false], "a check that throws counts nobody");
M.setBlockingDomainsCallerCheck({ payer: (a) => PR.paidRecordProven(a), credits: async (k) => SPENT_KEYS.has(k) });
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
// Throwaway signers cannot list a site: three never-settled wallets, an address and an unspent key.
for (const i of [3, 4, 5, 6, 7]) await call("/tool/blocked", i, "https://example-throwaway.com/x");
// Two settled callers plus three throwaway wallets: still two, not published.
for (const i of [0, 1, 3, 4, 5]) await call("/tool/blocked", i, "https://example-two-plus-throwaway.com/x");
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
ok(!parsed.entries["example-throwaway.com|http_403"], "five callers with no settled paid call on record are not counted at all");
ok(parsed.entries["example-two-plus-throwaway.com|http_403"]?.c?.length === 2 && parsed.entries["example-two-plus-throwaway.com|http_403"]?.p !== true, "two settled callers count as two and three throwaway wallets add nothing", JSON.stringify(parsed.entries["example-two-plus-throwaway.com|http_403"]));
for (const raw of ["198.51.100.7", "0xabcabcabcabcabcabcabcabcabcabcabcabcabca", "abcabcabcabcabcabcabcabcabcabcabcabcabca", "5e7713d", "1111111111", "SECRETKEYID99", "NEVERSPENT", "ck_live", "private/path", "QUERYSECRET", "token=", "deep.example-blocker.com", "ip:", "payer:", "credits:", "test-salt"]) {
  ok(!stored.includes(raw), `no raw identity, path, query or salt stored (${raw})`);
}
for (const e2 of Object.values(parsed.entries)) {
  ok(Object.keys(e2).every((k) => ["d", "r", "f", "l", "c", "p"].includes(k)), "an entry holds only domain, reason, dates, digests and the published mark");
  for (const d of e2.c || []) ok(/^[0-9a-f]{16}$/.test(d), "a kept digest is 16 hex");
}
await new Promise((r) => srv.close(r));
__resetBlockingDomainsForTest();

// ---- the operator route, on and off; never public ---------------------------------
const OP = { "x-operator-token": "op-test-token-blocking" };
async function boot(on) {
  return bootServer({ env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: "op-test-token-blocking", ...(on ? { BLOCKING_DOMAINS: "on" } : { BLOCKING_DOMAINS: "" }) }, stores: `blocking-domains-${on ? "on" : "off"}` });
}
ok(M.BLOCKING_DOMAINS_PATH === "/__operator/blocking-domains.json", "the list's path is an operator path", M.BLOCKING_DOMAINS_PATH);
// Whether an answer body names the seeded blocked domain: a hostname token,
// its leading and trailing dots trimmed and lower-cased, that is the domain or
// one of its subdomains (compared by equality and by a dot-bounded suffix, never
// a substring, which would also match a longer name such as
// notexample-blocker.com).
const BLOCKED_DOMAIN = "example-blocker.com";
const namesBlockedDomain = (body) => (String(body).match(/[a-z0-9.-]+/gi) || []).some((t) => {
  const host = t.toLowerCase().replace(/^\.+|\.+$/g, "");
  return host === BLOCKED_DOMAIN || host.endsWith(`.${BLOCKED_DOMAIN}`);
});
for (const [body, want] of [
  ["example-blocker.com", true], ["Example-Blocker.COM", true], ["see example-blocker.com.", true], ["example-blocker.com..", true],
  ["deep.example-blocker.com", true], ["https://a.b.example-blocker.com/x", true], ["{\"d\":\"example-blocker.com.\"}", true],
  ["notexample-blocker.com", false], ["example-blocker.com.evil.test", false], ["example-blocker.co", false], ["xexample-blocker.com", false], ["", false],
]) ok(namesBlockedDomain(body) === want, `the leak check reads ${JSON.stringify(body)} as ${want ? "naming" : "not naming"} the blocked domain`);
{
  // The handler with no operator check handed in refuses every request: it never publishes.
  const app0 = express();
  app0.get(M.BLOCKING_DOMAINS_PATH, M.createBlockingDomainsRoute());
  app0.get("/denied", M.createBlockingDomainsRoute({ authorized: () => false }));
  app0.get("/allowed", M.createBlockingDomainsRoute({ authorized: () => true }));
  const srv0 = await new Promise((r) => { const x = app0.listen(0, "127.0.0.1", () => r(x)); });
  const b0 = `http://127.0.0.1:${srv0.address().port}`;
  try {
    const bare = await fetch(`${b0}${M.BLOCKING_DOMAINS_PATH}`);
    const bareBody = await bare.text();
    ok(bare.status === 404 && !namesBlockedDomain(bareBody), "the handler with no operator check answers 404 and lists nothing", String(bare.status));
    ok((await fetch(`${b0}/denied`)).status === 404, "a refused operator check answers 404");
    const al = await fetch(`${b0}/allowed`);
    ok(al.status === 200 && /private, no-store/.test(al.headers.get("cache-control") || ""), "control: an accepted operator check answers 200, private and no-store", String(al.status));
  } finally { await new Promise((r) => srv0.close(r)); }
}
{
  const s = await boot(true);
  try {
    ok((await fetch(`${s.url}/api/blocking-domains`)).status === 404, "on: no public route serves the list");
    const anon = await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}`);
    const anonBody = await anon.text();
    ok(anon.status === 404 && !namesBlockedDomain(anonBody), "on: the operator route answers 404 without the token", String(anon.status));
    const wrong = await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}`, { headers: { "x-operator-token": "not-the-token" } });
    ok(wrong.status === 404, "on: a wrong token is the same 404", String(wrong.status));
    const r = await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}`, { headers: OP });
    const j = await r.json();
    ok(r.status === 200 && /private, no-store/.test(r.headers.get("cache-control") || ""), "on: the operator reads the list, private and no-store", String(r.status));
    // The booted server reads the store the record above wrote (BLOCKING_DOMAINS_FILE).
    eq([j.domains, j.minCallers, j.windowDays, j.complete, j.truncated, j.returned, j.matched, j.enabled], [[{ domain: "example-blocker.com", reason: "http_403", firstSeen: today, lastSeen: today }], 3, 30, true, false, 1, 1, true], "on: the stored list with its fields");
    const one = await (await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}?limit=1`, { headers: OP })).json();
    ok(one.returned === 1 && one.complete === true, "limit=1 on one row is complete");
    console.log(`sample answer: ${JSON.stringify(j)}`);
    const bad = await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}?limit=abc`, { headers: OP });
    ok(bad.status === 400, "a limit that is not a number is a 400");
    const routes = await (await fetch(`${s.url}/__operator/routes.json`, { headers: OP })).json();
    ok(JSON.stringify(routes).includes(M.BLOCKING_DOMAINS_PATH), "on: the route is registered on the app, so the operator route check lists it");
    const spec = await (await fetch(`${s.url}/openapi.json`)).json();
    ok(!Object.keys(spec.paths).some((k) => k.includes("blocking-domains")), "on: not on /openapi.json");
    const full = await (await fetch(`${s.url}/llms-full.txt`)).text();
    const short = await (await fetch(`${s.url}/llms.txt`)).text();
    ok(!full.includes("blocking-domains") && !short.includes("blocking-domains"), "on: not on /llms.txt or /llms-full.txt");
    const changelog = await (await fetch(`${s.url}/changelog`)).text();
    ok(!changelog.includes("blocking-domains"), "on: no changelog line offers the list");
    const opv = await (await fetch(`${s.url}/api/gateway-status`, { headers: OP })).json();
    const pub = await (await fetch(`${s.url}/api/gateway-status`)).json();
    const bd = opv.blockingDomains;
    ok(bd && ["pending", "dropped", "failures"].every((k) => Number.isInteger(bd[k])) && bd.maxEntries === 5000 && !("blockingDomains" in pub), `on: the operator view carries the record's counts; the public answer does not (${JSON.stringify(bd)})`);
  } finally { await s.stop(); }
}
{
  const s = await boot(false);
  try {
    ok((await fetch(`${s.url}/api/blocking-domains`)).status === 404, "off: no public route");
    ok((await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}`)).status === 404, "off: the operator route answers 404 without the token");
    const r = await fetch(`${s.url}${M.BLOCKING_DOMAINS_PATH}`, { headers: OP });
    const j = await r.json();
    ok(r.status === 200 && j.enabled === false, "off: the operator reads that the record is off", String(r.status));
    const spec = await (await fetch(`${s.url}/openapi.json`)).json();
    ok(!Object.keys(spec.paths).some((k) => k.includes("blocking-domains")), "off: not on /openapi.json");
  } finally { await s.stop(); }
}

// ---- connector calls: each caller counted as itself, never one loopback caller --
{
  process.env.BLOCKING_DOMAINS = "on";
  process.env.BLOCKING_DOMAINS_FILE = join(dir, "connector.json");
  __resetBlockingDomainsForTest();
  const { stripMcpMarker, openGrantHandle, loopbackGrantOf } = await import("../src/mcp-loopback.js");
  const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
  const { limiterKey } = await import("../src/rate-limit.js");
  const { connectorLimitKey } = await import("../src/mcp-http.js");
  const app2 = express();
  app2.set("trust proxy", 1); // as production: the replay's buyer address is req.ip
  app2.use(stripMcpMarker);
  app2.use(express.json());
  const sockets = new Set();
  // Connector callers: an account key counts once it has spent; an address alone never does.
  M.setBlockingDomainsCallerCheck({ payer: () => false, credits: async (k) => ["ck_one", "ck_two", "ck_same", "ck_three", "ck_four", "ck_five"].includes(k) });
  app2.use(blockingDomainsMiddleware({
    defOf: (req) => (req.path === "/api/conn-blocked" ? { slug: "conn-blocked" } : null),
    inputUrlOf: (req, def) => pageUrlOf(def.slug, req.body),
    callerKeyOf: (req, res) => { sockets.add(req.socket.remoteAddress); return requestCallerKey(req, res, { freeMode: true, clientKey: (r) => limiterKey(r.ip), grantOf: loopbackGrantOf }); },
  }));
  app2.post("/api/conn-blocked", (req, res) => res.status(422).json({ pageStatus: "blocked", blockedReason: "bot_check" }));
  const s2 = await new Promise((r) => { const x = app2.listen(0, "127.0.0.1", () => r(x)); });
  const payCall = createMcpMppLoopback({ port: s2.address().port });
  const def = { slug: "conn-blocked", route: "POST /api/conn-blocked" };
  const replay = (domain, extra) => payCall({ def, params: { url: `https://${domain}/page` }, ...extra });
  // Two callers at two addresses: two.
  await replay("example-two-conn.com", { ip: "198.51.100.10" });
  await replay("example-two-conn.com", { ip: "198.51.100.20" });
  // One caller three times: one.
  for (let i = 0; i < 3; i++) await replay("example-one-conn.com", { ip: "198.51.100.30" });
  // Two signed-in accounts behind one shared address: two; one account from two addresses: one.
  await replay("example-grants.com", { ip: "203.0.113.9", grantHandle: openGrantHandle({ id: "g1", keyId: "ck_one", capUsd: 5 }) });
  await replay("example-grants.com", { ip: "203.0.113.9", grantHandle: openGrantHandle({ id: "g2", keyId: "ck_two", capUsd: 5 }) });
  await replay("example-one-grant.com", { ip: "203.0.113.1", grantHandle: openGrantHandle({ id: "g3", keyId: "ck_same", capUsd: 5 }) });
  await replay("example-one-grant.com", { ip: "203.0.113.2", grantHandle: openGrantHandle({ id: "g4", keyId: "ck_same", capUsd: 5 }) });
  await settle();
  ok(sockets.size === 1 && [...sockets][0].includes("127.0.0.1"), "control: every replay arrived from the one loopback socket", [...sockets].join());
  await flushBlockingDomains();
  const body2 = JSON.parse(readFileSync(process.env.BLOCKING_DOMAINS_FILE, "utf8"));
  const count = (d) => body2.entries[`${d}|bot_check`]?.c?.length ?? null;
  eq([count("example-two-conn.com"), count("example-one-conn.com")], [null, null], "connector callers known only by an address are not counted");
  eq(count("example-grants.com"), 2, "two connector accounts behind one address count as two");
  eq(count("example-one-grant.com"), 1, "one connector account from two addresses counts once");
  // A call the connector serves in process (no HTTP route): counted under the connector's own limit key.
  noteConnectorAnswer({ slug: "page-images", input: { url: "https://example-inproc.com/a" }, status: 422, body: { pageStatus: "blocked", blockedReason: "http_403" }, limitKey: connectorLimitKey("198.51.100.40") });
  noteConnectorAnswer({ slug: "page-images", input: { url: "https://example-inproc.com/b" }, status: 422, body: { pageStatus: "blocked", blockedReason: "http_403" }, limitKey: connectorLimitKey("198.51.100.41", { keyId: "ck_four" }) });
  noteConnectorAnswer({ slug: "page-images", input: { url: "https://example-inproc.com/e" }, status: 422, body: { pageStatus: "blocked", blockedReason: "http_403" }, limitKey: connectorLimitKey("198.51.100.43", { keyId: "ck_five" }) });
  noteConnectorAnswer({ slug: "page-images", input: { url: "https://example-inproc.com/c" }, status: 422, body: { pageStatus: "blocked", blockedReason: "http_403" }, limitKey: connectorLimitKey("198.51.100.40", { keyId: "ck_three" }) });
  noteConnectorAnswer({ slug: "page-images", input: { url: "https://example-inproc.com/d" }, status: 200, body: { pages: [] }, limitKey: connectorLimitKey("198.51.100.42") });
  await settle();
  await flushBlockingDomains();
  const body3 = JSON.parse(readFileSync(process.env.BLOCKING_DOMAINS_FILE, "utf8"));
  ok(body3.entries["example-inproc.com|http_403"]?.p === true, "three in-process connector accounts that have spent publish the domain (an address alone adds nothing)", JSON.stringify(body3.entries["example-inproc.com|http_403"]));
  eq([connectorCallerKey("acct:ck_x"), connectorCallerKey("198.51.100.0")], ["credits:ck_x", "ip:198.51.100.0"], "a connector key reads in the namespace a direct call uses");
  const stored2 = readFileSync(process.env.BLOCKING_DOMAINS_FILE, "utf8");
  for (const raw of ["198.51.100", "203.0.113", "ck_one", "ck_two", "ck_same", "ck_three", "ck_four", "ck_five"]) ok(!stored2.includes(raw), `connector: no raw address or key stored (${raw})`);
  await new Promise((r) => s2.close(r));
  delete process.env.BLOCKING_DOMAINS;
  __resetBlockingDomainsForTest();
}

// ---- the entry ceiling: a flush folds the list in one turn ----------------------
{
  const m = (v) => M.maxEntries({ BLOCKING_DOMAINS_MAX_ENTRIES: v });
  eq([m(undefined), m("20000"), m("10001"), m("10000"), m("100"), m("99"), m("x")], [5000, 10000, 10000, 10000, 100, 5000, 5000], "the entry setting: default 5000, held at the 10,000 ceiling, at least 100");
  const many = Array.from({ length: 12_000 }, (_, i) => ({ domain: `example-cap${i}.com`, reason: "http_403", digest: "a".repeat(16), day: today, window: windowOf(Date.now()) }));
  const folded = foldNotes(null, many, { cap: M.maxEntries({ BLOCKING_DOMAINS_MAX_ENTRIES: "20000" }) });
  ok(Object.keys(folded.entries).length === M.MAX_ENTRIES_CEILING, `a 20000 setting folds at most ${M.MAX_ENTRIES_CEILING} entries`);
}

// ---- the scheduled prune, with no new note ---------------------------------
// An idle list still loses unpublished digests when the window turns and
// every entry 30 days after its last block; nothing is written when nothing changed.
{
  process.env.BLOCKING_DOMAINS_FILE = join(dir, "prune.json");
  __resetBlockingDomainsForTest();
  const W = M.BLOCKING_DOMAINS_WINDOW_DAYS * DAY;
  const t0 = (windowOf(Date.UTC(2026, 11, 11)) + 1) * W + DAY; // a day into a window
  for (const caller of ["c1", "c2", "c3"]) noteBlockedPages([{ domain: "example-pruned.com", reason: "http_403" }], `ip:${caller}`, t0);
  noteBlockedPages([{ domain: "example-half.com", reason: "bot_check" }], "ip:c9", t0);
  await flushBlockingDomains({ now: t0 });
  const read = () => JSON.parse(readFileSync(process.env.BLOCKING_DOMAINS_FILE, "utf8"));
  const before = readFileSync(process.env.BLOCKING_DOMAINS_FILE, "utf8");
  ok(read().entries["example-pruned.com|http_403"]?.p === true && read().entries["example-half.com|bot_check"]?.c?.length === 1, "prune setup: one published entry and one holding a digest");
  const same = await M.pruneBlockingDomains({ now: t0 + DAY });
  ok(same.ok && same.pruned === false && readFileSync(process.env.BLOCKING_DOMAINS_FILE, "utf8") === before, "control: a prune that changes nothing writes nothing");
  // The window turns (29 days on): the unpublished digest is dropped, both entries kept.
  const turn = await M.pruneBlockingDomains({ now: t0 + W - DAY + 1000 });
  const mid = read();
  ok(turn.pruned === true && Array.isArray(mid.entries["example-half.com|bot_check"]?.c) && mid.entries["example-half.com|bot_check"].c.length === 0 && mid.entries["example-pruned.com|http_403"]?.p === true, "an idle window turn drops the old window's digests and keeps both entries", JSON.stringify(mid.entries));
  // 31 days idle: every entry is gone from the store, with no new note.
  const idle = await M.pruneBlockingDomains({ now: t0 + 31 * DAY });
  ok(idle.pruned === true && Object.keys(read().entries).length === 0, "after 31 idle days the stored list holds no entry", JSON.stringify(read().entries));
  ok(M.startBlockingDomainsPrune({ everyMs: 3_600_000 }) === true && M.startBlockingDomainsPrune() === false, "the prune schedule starts once");
  const src = serverSource();
  ok(/if \(blockingDomainsEnabled\(\)\) \{[^]{0,600}startBlockingDomainsPrune\(\);/.test(src), "the server starts the prune schedule while the record is on");
  ok(/setBlockingDomainsCallerCheck\(\{\s*payer: \(address\) => paidRecordProven\(address\),\s*credits: async \(keyId\) => \(_credits \? \(await _credits\.keyHasSpent\(keyId\)\) === true : false\),/.test(src), "the server counts only a payer proven to have settled and a credits key that has spent");
  __resetBlockingDomainsForTest();
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
