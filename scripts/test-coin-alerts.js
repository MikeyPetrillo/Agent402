#!/usr/bin/env node
// Coin price alerts (src/coin-alerts.js, POST /api/coin-alert), offline: the
// store with an injected clock, price source, sender and URL check; the real
// fetch guard for private targets; the listing switch; and FREE_MODE boots with
// and without the source's key. The shared store's own rules (caps, settling,
// the delivery turn) are scripts/test-price-webhooks.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonDocument } from "../src/json-document.js";
import { createCoinAlerts, CHECK_EVERY_MS, checkEveryMs, __resetSeenCoins, SLOW_EVERY_MS, DARK_MS, MAX_COINS, MAX_IDS_CHARS, READS_PER_CHECK, readGroups, CANCEL_PATH, EVENT_CROSSED } from "../src/coin-alerts.js";
import { verifySignature, SIGNATURE_HEADER, DELIVERY_HEADER, RETRY_DELAYS_MS, PREPARING_WINDOW_MS, ownerDigest } from "../src/price-webhooks.js";
import { createMemoryLimits } from "../src/shared-limits.js";
import { coinAlertsEnabled, coinAlertsRun, COIN_ALERT_DAYS, COIN_ALERT_SLUG } from "../src/coin-alert-switch.js";
import { COIN_ALERT_TOOLS } from "../src/tools/coin-alert-kit.js";
import { makePriceWebhookHandler } from "../src/tools/price-webhook-kit.js";
import { cgTake, cgUnknownToday, resetCgRateLimit } from "../src/tools/coingecko-rate.js";
import { hasLastingEffect } from "../src/lasting-effect-slugs.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); pass++; };
const refuses = async (fn, status, re, m) => {
  let err = null; try { await fn(); } catch (e) { err = e; }
  ok(err?.statusCode === status && re.test(err.message), `${m} (${err ? `${err.statusCode} ${err.message}` : "no refusal"})`);
};
process.env.COINGECKO_DAILY_MAX = "30000"; // checks every five minutes fit inside this day
const dir = mkdtempSync(join(tmpdir(), "coin-alerts-"));
const KEY = "a-signing-key-for-the-test";
const URL1 = "https://hooks.buyer.test/h";
let n = 0;
function rig({ status = () => 200, ...rest } = {}) {
  const file = join(dir, `s${++n}.json`);
  const real = createJsonDocument({ name: null, file, log: () => {} });
  const r = { clock: { t: Date.UTC(2026, 11, 5, 12) }, sent: [], reads: [], usd: { bitcoin: 90_000 }, down: false, downWrites: false, source: null, file };
  const doc = { read: async (o) => (r.down ? { ok: false } : real.read(o)), update: async (...a) => (r.down || r.downWrites ? { ok: false } : real.update(...a)) };
  r.make = () => createCoinAlerts({
    doc, now: () => r.clock.t, env: { PRICE_WEBHOOK_SIGNING_KEY: KEY }, baseUrl: () => "https://tools.test", log: () => {}, deliveriesOn: () => true, settleRetryDelaysMs: [], attemptTimeoutMs: 200,
    checkUrl: async () => {}, send: async (url, init) => { r.sent.push({ url, ...init }); return status(r.sent.length); },
    read: async (ids) => { r.reads.push(ids); if (r.source) return r.source(ids); return Object.fromEntries(ids.filter((i) => i in r.usd).map((i) => [i, { usd: r.usd[i], last_updated_at: r.clock.t / 1000 }])); }, ...rest,
  });
  r.ca = r.make();
  r.body = () => JSON.parse(readFileSync(file, "utf8"));
  r.alert = (o = {}) => r.ca.register({ coin: "bitcoin", level: 100_000, url: URL1, ...o }, { registrant: `payer:${++n}` });
  r.next = async () => { r.clock.t += CHECK_EVERY_MS; return r.ca.run(); };
  return r;
}
setInterval(() => {}, 1_000); // the delivery cut-off timer holds no process open
const answer = (status) => ({ status });

