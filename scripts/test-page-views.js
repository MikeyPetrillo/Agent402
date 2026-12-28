// The site's page views (src/page-views.js), as the empty ad place and the ads
// order page show them (src/ad-audience.js): what a relayed analytics body adds,
// what is left out, the starting figure of AD_PAGE_VIEWS, when our own daily
// count takes over, and the relay itself, which answers as it did.
//
//   node scripts/test-page-views.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { gzipSync } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { carriesEvents, countedViewer, pageViewsIn, startingPageViews, VIEW_BODY_MAX, VIEW_UNPACKED_MAX, VIEWS_PER_BODY, STARTING_VIEWS_KEEP_DAYS } from "../src/page-views.js";
import { createAdAudience } from "../src/ad-audience.js";
import { AUDIENCE_DAYS, audienceField, audienceSection, VIEWS_PER_ADDRESS_HOUR as CAP } from "../src/ad-audience-copy.js";
import { houseCard } from "../src/search-page.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const KEY = "phc_site", BASE = "https://agent402.test", at = { key: KEY, baseUrl: BASE };
const BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const view = (path = "/", over = {}, base = BASE) => ({ event: "$pageview", properties: { token: KEY, $current_url: `${base}${path}`, $pathname: path, distinct_id: "d", ...over } });
const plain = (x) => Buffer.from(JSON.stringify(x)), n = (b) => pageViewsIn(b, at);

