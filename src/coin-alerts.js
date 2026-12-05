// Coin price alerts: a buyer names a coin and a US dollar level, and gets one
// signed POST when the price crosses that level, from whichever side it was on
// when the alert was made.
//
// NEVER THE PRICE. The source's terms (cited in src/tools/coingecko-rate.js)
// allow a product that computes over its data and bar passing the data on. So
// the POST says which level was crossed and which way, no price is stored, and
// no answer or refusal depends on which side of a level the price is on.
//
// THE STORE is a second store of src/price-webhooks.js: the URL check, the
// registrant's cap, "kept only when its call settles", the signature, the
// retries and the delivery turn are that code. An alert keeps the coin, the
// level and whether the price was at or above it.
//
// ONE POLLER (run, once a minute under one lease). With no alert it reads its
// own document and nothing else. With alerts, every CHECK_EVERY_MS the watched
// coins are asked for together, MAX_COINS and MAX_IDS_CHARS to a read and at
// most READS_PER_CHECK reads; past that the groups take turns, so a new coin is
// watched a little less often and never turned away. The store is written
// before the source is read, so a store that is down spends no read. The read
// stops at the reserve the paid tools keep of the day's reads (the "screens"
// ceiling, src/tools/coingecko-rate.js); past it there is one read every
// SLOW_EVERY_MS at most.
//
// A CROSSING is written with its queued delivery in one store write, so a
// restart before the POST sends it afterwards, under the same delivery id. It
// is marked as fired there, so it fires once. A price more than FAR past the
// level is believed only when the next read says so too. A coin with no price,
// an old one, or one that is not a positive number is left as it was.
//
// THE ALARM. With alerts and no usable read for DARK_MS, every run throws, so
// `containedTurns` on /api/gateway-status reads repeating (src/contained-turn.js).
import { randomBytes } from "node:crypto";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { leased } from "./state-db.js";
import { contained } from "./contained-turn.js";
import { createPriceWebhooks, bodyOf, emptyBody, liveAt, maxSubscriptions } from "./price-webhooks.js";
import { cgGet, knownIdGate } from "./tools/crypto-markets-kit.js";
import { cgScoped, cgNoteUnknownId, cgDayCaps, cgReserveUnconfirmed } from "./tools/coingecko-rate.js";
import { COINGECKO_CREDIT } from "./data-attribution.js";
import { COIN_ALERT_DAYS, coinAlertsRun } from "./coin-alert-switch.js";

export const COIN_ALERTS_DOC = "coin-alerts";
export const CANCEL_PATH = "/api/coin-alert/cancel";
export const EVENT_CROSSED = "coin.level_crossed";
export const CHECK_EVERY_MS = 5 * 60_000;
export const SLOW_EVERY_MS = 60 * 60_000;
export const DARK_MS = 90 * 60_000;
/** A price this many times past a level (or under it) waits for a second read. */
export const FAR = 1.25;
/** Coins one read asks for at most, and the length of their ids together. */
export const MAX_COINS = 200;
export const MAX_IDS_CHARS = 4_000;
export const READS_PER_CHECK = 4;
/** The coins in groups that each fit one read, the control coin in every one. */
export function readGroups(coins) {
  const groups = [];
  let chars = Infinity;
  for (const coin of [...new Set(coins)].filter((c) => c !== CONTROL_COIN).sort()) {
    if (!groups.length || groups.at(-1).length >= MAX_COINS || chars + coin.length + 1 > MAX_IDS_CHARS) { groups.push([CONTROL_COIN]); chars = CONTROL_COIN.length; }
    groups.at(-1).push(coin);
    chars += coin.length + 1;
  }
  return groups.length ? groups : [[CONTROL_COIN]];
}
/** Asked for in every read: it tells a source that is dark from a coin that has no price. */
const CONTROL_COIN = "bitcoin";
const DAY_MS = 86_400_000;
/** The share of the day's reads that checking alerts may take. */
export const POLL_SHARE = 0.25;
/** How long between checks that read `groups` groups of coins each. */
export const checkEveryMs = (groups = 1, caps = cgDayCaps()) => Math.max(CHECK_EVERY_MS, Math.ceil((DAY_MS * Math.min(Math.max(groups, 1), READS_PER_CHECK)) / Math.max(1, Math.floor(caps.screens * POLL_SHARE))));
const PRICE_MAX_AGE_MS = 60 * 60_000;
/** A crossed alert is kept at least this long for its delivery. */
const FIRED_KEEP_MS = 7 * DAY_MS;
const bad = (message, statusCode = 400, extra = null) => Object.assign(new Error(message), { statusCode }, extra || {});

