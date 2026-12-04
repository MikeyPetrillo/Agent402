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
// The bound is money, because the buyer may own the seller: pay the router,
// have the router pay that seller, answer junk, and keep our payment while
// being charged nothing. So an answer is absorbed only when every one of these
// has room, and is otherwise delivered and charged as before (nobody is ever
// refused for it):
//   - the seller was proven, at the wallet this payment names, by payments
//     that are not the router's own (guaranteeEvidence);
//   - its price is at most DELIVERY_GUARANTEE_ANSWER_MAX_USD;
//   - what was absorbed in the last 24 hours plus this price stays inside the
//     limit for the service, for the seller's host, for the wallet paid and
//     for the buyer.
// THE MOST AN ATTACKER CAN TAKE IN ANY 24 HOURS IS THE SERVICE LIMIT, $1 by
// default, whatever number of wallets and sellers it holds ($0.10 through one
// seller or one payout wallet). The window rolls, so no midnight gives a second
// budget. Nothing but time clears a row: a paid success is what an attacker
// would interleave to reset one.
//
// The decision and its row are one conditional write of one state document, so
// replicas add up and a restart forgets nothing. On the file backend the write
// is made under a lock file, so two processes cannot both spend the last of a
// limit. A store that does not answer, or no durable store at all, absorbs
// nothing.
//
// A seller whose paid answers keep failing this way is not bought from for
// DELIVERY_GUARANTEE_HOLD_HOURS: DELIVERY_GUARANTEE_SELLER_FAILURES of them
// inside a week from two buyers or more (twice as many from one), and more of
// them than usable answers since the first. One input sent again counts every
// second time, so a client that retries one call, or one buyer that sends bad
// inputs, does not soon hold a working seller out for everyone.
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { createJsonDocument } from "./json-document.js";
import { ensurePrivateDir, privateLockSync } from "./private-file.js";
import { isEvmBuyerChain } from "./evm-buyer-chains.js";
import { routerPurchasesSnapshot } from "./router-purchases.js";

const MICRO = 1_000_000;
const DAY_MS = 24 * 3600_000;
const STRIKE_WINDOW_MS = 7 * DAY_MS;
const ROWS_MAX = 5_000;
const SELLERS_MAX = 500;
const PER_SELLER_MAX = 50;
const DAYS_KEPT = 30;
const REFRESH_MS = 15_000;
const STORE_WAIT_MS = 2_000;
// Payments into the seller's wallet that are not the router's own, on a chain
// whose proof is a count read at that wallet.
export const MIN_OTHER_PAYMENTS = 10;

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

