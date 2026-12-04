// A router purchase the seller took payment for and did not answer: who bears
// it. Off unless DELIVERY_GUARANTEE=on; off, nothing here reads or writes
// anything and every answer is delivered and charged as it always was.
//
// On, a paid answer that answers nothing (paidNonAnswerReason,
// src/response-observation.js) is not sold to the buyer: route-execute answers
// 502, so no rail settles the buyer's payment, and the seller's price is ours
// to bear. A payment final before the handler (a Tempo push transfer) is booked
// as owed by the refund ledger, as for any 5xx.
//
// An answer is absorbed only when every one of these holds, and is otherwise
// delivered and charged as before (nobody is ever refused for it):
//   - the seller was proven, at the wallet this payment names, by payments
//     that are not the router's own (guaranteeEvidence), or, where the chain
//     offers only a count, by MIN_OTHER_BUYERS other buyers' settled sales;
//   - its price is at most DELIVERY_GUARANTEE_ANSWER_MAX_USD;
//   - what was absorbed in the last 24 hours plus this price stays inside the
//     limit for the service, for the seller's host, for the wallet paid and
//     for the buyer (the window rolls, and nothing but time clears a row);
//   - the seller's own sales and the buyer's own purchases cover it (THE FUND, next).
//
// THE FUND. What is absorbed for a seller comes out of what reselling that
// seller earned: buyer price minus seller price, on sales whose buyer payment
// settled. Each sale is kept twice: for the seller host and wallet paid together
// (a pair), and for the buyer, over every seller. Over all time, what the pair
// had absorbed plus this price stays at or below FUND_SHARE of what it earned,
// and so does the buyer's. A buyer is the wallet the payment proved
// (provenPayerOf); one that proved none is never covered.
//   - Coverage starts from zero: sales are recorded only while the guarantee is
//     on, so a seller or a buyer has none until a sale with the switch on.
//   - creditSettledSale is called where the router-call record is written, once
//     the final response proves the settlement (src/server.js). A settlement
//     counts once, whatever number of sales name it.
//   - A sale counts after FUND_WAIT_MS, and not at all once a debt for its
//     payment is on the refund ledger (uncreditSale), in either order. A Tempo
//     push transfer names its own hash, so its debt reaches only the sale of the
//     sender the chain proved, and one refused first and then served counts. A debt
//     booked after the sale moved into its totals (SALES_KEPT_MS, or a day when
//     room is made) no longer finds it.
//   - The recent sales have room for everybody: a buyer and a seller each have a
//     share, and past a share or the whole the oldest go (makeRoom). A day-old
//     sale moves into its totals; a younger one is not counted.
//   - A pair or a buyer is one record of both totals. It is dropped whole or kept whole,
//     and one over its share is never dropped.
//   - A leg decide-execute buys draws on the fund and never adds to it: that
//     run's price covers several purchases.
//
// The decision and its row are one conditional write of one state document, so
// replicas add up and a restart forgets nothing. On the file backend the write
// is made under a lock file, so two processes cannot both spend the last of a
// limit. A store that does not answer, or no durable store at all, absorbs
// nothing.
//
// A seller whose paid answers keep failing this way is asked last for
// DELIVERY_GUARANTEE_HOLD_HOURS: DELIVERY_GUARANTEE_SELLER_FAILURES buyers (never
// fewer than two) had such an answer inside a week, and more of them than usable
// answers since the first. A buyer counts once, and only when an earlier purchase
// it made from that seller settled, so no buyer alone changes how a seller is
// routed for anyone else.
import { createHmac, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { SKIP_UPDATE, createJsonDocument } from "./json-document.js";
import { ensurePrivateDir, privateLockSync } from "./private-file.js";
import { isEvmBuyerChain } from "./evm-buyer-chains.js";
import { isRouterCallSlug } from "./router-calls.js";

const MICRO = 1_000_000;
const DAY_MS = 24 * 3600_000;
const STRIKE_WINDOW_MS = 7 * DAY_MS;
const ROWS_MAX = 5_000;
const SELLERS_MAX = 500;
const PER_SELLER_MAX = 50;
const DAYS_KEPT = 30;
const REFRESH_MS = 15_000;
// The part of a seller's earnings that may be absorbed for it: always under 1.
const FUND_SHARE = 0.5;
export const FUND_WAIT_MS = 3600_000;
const SALES_KEPT_MS = 7 * DAY_MS;
const SALES_MAX = 2_000;
const SALES_PER_BUYER = 100;
const SALES_PER_PAIR = 400;
const VOIDS_MAX = 1_000;
const PAIRS_MAX = 2_000;
const BUYERS_MAX = 2_000;
const STORE_WAIT_MS = 2_000;
// How many other buyers must have bought from a seller within SALES_KEPT_MS where
// the chain offers no other proof (guaranteeEvidence by_sales).
const MIN_OTHER_BUYERS = 2;

// A malformed or negative value reads as unset, never as a wider limit.
function envNumber(name, dflt) {
  const raw = String(process.env[name] ?? "").trim();
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) && n >= 0 ? n : dflt;
}
/** Whether the guarantee is on (read at call time). */
export function deliveryGuaranteeOn() { return String(process.env.DELIVERY_GUARANTEE || "").trim().toLowerCase() === "on"; }
/** The limits in force (read at call time). */
export function guaranteeLimits() {
  return {
    answerMaxUsd: envNumber("DELIVERY_GUARANTEE_ANSWER_MAX_USD", 0.05),
    dayUsd: envNumber("DELIVERY_GUARANTEE_DAY_USD", 1),
    sellerDayUsd: envNumber("DELIVERY_GUARANTEE_SELLER_DAY_USD", 0.1),
    walletDayUsd: envNumber("DELIVERY_GUARANTEE_WALLET_DAY_USD", 0.1),
    buyerDayUsd: envNumber("DELIVERY_GUARANTEE_BUYER_DAY_USD", 0.1),
    sellerFailures: Math.max(1, Math.floor(envNumber("DELIVERY_GUARANTEE_SELLER_FAILURES", 3))),
    holdHours: envNumber("DELIVERY_GUARANTEE_HOLD_HOURS", 24),
  };
}

