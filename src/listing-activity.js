// What a listing here has brought its seller, for the seller itself: how often
// it was shown in an answer to a search, how often its page was opened, what
// our router bought from it for outside buyers, and how many wallets paid its
// address. The words are src/listing-activity-copy.js.
//
// DISPLAY ONLY. A stranger can move the first two by searching and by opening
// pages, so nothing here is read by a ranking, the router, a reputation or any
// level (scripts/test-listing-activity.js holds the modules that decide those
// to never importing this one).
//
// OWNER ONLY. The numbers are answered to a caller that proves it runs the
// seller's origin (src/seller-owner-proof.js). In public, all sellers' counts
// side by side would say how much is searched here and which sellers our
// answers favor, and a small seller's count would be its rivals' to read.
//
// WHAT IS KEPT for shown and opened: a seller, a UTC day and two totals.
// Never a search, its words, a place in the answer, a caller, an address, a
// wallet or a User-Agent. The caller's address and User-Agent are read in
// memory to leave robots and repeats out, with the filters the ad counts use
// (src/ad-audience.js, src/page-views.js) and their limits.
//
// STORED as rows of the state database's `listing_activity`, else one document
// (LISTING_ACTIVITY_FILE). An answer adds to memory; a timer and shutdown send
// the totals, adding to what other servers sent. A process that is killed
// loses at most FLUSH_MS of counts. A write whose answer was lost is sent
// again under the same number and lands once. Rows are deleted after
// KEEP_DAYS.
//
// BOUGHT is read from the router's own private record of its calls
// (src/router-calls.js), never stored again. WALLETS is read from the last
// leaderboard reading in memory: no chain is read here.
import { randomUUID } from "node:crypto";
import { countedSearcher } from "./ad-audience.js";
import { SEARCHES_PER_ADDRESS_HOUR, VIEWS_PER_ADDRESS_HOUR } from "./ad-audience-copy.js";
import { countedViewer, viewedPathsIn } from "./page-views.js";
import { createLimiter, limiterKey } from "./rate-limit.js";
import { createJsonDocument } from "./json-document.js";
import { stateDbEnabled, stateDbSchema, stateQuery, withSchemaLock } from "./state-db.js";

const DAY_MS = 86_400_000;
/** The window the seller reads, today included. */
export const ACTIVITY_DAYS = 30;
export const KEEP_DAYS = 35;
export const FLUSH_MS = 60_000;
/** (seller, day) pairs waiting in memory; past it a new pair is not counted. */
export const MAX_PENDING = 30_000;
/** A full map is sent without waiting for the timer, at most this often: the
 *  pairs it turns away are lost for the seconds a write takes, not for FLUSH_MS. */
export const FULL_FLUSH_MS = 15_000;
/** An answer that names more rows than this is a download of the list, not a search result. */
export const ROWS_MAX = 100;
const SELLER_MAX = 512;
const BASE = "eip155:8453";
const KINDS = ["shown", "opened"];
// Rows that are not a seller's: the day each count began, and per process and
// day the number of the last write that landed. No seller key begins with "*".
const SINCE = "*since:", WRITER = "*writer:";

export const activityOn = (env = process.env) => String(env.LISTING_ACTIVITY ?? "").toLowerCase() !== "off";
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d));
const whole = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const isSeller = (s) => typeof s === "string" && /^https?:\/\//.test(s) && s.length <= SELLER_MAX;

/** The outside sellers an answer named, each once; [] for none and for a bulk list. */
export function sellersIn(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > ROWS_MAX) return [];
  return [...new Set(rows.map((r) => (r?.ours || r?.local ? null : r?.origin ?? r?.seller)).filter(isSeller))];
}

