// What a listing brings its seller (src/listing-activity.js), on the file
// store, then through a booted server over a made-up index:
//   - what is counted and left out (robots, our tools, repeats, bulk lists,
//     answers to nothing asked, pages of sellers not listed);
//   - what is stored: a seller, a day and two totals, and nothing else;
//   - batching, a failed write, a restart, two processes on one file, retention;
//   - purchases read from the router's record, with no purchase of our own;
//   - the wallet reading, and each case it is left out;
//   - the page and the JSON in every state, and who can read them;
//   - nothing that ranks, routes or grades a seller imports it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { bootServer } from "./lib/boot-server.js";
import { ACTIVITY_DAYS, FULL_FLUSH_MS, KEEP_DAYS, MAX_PENDING, ROWS_MAX, boughtFrom, createListingActivity, payingWalletsOf, sellersIn } from "../src/listing-activity.js";
import { ACTIVITY_PRIVACY, activityJson, activityPointer, activityRows } from "../src/listing-activity-copy.js";
import { createRouterCallStore, rowOf, routerCallsReport } from "../src/router-calls.js";
import { noteRouterRun } from "../src/tools/route-execute.js";
import { createOwnerDetailRoute, createOwnerPageRoute, createOwnerProof, digestOf } from "../src/seller-owner-proof.js";
import { createLimiter } from "../src/rate-limit.js";
import { privacyPage } from "../src/privacy.js";
import { sellerStatusPage } from "../src/seller-status-page.js";
import { SEARCHES_PER_ADDRESS_HOUR } from "../src/ad-audience-copy.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const DIR = mkdtempSync(join(tmpdir(), "listing-activity-"));
const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 28, 12);
const A = "https://a.example", B = "https://b.example", P = "https://shared.example/one";
const KEY = "phc_site", BASE = "https://agent402.test", BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
let files = 0;
const newFile = () => join(DIR, `store-${files++}.json`);
const make = (over = {}) => createListingActivity({ env: {}, pg: false, file: newFile(), now: () => NOW, log: () => {}, viewsCounted: () => true, sellerOfPath: (p) => ({ "/marketplace/seller/a.example": A, "/marketplace/seller/b.example": B })[p] || null, isOurs: async (p) => p === "0xours", aloneOnHost: () => true, ...over });
const who = { asked: "weather", ua: "acme-agent/1.0", address: "192.0.2.1" };
const rows = (...s) => s.map((seller) => ({ seller, slug: "x" }));
const opened = (path, at = BASE) => Buffer.from(JSON.stringify({ event: "$pageview", properties: { token: KEY, $current_url: `${at}${path}`, $pathname: path } }));
const viewer = { ua: BROWSER, address: "192.0.2.1", key: KEY, baseUrl: BASE };
const shownOf = async (x, s) => (await x.view(s)).shown.count;