// ---- What a body adds ----
{
  const batch = [view("/"), { ...view("/tools"), event: "$pageleave" }, { ...view("/tools"), event: "$web_vitals" }, view("/tools")];
  ok(await n(plain(view())) === 1 && await n(gzipSync(plain(view()))) === 1, "one page view counts one, plain or gzip");
  ok(await n(plain(batch)) === 2 && await n(gzipSync(plain(batch))) === 2 && await n(plain({ api_key: KEY, batch: [view("/", { token: undefined })] })) === 1 && await n(plain({ data: [view()] })) === 1, "a batch counts its page views alone, in each of its shapes");
  ok(await n(Buffer.from(`data=${encodeURIComponent(plain(view()).toString("base64"))}`)) === 1 && await n(Buffer.from(`data=${encodeURIComponent(JSON.stringify(view()))}`)) === 1, "the older form field is read too, plain or base64");
  ok(await n(plain(Array.from({ length: 500 }, () => view("/", { distinct_id: "x" })))) === VIEWS_PER_BODY, "one body adds at most its share");
  const broken = [Buffer.from("{"), Buffer.from(""), Buffer.from("null"), Buffer.from("[null,1,{}]"), Buffer.from("data="), gzipSync(plain(view())).subarray(0, 40), Buffer.from([0x1f, 0x8b, 1, 2]), Buffer.from([0xff, 0xfe, 0]), plain({ event: "$pageview" }), plain({ event: "$pageview", properties: null }), plain(view("/", { $current_url: "not an address" }))];
  ok((await Promise.all(broken.map(n))).every((x) => x === 0), "a broken body counts nothing and never throws");
  const bomb = gzipSync(Buffer.concat([plain(view()), Buffer.alloc(VIEW_UNPACKED_MAX + 1, 0x20)]));
  ok(bomb.length < 2048 && await n(bomb) === 0, "a small body that unpacks past the limit counts nothing");
  ok(carriesEvents("POST", "e/", Buffer.alloc(VIEW_BODY_MAX)) && !carriesEvents("POST", "e/", Buffer.alloc(VIEW_BODY_MAX + 1)) && !carriesEvents("POST", "e/", Buffer.alloc(0)) && !carriesEvents("POST", "e/", {}), "a body past the size limit is not read");
  ok(["e", "e/", "i/v0/e/", "batch/", "capture/"].every((p) => carriesEvents("POST", p, plain(view()))) && ["flags/", "decide/", "s/", "engage/", "static/array.js"].every((p) => !carriesEvents("POST", p, plain(view()))) && !carriesEvents("GET", "e/", plain(view())), "only the event paths, posted, are read");
  for (const p of ["/revenue", "/revenue/x", "/__operator", "/__operator/seller-ads", "/credits/account", "/credits/thanks", "/r/abc", "/m/abc", "/answers/x", "/sell/manage", "/R/[redacted]"]) ok(await n(plain(view(p))) === 0, `not counted: ${p}`);
  ok((await Promise.all(["/", "/revenues", "/reports", "/credits", "/sell/ads", "/marketplace/tools?utm_source=x"].map((p) => n(plain(view(p)))))).every((x) => x === 1), "CONTROL: public pages are");
  ok(await n(plain(view("/", {}, "https://elsewhere.test"))) === 0 && await n(plain(view("/", { token: "phc_other" }))) === 0 && await n(plain(view("/", { token: undefined }))) === 0 && await pageViewsIn(plain(view()), { key: "", baseUrl: BASE }) === 0, "another site's page, another project's key, no key, and a server with no analytics count nothing");
}
// ---- Whose views ----
ok([BROWSER, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"].every(countedViewer), "a browser is counted");
ok([undefined, "", "node", "curl/8.4.0", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)", "Mozilla/5.0 (Linux; Android 11) Chrome/131.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse", "Mozilla/5.0 (compatible; Agent402-Router/1.0)", "Mozilla/5.0 (X11) Agent402-Fetch/1.0"].every((u) => !countedViewer(u)), "no name, a program, a headless browser, a robot, a page tester and our own tools are not");
// ---- The starting figure ----
const NOW = Date.parse("2026-12-28T15:00:00Z"), GOOD = { count: 41250, from: "2026-11-27", to: "2026-12-26" };
const start = (v, now = NOW) => startingPageViews({ AD_PAGE_VIEWS: typeof v === "string" ? v : JSON.stringify(v) }, now);
{
  ok(JSON.stringify(start(GOOD)) === JSON.stringify({ count: 41250, days: 30, from: "2026-11-27", to: "2026-12-26" }), "a well-formed setting is read, with its days");
  const bad = ["", "x", "[]", "null", "41250", { ...GOOD, count: "41250" }, { ...GOOD, count: 0 }, { ...GOOD, count: -5 }, { ...GOOD, count: 1.5 }, { ...GOOD, count: 1e20 }, { ...GOOD, note: "x" }, { count: 5, from: GOOD.from }, { ...GOOD, from: "2026-11-31" }, { ...GOOD, from: "27.11.2026" }, { ...GOOD, to: "2026-12-26T00:00:00Z" }, { ...GOOD, from: "2026-12-26", to: "2026-11-27" }, { ...GOOD, from: "2026-12-22" }, { ...GOOD, from: "2026-11-01" }];
  ok(bad.every((v) => start(v) === null) && startingPageViews({}, NOW) === null, "anything else is ignored: a wrong shape, count or date, a span under 7 days or over 30, or unset");
  ok(start({ ...GOOD, from: "2026-12-01", to: "2026-12-28" }) === null && start({ ...GOOD, from: "2026-12-05", to: "2027-01-01" }) === null && start({ ...GOOD, from: "2026-12-01", to: "2026-12-27" })?.days === 27, "a last day that has not ended, or is ahead, is ignored; yesterday is not");
  const end = Date.parse("2026-12-26T00:00:00Z"), D = 86_400_000;
  ok(start(GOOD, end + STARTING_VIEWS_KEEP_DAYS * D + D - 1) && start(GOOD, end + (STARTING_VIEWS_KEEP_DAYS + 1) * D) === null, "it is shown to the 35th day after its last, and not past it");
  ok([0, 1, 2, 3, 4].every((late) => { const began = end + late * D, held = began + (AUDIENCE_DAYS + 1) * D + 2 * 3_600_000; return start(GOOD, held); }), "its life covers 30 full counted days, and the hours to read them, for a count that began up to four days after its last");
}
// ---- The figure, and the switchover ----
{
  const T0 = Date.parse("2027-01-10T14:00:00Z"), D = 86_400_000, day = (i) => new Date(T0 - i * D).toISOString().slice(0, 10);
  const make = (over = {}) => {
    const w = { t: T0, added: [], days: {}, logs: [], env: { ...process.env, SELLER_ADS: "on", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x", EMAIL_FROM: "a@x.test", RESEND_API_KEY: "re_x", AD_PAGE_VIEWS: JSON.stringify(GOOD) } };
    w.a = createAdAudience({ readSales: async () => ({ calls: 4224, wallets: 260 }), salesSince: async () => 0, readSearchDays: async () => ({}), countSearch: () => {}, readViewDays: async () => w.days, countViews: (x) => w.added.push(x), markCounting: () => {}, env: w.env, now: () => w.t, log: (m) => w.logs.push(m), ...over });
    return w;
  };
  const counted = async (k, set) => { const w = make(); if (set === null) delete w.env.AD_PAGE_VIEWS; else if (set) w.env.AD_PAGE_VIEWS = set; w.days = Object.fromEntries(Array.from({ length: k }, (_, i) => [day(i), { counting: true, views: i === 0 ? 9999 : 100 }])); await w.a.refresh(); return w.a.current().pageViews; };
  // One day over: the counter's first day is a part day, and today is not over.
  const six = await counted(8, null), seven = await counted(9, null), all = await counted(40, null);
  const held = [await counted(8), await counted(9), await counted(31)], over = await counted(32);
  const PAST = JSON.stringify({ count: 6581, from: "2026-11-01", to: "2026-11-30" }), past = [await counted(8, PAST), await counted(9, PAST), await counted(31, PAST)];
  ok(held.every((v) => v.source === "analytics" && v.count === 41250 && v.days === 30 && v.from === GOOD.from && v.to === GOOD.to && !v.readAt), "while the entered figure is valid it is given with its own dates, at 6, 7 and 29 full days of our own count");
  ok(over.source === "own count" && over.count === 3000 && over.days === 30 && over.from === day(30) && over.to === day(1), "at 30 full days our own count takes its place, over the same number of days");
  ok(past[0] === undefined && past[1].source === "own count" && past[1].days === 7 && past[1].from === day(7) && past[2].days === 29, "past the entered figure's life our own count is given from 7 full days, with its days");
  ok(six === undefined && seven.source === "own count" && seven.count === 700 && seven.days === 7 && seven.from === day(7) && seven.to === day(1) && seven.readAt, "with no entered figure our own count is given from 7 full days: not today, nor the part day it began");
  ok(all.days === 30 && all.count === 3000, "and it grows to 30");
  const gap = make(); gap.days = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [day(i), { counting: i !== 4, views: 100 }])); delete gap.env.AD_PAGE_VIEWS; await gap.a.refresh();
  ok(gap.a.current().pageViews === undefined, "a day not counted is not bridged");
  const old = make(); old.t = Date.parse("2027-02-01T00:30:00Z"); await old.a.refresh(); const none = make(); delete none.env.AD_PAGE_VIEWS; await none.a.refresh();
  ok(!("pageViews" in old.a.current()) && !("pageViews" in none.a.current()) && old.a.current().paidCalls.count === 4224, "with neither, there is no page view figure and the others stay");
  const away = make({ readViewDays: async () => { throw new Error("store away"); } }); await away.a.refresh();
  const alone = make({ readViewDays: async () => { throw new Error("store away"); } }); delete alone.env.AD_PAGE_VIEWS; await alone.a.refresh();
  ok(away.a.current().pageViews.source === "analytics" && away.logs.length === 1 && !("pageViews" in alone.a.current()) && alone.logs.length === 1, "a count that cannot be read is logged, and shows nothing but a valid entered figure");

  // What the surfaces say.
  const w = make(); await w.a.refresh(); const f = w.a.current(), api = audienceField(f), html = audienceSection(f), box = houseCard({ price: "$10", days: 7, href: "/sell/ads", audience: { ...f, toolSearches: { count: 900, days: 30 } } });
  ok(box.match(/<dt>[^<]*/g).join() === "<dt>page views, Nov 27 to Dec 26,<dt>tool searches,<dt>paid calls,<dt>paying wallets" && /<dd>41,250</.test(box) && box.includes(">Whole site, last 30 days unless noted, by agents and people. Not a promise of ad views.<"), "the box gives page views first, the entered figure with its dates, and the line under them says the rest are the last 30 days");
  const boxOf = (audience) => houseCard({ price: "$10", days: 7, href: "/x", audience });
  ok(/<dt>page views, Jan 3 to Jan 9</.test(boxOf({ ...f, pageViews: seven })) && /last 30 days unless noted/.test(boxOf({ ...f, pageViews: seven })), "our own count over fewer days than the rest names its days");
  ok(/<dt>page views</.test(boxOf({ ...f, pageViews: over })) && boxOf({ ...f, pageViews: over }).includes(">Whole site over the last 30 days, by agents"), "once it covers the same 30 days, the line says them for all");
  ok(/<dt>tool searches, last 9 days</.test(boxOf({ ...f, toolSearches: { count: 5, days: 9 } })) && boxOf({ pageViews: f.pageViews }).includes(">Whole site, by agents"), "a search count over fewer days says how many, and the line names no days that no figure has");
  ok(/<h2>How much this site is used</.test(html) && /<b>Page views: 41,250<\/b> in the 30 full days from 2026-11-27 to 2026-12-26 \(UTC\)\./.test(html) && /entered by hand\./.test(html) && /not people/.test(html) && /our own visits/.test(html) && !/Read undefined/.test(html), "the order page says what the starting figure is, and where it is from");
  ok(Object.keys(api)[2] === "pageViews" && api.pageViews.source === "analytics" && /entered by hand/.test(api.pageViews.includes) && /entered by hand/.test(audienceField({ pageViews: seven }).pageViews.includes) === false && /private pages/.test(audienceField({ pageViews: seven }).pageViews.leavesOut) && !/Read undefined/.test(audienceSection({ pageViews: seven })), "the API says the same, and our own count carries its own words");
  ok(/<h2>How much this site is used</.test(audienceSection({ paidCalls: f.paidCalls })), "CONTROL: with no page view figure the heading is the same");

  // Counting.
  const c = make(), who = { ua: BROWSER, address: "192.0.2.1", ...at };
  await c.a.noteViews(plain([view(), view("/tools")]), who); await c.a.noteViews(plain(view()), { ...who, ua: "Googlebot/2.1" }); await c.a.noteViews(Buffer.from("{"), who);
  ok(c.added.join() === "2", "a browser's views are added once; a robot's and a broken body's are not");
  for (let i = 0; i < CAP + 30; i++) await c.a.noteViews(plain(view()), who);
  const sum = () => c.added.reduce((a, b) => a + b, 0), mine = sum(); await c.a.noteViews(plain(view()), { ...who, address: "192.0.2.2" });
  ok(mine === CAP && sum() === CAP + 1, "one address adds at most its hour's share; another counts on its own");
  const off = make(); off.env.SELLER_ADS = "off"; await off.a.noteViews(plain(view()), who); const boom = make({ countViews: () => { throw new Error("x"); } });
  ok(off.added.length === 0 && await boom.a.noteViews(plain(view()), who) === undefined, "with ads off nothing is counted, and a counter that fails is contained");
}
// ---- Through the relay ----
const DATA = mkdtempSync(join(tmpdir(), "page-views-"));
const srv = await bootServer({
  stores: "page-views", args: ["--import", "./scripts/lib/analytics-stub-preload.js"],
  env: { ANALYTICS_STUB: "1", FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", POSTHOG_API_KEY: KEY, SELLER_ADS: "on", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub", EMAIL_FROM: "ads@agent402.test", RESEND_API_KEY: "re_stub", STATS_DB_DIR: DATA },
});
try {
  const here = (path = "/") => view(path, {}, srv.url);
  const rows = () => { const db = new DatabaseSync(join(DATA, "agent402-stats.db"), { readOnly: true }); try { return db.prepare("SELECT * FROM daily_upstream_calls WHERE upstream = 'page-view'").all(); } finally { db.close(); } };
  const views = () => { try { return Number(rows().find((r) => r.caller === "views")?.n || 0); } catch { return 0; } };
  const post = async (body, { path = "/e/e/?compression=gzip-js", ...h } = {}) => { const r = await fetch(`${srv.url}${path}`, { method: "POST", body, headers: { "content-type": "text/plain", "user-agent": BROWSER, "x-forwarded-for": "192.0.2.10", "sec-fetch-site": "same-origin", ...h } }); return { status: r.status, body: await r.text() }; };
  const z = gzipSync(plain([here("/"), here("/tools")]));
  const first = await post(z);
  ok(first.status === 200 && JSON.parse(first.body).bytes === z.length, "the relay answers what the analytics host said, and passed the body on unchanged");
  await post(plain(here("/search")), { path: "/e/e/" });
  // None of these add one, and each is answered as ever.
  const big = Buffer.concat([plain(here()), Buffer.alloc(VIEW_BODY_MAX, 0x20)]);
  const others = [await post(plain(here("/revenue"))), await post(plain(here("/__operator"))), await post(Buffer.from("{broken")), await post(big), await post(plain(here()), { "user-agent": "Mozilla/5.0 HeadlessChrome/131.0" }), await post(plain(here()), { "sec-fetch-site": "cross-site" }), await post(plain(here()), { path: "/e/flags/" })];
  ok(others.every((r) => r.status === 200), "a body that is not counted is relayed all the same");
  ok((await post(plain(here()), { path: "/e/e/?stub=500" })).status === 500, "an answer of 500 is passed on");
  const local = await fetch(`${srv.url}/e/i/v0/e/`, { method: "POST", body: plain(here()), headers: { "user-agent": BROWSER } }); await local.arrayBuffer();
  await post(plain(here("/last")), { "x-forwarded-for": "192.0.2.11" });
  await waitUntil(async () => views() >= 4, { stepMs: 250, deadlineMs: 30_000 }).catch(() => null); await new Promise((r) => setTimeout(r, 1_500));
  ok(local.status === 200 && views() === 4, `four views were counted: not a left-out page, a broken or oversized body, a headless browser, another site's page, a flag check, a failed relay or a local call (${views()})`);
  const kept = JSON.stringify(rows());
  ok(rows().every((r) => ["views", "counting"].includes(r.caller)) && !/192\.0\.2|iPhone|127\.0\.0\.1|\/tools|"d"/.test(kept), "what is kept is a number for the day: no page, address, browser or id");
  await waitUntil(async () => rows().some((r) => r.caller === "counting"), { stepMs: 500, deadlineMs: 60_000 }).catch(() => null);
  ok(rows().some((r) => r.caller === "counting"), "the day is marked as counted");
} finally { await srv.stop(); rmSync(DATA, { recursive: true, force: true }); }

console.log(`\ntest-page-views: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