function pgStore() {
  const table = () => `${stateDbSchema()}.listing_activity`;
  const me = `${WRITER}${randomUUID()}`;
  let ready = null, seq = 0, held = null;
  const init = () => (ready ||= withSchemaLock((c) => c.query(`
    CREATE TABLE IF NOT EXISTS ${table()} (
      seller TEXT NOT NULL, day TEXT NOT NULL, shown BIGINT NOT NULL DEFAULT 0, opened BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (seller, day)
    );
    CREATE INDEX IF NOT EXISTS listing_activity_day ON ${table()} (day);
  `)).catch((e) => { ready = null; throw e; }));
  return {
    /** Add `rows` ([seller, day, shown, opened]). On a failure they stay here and are sent again, unchanged, before any others. */
    async add(rows, today) {
      await init();
      const send = async () => {
        const col = (i) => held.rows.map((r) => r[i]);
        await stateQuery(`
          WITH turn AS (
            INSERT INTO ${table()} AS w (seller, day, shown) VALUES ($1, $2, $3)
            ON CONFLICT (seller, day) DO UPDATE SET shown = EXCLUDED.shown WHERE w.shown < EXCLUDED.shown RETURNING 1
          )
          INSERT INTO ${table()} AS t (seller, day, shown, opened)
          SELECT x.* FROM unnest($4::text[], $5::text[], $6::bigint[], $7::bigint[]) AS x (seller, day, shown, opened)
          WHERE EXISTS (SELECT 1 FROM turn) ORDER BY 1, 2
          ON CONFLICT (seller, day) DO UPDATE SET shown = t.shown + EXCLUDED.shown, opened = t.opened + EXCLUDED.opened
        `, [me, held.day, held.seq, col(0), col(1), col(2), col(3)], { idempotent: true });
        held = null;
      };
      if (held) await send();
      if (!rows.length) return;
      held = { rows, seq: ++seq, day: today };
      await send();
    },
    waiting: () => Boolean(held),
    async since() {
      await init();
      const out = {};
      for (const r of (await stateQuery(`SELECT seller, min(day) AS day FROM ${table()} WHERE seller = ANY($1) GROUP BY seller`, [[...KINDS, "bought"].map((k) => SINCE + k)])).rows) out[r.seller.slice(SINCE.length)] = r.day;
      return out;
    },
    async begin(kind, day) {
      await init();
      await stateQuery(`INSERT INTO ${table()} (seller, day) SELECT $1, $2 WHERE NOT EXISTS (SELECT 1 FROM ${table()} WHERE seller = $1) ON CONFLICT DO NOTHING`, [SINCE + kind, day], { idempotent: true });
    },
    async read(seller, from, to = "9999-12-31") {
      await init();
      const r = (await stateQuery(`SELECT COALESCE(sum(shown), 0)::bigint AS shown, COALESCE(sum(opened), 0)::bigint AS opened FROM ${table()} WHERE seller = $1 AND day >= $2 AND day <= $3`, [seller, from, to])).rows[0];
      return { shown: whole(r.shown), opened: whole(r.opened) };
    },
    async prune(before) {
      await init();
      // A writer row is as old as its last write's day, so a running server's is written again before this reaches it.
      await stateQuery(`DELETE FROM ${table()} WHERE day < $1 AND left(seller, ${SINCE.length}) <> $2`, [before, SINCE], { idempotent: true });
    },
  };
}

function fileStore(file) {
  const doc = createJsonDocument({ name: "listing-activity", file, log: () => {} });
  const clean = (b) => {
    const out = { since: {}, days: {} };
    for (const [k, d] of Object.entries(b?.since || {})) if (isDay(d)) out.since[k] = d;
    for (const [d, m] of Object.entries(b?.days || {})) if (isDay(d) && m && typeof m === "object") out.days[d] = m;
    return out;
  };
  const change = async (fn) => {
    const r = await doc.update((b) => { const x = clean(b); fn(x); return x; }, { fallback: null });
    if (!r?.ok) throw new Error("the document was not written");
  };
  const body = async () => { const r = await doc.read({ quiet: true }); if (!r?.ok) throw new Error("the document was not read"); return clean(r.body); };
  let held = [];
  return {
    async add(rows) {
      held = held.concat(rows);
      if (!held.length) return;
      const batch = held;
      await change((x) => { for (const [s, d, a, b] of batch) { const m = (x.days[d] ||= {}), n = (Object.hasOwn(m, s) && Array.isArray(m[s]) ? m[s] : [0, 0]); m[s] = [whole(n[0]) + a, whole(n[1]) + b]; } });
      held = held.slice(batch.length);
    },
    waiting: () => held.length > 0,
    since: async () => (await body()).since,
    begin: (kind, day) => change((x) => { x.since[kind] ||= day; }),
    async read(seller, from, to = "9999-12-31") {
      const out = { shown: 0, opened: 0 };
      for (const [d, m] of Object.entries((await body()).days)) if (d >= from && d <= to && Object.hasOwn(m, seller)) { out.shown += whole(m[seller]?.[0]); out.opened += whole(m[seller]?.[1]); }
      return out;
    },
    prune: (before) => change((x) => { for (const d of Object.keys(x.days)) if (d < before) delete x.days[d]; }),
  };
}