const digest = (kind, v) => createHash("sha256").update(`delivery-guarantee\n${kind}\n${v}`).digest("hex").slice(0, 16);
// An EVM address has one identity whatever its case; every other kind is exact.
const exact = (a) => { const s = String(a ?? "").trim(); return /^0x[0-9a-f]{40}$/i.test(s) ? s.toLowerCase() : s; };
const hostOf = (ref) => { try { return new URL(/^https?:\/\//i.test(String(ref)) ? String(ref) : `https://${ref}`).host.toLowerCase(); } catch { return ""; } };
const sellerKeyOf = (ref) => String(ref ?? "").trim().toLowerCase().replace(/\/+$/, "").slice(0, 300);

/**
 * Was this seller proven by somebody other than us, at the wallet this payment
 * names? Returns null when it was, else the reason it was not:
 *   unproven       the router paid it below the settlement floor
 *   no_evidence    no settlement history is bound to the wallet paid
 *   own_purchases  what is known of the wallet is, or may be, our own buying
 * On an EVM chain the resolver's evidence wallets are net of the router's
 * purchases already (src/evidence-binding.js). On the others the proof is a
 * count of payments into the wallet, so the router's own are taken off it.
 */
export function guaranteeEvidence({ ext = {}, chain, paidTo, inbound = null, purchases = routerPurchasesSnapshot } = {}) {
  if (ext.unproven) return "unproven";
  const wallet = exact(paidTo);
  if (!wallet) return "no_evidence";
  if (isEvmBuyerChain(chain)) return Array.isArray(ext.evidenceWallets) && ext.evidenceWallets.some((w) => exact(w) === wallet) ? null : "no_evidence";
  // Algorand's count belongs to the address the candidate was bound to; the
  // Tempo and Solana counts are read at pay time, at the wallet paid.
  const count = chain === "algorand" ? (exact(ext.provenPayTo) === wallet ? Number(ext.settled) : NaN) : Number(inbound ?? NaN);
  if (!(count > 0)) return "no_evidence";
  let own = 0;
  try { for (const m of purchases().values()) own += Number(m.get(wallet)?.calls) || 0; } catch { return "own_purchases"; }
  return count - own >= MIN_OTHER_PAYMENTS ? null : "own_purchases";
}

// ---- the state document -----------------------------------------------------
// { rows: [{ t, m, s, w, b }]      what was absorbed: time, micro-dollars, and
//                                  digests of the seller host, wallet and buyer
//   sellers: { key: { f: [[t, input digest, buyer digest]], g: [t], until } }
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
async function refresh() {
  if (reading) return reading;
  readAt = Date.now();
  reading = theDoc().read({ quiet: true }).then((r) => { if (r.ok) adopt(r.body); return r; }).catch(() => ({ ok: false })).finally(() => { reading = null; });
  return reading;
}
/** Read the stored holds (boot; not awaited on any request path). */
export async function loadDeliveryGuarantee() { if (deliveryGuaranteeOn()) await refresh(); }

const freshRows = (rows, now) => (Array.isArray(rows) ? rows : []).filter((r) => r && Number.isFinite(r.m) && now - r.t < DAY_MS);
/** Failures of one seller: one input counts every second time it is sent. */
function strikesOf(f) {
  const by = new Map();
  for (const [, k] of f) by.set(k, (by.get(k) || 0) + 1);
  let n = 0;
  for (const c of by.values()) n += Math.ceil(c / 2);
  return n;
}
function trimSellers(all, now) {
  const last = (e) => Math.max(Number(e?.until) || 0, Number(e?.f?.at(-1)?.[0]) || 0);
  const live = Object.entries(all).filter(([, e]) => e && (e.until > now || e.f?.some(([t]) => now - t < STRIKE_WINDOW_MS)));
  return Object.fromEntries(live.sort((a, b) => last(b[1]) - last(a[1])).slice(0, SELLERS_MAX));
}
function trimDays(days) { return Object.fromEntries(Object.entries(days).sort().slice(-DAYS_KEPT)); }

/**
 * A paid answer that answered nothing: may we absorb it? Books the answer in
 * the same write when we may, and counts it against the seller either way.
 * Resolves { absorbed, rule }: `rule` names what left it to the buyer. Never
 * throws.
 *   usd       what the signed payment could move
 *   evidence  guaranteeEvidence's answer (null = proven by others)
 *   input     what the seller was asked, for the repeat rule
 */
export async function absorbUselessAnswer({ seller, payTo, payer, usd, why, evidence = null, input = "", now = Date.now() } = {}) {
  try {
    const L = guaranteeLimits();
    const m = Math.ceil(Number(usd) * MICRO - 1e-6);
    const key = sellerKeyOf(seller);
    const row = { t: now, m, s: digest("seller", hostOf(seller)), w: digest("wallet", exact(payTo)), b: digest("buyer", exact(payer)) };
    const inputKey = digest("input", input);
    const over = (usedMicro, limitUsd) => usedMicro + m > Math.round(limitUsd * MICRO);
    let rule = null;
    const r = await write((body) => {
      const b = body && typeof body === "object" ? body : {};
      const rows = freshRows(b.rows, now);
      const used = (k) => rows.reduce((s, x) => s + (!k || x[k] === row[k] ? x.m : 0), 0);
      rule = evidence
        || (!(m > 0) || !payTo || !payer || !key ? "unattributed"
          : over(0, L.answerMaxUsd) ? "answer_limit"
            : over(used("b"), L.buyerDayUsd) ? "buyer_limit"
              : over(used("w"), L.walletDayUsd) ? "wallet_limit"
                : over(used("s"), L.sellerDayUsd) ? "seller_limit"
                  : over(used(null), L.dayUsd) || rows.length >= ROWS_MAX ? "day_limit" : null);
      if (!rule) rows.push(row);
      const all = { ...(b.sellers || {}) };
      const e = { ...(all[key] || {}) };
      const f = [...(e.f || []).filter(([t]) => now - t < STRIKE_WINDOW_MS), [now, inputKey, row.b]].slice(-PER_SELLER_MAX);
      const g = (e.g || []).filter((t) => t >= f[0][0]);
      const n = strikesOf(f);
      const needed = new Set(f.map((x) => x[2])).size > 1 ? L.sellerFailures : 2 * L.sellerFailures;
      // Held: the count starts again when the hold ends.
      all[key] = n >= needed && n > g.length ? { f: [], g: [], until: now + L.holdHours * 3600_000 } : { ...e, f, g };
      const day = new Date(now).toISOString().slice(0, 10);
      const d = { absorbed: 0, m: 0, charged: {}, reasons: {}, ...(b.days?.[day] || {}) };
      if (rule) d.charged = { ...d.charged, [rule]: (d.charged[rule] || 0) + 1 };
      else { d.absorbed++; d.m += m; }
      d.reasons = { ...d.reasons, [why]: (d.reasons[why] || 0) + 1 };
      return { v: 1, rows, sellers: trimSellers(all, now), days: trimDays({ ...(b.days || {}), [day]: d }) };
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

const heldNow = (e, now) => !!e && Number(e.until) > now;
/** True while the router does not buy from this seller (see the header note). */
export function deliveryHeld(ref, now = Date.now()) {
  if (!deliveryGuaranteeOn()) return false;
  if (Date.now() - readAt > REFRESH_MS) void refresh();
  const key = sellerKeyOf(ref);
  return !!key && Object.hasOwn(sellers, key) && heldNow(sellers[key], now);
}
/** How many sellers are held now (the router resolves that many more candidates). */
export function deliveryHeldCount(now = Date.now()) {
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
    // Per UTC day: answers absorbed and what they cost, the ones charged as
    // before by the rule that left them so, and every one by its class.
    days: Object.entries(b.days || {}).sort().reverse().map(([day, d]) => ({ day, absorbed: d.absorbed, absorbedUsd: usd(d.m), charged: d.charged, reasons: d.reasons })),
    held: Object.entries(b.sellers || {}).filter(([, e]) => heldNow(e, now)).map(([seller, e]) => ({ seller, until: new Date(e.until).toISOString() })),
    failing: Object.entries(b.sellers || {}).filter(([, e]) => !heldNow(e, now) && e.f?.length).map(([seller, e]) => ({ seller, failures: strikesOf(e.f), usable: (e.g || []).length })),
  };
}

/** Tests only: forget this process's copy (the stored document stays). */
export function __forgetForTest() { sellers = {}; readAt = 0; doc = null; }