try {
  { // Nobody has an alert; then one fires once.
    const r = rig({ status: () => answer(200) });
    eq([await r.next(), r.reads.length], [{ checked: { none: true } }, 0], "no alert: no source read");
    const a = await r.alert();
    eq([a.coin, a.level, a.registered, Date.parse(a.expiresAt) - r.clock.t], ["bitcoin", 100_000, true, COIN_ALERT_DAYS * 86_400_000], "an alert is answered with its coin, level and life");
    await r.alert({ coin: "bitcoin", level: 80_000 });
    r.usd.ethereum = 3_000; await r.alert({ coin: "ethereum", level: 4_000 });
    r.reads.length = 0;
    await r.next();
    eq([r.reads, r.sent.length], [[["bitcoin", "ethereum"]], 0], "one read asks for every watched coin, and a level not crossed sends nothing");
    r.clock.t += 60_000; await r.ca.run();
    eq(r.reads.length, 1, "a run before the next check reads nothing");
    r.usd.bitcoin = 101_234.5;
    await r.next();
    eq(r.sent.length, 1, "a crossed level sends one POST");
    const msg = JSON.parse(r.sent[0].body);
    eq([msg.type, msg.id, msg.coin, msg.level, msg.direction], [EVENT_CROSSED, a.id, "bitcoin", 100_000, "up"], "that says which level was crossed and which way");
    ok(!/101234|101,234|"price"|"usd":/.test(r.sent[0].body) && /Powered by CoinGecko/.test(msg.credit), "carries the credit and never the price");
    ok(verifySignature(a.secret, r.sent[0].headers[SIGNATURE_HEADER], r.sent[0].body, { now: r.clock.t }), "and verifies with the alert's secret");
    ok(!/90000|101234/.test(readFileSync(r.file, "utf8")), "no price is stored");
    r.usd.bitcoin = 90_000; await r.next(); r.usd.bitcoin = 102_000; await r.next();
    eq([r.sent.length, Object.keys(r.body().subs).length], [1, 2], "a delivered alert is gone and never fires again");
    r.usd.bitcoin = 79_000; await r.next();
    eq(JSON.parse(r.sent[1]?.body || "{}").direction, "down", "a fall past a level reads down");
  }
  { // A receiver that fails, and a restart between the crossing and the POST.
    let code = 500;
    const r = rig({ status: () => (code === 0 ? new Promise(() => {}) : answer(code)) });
    await r.alert();
    r.usd.bitcoin = 100_500;
    await r.next();
    eq([r.sent.length, r.body().queue.length], [1, 1], "a POST answered 500 is kept for a retry");
    r.ca = r.make(); // restart
    code = 0; r.clock.t += RETRY_DELAYS_MS[0]; await r.ca.run();
    eq([r.sent.length, r.body().queue.length], [2, 1], "a receiver that never answers is cut off and retried, after a restart too");
    code = 200; r.clock.t += RETRY_DELAYS_MS[1]; await r.ca.run();
    eq([r.sent.length, new Set(r.sent.map((s) => s.headers[DELIVERY_HEADER])).size, r.body().queue.length], [3, 1, 0], "every attempt carries one delivery id, and the accepted one ends it");
    code = 500; r.usd.bitcoin = 90_000; await r.alert(); r.usd.bitcoin = 100_500; await r.next();
    for (const d of RETRY_DELAYS_MS) { r.clock.t += d; await r.ca.run(); }
    eq([r.sent.length, r.body().subs], [3 + RETRY_DELAYS_MS.length + 1, {}], "a POST never accepted is dropped after every attempt, with its alert");
  }
  { // Checks stay inside their share of the day, whatever is watched.
    const perDay = (groups, screens) => groups * (86_400_000 / checkEveryMs(groups, { screens }));
    eq([240, 2400, 24_000].map((x) => perDay(1, x) <= x / 4 && perDay(4, x) <= x / 4), [true, true, true], "one alert or many, a day of checks reads at most a quarter of what the paid tools share");
    eq(checkEveryMs(1, { screens: 2400 }), CHECK_EVERY_MS, "a day with room checks every few minutes");
  }
  { // Two server processes over one store: a burst split between them reads a price only for the room there is.
    const env = { PRICE_WEBHOOK_SIGNING_KEY: KEY, PRICE_WEBHOOK_MAX_PER_PAYER: "2" };
    const limits = createMemoryLimits();
    const r = rig({ env, limits, limitsOn: true });
    const other = r.make();
    const burst = (who) => Promise.allSettled(Array.from({ length: 12 }, (_, i) => (i % 2 ? other : r.ca).register({ coin: "bitcoin", level: 100_000, url: URL1 }, { registrant: who })));
    const at = await burst("payer:split");
    eq([at.filter((x) => x.status === "fulfilled").length, r.reads.length, at.filter((x) => x.status === "rejected").every((x) => x.reason?.statusCode === 409)], [2, 2, true], "twelve sent at once to two processes read a price only for the two there is room for");
    await new Promise((done) => setTimeout(done, 5));
    const name = "ca-preparing";
    const left = await Promise.all(["payer:split"].map((who) => limits.windowRead(name, ownerDigest(KEY, who), { windowMs: PREPARING_WINDOW_MS })));
    eq(left.map((x) => x.sum), [0], "nothing is left counted once the registrations have ended");
    const before = r.reads.length;
    const pair = await Promise.allSettled([r.ca, other].map((ca) => ca.register({ coin: "bitcoin", level: 100_000, url: URL1 }, { registrant: "payer:pair" })));
    eq([pair.filter((x) => x.status === "fulfilled").length, r.reads.length - before], [2, 2], "control: a payer with room for two, one sent to each process, keeps both");
    // A shared store that does not answer leaves each process its own count: nobody with room is refused.
    const warn = console.warn; console.warn = () => {};
    const down = { windowAdd: async () => ({ ok: false, error: "down" }), windowRemove: async () => { throw new Error("down"); } };
    const q = rig({ env, limits: down, limitsOn: true });
    const kept = await Promise.allSettled(Array.from({ length: 2 }, () => q.ca.register({ coin: "bitcoin", level: 100_000, url: URL1 }, { registrant: "payer:down" })));
    console.warn = warn;
    eq(kept.filter((x) => x.status === "fulfilled").length, 2, "a shared store that does not answer refuses nobody with room");
  }
  { // A refused registration spends no source read.
    const r = rig({ env: { PRICE_WEBHOOK_SIGNING_KEY: KEY, PRICE_WEBHOOK_MAX_PER_PAYER: "2" } });
    const one = () => r.ca.register({ coin: "bitcoin", level: 100_000, url: URL1 }, { registrant: "payer:same" });
    await one(); await one();
    const before = r.reads.length;
    const e = await one().then(() => null, (x) => x);
    eq([e?.statusCode, r.reads.length - before], [409, 0], "a payer at its cap is refused before any price is read");
    const many = r.reads.length;
    const at = await Promise.allSettled(Array.from({ length: 12 }, () => r.ca.register({ coin: "bitcoin", level: 100_000, url: URL1 }, { registrant: "payer:burst" })));
    eq([at.filter((x) => x.status === "fulfilled").length, r.reads.length - many], [2, 2], "twelve sent at once read a price only for the two there is room for");
    let before2 = r.reads.length;
    { // Nobody is refused for how many new coins others looked up.
      const coins = Array.from({ length: 12 }, (_, i) => `coin-${i}`);
      for (const c of coins) r.usd[c] = 5;
      const kept = await Promise.allSettled(coins.map((c, i) => r.ca.register({ coin: c, level: 6, url: URL1 }, { registrant: `payer:many-${i}` })));
      eq(kept.filter((x) => x.status === "fulfilled").length, 12, "twelve buyers of twelve new coins at once are all kept");
      r.usd["coin-late"] = 5;
      eq((await r.ca.register({ coin: "coin-late", level: 6, url: URL1 }, { registrant: "payer:late" })).registered, true, "and so is the next buyer");
      before2 = r.reads.length;
    }
    await r.alert();
    eq(r.reads.length - before2, 1, "control: another payer's alert reads the price once");
    r.clock.t += COIN_ALERT_DAYS * 86_400_000 + 1;
    eq((await one()).registered, true, "alerts that ended do not count against the payer");
  }
  { // Crossed, written, and the process ended before any POST.
    const r = rig({ status: () => answer(200) });
    await r.alert(); r.usd.bitcoin = 100_500; r.clock.t += CHECK_EVERY_MS;
    eq((await r.ca.check()).fired, 1, "the crossing is written before anything is sent");
    r.ca = r.make(); r.usd.bitcoin = 90_000; await r.ca.run();
    eq(r.sent.length, 1, "and a new process sends it, though the price has gone back");
    // An alert crossed in its last minutes still gets its retries.
    await r.alert(); r.clock.t += COIN_ALERT_DAYS * 86_400_000 - CHECK_EVERY_MS - 60_000; r.usd.bitcoin = 100_500; await r.ca.check().then(() => 0);
    r.clock.t += 2 * CHECK_EVERY_MS; await r.ca.run();
    eq(r.sent.length, 2, "an alert crossed just before it ends is still delivered");
    r.usd.bitcoin = 90_000; await r.alert(); r.clock.t += COIN_ALERT_DAYS * 86_400_000 + 1; r.usd.bitcoin = 100_500; await r.ca.run();
    eq([r.sent.length, r.body().subs], [2, {}], "one that has ended does not fire and is removed");
  }
  { // The store is down.
    const r = rig({ status: () => answer(200) });
    await r.alert(); r.reads.length = 0; r.usd.bitcoin = 100_500;
    r.down = true; await r.next();
    r.down = false; r.downWrites = true; await r.next();
    eq([r.reads.length, r.sent.length], [0, 0], "a store that cannot be read or written spends no source read");
    await refuses(() => r.alert(), 503, /nothing was registered/, "and a new alert is refused with nothing kept");
    r.downWrites = false; r.reads.length = 0;
    r.source = async () => { r.downWrites = true; return { bitcoin: { usd: 100_500, last_updated_at: r.clock.t / 1000 } }; };
    await r.next(); // read, then the write of the crossing fails
    r.source = null; r.downWrites = false; r.usd.bitcoin = 90_000; r.reads.length = 0;
    const late = await r.alert({ level: 95_000 }); r.reads.length = 0;
    r.clock.t += 60_000; await r.ca.run(); await r.ca.run();
    eq([r.sent.length, r.reads.length], [1, 0], "a crossing the store could not take is written on the next run, from the same reading");
    ok(r.body().subs[late.id] && !r.body().subs[late.id].fired, "and that old reading never fires an alert made after it");
  }
  { // A source that answers nothing, or nonsense.
    const r = rig({ status: () => answer(200) });
    await r.alert();
    const at = () => r.clock.t / 1000;
    for (const bad of [null, [], {}, "x", { bitcoin: null }, { bitcoin: { usd: null, last_updated_at: at() } }, { bitcoin: { usd: "100500", last_updated_at: at() } }, { bitcoin: { usd: -5, last_updated_at: at() } }, { bitcoin: { usd: 0, last_updated_at: at() } }, { bitcoin: { usd: 100_500 } }, { bitcoin: { usd: 100_500, last_updated_at: at() - 86_400 } }]) { r.source = async () => bad; await r.next(); }
    r.source = async () => { throw new Error("upstream down"); }; await r.next();
    eq(r.sent.length, 0, "no, null, old or unusable price never fires an alert");
    r.source = null; r.usd.bitcoin = 9_999_999; await r.next();
    r.usd.bitcoin = 90_000; await r.next();
    eq(r.sent.length, 0, "a price far past the level in one read only is not believed");
    r.usd.bitcoin = 200_000; await r.next(); await r.next();
    eq(r.sent.length, 1, "control: in two reads running it is");
    await r.alert({ level: 300_000 }); r.source = async () => ({});
    let threw = 0; for (let t = 0; t <= DARK_MS + 2 * CHECK_EVERY_MS; t += CHECK_EVERY_MS) await r.next().catch(() => { threw++; });
    ok(threw >= 1 && threw <= 3, `a source with nothing usable for ${DARK_MS / 60_000} minutes throws for the alarm (${threw})`);
    const gone = rig(); gone.usd.delisted = 1; await gone.alert({ coin: "delisted", level: 2 }); delete gone.usd.delisted;
    for (let t = 0; t <= 2 * DARK_MS; t += CHECK_EVERY_MS) await gone.next();
    ok(gone.reads.at(-1).includes("bitcoin"), "a watched coin that loses its price alone never throws");
    await refuses(() => r.alert(), 503, /gave no prices/, "an empty answer refuses nothing as unknown: retry");
    ok(!cgUnknownToday("coin", "bitcoin"), "and no crypto tool remembers the coin as unknown");
    r.source = async () => ({ bitcoin: { usd: 1, last_updated_at: r.clock.t / 1000 } });
    await refuses(() => r.alert({ coin: "no-such-coin" }), 422, /not a coin id/, "an unknown coin is refused");
    __resetSeenCoins();
    r.source = async () => ({ bitcoin: { usd: null } });
    await refuses(() => r.alert(), 422, /no current price/, "and one with no price");
    const asked = r.reads.length;
    await refuses(() => r.alert(), 422, /no current price/, "asked again");
    eq(r.reads.length, asked, "a coin the source had no price for is not read again for each refused alert");
    __resetSeenCoins();
  }
  { // The day's read budget: the poller stops at the reserve, then reads hourly.
    const r = rig(); let took = 0;
    await r.alert(); // before the key: no id list is read
    process.env.COINGECKO_API_KEY = "test-not-a-key"; process.env.COINGECKO_DAILY_MAX = "50"; resetCgRateLimit();
    r.source = async (ids) => { if (await cgTake()) throw new Error("allowance"); took++; return Object.fromEntries(ids.map((i) => [i, { usd: 90_000, last_updated_at: r.clock.t / 1000 }])); };
    for (let i = 0; i < 40; i++) await cgTake();
    await r.next(); eq(took, 0, "near the day's ceiling a check takes no read");
    r.clock.t += Math.max(SLOW_EVERY_MS, checkEveryMs()); await r.ca.run(); await r.next();
    eq(took, 1, "and then at most one an hour");
    delete process.env.COINGECKO_API_KEY; process.env.COINGECKO_DAILY_MAX = "30000"; resetCgRateLimit();
  }
  { // Inputs, room for coins, private targets, settling, cancelling.
    const r = rig();
    for (const [o, re] of [[{ coin: "" }, /"coin"/], [{ coin: "a,b" }, /"coin"/], [{ coin: {} }, /"coin"/], [{ level: 0 }, /"level"/], [{ level: "x" }, /"level"/], [{ level: Infinity }, /"level"/], [{ url: "http://a.test/" }, /https/]]) await refuses(() => r.alert(o), 400, re, `refused: ${JSON.stringify(o)}`);
    // Any number of different coins: each check asks in groups, and past
    // READS_PER_CHECK groups they take turns, so none is turned away or left out.
    for (let i = 0; i < 3 * MAX_COINS; i++) { r.usd[`c${i}`] = 1; await r.alert({ coin: `c${i}`, level: 2, url: `https://hooks.buyer.test/${i}` }); }
    r.reads.length = 0; await r.next();
    eq(r.reads.length, 4, "600 coins take four reads, not a refusal");
    ok(r.reads.every((ids) => ids.length <= MAX_COINS && ids.includes("bitcoin")) && new Set(r.reads.flat()).size === 3 * MAX_COINS + 1, "that cover every coin once");
    const long = Array.from({ length: 600 }, (_, i) => `${i}-`.padEnd(60, "x")), groups = readGroups(long);
    ok(groups.length > READS_PER_CHECK && groups.every((g) => g.join(",").length <= MAX_IDS_CHARS), `long ids make ${groups.length} groups, each inside one request`);
    const q = rig(), seen = new Set(), longest = `a${"b".repeat(59)}`;
    for (let i = 0; i < 600; i++) { const c = `${longest.slice(0, 56)}${String(i).padStart(4, "0")}`; q.usd[c] = 1; await q.alert({ coin: c, level: 2 }); }
    for (let turn = 0; turn < Math.ceil(groups.length / READS_PER_CHECK) + 1; turn++) { q.reads.length = 0; await q.next(); ok(q.reads.length <= READS_PER_CHECK, "a check never makes more reads than its bound"); q.reads.flat().forEach((c) => seen.add(c)); }
    eq(seen.size, 601, "and in turns every coin is read");
    const guarded = rig({ checkUrl: undefined });
    for (const u of ["https://127.0.0.1/h", "https://10.0.0.5/h", "https://169.254.169.254/latest", "https://[::1]/h"]) await refuses(() => guarded.alert({ url: u }), 400, /private address|resolve/i, `${u} is refused`);
    eq(guarded.reads.length, 0, "before any source read");

    const s = rig();
    const handler = makePriceWebhookHandler({ store: () => s.ca, registrantOf: () => "payer:x", pick: (b) => b });
    const call = () => { const req = { headers: {}, res: { once() {} } }; return handler({ coin: "bitcoin", level: 100_000, url: URL1 }, req).then((a) => ({ a, settle: req.__onSettled[0] })); };
    const lost = await call(), kept = await call();
    s.usd.bitcoin = 100_500; await s.next();
    eq(s.sent.length, 0, "an alert whose call has not settled is not sent");
    lost.settle(false); kept.settle(true);
    await waitUntil(() => Object.keys(s.body().subs).length === 1 && !Object.values(s.body().subs)[0].pending, { stepMs: 10 });
    eq(Object.keys(s.body().subs), [kept.a.id], "only the one that settled is kept");
    eq(await s.ca.unsubscribe({ id: kept.a.id, secret: lost.a.secret }), { removed: false }, "a wrong secret cancels nothing");
    eq(await s.ca.unsubscribe({ id: kept.a.id, secret: kept.a.secret }), { removed: true }, "its own secret does");
  }
  ok(hasLastingEffect(COIN_ALERT_SLUG), "the slug is in the lasting-effect list");
  eq([coinAlertsEnabled({}), coinAlertsEnabled({ COINGECKO_API_KEY: "k" }), coinAlertsEnabled({ COINGECKO_API_KEY: "k", COIN_ALERTS: "off" }), coinAlertsRun({ COINGECKO_API_KEY: "k", COIN_ALERTS: "off" })], [false, true, false, true], "offered with the source's key, and kept alerts outlive the off switch");
  const env = { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", POW_SECRET: "a-pow-secret-for-the-test" };
  for (const key of ["", "listing-only-not-a-key"]) {
    const srv = await bootServer({ stores: "coin-alerts", env: { ...env, COINGECKO_API_KEY: key } });
    try {
      const post = async (path, body) => { const r = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
      const listed = (await (await fetch(`${srv.url}/api/pricing`)).json()).endpoints.some((e) => e.slug === COIN_ALERT_SLUG);
      const ex = await post("/api/coin-alert", COIN_ALERT_TOOLS[0].discovery.input);
      if (!key) { eq([listed, ex.status, ex.json.error], [false, 503, "not-offered"], "no source key: unlisted, and the route answers a free 503"); continue; }
      eq([listed, ex.status], [true, 200], "with the key it is listed and answers its published example");
      eq(Object.keys(ex.json).sort(), Object.keys(COIN_ALERT_TOOLS[0].discovery.output.example).sort(), "with the fields its documented answer shows");
      eq((await post(CANCEL_PATH, { id: ex.json.id, secret: ex.json.secret })).status, 404, "cancelling an alert that was never kept is a 404");
    } finally { await srv.stop(); }
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\ncoin alerts: ${pass} passed`);
process.exit(0);