/** A purchase that counts: the run delivered, the seller was paid, the buyer's payment settled, and it was no run of ours. */
const paidFor = (r) => Boolean(r) && !r.internal && Boolean(r.charged) && Boolean(r.delivered) && Boolean(r.sellerPaid);
/** Whether a row's buyer is known not to be us, each payer asked about once. */
function outsideBuyers(isOurs) {
  const known = new Map();
  return async (r) => {
    if (r.outsideBuyer === true) return true;
    if (!r.payer) return false;
    if (!known.has(r.payer)) known.set(r.payer, await Promise.resolve(isOurs(r.payer)).catch(() => null));
    return known.get(r.payer) === false;
  };
}
const hostOfSeller = (seller) => { try { return new URL(seller).host.toLowerCase(); } catch { return ""; } };
/** Rows read between two turns of the event loop (firstBoughtFrom). */
const ROWS_PER_TURN = 2000;
/**
 * When each of `sellers` was first bought from, by the rule boughtFrom counts
 * by: a Map of seller to a time in ms, without the ones never bought from.
 * Times only: no row, buyer or anything else of a purchase is answered.
 * `aloneOnHost(seller)` is asked only for a seller whose host a keyless row names.
 */
export async function firstBoughtFrom(rows, sellers, { isOurs, aloneOnHost = () => false }) {
  const wanted = new Set(sellers), byHost = new Map(), alone = new Map(), first = new Map(), outside = outsideBuyers(isOurs);
  for (const s of wanted) { const h = hostOfSeller(s); if (h) byHost.set(h, [...(byHost.get(h) || []), s]); }
  const isAlone = (s) => { if (!alone.has(s)) alone.set(s, aloneOnHost(s) === true); return alone.get(s); };
  let n = 0;
  for (const r of rows) {
    if (++n % ROWS_PER_TURN === 0) await new Promise((next) => setImmediate(next));
    if (!paidFor(r) || !Number.isFinite(r.at)) continue;
    const named = r.sellerKey ? (wanted.has(r.sellerKey) && hostOfSeller(r.sellerKey) ? [r.sellerKey] : []) : (byHost.get(r.seller) || []).filter(isAlone);
    for (const s of named) if (!(first.get(s) <= r.at) && await outside(r)) first.set(s, r.at);
  }
  return first;
}

/**
 * What the router bought from `seller` in the window, from its own record: runs
 * that delivered, whose seller was paid and whose buyer's payment settled.
 * `isOurs(payer)` answers true, false or null; only a buyer known not to be us
 * counts. A row from before the record named path sellers holds a host alone:
 * it counts for `seller` only when `aloneOnHost`.
 */
export async function boughtFrom(rows, seller, { from, isOurs, aloneOnHost = false }) {
  const host = hostOfSeller(seller), outside = outsideBuyers(isOurs);
  if (!host) return 0;
  let n = 0;
  for (const r of rows) {
    if (!paidFor(r) || r.at < from) continue;
    if (r.sellerKey ? r.sellerKey !== seller : !(aloneOnHost && r.seller === host)) continue;
    if (await outside(r)) n++;
  }
  return n;
}

/**
 * The wallets the Base board counted at the one address a seller is paid at:
 * `{ count, address, windowSeconds, readAt, maxUsd }`, or `{ reason }` when that
 * reading does not say it of this seller alone and in full. The board names an
 * address's hosts, so with other sellers on its host it cannot say whose it is.
 */
export function payingWalletsOf({ seller, payTos, snapshot, evidence, aloneOnHost = false, shared = () => false }) {
  const list = [...new Set((Array.isArray(payTos) ? payTos : payTos ? [payTos] : []).map((w) => String(w).toLowerCase()))];
  if (list.length !== 1 || !/^0x[0-9a-f]{40}$/.test(list[0])) return { reason: "no-single-address" };
  const address = list[0];
  const row = evidence && Object.hasOwn(evidence, address) ? evidence[address] : null;
  const hostOf = (o) => { try { return new URL(String(o).includes("://") ? o : `https://${o}`).host.toLowerCase(); } catch { return String(o); } };
  const others = (row?.origins || []).filter((o) => hostOf(o) !== hostOf(seller));
  if (others.length || !aloneOnHost || shared(address)) return { reason: "shared-address" };
  const count = row?.grossUniqueBuyers ?? row?.uniqueBuyers, readAt = Date.parse(snapshot?.asOf);
  if (!snapshot || snapshot.warming || snapshot.scanSkipped || snapshot.partial || !row || row.carried || !Number.isSafeInteger(count) || !Number.isFinite(readAt) || !(snapshot.windowSeconds > 0)) return { reason: "not-read" };
  return { count, address, windowSeconds: snapshot.windowSeconds, readAt: new Date(readAt).toISOString(), maxUsd: snapshot.maxCallUsd };
}