/** One source read for every coin id in `ids`: { id: { usd, last_updated_at } }. */
export async function readPrices(ids) {
  return (await cgGet("/simple/price", { ids: ids.join(","), vs_currencies: "usd", include_last_updated_at: "true", precision: "full" }, 30_000)).data;
}
/** The price in a row, or null when it is missing, old or not a price. */
export function usableUsd(prices, coin, now) {
  const row = prices && Object.hasOwn(prices, coin) ? prices[coin] : null;
  const usd = row?.usd, at = Number(row?.last_updated_at) * 1000;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return null;
  return at > 0 && now - at <= PRICE_MAX_AGE_MS ? usd : null;
}

export function parseAlert(input) {
  const coin = typeof input?.coin === "string" ? input.coin.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9-_.]{0,99}$/.test(coin)) throw bad('"coin" is required: a coin id such as "bitcoin" (not a ticker)');
  const raw = input?.level;
  const level = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+(\.\d+)?\s*$/.test(raw) ? Number(raw) : NaN;
  if (!(level >= 1e-12 && level <= 1e12)) throw bad('"level" is required: the price in US dollars to watch for, as a positive number');
  return { coin, level };
}

const watchedIn = (body, t) => Object.values(body.subs).filter((s) => liveAt(s, t) && !s.fired);

// Coins this process has read a price for, and those the source had none for:
// a refused call pays for no read, so a repeat of one is answered from here, and
// a coin not read yet takes a place in the reads unpaid calls may hold.
const seen = new Map(); // coin -> { priced, until }
const SEEN_MAX = 5_000, UNPRICED_MS = 60 * 60_000;
const remember = (coin, priced, t) => {
  seen.delete(coin);
  seen.set(coin, { priced, until: t + (priced ? DAY_MS : UNPRICED_MS) });
  if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
};
export const __resetSeenCoins = () => seen.clear();
const noPrice = (coin) => bad(`The market source has no current price for "${coin}", so it cannot be watched`, 422);

const kindOf = ({ now, read }) => Object.freeze({
  log: "coin-alerts", one: "coin price alert", many: "coin price alerts", prefix: "ca",
  event: EVENT_CROSSED, unsubscribePath: CANCEL_PATH, renews: false, once: true,
  lifeMs: () => COIN_ALERT_DAYS * DAY_MS, hardMax: maxSubscriptions,
  fields: parseAlert,
  prepare: async ({ coin, level }) => {
    await knownIdGate("coin", coin);
    const was = seen.get(coin), t = now();
    const known = was && was.until > t ? was : null;
    if (known && !known.priced) throw noPrice(coin);
    if (!known && !(await cgReserveUnconfirmed(t))) throw bad("Too many coins are being looked up for the first time, so this alert was not made. Retry later.", 503, { retryAfter: 600, charged: false });
    const prices = await read([...new Set([CONTROL_COIN, coin])]);
    // An answer without the control coin says nothing about this one: a coin is
    // called unknown (which every crypto tool remembers) only beside it.
    if (!prices || !Object.hasOwn(prices, CONTROL_COIN)) throw bad("The market source gave no prices, so this alert was not made. Retry shortly.", 503, { retryAfter: 60, charged: false });
    if (!Object.hasOwn(prices, coin)) { cgNoteUnknownId("coin", coin); throw bad(`"${coin}" is not a coin id the market source lists`, 422, { unknownId: true }); }
    const usd = usableUsd(prices, coin, now());
    remember(coin, usd !== null, now());
    if (usd === null) throw noPrice(coin);
    return { above: usd >= level };
  },
  shown: (sub) => ({ coin: sub.coin, level: sub.level, currency: "usd" }),
  content: (_body, _item, sub) => sub.fired ? {
    coin: sub.coin, level: sub.level, currency: "usd", direction: sub.above ? "down" : "up",
    seenAt: new Date(sub.fired).toISOString(), credit: COINGECKO_CREDIT,
  } : null,
});