// Keyed with the secret the hang-up budget's digests use. Without one the key is
// this process's own, so after a restart no seller has a fund or a buyer a past.
let processSecret = null;
const secret = () => String(process.env.HANGUP_FORGIVE_SALT || process.env.POW_SECRET || process.env.MPP_SECRET_KEY || "").trim() || (processSecret ||= randomBytes(32).toString("hex"));
const digest = (kind, v) => createHmac("sha256", secret()).update(`delivery-guarantee\n${kind}\n${v}`).digest("hex").slice(0, 16);
// An EVM address has one identity whatever its case; every other kind is exact.
const exact = (a) => { const s = String(a ?? "").trim(); return /^0x[0-9a-f]{40}$/i.test(s) ? s.toLowerCase() : s; };
const hostOf = (ref) => { try { return new URL(/^https?:\/\//i.test(String(ref)) ? String(ref) : `https://${ref}`).host.toLowerCase(); } catch { return ""; } };
const sellerKeyOf = (ref) => String(ref ?? "").trim().toLowerCase().replace(/\/+$/, "").slice(0, 300);

/**
 * Was this seller proven by somebody other than us, at the wallet this payment
 * names? Returns null when it was, else:
 *   unproven      the router paid it below the settlement floor
 *   no_evidence   no settlement history is bound to the wallet paid
 *   by_sales      the chain offers only a count of payments into the wallet,
 *                 which is a floor for routing and no proof of who paid: the
 *                 fund's own sales to other buyers decide (absorbUselessAnswer)
 * On an EVM chain the resolver's evidence wallets are net of the router's
 * purchases already (src/evidence-binding.js).
 */
export function guaranteeEvidence({ ext = {}, chain, paidTo } = {}) {
  if (ext.unproven) return "unproven";
  const wallet = exact(paidTo);
  if (!wallet) return "no_evidence";
  if (!isEvmBuyerChain(chain)) return "by_sales";
  return Array.isArray(ext.evidenceWallets) && ext.evidenceWallets.some((w) => exact(w) === wallet) ? null : "no_evidence";
}

// ---- the state document -----------------------------------------------------
// { rows: [{ t, m, s, w, b }]      what was absorbed: time, micro-dollars, and
//                                  digests of the seller host, wallet and buyer
//   pairs: { key: { e, a, t } }    the fund: micro-dollars earned and absorbed
//                                  over all time, and the last sale
//   buyers: { key: { e, a, t } }   the same for each buyer
//   sales: [{ t, i, k, b, m }]     recent sales not in `e` yet: time, digest of
//                                  the settlement, pair, buyer, micro-dollars earned
//   voids: [[t, i, b]]             settlements owed back, whose sale never counts
//                                  (b: for this buyer only; empty for any)
//   sellers: { key: { f: [[t, buyer digest]], g: [t], until } }
//   days: { "YYYY-MM-DD": { absorbed, m, charged: { rule: n }, reasons: { class: n } } } }
const FILE = process.env.DELIVERY_GUARANTEE_FILE || "/data/delivery-guarantee.json";
let doc = null;
const theDoc = () => (doc ||= createJsonDocument({ file: FILE, log: () => {} }));
let sellers = {};
let readAt = 0, reading = null;
const adopt = (body) => { readAt = Date.now(); sellers = body && typeof body === "object" && body.sellers && typeof body.sellers === "object" ? body.sellers : {}; };

/** One atomic read-modify-write; { ok } false when it did not land. */
function write(mutate) {
  const d = theDoc();
  const run = () => d.update(mutate, { fallback: {} });
  let p;
  if (d.backend === "pg") p = run();
  else {
    // The file backend's update reads, changes and writes before it yields, so
    // the lock held around the call covers all three.
    let release = null;
    try { ensurePrivateDir(dirname(FILE)); release = privateLockSync(`${FILE}.lock`, { waitMs: 250 }); } catch { release = null; }
    if (!release) return Promise.resolve({ ok: false });
    try { p = run(); } finally { release(); }
  }
  let timer;
  return Promise.race([p.then((r) => { if (r.ok) adopt(r.body); return r; }), new Promise((r) => { timer = setTimeout(() => r({ ok: false }), STORE_WAIT_MS); })])
    .catch(() => ({ ok: false })).finally(() => clearTimeout(timer));
}
// With no sale or failure to write, a read removes what is past its time (hourly at most).
let tidiedAt = 0;
function tidyLater(body, now = Date.now()) {
  if (!deliveryGuaranteeOn() || now - tidiedAt < 3600_000 || !overdue(body, now)) return;
  tidiedAt = now;
  void write((b) => tidied(b && typeof b === "object" ? b : {}, now));
}
async function refresh() {
  if (reading) return reading;
  readAt = Date.now();
  reading = theDoc().read({ quiet: true }).then((r) => { if (r.ok) { adopt(r.body); tidyLater(r.body); } return r; }).catch(() => ({ ok: false })).finally(() => { reading = null; });
  return reading;
}
/** Read the stored holds (boot; not awaited on any request path). */
export async function loadDeliveryGuarantee() { if (deliveryGuaranteeOn()) await refresh(); }

const freshRows = (rows, now) => (Array.isArray(rows) ? rows : []).filter((r) => r && Number.isFinite(r.m) && now - r.t < DAY_MS);
function trimSellers(all, now) {
  const last = (e) => Math.max(Number(e?.until) || 0, Number(e?.f?.at(-1)?.[0]) || 0);
  const recent = (e) => (e?.f?.some(([t]) => now - t >= STRIKE_WINDOW_MS) ? { ...e, f: e.f.filter(([t]) => now - t < STRIKE_WINDOW_MS) } : e);
  const live = Object.entries(all).map(([k, e]) => [k, recent(e)]).filter(([, e]) => e && (e.until > now || e.f?.some(([t]) => now - t < STRIKE_WINDOW_MS)));
  return Object.fromEntries(live.sort((a, b) => last(b[1]) - last(a[1])).slice(0, SELLERS_MAX));
}
function trimDays(days) { return Object.fromEntries(Object.entries(days).sort().slice(-DAYS_KEPT)); }

const pairOf = (seller, payTo) => digest("pair", `${hostOf(seller)}\n${exact(payTo)}`);
// The two sides of the fund: where its records are, the field of a sale that
// names one, and how many are kept.
const FUNDS = [["pairs", "k", PAIRS_MAX], ["buyers", "b", BUYERS_MAX]];
/** The stored fund, with sales past SALES_KEPT_MS moved into their records. */
function fundOf(b, now) {
  const fund = { sales: [], voids: (Array.isArray(b.voids) ? b.voids : []).filter(([t]) => now - t < SALES_KEPT_MS) };
  for (const [set] of FUNDS) fund[set] = Object.fromEntries(Object.entries(b[set] || {}).map(([k, p]) => [k, { ...p }]));
  for (const s of Array.isArray(b.sales) ? b.sales : []) {
    const kept = { ...s };
    for (const [set, f] of FUNDS) {
      if (!Object.hasOwn(fund[set], s[f])) kept[f] = "";
      else if (now - s.t >= SALES_KEPT_MS) fund[set][s[f]].e += s.m;
    }
    if (now - s.t < SALES_KEPT_MS) fund.sales.push(kept);
  }
  return fund;
}
/** What each record of one side has earned that counts now, in one pass: a loss at once, a gain after the wait. */
function earnedBy(fund, [set, f], now) {
  const all = new Map(Object.entries(fund[set]).map(([k, p]) => [k, p.e]));
  for (const s of fund.sales) if (all.has(s[f]) && (s.m < 0 || now - s.t >= FUND_WAIT_MS)) all.set(s[f], all.get(s[f]) + s.m);
  return all;
}
/** May this record bear `m` more? False on any figure that is not a number. */
const within = (p, earned, m = 0) => !!p && p.a + m <= earned * FUND_SHARE;
const funded = (fund, side, key, m, now) => within(Object.hasOwn(fund[side[0]], key) ? fund[side[0]][key] : null, earnedBy(fund, side, now).get(key), m);
/** Past its cap a side drops the records sold longest ago, whole: their sales no longer name them. */
function trimFund(fund, now) {
  for (const side of FUNDS) {
    const [set, f, max] = side;
    const extra = Object.keys(fund[set]).length - max;
    if (extra <= 0) continue;
    const earned = earnedBy(fund, side, now);
    const idle = Object.entries(fund[set]).filter(([k, p]) => within(p, earned.get(k))).sort((x, y) => x[1].t - y[1].t);
    for (const [k] of idle.slice(0, extra)) delete fund[set][k];
    for (const s of fund.sales) if (!Object.hasOwn(fund[set], s[f])) s[f] = "";
  }
  return fund;
}
/**
 * Room for one more sale of this pair and buyer: none is refused, and no buyer,
 * seller or burst keeps the others out. The one to go is the oldest, once a day
 * old; younger, it is the oldest of whichever buyer holds the most. What was
 * absorbed is in the records and is never touched.
 */
function makeRoom(fund, keys, now) {
  const oldest = (rows) => rows.reduce((o, s) => (s.t < o.t ? s : o));
  const heaviest = (rows) => { const by = Map.groupBy(rows, (s) => s.b); return [...by.values()].reduce((m, r) => (r.length > m.length ? r : m)); };
  for (const [f, max] of [["b", SALES_PER_BUYER], ["k", SALES_PER_PAIR], [null, SALES_MAX]]) {
    const rows = f ? fund.sales.filter((s) => s[f] === keys[f]) : fund.sales;
    if (rows.length < max) continue;
    let out = oldest(rows);
    if (now - out.t < DAY_MS) out = oldest(heaviest(rows));
    if (out.m < 0 || now - out.t >= DAY_MS) for (const [set, g] of FUNDS) if (Object.hasOwn(fund[set], out[g])) fund[set][out[g]].e += out.m;
    fund.sales = fund.sales.filter((s) => s !== out);
  }
}
/** The record without what is past its time; every write leaves it so. */
const tidied = (b, now) => ({ v: 1, ...b, ...fundOf(b, now), rows: freshRows(b.rows, now), sellers: trimSellers(b.sellers || {}, now) });
const overdue = (b, now) => !!b && (b.rows?.some((r) => now - r.t >= DAY_MS) || b.sales?.some((s) => now - s.t >= SALES_KEPT_MS) || b.voids?.some(([t]) => now - t >= SALES_KEPT_MS) || Object.values(b.sellers || {}).some((e) => e?.f?.some(([t]) => now - t >= STRIKE_WINDOW_MS)));
const settlementKey = (tx) => { const s = String(tx ?? "").trim(); return s ? digest("settlement", /^0x[0-9a-f]+$/i.test(s) ? s.toLowerCase() : s) : null; };

/**
 * A router sale whose buyer payment settled: what it earned goes to the fund of
 * the seller and wallet it was bought from, and to the buyer's. Resolves true
 * when it was recorded.
 *   run      what route-execute noted of the purchase (noteRouterRun)
 *   payer    the buyer, as provenPayerOf names it
 *   paidUsd  what the buyer paid, never more than `listUsd`: the paid figure can
 *            be read from the buyer's own header
 *   tx       the buyer's settlement; one counts once
 *   claimedAt  when a Tempo push transfer was claimed for this run: a debt booked
 *              for it before then was voided by the claim
 */
export async function creditSettledSale({ run, payer, paidUsd, listUsd, tx, claimedAt = null, now = Date.now() } = {}) {
  if (!deliveryGuaranteeOn() || run?.kind !== "external" || run.delivered !== true || run.sellerPaid !== true || !hostOf(run.seller) || !exact(run.paidTo)) return false;
  const i = settlementKey(tx);
  const m = Math.floor(Math.min(Number(paidUsd), Number(listUsd)) * MICRO + 1e-6) - Math.ceil(Number(run.spentUsd) * MICRO - 1e-6);
  if (!i || !exact(payer) || !Number.isFinite(m)) return false;
  const keys = { k: pairOf(run.seller, run.paidTo), b: digest("buyer", exact(payer)) };
  const r = await write((body) => {
    const b = body && typeof body === "object" ? body : {};
    const fund = fundOf(b, now);
    if (fund.sales.some((s) => s.i === i) || fund.voids.some(([t, v, who]) => v === i && (!who || who === keys.b) && !(Number(claimedAt) > t))) return SKIP_UPDATE;
    makeRoom(fund, keys, now);
    for (const [set, f] of FUNDS) fund[set][keys[f]] = { e: 0, a: 0, ...fund[set][keys[f]], t: now };
    fund.sales.push({ t: now, i, ...keys, m });
    return { ...tidied(b, now), ...trimFund(fund, now) };
  });
  return r.ok && r.changed === true;
}

/** A buyer's payment that is owed back: its sale counts for nothing, whether it
 *  was recorded already or comes later. Tried again when the store did not take it. */
export async function uncreditSale(tx, { payer = null, named = false, now = Date.now(), waits = [5_000, 60_000, 600_000] } = {}) {
  const i = settlementKey(tx);
  // `named`: the buyer named this payment itself (a push transfer), so the debt is
  // only about the sale of the buyer it was proven to come from.
  if (!deliveryGuaranteeOn() || !i || (named && !exact(payer))) return false;
  const who = named ? digest("buyer", exact(payer)) : "";
  const r = await write((body) => {
    const b = body && typeof body === "object" ? body : {};
    const fund = fundOf(b, now);
    const gone = (s) => s.i === i && s.m >= 0 && (!who || s.b === who);
    if (fund.voids.some((v) => v[1] === i && (v[2] || "") === who) && !fund.sales.some(gone)) return SKIP_UPDATE;
    // A sale made at a loss stays counted.
    fund.sales = fund.sales.filter((s) => !gone(s));
    fund.voids = [...fund.voids.filter((v) => v[1] !== i || (v[2] || "") !== who), [now, i, who]].slice(-VOIDS_MAX);
    return { ...tidied(b, now), ...fund };
  });
  if (!r.ok && waits.length) setTimeout(() => { void uncreditSale(tx, { payer, named, now, waits: waits.slice(1) }); }, waits[0]).unref?.();
  return r.ok;
}

/** A debt as the refund ledger books it (onRefundOwed). A Tempo one can rest on a
 *  hash the buyer typed; any other names a settlement its receipt proved. */
export async function uncreditOwedSale({ slug, tx, network, payer } = {}) {
  if (!tx || (slug && !isRouterCallSlug(slug))) return false;
  return uncreditSale(tx, { payer, named: /^(tempo|eip155:4217)$/.test(String(network)) });
}

/**
 * A paid answer that answered nothing: may we absorb it? Books the answer in
 * the same write when we may, and counts it against the seller either way (the header's last note).
 * Resolves { absorbed, rule }: `rule` names what left it to the buyer. Never
 * throws.
 *   usd       what the signed payment could move
 *   evidence  guaranteeEvidence's answer
 */
export async function absorbUselessAnswer({ seller, payTo, payer, usd, why, evidence = null, now = Date.now() } = {}) {
  try {
    const L = guaranteeLimits();
    const m = Math.ceil(Number(usd) * MICRO - 1e-6);
    const key = sellerKeyOf(seller);
    const row = { t: now, m, s: digest("seller", hostOf(seller)), w: digest("wallet", exact(payTo)), b: digest("buyer", exact(payer)) };
    const pair = pairOf(seller, payTo);
    const over = (usedMicro, limitUsd) => usedMicro + m > Math.round(limitUsd * MICRO);
    let rule = null;
    const r = await write((body) => {
      const b = body && typeof body === "object" ? body : {};
      const rows = freshRows(b.rows, now);
      const fund = fundOf(b, now);
      const used = (k) => rows.reduce((s, x) => s + (!k || x[k] === row[k] ? x.m : 0), 0);
      const others = new Set(fund.sales.filter((s) => s.k === pair && s.b && s.b !== row.b && now - s.t >= FUND_WAIT_MS).map((s) => s.b)).size;
      rule = (evidence === "by_sales" ? (others >= MIN_OTHER_BUYERS ? null : "no_evidence") : evidence)
        || (!(m > 0) || !payTo || !payer || !key ? "unattributed"
          : over(0, L.answerMaxUsd) ? "answer_limit"
            : over(used("b"), L.buyerDayUsd) ? "buyer_limit"
              : over(used("w"), L.walletDayUsd) ? "wallet_limit"
                : over(used("s"), L.sellerDayUsd) ? "seller_limit"
                  : over(used(null), L.dayUsd) || rows.length >= ROWS_MAX ? "day_limit"
                    : !funded(fund, FUNDS[0], pair, m, now) ? "seller_fund"
                      : !funded(fund, FUNDS[1], row.b, m, now) ? "buyer_fund" : null);
      if (!rule) { rows.push(row); fund.pairs[pair].a += m; fund.buyers[row.b].a += m; }
      const all = { ...(b.sellers || {}) };
      const e = { ...(all[key] || {}) };
      const counts = !!payer && !(e.f || []).some(([t, who]) => who === row.b && now - t < STRIKE_WINDOW_MS)
        && fund.sales.some((s) => s.k === pair && s.b === row.b && now - s.t >= FUND_WAIT_MS);
      const f = [...(e.f || []).filter(([t]) => now - t < STRIKE_WINDOW_MS), ...(counts ? [[now, row.b]] : [])].slice(-PER_SELLER_MAX);
      const g = f.length ? (e.g || []).filter((t) => t >= f[0][0]) : [];
      // Held: the count starts again when the hold ends.
      all[key] = f.length >= Math.max(2, L.sellerFailures) && f.length > g.length ? { f: [], g: [], until: now + L.holdHours * 3600_000 } : { ...e, f, g };
      const day = new Date(now).toISOString().slice(0, 10);
      const d = { absorbed: 0, m: 0, charged: {}, reasons: {}, ...(b.days?.[day] || {}) };
      if (rule) d.charged = { ...d.charged, [rule]: (d.charged[rule] || 0) + 1 };
      else { d.absorbed++; d.m += m; }
      d.reasons = { ...d.reasons, [why]: (d.reasons[why] || 0) + 1 };
      return { v: 1, rows, ...fund, sellers: trimSellers(all, now), days: trimDays({ ...(b.days || {}), [day]: d }) };
    });
    if (!r.ok) { console.warn("[delivery-guarantee] the record could not be written; the answer is delivered and charged"); return { absorbed: false, rule: "store" }; }
    return { absorbed: !rule, rule };
  } catch (e) {
    console.warn(`[delivery-guarantee] ${String(e?.message || e).slice(0, 120)}; the answer is delivered and charged`);
    return { absorbed: false, rule: "store" };
  }
}

/** A paid answer that was usable, for a seller with failures on record only. */
export function noteUsableAnswer(seller, now = Date.now()) {
  const key = sellerKeyOf(seller);
  if (!Object.hasOwn(sellers, key) || !sellers[key].f?.length) return null;
  return write((body) => {
    const e = body?.sellers?.[key];
    if (e?.f?.length) e.g = [...(e.g || []), now].slice(-PER_SELLER_MAX);
    return body;
  });
}

// Another process may have written a hold: this copy is read again in the
// background, and the request that asked is never kept waiting for it.
const refreshIfStale = () => { if (Date.now() - readAt > REFRESH_MS) void refresh(); };
const heldNow = (e, now) => !!e && Number(e.until) > now;
/** True while the router asks this seller last (see the header note). */
export function deliveryHeld(ref, now = Date.now()) {
  if (!deliveryGuaranteeOn()) return false;
  refreshIfStale();
  const key = sellerKeyOf(ref);
  return !!key && Object.hasOwn(sellers, key) && heldNow(sellers[key], now);
}
/** How many sellers are held now (the router resolves that many more candidates). */
export function deliveryHeldCount(now = Date.now()) {
  if (deliveryGuaranteeOn()) refreshIfStale();
  return deliveryGuaranteeOn() ? Object.values(sellers).filter((e) => heldNow(e, now)).length : 0;
}

/** The operator view: the last 24 hours, each day's counts, the sellers held. */
export async function deliveryGuaranteeReport(now = Date.now()) {
  const limits = guaranteeLimits();
  const r = await refresh();
  if (!r.ok) return { on: deliveryGuaranteeOn(), limits, error: "the record could not be read" };
  const b = r.body || {};
  const rows = freshRows(b.rows, now);
  const usd = (m) => Number((m / MICRO).toFixed(6));
  const m = rows.reduce((s, x) => s + x.m, 0);
  return {
    on: deliveryGuaranteeOn(), limits,
    last24h: { absorbed: rows.length, absorbedUsd: usd(m), leftUsd: Math.max(0, usd(Math.round(limits.dayUsd * MICRO) - m)), buyers: new Set(rows.map((x) => x.b)).size, sellers: new Set(rows.map((x) => x.s)).size },
    // Over all time: what outside sellers' sales earned, and what of it was absorbed.
    fund: (() => {
      const f = fundOf(b, now), all = Object.keys(f.pairs);
      return { sellers: all.length, buyers: Object.keys(f.buyers).length, earnedUsd: usd([...earnedBy(f, FUNDS[0], now).values()].reduce((s, e) => s + e, 0)), absorbedUsd: usd(all.reduce((s, k) => s + f.pairs[k].a, 0)) };
    })(),
    // Per UTC day: answers absorbed and what they cost, the ones charged as
    // before by the rule that left them so, and every one by its class.
    days: Object.entries(b.days || {}).sort().reverse().map(([day, d]) => ({ day, absorbed: d.absorbed, absorbedUsd: usd(d.m), charged: d.charged, reasons: d.reasons })),
    held: Object.entries(b.sellers || {}).filter(([, e]) => heldNow(e, now)).map(([seller, e]) => ({ seller, until: new Date(e.until).toISOString() })),
    failing: Object.entries(b.sellers || {}).filter(([, e]) => !heldNow(e, now) && e.f?.length).map(([seller, e]) => ({ seller, failures: e.f.length, usable: (e.g || []).length })),
  };
}

/** Tests only: forget this process's copy (the stored document stays). */
export function __forgetForTest() { sellers = {}; readAt = 0; doc = null; }
/** Tests only: this process's copy is as old as one it must read again. */
export function __staleForTest() { readAt = 0; }