/**
 *   sellerOfPath(path)   the listed seller a status page's path names, or null
 *   routerRows()         the router's call record; isOurs(payer) as above
 *   aloneOnHost(seller)  no other listed seller is on its host
 *   wallets(seller)      payingWalletsOf's answer
 *   viewsCounted()       page views reach this server (the browser counter is on)
 */
export function createListingActivity({
  env = process.env, now = () => Date.now(), log = console.warn, pg = stateDbEnabled(env),
  file = env.LISTING_ACTIVITY_FILE || "/data/listing-activity.json",
  sellerOfPath = () => null, routerRows = async () => [], isOurs = async () => null, aloneOnHost = () => false,
  wallets = () => ({ reason: "not-read" }), viewsCounted = () => false,
} = {}) {
  const store = pg ? pgStore() : fileStore(file);
  const pending = new Map(); // "day seller" -> [shown, opened]
  const hourly = (name, n) => createLimiter(name, { perMin: n, perHour: n });
  const searches = hourly("listing-shown", SEARCHES_PER_ADDRESS_HOUR), views = hourly("listing-opened", VIEWS_PER_ADDRESS_HOUR);
  // One address adds to one seller's total once an hour.
  const again = { shown: hourly("listing-shown-again", 1), opened: hourly("listing-opened-again", 1) };
  let timer = null, flushing = null, pruned = "", begun = null, said = false, fullAt = -Infinity;

  function bump(kind, seller, address) {
    if (again[kind].check(`${limiterKey(address)}|${seller}`).limited) return;
    const key = `${dayOf(now())} ${seller}`;
    let n = pending.get(key);
    if (!n) {
      // A full map asks for its write as it turns the pair away (flush never rejects).
      if (pending.size >= MAX_PENDING && now() - fullAt >= FULL_FLUSH_MS) { fullAt = now(); void flush(); }
      if (pending.size >= MAX_PENDING) return;
      pending.set(key, (n = [0, 0]));
    }
    n[KINDS.indexOf(kind)]++;
  }
  /** One answered search or filtered list. `asked` is what it asked for; an answer to nothing asked is not counted. Never throws. */
  function noteShown(rows, { asked, ua, address }) {
    try {
      if (!activityOn(env) || !String(asked ?? "").trim() || !countedSearcher(ua)) return;
      const sellers = sellersIn(rows);
      if (!sellers.length || searches.check(address).limited) return;
      for (const s of sellers) bump("shown", s, address);
    } catch { /* a count never fails a search */ }
  }
  /** One relayed analytics body, already answered: the seller pages it says were opened. Never rejects. */
  async function noteViews(body, { ua, address, key, baseUrl }) {
    try {
      if (!activityOn(env) || !countedViewer(ua)) return;
      for (const path of await viewedPathsIn(body, { key, baseUrl })) {
        const seller = sellerOfPath(path);
        if (!isSeller(seller) || views.check(address).limited) continue;
        bump("opened", seller, address);
      }
    } catch { /* a count never fails a relay */ }
  }
  /** The day each count began, written once. */
  async function begin() {
    if (begun?.shown && begun.bought && (begun.opened || !viewsCounted())) return begun;
    const today = dayOf(now()), have = await store.since();
    if (!have.shown) await store.begin("shown", today);
    if (!have.opened && viewsCounted()) await store.begin("opened", today);
    if (!have.bought) {
      // The router's record is older than this module: its first row dates it. Unreadable now, it is dated later.
      const rows = await Promise.resolve().then(routerRows).catch(() => null);
      if (rows) await store.begin("bought", dayOf(rows.reduce((t, r) => (Number(r?.at) > 0 && r.at < t ? r.at : t), now())));
    }
    return (begun = await store.since());
  }
  /** Send what is counted. Never rejects; a failed write is kept for the next one. */
  function flush() {
    if (flushing) return flushing;
    if (!activityOn(env)) return Promise.resolve(true);
    return (flushing = (async () => {
      const today = dayOf(now());
      let batch = [];
      try {
        await begin();
        if (pending.size || store.waiting()) {
          // Taken only when the last batch is stored, so what waits stays bounded.
          if (store.waiting()) await store.add([], today);
          batch = [...pending].map(([k, n]) => [k.slice(11), k.slice(0, 10), ...n]);
          pending.clear();
          await store.add(batch, today);
        }
        if (pruned !== today) { await store.prune(dayOf(now() - KEEP_DAYS * DAY_MS)); pruned = today; }
        said = false;
        return true;
      } catch (e) {
        if (!said) { said = true; log(`[listing-activity] not stored (${String(e?.code || e?.name || "error").slice(0, 40)}); the totals are kept for the next try`); }
        return false;
      }
    })().finally(() => { flushing = null; }));
  }
  function start() {
    if (timer || !activityOn(env)) return;
    timer = setInterval(() => { void flush(); }, FLUSH_MS);
    timer.unref?.();
    void flush();
  }
  /** The four figures for the seller's owner. A figure that could not be read says so; it is never a zero. */
  async function view(seller) {
    const today = dayOf(now()), from = dayOf(now() - (ACTIVITY_DAYS - 1) * DAY_MS);
    const out = { days: ACTIVITY_DAYS, from, to: today };
    const off = { state: "off" }, unread = { state: "unread" };
    if (!activityOn(env)) Object.assign(out, { shown: off, opened: off });
    else {
      try {
        if (!await flush()) throw new Error("not stored");
        const since = await begin(), n = await store.read(seller, from);
        out.shown = { state: "counted", count: n.shown, since: since.shown };
        out.opened = since.opened ? { state: "counted", count: n.opened, since: since.opened } : off;
      } catch { out.shown = unread; out.opened = viewsCounted() ? unread : off; }
    }
    try {
      const rows = await routerRows();
      const since = begun?.bought || rows.reduce((d, r) => (dayOf(r.at) < d ? dayOf(r.at) : d), today);
      const alone = aloneOnHost(seller);
      // Before a row named the path seller, a host with several could not be told apart: say the day it could.
      const keyed = alone ? null : rows.reduce((t, r) => (r.sellerKey && r.at < t ? r.at : t), now());
      out.bought = { state: "counted", count: await boughtFrom(rows, seller, { from: Date.parse(`${from}T00:00:00Z`), isOurs, aloneOnHost: alone }), since: keyed ? dayOf(keyed) : since };
    } catch { out.bought = unread; }
    let w; try { w = wallets(seller); } catch { w = { reason: "not-read" }; }
    out.wallets = w.reason ? { state: "left-out", reason: w.reason } : { state: "counted", ...w };
    return out;
  }
  /**
   * Shown, opened and bought over the whole UTC days `from` to `to`, both
   * included, for the weekly seller note (src/seller-weekly-note.js). Each is
   * `{ state: "counted", count }`, or "off" or "unread" as in view(); a count
   * that began on or after `from` reads "partial", never a number for part of the days.
   */
  async function between(seller, { from, to }) {
    const off = { state: "off" }, unread = { state: "unread" }, out = { from, to };
    // The day counting began is a part day, so a window is whole only when it starts after it.
    const part = (since, count) => (since && since < from ? { state: "counted", count } : { state: "partial" });
    if (!activityOn(env)) Object.assign(out, { shown: off, opened: off });
    else {
      try {
        if (!await flush()) throw new Error("not stored");
        const since = await begin(), n = await store.read(seller, from, to);
        out.shown = part(since.shown, n.shown);
        out.opened = since.opened ? part(since.opened, n.opened) : off;
      } catch { out.shown = unread; out.opened = viewsCounted() ? unread : off; }
    }
    try {
      const a = Date.parse(`${from}T00:00:00Z`), b = Date.parse(`${to}T00:00:00Z`) + DAY_MS;
      const rows = (await routerRows()).filter((r) => r && r.at < b);
      const alone = aloneOnHost(seller);
      // As in view(): on a shared host, only rows that name the path seller can be told apart.
      const keyed = alone ? null : rows.reduce((t, r) => (r.sellerKey && r.at < t ? r.at : t), now());
      out.bought = keyed && keyed > a ? { state: "partial" } : { state: "counted", count: await boughtFrom(rows, seller, { from: a, isOurs, aloneOnHost: alone }) };
    } catch { out.bought = unread; }
    return out;
  }
  /** When each of `sellers` was first bought from, over the record's whole life: times only (src/seller-first-sale.js). Throws while the record cannot be read. */
  const firstBought = async (sellers) => firstBoughtFrom(await routerRows(), sellers, { isOurs, aloneOnHost });
  return { noteShown, noteViews, flush, start, view, between, firstBought, stop: () => { clearInterval(timer); timer = null; }, pendingForTest: () => Object.fromEntries(pending) };
}