// ---- What is counted ----
{
  ok(sellersIn([{ seller: A }, { seller: A }, { seller: B }, { seller: "self" }, { seller: "https://us.example", ours: true }, null, {}]).join() === `${A},${B}`, "an answer's outside sellers are each named once; our own rows are not sellers");
  ok(sellersIn(Array.from({ length: ROWS_MAX + 1 }, (_, i) => ({ seller: `https://s${i}.example` }))).length === 0, "an answer past the row bound is a download of the list and names nobody");
  const x = make();
  x.noteShown(rows(A, A, B), who);
  ok(await shownOf(x, A) === 1 && await shownOf(x, B) === 1, "one answer adds one to each seller it names, however many rows it has");
  for (let i = 0; i < 20; i++) x.noteShown(rows(A), who);
  ok(await shownOf(x, A) === 1, "the same address asking again within the hour adds nothing");
  x.noteShown(rows(A), { ...who, address: "192.0.2.2" });
  ok(await shownOf(x, A) === 2, "another address adds one");
  for (const ua of ["Googlebot/2.1", "GPTBot/1.0", "agent402-heartbeat/1.0", "some-crawler/3"]) x.noteShown(rows(A), { ...who, ua, address: `198.51.100.${ua.length}` });
  x.noteShown(rows(A), { ...who, asked: "  ", address: "192.0.2.3" });
  ok(await shownOf(x, A) === 2, "robots, crawlers, our own tools and an answer to nothing asked are left out");
  const y = make();
  for (let i = 0; i < SEARCHES_PER_ADDRESS_HOUR + 40; i++) y.noteShown(rows(`https://s${i}.example`), who);
  ok(Object.keys(y.pendingForTest()).length === SEARCHES_PER_ADDRESS_HOUR, "one address is held to the hour's searches the ad counts use");
  const z = make();
  await z.noteViews(opened("/marketplace/seller/a.example"), viewer);
  await z.noteViews(opened("/marketplace/seller/a.example"), viewer);
  await z.noteViews(opened("/marketplace/seller/a.example"), { ...viewer, address: "192.0.2.2" });
  for (const [b, v] of [[opened("/marketplace/seller/not-listed.example"), viewer], [opened("/tools"), viewer], [opened("/marketplace/seller/b.example", "https://evil.example"), viewer], [opened("/marketplace/seller/b.example"), { ...viewer, ua: "Mozilla/5.0 HeadlessChrome/131.0" }], [Buffer.from("{"), viewer]]) await z.noteViews(b, v);
  const v = await z.view(A);
  ok(v.opened.count === 2 && v.shown.count === 0 && (await z.view(B)).opened.count === 0, "a page open counts once an hour per address; other pages, other sites, robots and a broken body do not");
  const off = make({ env: { LISTING_ACTIVITY: "off" } });
  off.noteShown(rows(A), who);
  const o = await off.view(A);
  ok(o.shown.state === "off" && o.opened.state === "off" && Object.keys(off.pendingForTest()).length === 0, "switched off, nothing is counted and nothing reads as zero");
  ok((await make({ viewsCounted: () => false }).view(A)).opened.state === "off", "with no browser counter, page opens are said to be uncounted, never zero");
}
// ---- What is stored, and when ----
{
  const file = newFile(), x = make({ file });
  for (let i = 0; i < 50; i++) x.noteShown(rows(A, B), { ...who, address: `192.0.2.${i}`, asked: "secret words" });
  ok(!existsSync(file), "an answer writes nothing: the totals wait in memory");
  await x.noteViews(opened("/marketplace/seller/a.example"), viewer);
  await x.flush();
  const text = readFileSync(file, "utf8"), doc = JSON.parse(text);
  ok(JSON.stringify(doc) === JSON.stringify({ since: { shown: "2026-12-28", opened: "2026-12-28", bought: "2026-12-28" }, days: { "2026-12-28": { [A]: [50, 1], [B]: [50, 0] } } }), `the store holds a seller, a day and two totals, and the days counting began (${text})`);
  ok(!/192\.0\.2|secret|weather|acme|iPhone/.test(text), "no address, words or browser is in it");

  const again = make({ file });
  ok(await shownOf(again, A) === 50, "a restarted server reads what the last one stored");
  const other = make({ file });
  again.noteShown(rows(A), who); other.noteShown(rows(A), who);
  await Promise.all([again.flush(), other.flush()]);
  ok(await shownOf(other, A) === 52, "two processes on one store both land");

  let t = NOW;
  const old = make({ file: newFile(), now: () => t });
  old.noteShown(rows(A), who); await old.flush();
  t += (ACTIVITY_DAYS - 1) * DAY; const last = await old.view(A);
  t += DAY; const gone = await old.view(A);
  ok(last.shown.count === 1 && gone.shown.count === 0 && gone.shown.since === "2026-12-28", "a day leaves the window after 30 days; the day counting began stays");
  t = NOW + (KEEP_DAYS + 1) * DAY; const f2 = newFile(), keep = make({ file: f2, now: () => t });
  writeFileSync(f2, JSON.stringify({ since: { shown: "2026-01-01" }, days: { "2026-12-28": { [A]: [1, 0] } } }));
  await keep.flush();
  // The stored file, walked: true when a key or a value anywhere in it is `s`.
  const holds = (v, s) => v === s || (v !== null && typeof v === "object" && Object.entries(v).some(([k, x]) => k === s || holds(x, s)));
  const kept = JSON.parse(readFileSync(f2, "utf8"));
  ok(!holds(kept, A) && holds(kept, "2026-01-01"), "a day past the kept days is deleted");

  const logs = [], bad = make({ file: join(DIR, "store-0.json", "not-a-folder", "x.json"), log: (m) => logs.push(m) });
  writeFileSync(join(DIR, "store-0.json"), "{}");
  bad.noteShown(rows(A), who);
  const r1 = await bad.flush(), r2 = await bad.flush(), v = await bad.view(A);
  ok(r1 === false && r2 === false && Object.keys(bad.pendingForTest()).length === 1 && v.shown.state === "unread", "a write that fails keeps the totals, and the view says it could not read, never zero");
  ok(logs.length === 1 && !logs[0].includes("a.example"), "a failure is logged once, naming no seller");
  const many = make();
  for (let i = 0; i < MAX_PENDING + 5; i++) many.noteShown(rows(`https://s${i}.example`), { ...who, address: `k${i}` });
  ok(Object.keys(many.pendingForTest()).length === MAX_PENDING, "what waits in memory is bounded");
  // A full map frees at the flush that stores it: a seller turned away before it is counted after.
  const late = "https://late.example";
  many.noteShown(rows(late), { ...who, address: "k-late-1" });
  const refused = !Object.keys(many.pendingForTest()).some((k) => k.endsWith(` ${late}`));
  const stored = await many.flush(), emptied = Object.keys(many.pendingForTest()).length;
  many.noteShown(rows(late), { ...who, address: "k-late-2" });
  ok(refused && stored === true && emptied === 0 && Object.keys(many.pendingForTest()).join() === `${new Date(NOW).toISOString().slice(0, 10)} ${late}`, `a full map is emptied by the next flush that stores it, and a new seller then gets a slot (${refused}, ${stored}, ${emptied})`);
  // A full map does not wait for the timer: it asks for a write as it turns a
  // pair away, at most once in FULL_FLUSH_MS, so the next showing is counted.
  let at = NOW;
  const full = make({ now: () => at });
  for (let i = 0; i < MAX_PENDING; i++) full.noteShown(rows(`https://s${i}.example`), { ...who, address: `f${i}` });
  const before = Object.keys(full.pendingForTest()).length;
  full.noteShown(rows(late), { ...who, address: "f-late-1" }); // turned away, and asks for the write (no flush() call, no timer)
  await waitUntil(() => Object.keys(full.pendingForTest()).length === 0);
  full.noteShown(rows(late), { ...who, address: "f-late-2" });
  ok(before === MAX_PENDING && Object.keys(full.pendingForTest()).join() === `${new Date(NOW).toISOString().slice(0, 10)} ${late}` && await shownOf(full, "https://s7.example") === 1 && await shownOf(full, late) === 1, "a full map is written at once, with no timer, and the seller it turned away is counted at its next showing");
  // A map filled again at once is not written again until FULL_FLUSH_MS has passed.
  let writes = 0;
  const calm = make({ now: () => at, log: () => {} });
  const fill = (tag) => { for (let i = 0; i < MAX_PENDING + 3; i++) calm.noteShown(rows(`https://${tag}${i}.example`), { ...who, address: `${tag}${i}` }); };
  const written = async () => { await waitUntil(() => Object.keys(calm.pendingForTest()).length === 0); writes++; };
  fill("a"); await written();
  fill("b"); await new Promise((r) => setTimeout(r, 50));
  const heldBack = Object.keys(calm.pendingForTest()).length === MAX_PENDING;
  at += FULL_FLUSH_MS;
  calm.noteShown(rows("https://one-more.example"), { ...who, address: "one-more" }); await written();
  ok(heldBack && writes === 2, `a map filled again within FULL_FLUSH_MS waits for it (${heldBack}, ${writes} writes)`);
}
// ---- Bought through us ----
{
  const call = (over = {}, run = {}) => rowOf({ at: NOW - DAY, slug: "route-execute", status: 200, charged: true, priceUsd: 0.01, rail: "usdc", network: "eip155:8453", payer: "0xbuyer", run: { kind: "external", seller: A, chain: "eip155:8453", delivered: true, sellerPaid: true, spentUsd: 0.005, ...run }, ...over });
  const count = (list, seller = A, o = {}) => boughtFrom(list, seller, { from: NOW - 30 * DAY, isOurs: async (p) => (p === "0xours" ? true : p === "0xunknown" ? null : false), aloneOnHost: true, ...o });
  ok(await count([call(), call()]) === 2, "a delivered, settled call for an outside buyer counts");
  ok(await count([call({ internal: true }), call({ payer: "0xours" }), call({ payer: "0xunknown" }), call({ payer: null }), call({ charged: false }), call({}, { delivered: false }), call({}, { sellerPaid: false }), call({}, { seller: B }), call({ at: NOW - 31 * DAY }), rowOf({ at: NOW, slug: "route-execute", status: 200, charged: true, payer: "0xbuyer", run: { kind: "own", ok: true, tool: "hash" } })]) === 0, "ours, a buyer we cannot place, uncharged, undelivered, unpaid, another seller's, an old one and our own tool's do not");
  const older = { ...call() }; delete older.sellerKey;
  ok(await count([older]) === 1 && await count([older], A, { aloneOnHost: false }) === 0, "a row that holds the host alone counts only for the one seller on that host");
  const path = call({}, { seller: P });
  ok(path.sellerKey === P && await count([path], P) === 1 && await count([path], "https://shared.example/two") === 0, "a path seller's purchase is recorded under its own key");

  const req = {};
  noteRouterRun(req, { kind: "external", seller: A, chain: "c", delivered: true, sellerPaid: true, spentUsd: 1 });
  noteRouterRun(req, { kind: "external", seller: B, chain: "c", delivered: false, sellerPaid: true, spentUsd: 1 });
  noteRouterRun(req, { kind: "external", seller: B, chain: "c", delivered: true, sellerPaid: true, spentUsd: 1 });
  noteRouterRun(req, { kind: "own", tool: "hash", ok: true });
  ok(req.__routerRun.legs.map((l) => l.seller).join() === `${A},${B}`, "a plan run keeps each seller that delivered, where it kept the last alone");
  const store = createRouterCallStore({ file: join(DIR, "calls.ndjson"), now: () => NOW, pruneEveryMs: 0 });
  store.recordLegs(req.__routerRun.legs); store.record({ slug: "route-execute", status: 404, run: { searched: true } }); await store.flush();
  const kept = await createRouterCallStore({ file: join(DIR, "calls.ndjson"), now: () => NOW, pruneEveryMs: 0 }).rows();
  ok(await count(kept, A) === 1 && await count(kept, B) === 1 && kept.filter((r) => r.leg).every((r) => !("payer" in r)), "a plan run's purchases are stored with no payer and count for each seller");
  ok(routerCallsReport(kept, { fromMs: 0, toMs: NOW + 1, days: 30 }).total === 1, "the operator's report still counts router calls alone");
  const v = await make({ routerRows: async () => [call({ at: NOW - 10 * DAY }), call()] }).view(A);
  ok(v.bought.count === 2 && v.bought.since === "2026-12-18", "counting is dated from the first record the router kept, not from today");
  const down = await make({ routerRows: async () => { throw new Error("x"); } }).view(A);
  ok(down.bought.state === "unread" && down.shown.state === "counted", "an unreadable record is said for that figure alone");
}
// ---- Wallets that paid ----
{
  const W = `0x${"a".repeat(40)}`, snapshot = { asOf: "2026-12-28T06:00:00.000Z", windowSeconds: 604_800, maxCallUsd: 0.75 };
  const read = (o = {}) => payingWalletsOf({ seller: A, payTos: [W], snapshot, aloneOnHost: true, evidence: { [W]: { uniqueBuyers: 3, grossUniqueBuyers: 4, origins: [A] } }, ...o });
  ok(read().count === 4 && read().windowSeconds === 604_800, "one address, this seller's alone, read whole: the board's own count");
  ok(read({ payTos: [W, `0x${"b".repeat(40)}`] }).reason === "no-single-address" && read({ payTos: null }).reason === "no-single-address", "two addresses or none: left out, never added up");
  ok(read({ evidence: { [W]: { uniqueBuyers: 4, origins: [A, B] } } }).reason === "shared-address" && read({ shared: () => true }).reason === "shared-address", "an address other listings are paid at: left out");
  ok([P, "https://shared.example/two"].every((seller) => read({ seller, aloneOnHost: false, evidence: { [W]: { uniqueBuyers: 4, origins: ["https://shared.example"] } } }).reason === "shared-address"), "two sellers on one host: left out for both, since the board names the host alone");
  ok([{ snapshot: { ...snapshot, partial: true } }, { snapshot: { ...snapshot, warming: true } }, { snapshot: null }, { evidence: {} }, { evidence: { [W]: { uniqueBuyers: 0, carried: true, origins: [] } } }].every((o) => read(o).reason === "not-read"), "a partial, missing or carried reading: left out, never zero");
}
// ---- The words ----
const W4 = { count: 3, address: `0x${"a".repeat(40)}`, windowSeconds: 604_800, readAt: "2026-12-28T06:00:00.000Z", maxUsd: 0.75 };
{
  const text = (v) => activityRows(v).map((r) => `${r.label}: ${r.value}. ${r.note}`).join("\n");
  const x = make({ wallets: () => W4 }), zero = await x.view(A);
  const t = text(zero);
  ok((t.match(/: None\./g) || []).length === 3 && (t.match(/Counting since December 28, 2026\./g) || []).length === 3, "nothing yet reads None, with the day counting began");
  ok(/last 7 days: 3\./.test(t) && /not a count of new buyers: some may have paid you before\./.test(t) && /does not show that a buyer came from us/.test(t), "the wallet count carries its real window and what it is not");
  ok(!/\b(?:will|guarantee|soon|rank|score|position|expect)\b/i.test(t), "no promise, and no word on how listings are ordered");
  const j = activityJson(zero);
  ok(j.timesShown.count === 0 && j.timesShown.countingSince === "2026-12-28" && j.walletsThatPaidYourAddress.count === 3 && j.windowDays === 30, "the JSON gives the numbers, each with its day");
  ok(j.pageOpens.means.startsWith("Times this listing's status page was opened in a browser.") && !/this page/i.test(JSON.stringify(j)), "the JSON names the page it counts, since it is read away from it");
  const policy = (v) => { const was = process.env.LISTING_ACTIVITY; if (v) process.env.LISTING_ACTIVITY = v; else delete process.env.LISTING_ACTIVITY; try { return privacyPage(BASE).replace(/\s+/g, " "); } finally { if (was === undefined) delete process.env.LISTING_ACTIVITY; else process.env.LISTING_ACTIVITY = was; } };
  ok(policy().includes(ACTIVITY_PRIVACY) && !policy("off").includes(ACTIVITY_PRIVACY), "the privacy policy says what is kept while it is counted, with seller ads off too, and not when switched off");
  const gone = activityJson({ ...zero, shown: { state: "unread" }, opened: { state: "off" }, wallets: { state: "left-out", reason: "shared-address" } });
  ok(gone.timesShown.count === null && gone.pageOpens.count === null && gone.walletsThatPaidYourAddress.count === null && gone.walletsThatPaidYourAddress.unavailable === "shared-address", "a figure that is not there is null with its reason, never 0");
  ok(Object.keys(activityPointer(A)).join() === "visibleTo,url,note,how" && Object.values(activityPointer(A)).every((v) => typeof v === "string"), "the public record's pointer holds words alone, no count");
}
// ---- Who can read it: the form and the JSON, on their real handlers ----
{
  const SECRET = "s".repeat(40), x = make({ wallets: () => W4 });
  x.noteShown(rows(A), who);
  const record = { origin: A, routable: true, fetchedAt: NOW, toolCount: 1, tools: [], networks: [], routerDispatchReason: "listed_only", legend: {} };
  const proof = createOwnerProof({ readMarker: async (k) => (k === A ? { reputationProof: digestOf(SECRET) } : null), isIndexed: () => true });
  const app = express();
  app.post(/^\/marketplace\/seller\/(.+)$/, express.urlencoded({ extended: false }), createOwnerPageRoute({ ownerProof: proof, limiter: createLimiter("t1", { perMin: 6, perHour: 60 }), sellerOf: (req) => ({ "a.example": A, "b.example": B })[req.params[0]] || null, notHeld: (_q, res) => res.redirect(303, "/none"), render: async ({ key, proven, refused }) => sellerStatusPage(BASE, { ...record, origin: key }, { activity: proven ? { view: await x.view(key) } : { refused } }) }));
  app.get("/api/reputation/owner", createOwnerDetailRoute({ ownerProof: proof, baseUrl: BASE, limiter: createLimiter("t2", { perMin: 6, perHour: 60 }), resolveKey: () => A, readiness: () => ({ ready: true }), detail: async (key) => ({ seller: key, listingActivity: activityJson(await x.view(key)) }) }));
  const srv = app.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (host, secret) => { const r = await fetch(`${base}/marketplace/seller/${host}`, { method: "POST", redirect: "manual", body: new URLSearchParams({ secret }) }); return { status: r.status, cache: r.headers.get("cache-control"), text: await r.text() }; };
  const good = await post("a.example", SECRET), wrong = await post("a.example", "x".repeat(40)), theirs = await post("b.example", SECRET), short = await post("a.example", "x");
  const figures = /<th scope="row">Times shown<\/th>/;
  ok(good.status === 200 && figures.test(good.text) && /no-store/.test(good.cache) && /noindex/.test(good.text), "the owner's secret opens the numbers, on an answer no cache keeps");
  ok([wrong, theirs, short].every((r) => r.status === 403 && !figures.test(r.text) && /role="alert"/.test(r.text) && /aria-describedby="activity-error"/.test(r.text)), "a wrong secret, one for another seller, or none: refused in words, and no number");
  ok(![good, wrong].some((r) => r.text.includes(SECRET) || r.text.includes("x".repeat(40))), "the secret is never printed back");
  ok((await post("c.example", SECRET)).status === 303, "a host that is not listed is sent to its page");
  let limited; for (let i = 0; i < 6; i++) limited = await post("a.example", SECRET);
  ok(limited.status === 429 && !figures.test(limited.text), "tries are limited");
  const api = async (h) => { const r = await fetch(`${base}/api/reputation/owner?seller=a.example`, { headers: h }); return { status: r.status, body: await r.json() }; };
  const yes = await api({ "x-agent402-owner-proof": SECRET }), no = await api({});
  ok(yes.status === 200 && yes.body.listingActivity.timesShown.count === 1 && yes.body.ownerProof.verified === true, "the owner's JSON holds the same numbers");
  ok(no.status === 403 && !JSON.stringify(no.body).includes("timesShown"), "without the secret the JSON refuses");
  await new Promise((r) => srv.close(r));

  const form = sellerStatusPage(BASE, record, { activity: {} });
  ok(!figures.test(form) && /<label for="ss-secret">/.test(form) && /type="password"/.test(form) && /method="post"/.test(form), "the public page holds a labeled form and no number");
  ok(!/id="activity"/.test(sellerStatusPage(BASE, { ...record, succeededBy: B }, { activity: {} })) && !/id="activity"/.test(sellerStatusPage(BASE, record)), "a replaced listing has no such section");
}
// ---- Display only ----
{
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const users = readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".js") && /from "(?:\.\.?\/)+listing-activity(?:-copy)?\.js"/.test(readFileSync(join(root, f), "utf8"))).sort();
  ok(users.join() === "privacy.js,seller-status-page.js,server.js", `only the server, the status page and the privacy policy read it: no ranking, router, reputation or level does (${users.join()})`);
}
// ---- Through a booted server ----
const now = Date.now(), cache = join(DIR, "index.json"), STORE = join(DIR, "served.json");
const lines = [["https://alpha-weather.example", "weather forecast by city"], ["https://beta-news.example", "news headlines"]].map(([origin, d], i) => JSON.stringify([origin, { manifest: { name: `Seller ${i}`, homepage: origin }, tools: [{ seller: origin, method: "GET", route: `/api/t${i}`, slug: `t${i}`, name: d, description: d, category: "data", tags: d.split(" "), price: 0.01, networks: ["eip155:8453"] }], fetchedAt: now - 60_000, source: "manifest", error: null, history: [1, 1, 1], paywall: { at: now - 3_600_000, ms: 90, ok: true, status: 402, url: `${origin}/api/t${i}` } }]));
writeFileSync(cache.replace(/\.json$/, ".ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: lines.length }), ...lines].join("\n") + "\n");
const srv = await bootServer({
  stores: "listing-activity", args: ["--import", "./scripts/lib/analytics-stub-preload.js"],
  env: { ANALYTICS_STUB: "1", POSTHOG_API_KEY: KEY, FREE_MODE: "true", INDEX_CACHE_FILE: cache, INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", SELLER_REPUTATION: "off", SELLER_EYE: "off", ROUTER_WORKERS: "0", LOAD_SHED: "off", LISTING_ACTIVITY_FILE: STORE, TRUST_PROXY_HOPS: "1" },
});
try {
  let ip = 1;
  const get = async (path, { ua = "acme-agent/1.0", ...o } = {}) => { const r = await fetch(srv.url + path, { ...o, headers: { "user-agent": ua, "x-forwarded-for": `192.0.2.${ip++}`, ...o.headers } }); return { status: r.status, headers: r.headers, text: await r.text() }; };
  const json = { "content-type": "application/json" };
  const names = (r) => r.status === 200 && r.text.includes("alpha-weather.example");
  // Each counted surface once: 8 answers that name the first seller.
  const counted = [
    await get("/api/route?q=weather+forecast+by+city&include=external"),
    await get("/api/route?q=weather+forecast+by+city&include=external"), // the same words again: a cached answer to another caller
    await get("/api/route", { method: "POST", headers: json, body: JSON.stringify({ q: "weather forecast by city", include: "external" }) }),
    await get("/api/find?q=alpha-weather"),
    await get("/.well-known/search?q=alpha-weather"),
    await get("/api/index/tools?q=alpha-weather&source=third-party"),
    await get("/marketplace/tools?q=alpha-weather", { ua: BROWSER }),
    await get("/mcp", { method: "POST", headers: { ...json, accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.find", arguments: { task: "alpha-weather" } } }) }),
  ];
  ok(counted.every(names), `each surface that lists outside sellers names it (${counted.map((r) => `${r.status}${names(r) ? "" : "!"}`).join(" ")})`);
  // None of these adds one.
  await get("/api/index"); await get("/api/index?seller=alpha-weather.example"); await get("/api/index/tools?source="); await get("/marketplace", { ua: BROWSER });
  await get("/marketplace/tools?q=alpha-weather"); await get("/api/find?q=alpha-weather&record=false"); await get("/api/route?q=weather+forecast+by+city&include=external", { ua: "Googlebot/2.1" });
  await fetch(`${srv.url}/api/route?q=weather+forecast+by+city&include=external`).then((r) => r.text()); // from this machine
  const page = await get("/marketplace/seller/alpha-weather.example", { ua: BROWSER });
  ok(page.status === 200 && /id="activity"/.test(page.text) && !/Times shown<\/th>/.test(page.text) && /public/.test(page.headers.get("cache-control")), "the served page is public and cached, with the form and no number");
  await get("/e/e/", { ua: BROWSER, method: "POST", headers: { "content-type": "text/plain", "sec-fetch-site": "same-origin" }, body: opened("/marketplace/seller/alpha-weather.example", srv.url) });
  const pub = JSON.parse((await get("/api/index?seller=alpha-weather.example")).text);
  ok(pub.listingActivity?.visibleTo === "owner" && !/timesShown|"count"/.test(JSON.stringify(pub.listingActivity)), "the public record points the owner at the numbers and holds none");
  const refused = await get("/marketplace/seller/alpha-weather.example", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "secret=short" });
  ok(refused.status === 403 && /no-store/.test(refused.headers.get("cache-control")) && /role="alert"/.test(refused.text), "a form with no real secret is refused");
  ok((await get("/marketplace/seller/not-listed.example", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "secret=short" })).status === 303, "a form for a host not listed goes back to its page");
  await srv.stop();
  const stored = existsSync(STORE) ? JSON.parse(readFileSync(STORE, "utf8")) : { days: {} }, today = Object.values(stored.days)[0] || {};
  ok(JSON.stringify(today["https://alpha-weather.example"]) === JSON.stringify([counted.length, 1]), `the last totals are stored at shutdown: ${counted.length} shown and 1 opened (${JSON.stringify(today)})`);
  ok(!/192\.0\.2|weather forecast|acme/.test(JSON.stringify(stored)), "and hold no caller and no words");
} catch (e) { ok(false, `the server run failed: ${String(e?.stack || e).slice(0, 500)}`); } finally { await srv.stop(); rmSync(DIR, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