export function createCoinAlerts({ doc, now = () => Date.now(), read = readPrices, log = console.warn, ...rest }) {
  const store = createPriceWebhooks({ doc, now, log, kind: kindOf({ now, read }), ...rest });
  const bootedAt = now();
  let unsaved = null; // a reading the store could not take: applied on the next run

  /** Compare one reading with the alerts; a crossing is queued in the same write. */
  async function apply({ prices, at }) {
    let fired = 0, usable = false;
    const r = await doc.update((b) => {
      const body = bodyOf(b);
      fired = 0; usable = usableUsd(prices, CONTROL_COIN, at) !== null;
      for (const [id, sub] of Object.entries(body.subs)) {
        if (!liveAt(sub, at) || sub.fired || sub.at >= at) continue; // made after this reading
        const usd = usableUsd(prices, sub.coin, at);
        if (usd === null) continue;
        usable = true;
        if ((usd >= sub.level) === sub.above) { delete sub.held; continue; }
        const ratio = usd / sub.level;
        if ((ratio > FAR || ratio < 1 / FAR) && !sub.held) { sub.held = at; continue; }
        delete sub.held;
        sub.fired = at;
        sub.exp = Math.max(sub.exp, at + FIRED_KEEP_MS);
        body.queue.push({ k: `cad_${randomBytes(12).toString("hex")}`, sub: id, at, tries: 0, next: at });
        fired++;
      }
      if (!usable) return SKIP_UPDATE;
      body.readAt = at;
      return body;
    }, { fallback: emptyBody() });
    unsaved = r?.ok ? null : { prices, at };
    return r?.ok ? { fired, usable } : { skipped: "unsaved" };
  }

  /** How long the watched alerts have had no usable reading, in ms. */
  const darkFor = (body, t) => {
    const watched = watchedIn(body, t);
    return watched.length ? t - Math.max(bootedAt, Number(body.readAt) || 0, Math.min(...watched.map((s) => s.at))) : 0;
  };

  /** The source read for `ids`, or null. A failed read is logged, never thrown. */
  const reading = async (ids, whole) => {
    const ask = cgScoped(async () => { try { return await read(ids); } catch (e) { log(`[coin-alerts] no reading: ${String(e?.message || e).slice(0, 120)}`); return null; } }, { ceiling: whole ? null : "screens" });
    const prices = await ask();
    return prices && typeof prices === "object" ? prices : null;
  };

  async function check() {
    const t = now();
    const got = await doc.read({ quiet: true });
    if (!got?.ok) return { skipped: "unread" }; // the state database has its own alarm
    let body = bodyOf(got.body);
    if (!Object.keys(body.subs).length) { unsaved = null; return { none: true }; }
    if (unsaved) await apply(unsaved);
    if (unsaved) return { skipped: "unsaved" };
    // Checks are paced so a day of them stays inside POLL_SHARE of the reads the
    // paid crypto tools share, however few alerts there are. With a few seconds
    // of slack, so a timer that ticks a little early does not skip a minute.
    const every = checkEveryMs(readGroups(watchedIn(body, t).map((s) => s.coin)).length);
    const darkAfter = Math.max(DARK_MS, 3 * every);
    if (t - (Number(body.checkedAt) || 0) < every - 5_000) return { waiting: true, dark: darkFor(body, t) > darkAfter };
    // Written first: a store that cannot take the mark spends no source read.
    const r = await doc.update((b) => {
      const cur = bodyOf(b);
      store.sweep(cur, t, { expired: 0, unsettled: 0 });
      cur.checkedAt = t;
      cur.turn = (Number(cur.turn) || 0) + 1;
      return cur;
    }, { fallback: emptyBody() });
    if (!r?.ok) return { skipped: "unsaved" };
    body = bodyOf(r.body);
    const coins = watchedIn(body, t).map((s) => s.coin);
    if (!coins.length) return { idle: true };
    const unread = darkFor(body, t);
    const groups = readGroups(coins), n = Math.min(groups.length, READS_PER_CHECK), first = groups.length > n ? (body.turn * n) % groups.length : 0;
    let prices = null;
    for (let i = 0; i < n; i++) {
      const got = await reading(groups[(first + i) % groups.length], unread >= SLOW_EVERY_MS && i === 0);
      if (got) prices = { ...prices, ...got };
    }
    const out = prices ? await apply({ prices, at: t }) : { skipped: "no-reading" };
    return { ...out, dark: unread > darkAfter && !out.usable };
  }

  /** One turn: check the levels, send what is due, and throw when alerts are
   *  kept and the source has given nothing usable for DARK_MS. */
  async function run() {
    const checked = await check();
    if (checked.none) return { checked };
    const delivered = await store.deliverDue();
    if (checked.dark) throw new Error("coin alerts are kept and the price source has given no usable reading");
    return { checked, delivered };
  }

  return { ...store, check, run };
}

let instance = null;
export function coinAlerts() {
  return (instance ||= createCoinAlerts({ doc: createJsonDocument({ name: COIN_ALERTS_DOC, file: process.env.COIN_ALERTS_FILE || "/data/coin-alerts.json", log: () => {} }) }));
}
let timer = null;
/** Start the poller (leased, so one replica runs it); nothing without the source's key. */
export function startCoinAlerts({ intervalMs = 60_000 } = {}) {
  if (!coinAlertsRun() || timer) return false;
  const turn = leased("coin-alerts", { ttlMs: 5 * 60_000 }, () => coinAlerts().run());
  timer = setInterval(contained("coin-alerts", () => turn()), intervalMs);
  timer.unref?.();
  return true;
}
