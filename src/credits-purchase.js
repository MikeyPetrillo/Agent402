// CREDITS PURCHASES PAID FROM A WALLET: the engine.
//
// One request adds one fixed pack to a credits key that already exists, paid
// in stablecoins on Tempo over MPP (method `tempo`, intent `charge`, a signed
// transaction this server broadcasts). Off unless CREDITS_MPP_PURCHASE=on
// (src/credits-sales.js creditsApiPurchaseOn); the HTTP shape is
// src/credits-purchase-route.js.
//
// THE RULES THIS FILE KEEPS
//   - A key is never made here. The key was first bought by card, where its
//     holder's email, billing place, use and terms were taken.
//   - Packs only, at the pack price, in whole cents end to end. No fee.
//   - Every refusal that can be known is given BEFORE money moves: the
//     binding, the paying wallet's proof, the sanctions screen, the key's
//     eligibility, the cap and the daily limit. A refusal there takes nothing.
//   - The purchase record is written before the broadcast, and credit is
//     granted only once the chain shows the transfer final (token, recipient,
//     exact amount, the challenge's memo). The relay's word alone grants none.
//   - Exactly one outcome per transfer: credited, or owed back, or held as
//     blocked. One resolver moves a row, by conditional update only.
//   - "Nothing was charged" is said only on the chain's own word: a row ends
//     `failed` when the chain was READ and shows the transaction can no longer
//     land (no receipt, and the head block's time is past the transaction's
//     validity; or a finalized failure). A chain that could not be read is
//     never taken for one that shows nothing. A transaction with no validity
//     end, or one that outlives its challenge, is refused before anything is
//     sent.
//   - The server sends no stablecoin. A payment that arrived and could not be
//     credited is booked as owed (src/refund-ledger.js) to the proven paying
//     address and repaid by the hand-run refund, never to another address.
//   - Credit bought here is final: src/credits.js refundPlan plans none of it.
//
// States of a purchase row (collection `credit_purchases`, kept 10 years):
//   settling     the record is written and the transaction may be on its way
//   settled      the chain shows the transfer final; credit follows
//   credited     the credits are on the key                       (terminal)
//   failed       nothing was charged; the same id can be used again
//   refund_owed  the payment arrived and could not be credited    (terminal)
//   blocked      the paying wallet was found listed after it paid (terminal)
//
// A TRANSFER BESIDE A PURCHASE has a record of its own in the same collection
// (id `cx_...`, keyed on the transaction), so it too has exactly one outcome:
//   kind "watch"  a signed transaction this server answered "not sent" for
//                 while it could still land (the relay refused it, or was
//                 never reached; its holder can still send it). `watching`
//                 until the chain shows it can no longer land (`gone`) or
//                 shows it final (`refund_owed`, or `blocked`).
//   kind "push"   a transfer already sent against a purchase challenge. This
//                 route takes none: when the chain shows it paid this server
//                 it is `refund_owed` for the amount the chain shows, to the
//                 address the chain shows (or `blocked`), and never credited.
import { createHash, createHmac } from "node:crypto";
import { readCredential } from "./mpp-credential.js";
import { challengeKindOf, challengeMetaOf, CHALLENGE_KIND_KEY, CREDITS_PURCHASE_KIND } from "./challenge-kind.js";
import { stateDbEnabled, stateDbSchema, stateQuery } from "./state-db.js";
import { CREDITS_PURCHASE_RETENTION_YEARS } from "./credits-sales.js";

export const PURCHASE_COLLECTION = "credit_purchases";
/** How long a purchase row is kept: the record of the sale and of the screen that ran before it. */
export const PURCHASE_RETENTION_YEARS = CREDITS_PURCHASE_RETENTION_YEARS;
/** A purchase challenge's life, seconds. */
export const PURCHASE_CHALLENGE_SECONDS = 300;
/** The refund ledger wire of a payment on this route that is owed back. */
export const PURCHASE_OWED_WIRE = "mpp-tempo-credits";
/** The sales ledger rail and wire of a pack bought here: a prepayment, never
 *  a paid call. The wire is its own, so a reader keyed on the per-call Tempo
 *  wire never counts a pack as a payment for a call. */
export const WALLET_PREPAID_RAIL = "wallet-prepaid";
export const WALLET_PREPAID_WIRE = "mpp-tempo-credits";
/** How long the paid request waits for the chain's proof before answering 202. */
export const PURCHASE_CONFIRM_BOUND_MS = 12_000;
const PURCHASE_CONFIRM_STEP_MS = 400;
/** Past a transaction's validity end by this much, one that has not landed cannot. */
export const PURCHASE_LAND_MARGIN_MS = 90_000;
/** A signed transaction may stay valid this long past its challenge's expiry, and no longer. */
export const PURCHASE_VALIDITY_SLACK_MS = 60_000;
/** A row still `settling` this long past the time its transaction could land is listed for a person. */
export const PURCHASE_STUCK_MS = 15 * 60_000;
/** The rolling 12-month total of wallet top-ups on California-billed keys at which the operator view raises an alarm. */
export const PURCHASE_CA_ALARM_USD = 25_000;
/** A reservation with no purchase row behind it is released once it is this old. */
export const PURCHASE_ORPHAN_RESERVATION_MS = 15 * 60_000;
export const PURCHASE_STATES = Object.freeze(["settling", "settled", "credited", "failed", "refund_owed", "blocked"]);
/** The states of a record beside a purchase (a watch or a push; see the header). */
export const PURCHASE_SIDE_STATES = Object.freeze(["watching", "gone", "refund_owed", "blocked"]);
const ID_RE = /^cp_[0-9a-f]{24}$/;
export const isPurchaseId = (id) => typeof id === "string" && ID_RE.test(id);
const TX_RE = /^0x[0-9a-f]{64}$/;
/** The id of the record kept for a transfer beside a purchase: one per transaction. */
export const sideIdOf = (tx) => (typeof tx === "string" && TX_RE.test(tx.toLowerCase()) ? `cx_${createHash("sha256").update(tx.toLowerCase()).digest("hex").slice(0, 24)}` : null);
/** Rows the sweep still has work on: not at an end, an owed row not yet on the books, a reservation not yet released. */
const isOpenRow = (r) => r?.state === "settling" || r?.state === "settled" || r?.state === "watching" || (r?.state === "refund_owed" && r.owedBooked !== true) || (r?.state === "failed" && r.released === false);

/** The purchase id: the same key and Idempotency-Key always name the same
 *  purchase, with nothing stored by the unpaid request. */
export function purchaseIdOf(secretKey, keyId, idempotencyKey) {
  if (!secretKey || !keyId || typeof idempotencyKey !== "string" || !idempotencyKey) return null;
  return `cp_${createHmac("sha256", String(secretKey)).update(`credits-purchase|${String(keyId)}|${idempotencyKey}`).digest("hex").slice(0, 24)}`;
}

/** A dollar figure as whole cents, read by pattern, never as a floating-point
 *  number: "10", "10.0" or "10.00". Null for anything else. */
export function usdTextToCents(text) {
  const m = /^(0|[1-9][0-9]{0,5})(?:\.([0-9]{1,2}))?$/.exec(typeof text === "string" ? text.trim() : "");
  if (!m) return null;
  return Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, "0")) : 0);
}
const centsText = (cents) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
/** Whole cents as base units of a token with `decimals` places (at least 2). */
export function centsToBaseUnits(cents, decimals = 6) {
  if (!Number.isInteger(cents) || cents <= 0 || !Number.isInteger(decimals) || decimals < 2) return null;
  return BigInt(cents) * 10n ** BigInt(decimals - 2);
}

/**
 * The request body: `{ pack, terms }`, or `{ credit_amount_usd, terms }` when
 * the figure is exactly a pack's price. `packs` is the table on sale
 * ({ id: { cents } }). Answers { ok: true, packKey, cents } or a 400.
 */
export function parsePurchaseBody(body, { packs, termsVersion, termsUrl = null } = {}) {
  const validPacks = Object.keys(packs || {});
  const bad = (error, code, extra = {}) => ({ ok: false, http: 400, body: { error, code, validPacks, termsVersion, ...extra } });
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("Send a JSON body naming a pack and the terms version you accept.", "invalid_body");
  let packKey = null;
  if (body.pack != null) {
    if (typeof body.pack !== "string" || !Object.hasOwn(packs, body.pack)) return bad("Unknown credit pack.", "unknown_pack");
    packKey = body.pack;
  } else if (body.credit_amount_usd != null) {
    const cents = usdTextToCents(body.credit_amount_usd);
    packKey = cents == null ? null : validPacks.find((k) => packs[k].cents === cents) || null;
    if (!packKey) return bad("credit_amount_usd must be a string equal to a pack's price, such as \"10.00\".", "amount_not_a_pack");
  } else return bad("Name a pack.", "pack_required");
  if (typeof body.terms !== "string" || body.terms !== termsVersion) return bad("Send the current terms version in `terms` to accept it for this purchase.", "terms_version", termsUrl ? { termsUrl } : {});
  return { ok: true, packKey, cents: packs[packKey].cents };
}

/** What a purchase challenge binds, beside the nonce, under its HMAC. */
export function purchaseMeta({ keyId, packKey, cents, id, terms }) {
  return { [CHALLENGE_KIND_KEY]: CREDITS_PURCHASE_KIND, a402_key: String(keyId), a402_pack: String(packKey), a402_cents: String(cents), a402_id: String(id), a402_terms: String(terms) };
}

/**
 * Is this credential's challenge the one this server minted for THIS
 * purchase? `ours(ch)` is the Tempo gate's own check (minted here, our realm,
 * unexpired, a token we offer, our recipient, Tempo mainnet); on top of it the
 * challenge must carry the purchase mark and name this key, pack, amount in
 * cents, purchase id and terms version, its amount must be EXACTLY the pack's
 * base units, its token must be one this route accepts, and the credential
 * must be a signed transaction (a transfer already sent is not taken here)
 * whose transfer carries this challenge's memo (`memoBound`).
 * Pure, never throws. { ok: true, challenge, token, amountAtomic } or
 * { ok: false, reason, push }.
 */
export function checkPurchaseBinding(credentialText, { ours, keyId, packKey, cents, id, terms, tokens = null, decimals = 6, highS = null, memoBound = null } = {}) {
  const bad = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  let credential;
  try { credential = readCredential(credentialText); } catch { return bad("credential does not deserialize"); }
  const ch = credential?.challenge;
  const notOurs = typeof ours === "function" ? ours(ch) : "no challenge check configured";
  if (notOurs) return bad(notOurs);
  const push = credential?.payload?.type === "hash";
  // `push` is said only of a challenge this server issued FOR A PURCHASE: a
  // transfer sent against any other challenge is no business of this route.
  if (challengeKindOf(ch) !== CREDITS_PURCHASE_KIND) return bad("this challenge was not issued for a credits purchase");
  const m = challengeMetaOf(ch) || {};
  if (m.a402_key !== String(keyId)) return bad("this challenge was issued for another key", { push });
  if (m.a402_id !== String(id)) return bad("this challenge was issued for another purchase (a different Idempotency-Key)", { push });
  if (m.a402_pack !== String(packKey) || m.a402_cents !== String(cents)) return bad("this challenge was issued for another pack", { push });
  if (m.a402_terms !== String(terms)) return bad("this challenge was issued under an earlier terms version", { push });
  const expected = centsToBaseUnits(cents, decimals);
  let amount;
  try { amount = BigInt(String(ch.request?.amount)); } catch { return bad("challenge amount is not an integer base-units string", { push }); }
  if (expected == null || amount !== expected) return bad("challenge amount is not exactly the pack's price", { push });
  const token = String(ch.request?.currency || "").toLowerCase();
  if (Array.isArray(tokens) && !tokens.map((t) => String(t).toLowerCase()).includes(token)) return bad("challenge currency is not one this route accepts", { push });
  if (push) return bad("this route takes a signed transaction, not a transfer already sent", { push: true });
  if (credential?.payload?.type !== "transaction") return bad("credential payload type does not pay this challenge");
  if (typeof highS === "function" && highS(credential.payload.signature)) return bad("transaction signature is not in the canonical low-s form");
  // One transaction pays one purchase: a transfer made under another
  // challenge's memo is refused here, whatever the payment check would say.
  if (typeof memoBound === "function" && memoBound(credentialText) !== true) return bad("the signed transfer does not carry this challenge's memo");
  return { ok: true, challenge: ch, token, amountAtomic: amount, expiresAtMs: Date.parse(ch.expires) };
}

// ---- the purchase store -----------------------------------------------------
// `insert` is the conditional insert that makes one writer per purchase id;
// `move` changes a row only while its state is one of `from` (the resolver's
// conditional update). Rows are never deleted here.
// A row is removed only at an end, with nothing left to do on it, and never
// while it is held as blocked (that one waits for a person, however long).
const lastChangeOf = (r) => Math.max(...[r.createdAt, r.settledAt, r.creditedAt, r.failedAt, r.owedAt, r.goneAt, r.rescreenedAt].map((v) => Number(v) || 0));
const prunable = (r, beforeMs) => ["credited", "failed", "gone", "refund_owed"].includes(r?.state) && !isOpenRow(r) && lastChangeOf(r) < beforeMs;
export function createMemoryPurchaseStore() {
  const rows = new Map();
  const copy = (r) => (r ? JSON.parse(JSON.stringify(r)) : null);
  return {
    async get(id) { return copy(rows.get(id)); },
    async insert(id, row) { if (rows.has(id)) return false; rows.set(id, copy({ ...row, id })); return true; },
    async move(id, from, patch) {
      const r = rows.get(id);
      if (!r || !from.includes(r.state)) return null;
      const next = { ...r, ...copy(patch) };
      for (const [k, v] of Object.entries(patch)) if (v === null) delete next[k];
      rows.set(id, next);
      return copy(next);
    },
    async list(states) { return [...rows.values()].filter((r) => states.includes(r.state)).map(copy); },
    async listOpen() { return [...rows.values()].filter(isOpenRow).map(copy); },
    async countByState() { const out = {}; for (const r of rows.values()) { const k = `${r.kind || "purchase"}:${r.state}`; out[k] = (out[k] || 0) + 1; } return out; },
    /** Credited purchases since `sinceMs`, by where the key is billed: [{ country, state, cents, n, flagged }]. */
    async tally(sinceMs = 0) {
      const by = new Map();
      for (const r of rows.values()) {
        if (r.kind || r.state !== "credited" || r.own === true || !(Number(r.creditedAt) >= sinceMs)) continue;
        const k = `${r.billingCountry || ""}|${r.billingState || ""}`;
        const t = by.get(k) || { country: r.billingCountry || null, state: r.billingState || null, cents: 0, n: 0, flagged: 0 };
        t.cents += Number(r.cents) || 0; t.n++; if (Array.isArray(r.flags) && r.flags.length) t.flagged++;
        by.set(k, t);
      }
      return [...by.values()];
    },
    /** Remove rows at an end whose last change is before `beforeMs` (never one still open, never a blocked one). */
    async prune(beforeMs, { apply = false } = {}) {
      let n = 0;
      for (const [id, r] of rows) if (prunable(r, beforeMs)) { n++; if (apply) rows.delete(id); }
      return n;
    },
    _rows: rows,
  };
}
export function createPgPurchaseStore() {
  const T = () => `${stateDbSchema()}.records`;
  return {
    async get(id) { return (await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 AND id = $2`, [PURCHASE_COLLECTION, id])).rows[0]?.body ?? null; },
    async insert(id, row) { return (await stateQuery(`INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO NOTHING`, [PURCHASE_COLLECTION, id, JSON.stringify({ ...row, id })])).rowCount === 1; },
    // jsonb_strip_nulls drops the fields a patch sets to null (the stored credential, once the row is at an end).
    async move(id, from, patch) {
      const r = await stateQuery(`UPDATE ${T()} SET body = jsonb_strip_nulls(body || $3::jsonb), updated_at = now() WHERE collection = $1 AND id = $2 AND body->>'state' = ANY($4::text[]) RETURNING body`, [PURCHASE_COLLECTION, id, JSON.stringify(patch), from]);
      return r.rows[0]?.body ?? null;
    },
    async list(states) { return (await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 AND body->>'state' = ANY($2::text[]) ORDER BY id`, [PURCHASE_COLLECTION, states])).rows.map((x) => x.body); },
    // The sweep's read: only rows it still has work on, never every row ever at an end.
    async listOpen() {
      return (await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 AND (body->>'state' IN ('settling', 'settled', 'watching') OR (body->>'state' = 'refund_owed' AND body->>'owedBooked' IS DISTINCT FROM 'true') OR (body->>'state' = 'failed' AND body->>'released' = 'false')) ORDER BY id`, [PURCHASE_COLLECTION])).rows.map((x) => x.body);
    },
    async countByState() {
      const out = {};
      for (const x of (await stateQuery(`SELECT COALESCE(body->>'kind', 'purchase') AS kind, body->>'state' AS state, count(*)::int AS n FROM ${T()} WHERE collection = $1 GROUP BY 1, 2`, [PURCHASE_COLLECTION])).rows) out[`${x.kind}:${x.state}`] = x.n;
      return out;
    },
    async tally(sinceMs = 0) {
      const r = await stateQuery(`SELECT body->>'billingCountry' AS country, body->>'billingState' AS state, COALESCE(sum((body->>'cents')::bigint), 0)::bigint AS cents, count(*)::int AS n, count(*) FILTER (WHERE jsonb_typeof(body->'flags') = 'array' AND jsonb_array_length(body->'flags') > 0)::int AS flagged FROM ${T()} WHERE collection = $1 AND body->>'kind' IS NULL AND body->>'state' = 'credited' AND body->>'own' IS DISTINCT FROM 'true' AND (body->>'creditedAt')::bigint >= $2 GROUP BY 1, 2`, [PURCHASE_COLLECTION, Math.floor(Number(sinceMs) || 0)]);
      return r.rows.map((x) => ({ country: x.country || null, state: x.state || null, cents: Number(x.cents) || 0, n: x.n, flagged: x.flagged }));
    },
    async prune(beforeMs, { apply = false } = {}) {
      const where = `collection = $1 AND body->>'state' IN ('credited', 'failed', 'gone', 'refund_owed') AND (body->>'state' <> 'refund_owed' OR body->>'owedBooked' = 'true') AND (body->>'state' <> 'failed' OR body->>'released' IS DISTINCT FROM 'false') AND updated_at < to_timestamp($2::double precision / 1000)`;
      if (!apply) return (await stateQuery(`SELECT count(*)::int AS n FROM ${T()} WHERE ${where}`, [PURCHASE_COLLECTION, beforeMs])).rows[0]?.n || 0;
      return (await stateQuery(`DELETE FROM ${T()} WHERE ${where}`, [PURCHASE_COLLECTION, beforeMs])).rowCount || 0;
    },
  };
}
export const createPurchaseStore = () => (stateDbEnabled() ? createPgPurchaseStore() : createMemoryPurchaseStore());
/**
 * The retention pass's part (src/ledger-retention.js): purchase records whose
 * last change is more than PURCHASE_RETENTION_YEARS years back, counted, and
 * removed only under `apply`. A record still open, or held as blocked, is
 * never counted. Answers { due, removed }.
 */
export async function prunePurchaseRecords(store, { apply = false, now = Date.now() } = {}) {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - PURCHASE_RETENTION_YEARS);
  const due = await store.prune(d.getTime(), { apply: false });
  return { due, removed: apply && due > 0 ? await store.prune(d.getTime(), { apply: true }) : 0 };
}

/** The public view of a row: what GET answers, and the body of a paid answer. */
export function purchaseView(row, { baseUrl = "" } = {}) {
  const statusUrl = `/api/credits/purchases/${row.id}`;
  const base = { id: row.id, pack: row.pack, keyId: row.keyId, termsVersion: row.terms, statusUrl };
  if (row.state === "credited") return { ...base, status: "credited", creditedUsd: centsText(row.cents), paidUsd: centsText(row.cents), method: "tempo", currency: row.tokenLabel || row.token, reference: row.tx, balanceUsd: row.balanceUsd ?? null };
  if (row.state === "settling" || row.state === "settled") return { ...base, status: "processing", creditUsd: centsText(row.cents) };
  if (row.state === "failed") return { ...base, status: "failed", charged: false, reason: row.reason || "not_paid", creditUsd: centsText(row.cents) };
  // A payment held as blocked is answered like one that could not be credited, with nothing said of why, and nothing promised.
  if (row.state === "blocked") return { ...base, status: "held", charged: true, reference: row.tx, help: `${baseUrl}/terms#refunds` };
  return { ...base, status: "refund_owed", charged: true, reference: row.tx, paidUsd: centsText(row.cents), note: "The payment arrived and could not be added to the key. It is repaid by hand to the wallet address that sent it, in the stablecoin it paid with." };
}

/**
 * The engine. Every dependency is injected (the route and the tests build it):
 *   secretKey, realm, baseUrl
 *   store                      a purchase store (above)
 *   credits                    src/credits.js walletTopup ({ eligibility, reserve, release, paid, reservations })
 *   packs()                    the packs on sale ({ id: { cents } })
 *   termsVersion(), termsHash()
 *   tokens()                   the token addresses this route accepts, in order; labelOf(token)
 *   mint({ amountBaseUnits, meta, description, credentialHeader, currencies })  -> WWW-Authenticate value
 *   ours(ch)                   the Tempo gate's own challenge check (null when ours)
 *   prove(credential, { who }) -> { status: "proven", address, addresses } | unavailable | retired | unproven
 *   screen(addresses)          -> { verdict: "clear" | "listed" | "blocked" | "unavailable", ... }
 *   validate(credential), broadcast(credential)
 *   confirm(credential, { bounded })  what the chain says of the transaction, in the words of
 *                              src/tempo-confirm.js tempoPullOutcome: { state: "final", txId, amountAtomic,
 *                              currency, bound, exact } | pending | reverted | absent { headTimeMs } | unknown.
 *                              (An answer with no `state` is read as before: a txId is final, null is unknown.)
 *   txHashOf(credential), txIdsOf(credential), validBeforeMs(credential), highS(signature), memoBound(credential)
 *   replayGuard                { begin, release, settle }
 *   recordOwed(row)            -> "minted" | "exists" | "failed" (the refund ledger)
 *   ledgerHolds(tx)            -> whether the refund ledger holds a row for that transfer that is not void
 *   ledgerKnows(tx)            -> whether the refund ledger holds ANY row for that transfer
 *   saleOf(tx)                 -> whether the sales ledger holds a sale paid by that transfer
 *   pushTransfer(credential)   -> { from, value, currency } the chain shows for a transfer already sent, or null
 *   recordSanctions(ev)
 *   isEuUk(country)            whether a country is an EU member state or the United Kingdom
 */
export function createCreditsPurchase({
  secretKey, realm, baseUrl = "", store, credits, packs, termsVersion, termsHash = () => null,
  tokens, labelOf = (t) => t, decimals = () => 6, mint, ours, prove, screen, validate, broadcast, confirm,
  txHashOf, txIdsOf = null, validBeforeMs = () => null, highS = null, memoBound = null, replayGuard,
  recordOwed, ledgerHolds = async () => false, ledgerKnows = null, saleOf = async () => false, pushTransfer = async () => null,
  recordSanctions = async () => null, isEuUk = () => false,
  confirmBoundMs = PURCHASE_CONFIRM_BOUND_MS, now = () => Date.now(), log = console.warn,
} = {}) {
  const idOf = (keyId, idempotencyKey) => purchaseIdOf(secretKey, keyId, idempotencyKey);
  const view = (row) => purchaseView(row, { baseUrl });
  const counts = { quoted: 0, credited: 0, processing: 0, failed: 0, refundOwed: 0, blocked: 0, refusedBeforePayment: 0, screenUnavailable: 0, screenListed: 0, pushOwed: 0, watchOwed: 0 };
  const idsOf = (credential) => {
    let ids = [];
    try { ids = typeof txIdsOf === "function" ? txIdsOf(credential) || [] : [txHashOf(credential)]; } catch { ids = []; }
    return [...new Set(ids.filter((x) => typeof x === "string" && x).map((x) => x.toLowerCase()))];
  };
  const knows = typeof ledgerKnows === "function" ? ledgerKnows : ledgerHolds;

  /** The 402: one challenge per accepted token, and the body that names the purchase. */
  function quote({ keyId, packKey, cents, id, keyInAuthorization = false }) {
    const terms = termsVersion();
    const amountBaseUnits = centsToBaseUnits(cents, decimals());
    const header = mint({
      amountBaseUnits, meta: purchaseMeta({ keyId, packKey, cents, id, terms }), currencies: tokens(),
      description: `Agent402 credits: $${centsText(cents)} pack to key ${keyId}`,
      credentialHeader: keyInAuthorization ? "Payment-Authorization" : null,
    });
    if (!header) return null;
    counts.quoted++;
    return {
      header,
      body: { id, status: "awaiting_payment", pack: packKey, creditUsd: centsText(cents), feeUsd: "0.00", totalUsd: centsText(cents), keyId, termsVersion: terms, methods: ["tempo"], expiresAt: new Date(now() + PURCHASE_CHALLENGE_SECONDS * 1000).toISOString(), statusUrl: `/api/credits/purchases/${id}` },
    };
  }

  /** What an existing row answers a POST under the same Idempotency-Key, or null when the request may go on (no row, or one that failed uncharged). */
  function replayAnswer(row, { packKey }) {
    if (!row || row.state === "failed") return null;
    if (row.pack !== packKey) return { http: 409, body: { error: "This Idempotency-Key was used for a different pack.", code: "idempotency_key_reused", id: row.id } };
    if (row.state === "credited") return { http: 200, headers: { "X-Idempotent-Replay": "true", ...(row.receipt ? { "Payment-Receipt": row.receipt } : {}) }, body: view(row) };
    if (row.state === "settling" || row.state === "settled") return { http: 202, headers: { Location: `/api/credits/purchases/${row.id}`, "Retry-After": "10" }, body: view(row) };
    return { http: 409, body: view(row) };
  }

  // ---- the resolver: the only writer once a transaction may be on its way ----
  const releaseOf = async (row) => { try { await credits.release(row.keyId, row.id); } catch (e) { log(`[credits-purchase] ${row.id}: the reservation could not be released (${String(e?.message || e).slice(0, 80)}); the sweep tries again`); return false; } return true; };
  // What a row owes: the amount the chain showed arriving, in its own token
  // (base units to dollars at the token's decimals), else the pack's price.
  const owedUsdOf = (row) => {
    let landed = null;
    try { landed = row.landedAtomic != null ? BigInt(String(row.landedAtomic)) : null; } catch { landed = null; }
    if (landed == null || !(landed > 0n)) return row.cents / 100;
    const d = Number(row.decimals) || decimals();
    return Number(landed) / 10 ** d;
  };
  const tokenOf = (row) => row.landedTokenLabel || row.tokenLabel || row.landedToken || row.token;
  async function bookOwed(row) {
    let verdict = "failed";
    const what = row.kind === "push" ? `a transfer already sent against credits purchase ${row.purchase || "?"} is not taken on this route` : row.kind === "watch" ? `credits purchase ${row.purchase || "?"}: a transaction answered as not sent landed later` : `credits purchase ${row.id}: paid, not credited (${row.reason || "key closed"})`;
    try { verdict = await recordOwed({ slug: `credits:${row.pack || "top-up"}`, network: "tempo", payer: row.payer, priceUsd: owedUsdOf(row), tx: row.tx, httpStatus: row.kind === "push" ? 402 : 409, synthetic: row.own === true, wire: PURCHASE_OWED_WIRE, note: `${what}; token ${tokenOf(row)}` }); } catch { verdict = "failed"; }
    if (verdict === "minted" || verdict === "exists") await store.move(row.id, ["refund_owed"], { owedBooked: true });
    else log(`[credits-purchase] ${row.id}: the owed row was not written; the sweep books it`);
    return verdict;
  }
  /** What the chain says of a credential's transaction (see `confirm` above). Never throws. */
  async function outcomeOf(credential, { bounded = false } = {}) {
    let o = null;
    try { o = await confirm(credential, { bounded }); } catch { return { state: "unknown" }; }
    if (!o) return { state: "unknown" };
    if (typeof o.state === "string") return o;
    return o.txId ? { state: "final", txId: o.txId, amountAtomic: o.amountAtomic, bound: true } : { state: "unknown" };
  }
  // Has the chain itself said this row's transaction can no longer land? A
  // finalized failure says so at once. No receipt says so only when the head
  // block's own time is past the transaction's validity and the margin for a
  // late block has run. A chain that was not read says nothing.
  const overFor = (row, o) => o.state === "reverted" || (o.state === "absent" && now() > (Number(row.landBy) || Infinity) && Number(o.headTimeMs) > (Number(row.validUntil) || Infinity));
  // What a final transfer is, beside the row that expected it.
  const landedPatch = (row, o) => {
    const token = o.currency ? String(o.currency).toLowerCase() : row.token;
    const exact = o.bound !== false && token === row.token && String(o.amountAtomic) === String(row.amountAtomic);
    if (exact) return {};
    return { reason: o.bound === false ? "memo_mismatch" : token !== row.token ? "token_mismatch" : "amount_mismatch", landedAtomic: String(o.amountAtomic), ...(token !== row.token ? { landedToken: token, landedTokenLabel: labelOf(token) } : {}) };
  };
  /** The side record of a purchase row's transaction (any of its candidate ids), or null. Throws what the store throws. */
  async function sideOf(row) {
    for (const tx of new Set([row.tx, ...(Array.isArray(row.txIds) ? row.txIds : [])])) {
      const sideId = sideIdOf(tx);
      const side = sideId ? await store.get(sideId) : null;
      if (side) return side;
    }
    return null;
  }
  async function resolve(id, { bounded = false } = {}) {
    let row = await store.get(id);
    if (!row) return null;
    if (row.kind) return resolveSide(row);
    if (row.state === "settling") {
      const o = row.credential ? await outcomeOf(row.credential, { bounded }) : { state: "unknown" };
      if (o.state === "final") {
        row = (await store.move(id, ["settling"], { state: "settled", tx: String(o.txId || row.tx).toLowerCase(), settledAt: now(), ...landedPatch(row, o) })) || await store.get(id);
      } else if (overFor(row, o)) {
        // One more read, then nothing was charged and the id can be used again.
        const late = await outcomeOf(row.credential, { bounded: true });
        if (late.state === "final" || late.state === "pending") return resolve(id, { bounded });
        if (!overFor(row, late)) return row;
        const failed = await store.move(id, ["settling"], { state: "failed", charged: false, reason: late.state === "reverted" ? "reverted" : "not_landed", failedAt: now(), credential: null, requestNewYork: null, released: false });
        if (failed) { counts.failed++; if (await releaseOf(failed)) await store.move(id, ["failed"], { released: true }); }
        return failed || store.get(id);
      } else return row;
    }
    if (row?.state === "settled") {
      // Screened again just before credit: the list may have changed since the broadcast.
      const second = screen(row.payers || [row.payer]);
      if (second.verdict === "unavailable") return row;
      if (second.verdict === "listed") {
        const held = await store.move(id, ["settled"], { state: "blocked", blockedAt: now(), screen2: { verdict: "listed", publishDate: second.publishDate || null, at: now() }, credential: null, requestNewYork: null });
        if (held) {
          counts.blocked++;
          await releaseOf(held);
          try { await recordSanctions({ kind: "blocked-payment", address: second.address || held.payer, rail: "mpp-tempo", network: "tempo", amountUsd: owedUsdOf(held), asset: tokenOf(held), route: "/api/credits/purchases", listPublishDate: second.publishDate || null, via: "credits-purchase", paymentRef: held.tx, detail: `credits purchase ${held.id}: the paying wallet was listed when the payment was final; no credit, nothing repaid` }); } catch { /* the row is the record */ }
        }
        return held || store.get(id);
      }
      // ONE TRANSFER, ONE OUTCOME. The same transaction may also stand in a
      // side record: presented as a transfer already sent (refusedPush), which
      // is owed back whether or not its owed row is on the books yet. Read
      // here from the purchase records themselves, so the answer does not
      // rest on the refund ledger having caught up. A record or a ledger that
      // cannot be read credits nothing: the row waits for the sweep.
      let owedAlready = false;
      try {
        const side = await sideOf(row);
        owedAlready = Boolean(side && (side.state === "watching" || side.state === "refund_owed")) || Boolean(await ledgerHolds(row.tx));
      } catch (e) { log(`[credits-purchase] ${id}: whether its transfer is already owed could not be read (${String(e?.message || e).slice(0, 80)}); nothing credited, the sweep asks again`); return row; }
      let paid = null;
      if (!row.reason && !owedAlready) {
        try { paid = await credits.paid(row.keyId, { id, cents: row.cents, pack: row.pack, tx: row.tx, token: row.tokenLabel || row.token, wallet: row.payer, terms: row.terms, termsHash: row.termsHash || null }); }
        catch (e) { log(`[credits-purchase] ${id}: the credit write failed (${String(e?.message || e).slice(0, 80)}); the sweep credits it`); return row; }
      }
      if (paid?.ok) {
        // Where the key is billed goes on the row with the credit, in the
        // same write: the row is the tally (one row, one sale, counted once).
        // A request that came from somewhere the key is not billed is FLAGGED
        // for a person, never refused: an EU or UK country other than the
        // billing country, or New York for a key billed elsewhere.
        const bill = paid.billing || {};
        const flags = [
          ...(row.requestCountry && isEuUk(row.requestCountry) && bill.country && row.requestCountry !== bill.country ? ["request-country-eu-uk"] : []),
          ...(row.requestNewYork === true && bill.state !== "NY" ? ["request-region-ny"] : []),
        ];
        const done = await store.move(id, ["settled"], { state: "credited", creditedAt: now(), balanceUsd: centsOrMicroUsd(paid.balanceMicro), screen2: { verdict: "clear", publishDate: second.publishDate || null, at: now() }, credential: null, requestNewYork: null, billingCountry: bill.country || null, billingState: bill.state || null, ...(flags.length ? { flags } : {}) });
        // The sale row is booked by the credit itself (src/credits.js loadPaid calls onLoad once per purchase id).
        if (done) counts.credited++;
        return done || store.get(id);
      }
      const owed = await store.move(id, ["settled"], { state: "refund_owed", owedAt: now(), reason: row.reason || (owedAlready ? "already_owed" : paid?.why || "key_closed"), credential: null, requestNewYork: null });
      if (owed) { counts.refundOwed++; await releaseOf(owed); await bookOwed(owed); }
      return owed || store.get(id);
    }
    return row;
  }
  const centsOrMicroUsd = (micro) => (Number.isFinite(Number(micro)) ? (Math.round(Number(micro) / 100) / 10000).toFixed(2) : null);

  // ---- a transfer beside a purchase: never credited, one outcome ----------------
  // Screened before anything is booked as owed: a listed sender's transfer is
  // held as blocked with a record for a person, and no amount is made owed.
  // Read again before any booking, whoever asks (the request, the resolver or
  // the sweep): the purchase's own record and the sales ledger. "own": the
  // purchase was credited from this transaction, or a sale was paid by it, so
  // nothing is owed. "wait": the purchase names it and is not at an end yet
  // (the resolver gives it its outcome first), or a read failed. "book" otherwise.
  async function sideClaim(row) {
    const tx = String(row.tx || "").toLowerCase();
    try {
      const own = row.purchase ? await store.get(row.purchase) : null;
      const names = Boolean(own && !own.kind && tx && (own.tx === tx || (Array.isArray(own.txIds) && own.txIds.includes(tx))));
      if (names && (own.state === "settling" || own.state === "settled")) return "wait";
      if (names && own.state === "credited") return "own";
      if (tx && await saleOf(tx)) return "own";
      return "book";
    } catch { return "wait"; }
  }
  const closeSideAsOwn = async (row, from) => {
    const closed = await store.move(row.id, from, { state: "gone", goneAt: now(), reason: "credited_by_purchase", credential: null });
    if (closed) log(`[credits-purchase] ${row.id}: a transfer recorded beside purchase ${row.purchase || "?"} is the one that purchase was credited from; nothing is owed on it`);
    return closed;
  };
  async function settleSide(row, patch = {}) {
    const claim = await sideClaim({ ...row, ...patch });
    if (claim === "wait") return null;
    if (claim === "own") return closeSideAsOwn(row, ["watching"]);
    const v = screen(row.payers || [row.payer]);
    if (v.verdict === "unavailable") return null;
    if (v.verdict === "listed") {
      const held = await store.move(row.id, ["watching"], { ...patch, state: "blocked", blockedAt: now(), credential: null });
      if (held) {
        counts.blocked++;
        try { await recordSanctions({ kind: "blocked-payment", address: v.address || held.payer, rail: "mpp-tempo", network: "tempo", amountUsd: owedUsdOf(held), asset: tokenOf(held), route: "/api/credits/purchases", listPublishDate: v.publishDate || null, via: "credits-purchase", paymentRef: held.tx, detail: `a transfer beside credits purchase ${held.purchase || "?"}: its sender was listed; nothing credited, nothing repaid` }); } catch { /* the row is the record */ }
      }
      return held;
    }
    const owed = await store.move(row.id, ["watching"], { ...patch, state: "refund_owed", owedAt: now(), credential: null });
    if (owed) { counts.refundOwed++; if (owed.kind === "push") counts.pushOwed++; else counts.watchOwed++; await bookOwed(owed); }
    return owed;
  }
  async function resolveSide(row) {
    if (row.state !== "watching") return row;
    if (row.kind === "push") return (await settleSide(row)) || row;
    const o = row.credential ? await outcomeOf(row.credential, { bounded: true }) : { state: "unknown" };
    if (o.state === "final") {
      const token = o.currency ? String(o.currency).toLowerCase() : row.token;
      return (await settleSide(row, { tx: String(o.txId || row.tx).toLowerCase(), landedAtomic: String(o.amountAtomic), ...(token !== row.token ? { landedToken: token, landedTokenLabel: labelOf(token) } : {}) })) || row;
    }
    if (!overFor(row, o)) return row;
    return (await store.move(row.id, ["watching"], { state: "gone", goneAt: now(), credential: null })) || store.get(row.id);
  }
  /**
   * A TRANSFER ALREADY SENT against one of this route's challenges. It is
   * never credited. It is made owed only when every one of these holds, the
   * Tempo gate's own rules for a refused push: the transaction is not the
   * purchase's own (the resolver gives that one its outcome); the refund
   * ledger holds no row for it, in any state; no sale was paid by it; the
   * chain shows it paid this server under this challenge's memo. The amount
   * and the sender are the chain's, never the request's. One record per
   * transaction, so a second presentation books nothing. Every one of those
   * reads is made while this request holds the purchase's own claim, so the
   * paid request of the same purchase cannot write its record, broadcast and
   * credit between them.
   */
  async function refusedPush(credential, ch) {
    let hash = null;
    try { hash = String(readCredential(credential)?.payload?.hash || "").toLowerCase(); } catch { hash = null; }
    const sideId = sideIdOf(hash);
    if (!sideId) return "unread";
    // Only a challenge this server issued for a purchase is this route's to
    // book against, whoever the caller is.
    if (ours(ch) || challengeKindOf(ch) !== CREDITS_PURCHASE_KIND) return "foreign";
    if (await store.get(sideId)) return "known";
    const m = challengeMetaOf(ch) || {};
    const purchase = isPurchaseId(m.a402_id) ? m.a402_id : null;
    // THE PURCHASE'S OWN CLAIM, the one its paid request holds from before its
    // record is written until it has answered (pay, `credits-purchase:<id>`):
    // a transaction presented both ways at once, signed and as its own hash,
    // is read here either before anything of it was sent or after the
    // purchase record names it, never in between. Held by another request,
    // nothing is read and nothing is booked; the same transfer presented
    // again later is judged then. (A challenge that names no purchase is
    // claimed by its own id, the Tempo gate's key.)
    const purchaseLock = purchase ? `credits-purchase:${purchase}` : `tempo:${ch.id}`;
    if ((await replayGuard.begin(purchaseLock, undefined, { requireShared: true })) !== "ok") return "busy";
    try {
      const lock = `credits-purchase-push:${hash}`;
      if ((await replayGuard.begin(lock, undefined, { requireShared: true })) !== "ok") return "busy";
      try {
        // Read under both claims: the purchase's own transaction, the two ledgers, then the chain.
        const own = purchase ? await store.get(purchase) : null;
        if (own && (own.tx === hash || (Array.isArray(own.txIds) && own.txIds.includes(hash)))) return "own";
        if (await store.get(sideId)) return "known";
        if (await knows(hash)) return "ledger";
        if (await saleOf(hash)) return "sold";
        const t = await pushTransfer(credential);
        if (!t || !/^0x[0-9a-f]{40}$/.test(String(t.from || "")) || !/^[1-9][0-9]*$/.test(String(t.value || ""))) return "unread";
        const token = String(t.currency || ch.request?.currency || "").toLowerCase();
        const row = { kind: "push", state: "watching", purchase, keyId: typeof m.a402_key === "string" ? m.a402_key : null, pack: typeof m.a402_pack === "string" ? m.a402_pack : null, tx: hash, payer: t.from, payers: [t.from], landedAtomic: String(t.value), decimals: decimals(), token, tokenLabel: labelOf(token), challengeId: ch.id, createdAt: now() };
        if (!(await store.insert(sideId, row))) return "known";
        const after = await settleSide({ ...row, id: sideId });
        return after ? after.state : "watching";
      } finally { await replayGuard.release(lock).catch(() => {}); }
    } finally { await replayGuard.release(purchaseLock).catch(() => {}); }
  }

  /** What the buyer is told of a transfer already sent, by what refusedPush made of it: repayment is said only of one
   *  that is owed, and a transfer nothing was recorded for is said to be so. */
  function pushNote(verdict) {
    if (verdict === "refund_owed") return "The transfer is recorded and will be repaid by hand to the wallet address that sent it.";
    if (verdict === "own") return "The transfer is the payment of the purchase this challenge was issued for. Its state is at that purchase's status URL.";
    if (["known", "ledger", "sold", "watching", "blocked", "gone"].includes(verdict)) return `The transfer is on record here. Questions about it: ${baseUrl}/terms#refunds`;
    return `No transfer was recorded for this request. If you sent one for this challenge, send the same request again before the challenge expires; after that, see ${baseUrl}/terms#refunds`;
  }

  /** Every row not at an end is read again: a process that stopped mid-purchase, a credit write that failed, an owed row not yet on the books. */
  async function sweep() {
    let moved = 0;
    const open = typeof store.listOpen === "function" ? await store.listOpen() : [...await store.list(["settling", "settled", "watching"]), ...(await store.list(["refund_owed"])).filter((r) => r.owedBooked !== true), ...(await store.list(["failed"])).filter((r) => r.released === false)];
    for (const row of open) {
      if (row.state === "refund_owed") {
        // A transfer beside a purchase, not yet on the books: asked again first (sideClaim).
        const claim = row.kind ? await sideClaim(row) : "book";
        if (claim === "wait") continue;
        if (claim === "own") { if (await closeSideAsOwn(row, ["refund_owed"])) moved++; continue; }
        await bookOwed(row); moved++; continue;
      }
      if (row.state === "failed") { if (await releaseOf(row)) { await store.move(row.id, ["failed"], { released: true }); moved++; } continue; }
      const after = await resolve(row.id, { bounded: true }).catch(() => null);
      if (after && after.state !== row.state) moved++;
    }
    return moved;
  }
  /**
   * Reservations nothing stands behind: one whose purchase has no row, or a
   * row that failed uncharged, once it is PURCHASE_ORPHAN_RESERVATION_MS old
   * (a request that stopped between reserving and writing its record).
   * Resolves how many were released.
   */
  async function releaseOrphans() {
    if (typeof credits.reservations !== "function") return 0;
    let released = 0;
    for (const r of await credits.reservations()) {
      if (!r || !isPurchaseId(r.id) || !(now() - (Number(r.at) || 0) > PURCHASE_ORPHAN_RESERVATION_MS)) continue;
      const row = await store.get(r.id);
      if (row && row.state !== "failed") continue;
      if (await credits.release(r.keyId, r.id).catch(() => false)) released++;
    }
    if (released) log(`[credits-purchase] ${released} reservation(s) with no purchase behind them released`);
    return released;
  }

  /**
   * THE PAID REQUEST. `credential` is the Payment credential text. Answers
   * { http, body, headers?, challenge? } (challenge: a fresh WWW-Authenticate
   * value the route attaches to a 402).
   */
  async function pay({ keyId, id, packKey, cents, credential, country = null, region = null, who = null, own = false, keyInAuthorization = false }) {
    const fresh = () => quote({ keyId, packKey, cents, id, keyInAuthorization })?.header || null;
    const refuse402 = (kind, detail, extra = {}) => { counts.refusedBeforePayment++; return { http: 402, challenge: fresh(), problem: { kind, detail, details: { charged: false, ...extra } } }; };
    const again = replayAnswer(await store.get(id), { packKey });
    if (again) return again;

    const terms = termsVersion();
    const binding = checkPurchaseBinding(credential, { ours, keyId, packKey, cents, id, terms, tokens: tokens(), decimals: decimals(), highS, memoBound });
    if (!binding.ok) {
      // A transfer already sent pays nothing here. One sent against a purchase
      // challenge of this server is put on record to be repaid to its sender,
      // on the chain's word alone (refusedPush).
      if (binding.push) {
        let ch = null, booked = "unread";
        try { ch = readCredential(credential)?.challenge || null; } catch { ch = null; }
        if (ch) { try { booked = await refusedPush(credential, ch); } catch (e) { log(`[credits-purchase] a transfer already sent could not be read (${String(e?.message || e).slice(0, 80)}); nothing was booked`); } }
        return { http: 402, challenge: fresh(), problem: { kind: "invalid-challenge", detail: `Credential was not accepted: ${binding.reason}.`, details: { reason: "push-not-accepted", note: pushNote(booked) } } };
      }
      return refuse402(/expired/.test(binding.reason) ? "payment-expired" : "invalid-challenge", `Credential was not accepted: ${binding.reason}.`, { reason: "binding" });
    }
    // One request at a time per purchase, and one use per challenge. The
    // shared store is required: without it nothing is claimed and nothing moves.
    const purchaseLock = `credits-purchase:${id}`, challengeLock = `tempo:${binding.challenge.id}`;
    const unavailable = { http: 503, headers: { "Retry-After": "5" }, body: { error: "The payment could not be checked just now. No payment was sent; send the same request again shortly.", code: "replay_store_unavailable", charged: false } };
    const lock = await replayGuard.begin(purchaseLock, undefined, { requireShared: true });
    if (lock === "unavailable") return unavailable;
    if (lock !== "ok") return { http: 409, headers: { "Retry-After": "2" }, body: { error: "This purchase is being processed by another request.", code: "idempotent_request_in_flight", id } };
    let challengeHeld = false, challengeConsumed = false;
    try {
      const claim = await replayGuard.begin(challengeLock, undefined, { requireShared: true });
      if (claim === "unavailable") return unavailable;
      if (claim !== "ok") return refuse402("invalid-challenge", "This challenge was already used. Pay the fresh one.", { reason: "replay" });
      challengeHeld = true;
      // Raced past the first read by another request under the same id.
      const raced = replayAnswer(await store.get(id), { packKey });
      if (raced) return raced;

      // The transaction must end by itself, soon: one with no validity end
      // (or one that outlives its challenge) could land long after this
      // purchase was answered, so it is refused here, before anything is sent.
      const validBefore = Number(validBeforeMs(credential)) || 0;
      if (!(validBefore > 0) || validBefore > binding.expiresAtMs + PURCHASE_VALIDITY_SLACK_MS) return refuse402("verification-failed", "Credential was not accepted: the signed transaction must carry a validBefore no later than the challenge's expiry. No payment was sent.", { reason: "validity-window" });

      // WHO PAID, proven, and screened before anything is sent.
      const first = screen([]);
      if (first.verdict === "unavailable") { counts.screenUnavailable++; return { http: 503, headers: { "Retry-After": "60" }, body: { error: "This route is briefly unavailable. No payment was sent; try again shortly.", code: "screen_unavailable", charged: false } }; }
      const proof = await prove(credential, { who });
      if (proof.status === "unavailable") return { http: 503, headers: { "Retry-After": "3" }, body: { error: "The paying wallet could not be checked on Tempo just now. No payment was sent; send the same request again in a few seconds.", code: "sender_check_unavailable", charged: false } };
      if (proof.status !== "proven") return refuse402("verification-failed", proof.status === "retired" ? "The key that signed this transaction is retired on Tempo, so the payment was not taken." : "The paying wallet could not be proven from this transaction, so the payment was not taken. Sign with the account's own key or an access key the account has authorized.", { reason: proof.status === "retired" ? "original-key-retired" : "sender-unproven" });
      const payers = [...new Set([proof.address, ...(proof.addresses || [])].map((a) => String(a).toLowerCase()))];
      const verdictOf = async (addresses, phase) => {
        const v = screen(addresses);
        if (v.verdict === "unavailable") { counts.screenUnavailable++; return { http: 503, headers: { "Retry-After": "60" }, body: { error: "This route is briefly unavailable. No payment was sent; try again shortly.", code: "screen_unavailable", charged: false } }; }
        if (v.verdict === "listed") {
          counts.screenListed++;
          // A listed payer refused before anything was sent: a rejected transaction, on record.
          try { await recordSanctions({ kind: "screen-hit", address: v.address, rail: "mpp-tempo", network: "tempo", amountUsd: cents / 100, route: "/api/credits/purchases", country, listPublishDate: v.publishDate || null, via: "credits-purchase", detail: `credits purchase refused ${phase}; nothing was broadcast` }); } catch { /* never breaks the refusal */ }
          return { http: 403, problem: { kind: "verification-failed", status: 403, detail: "This server does not accept this payment. No payment was sent.", details: { reason: "screen-rejected", charged: false } } };
        }
        if (v.verdict === "blocked") return { http: 403, problem: { kind: "verification-failed", status: 403, detail: "This wallet is blocked for terms-of-service violations. No payment was sent.", details: { reason: "wallet-blocked", charged: false } } };
        return { clear: v };
      };
      const s1 = await verdictOf(payers, "before validate");
      if (!s1.clear) return s1;

      const v = await validate(credential);
      if (!v?.ok) {
        if (v?.cls === "screen-rejected" || v?.cls === "wallet-blocked") return { http: 403, problem: { kind: "verification-failed", status: 403, detail: "This server does not accept this payment. No payment was sent.", details: { reason: v.cls, charged: false } } };
        if (v?.status === 503 || v?.unavailable === true) return { http: 503, headers: { "Retry-After": "5" }, body: { error: "The payment could not be checked just now. No payment was sent; send the same request again shortly.", code: "relay_unavailable", charged: false } };
        return refuse402("verification-failed", `Credential was not accepted: ${String(v?.reason || "verification failed").slice(0, 160)}.`, { reason: v?.cls || "verification-failed" });
      }
      // The sender the relay itself settled on, screened too.
      const settled = [v.validation?.details?.sender, v.validation?.receipt?.from, v.validation?.payer].filter((a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => a.toLowerCase());
      const allPayers = [...new Set([...payers, ...settled])];
      if (settled.some((a) => !payers.includes(a))) { const s2 = await verdictOf(allPayers, "after validate"); if (!s2.clear) return s2; }

      // RESERVE on the key (the checks again, under its lock; the daily limit
      // counted after the reservation, with this wallet matched across keys).
      const reserved = await credits.reserve(keyId, { id, cents, wallet: proof.address });
      if (!reserved?.ok) { counts.refusedBeforePayment++; return { http: reserved?.http || 409, body: { error: reserved?.message || "This balance cannot be topped up.", code: reserved?.code || "topup_target", charged: false, ...(reserved?.reason ? { reason: reserved.reason } : {}), ...(reserved?.roomUsd != null ? { roomUsd: reserved.roomUsd, capUsd: reserved.capUsd } : {}), ...(reserved?.cardTopup ? { cardTopup: reserved.cardTopup } : {}) } }; }
      if (reserved.credited) return replayAnswer(await store.get(id), { packKey }) || { http: 409, body: { error: "This purchase was already credited.", code: "already_credited", id } };

      // THE RECORD, before money moves. A record that cannot be written sends
      // nothing, and the room it reserved is given back at once.
      const txIds = idsOf(credential);
      const tx = String(txHashOf(credential) || "").toLowerCase() || txIds[0] || null;
      const validUntil = validBefore;
      const row = {
        state: "settling", keyId, pack: packKey, cents, amountAtomic: String(binding.amountAtomic), decimals: decimals(),
        challengeId: binding.challenge.id, token: binding.token, tokenLabel: labelOf(binding.token), recipient: String(binding.challenge.request?.recipient || "").toLowerCase(),
        payer: proof.address, payers: allPayers, envelope: proof.envelope || null, tx, txIds, validUntil, landBy: validUntil + PURCHASE_LAND_MARGIN_MS,
        country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null,
        // Where the request came from, as the server read it (never from the body): kept for the flags above. Of the
        // region only whether it is New York is kept, and only until the purchase is at an end (the flag stays).
        requestCountry: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null,
        requestNewYork: region === "US-NY" ? true : null,
        terms, termsHash: termsHash() || null, valueMethod: "par, pack price", own: own === true,
        screen1: { verdict: "clear", publishDate: s1.clear.publishDate || null, fetchedAt: s1.clear.fetchedAt || null, at: now() },
        createdAt: now(), credential,
      };
      let written = false;
      try {
        const prior = await store.get(id);
        written = prior ? Boolean(await store.move(id, ["failed"], { ...row, charged: null, reason: null, failedAt: null, released: null, landedAtomic: null, landedToken: null, landedTokenLabel: null, receipt: null })) : await store.insert(id, row);
      } catch (e) {
        // Was it written after all? A row that stands keeps its reservation
        // (the sweep resolves it); otherwise the room goes back.
        const stands = await store.get(id).catch(() => undefined);
        if (stands === null || stands?.state === "failed") await credits.release(keyId, id).catch(() => {});
        throw e;
      }
      if (!written) { return replayAnswer(await store.get(id), { packKey }) || { http: 409, headers: { "Retry-After": "2" }, body: { error: "This purchase is being processed by another request.", code: "idempotent_request_in_flight", id } }; }
      // From here the challenge is spent whatever happens: its transfer may land.
      challengeConsumed = true;
      await replayGuard.settle(challengeLock).catch(() => {});

      // BROADCAST, then the chain's own proof.
      let sent = null;
      try { sent = await broadcast(credential); } catch (e) { sent = { ok: false, error: String(e?.message || e) }; }
      if (sent?.ok !== false && typeof sent?.receipt === "string" && sent.receipt) await store.move(id, ["settling", "settled", "credited"], { receipt: sent.receipt }).catch(() => {});
      if (sent && sent.ok === false && (sent.cls === "screen-rejected" || sent.cls === "wallet-blocked" || sent.connectPhase === true || [401, 403, 429].includes(Number(sent.relayStatus)))) {
        // The relay never acted on it (it refused before sending, or was never
        // reached): one read. The buyer is answered at once with a fresh
        // challenge; the signed transaction itself stays valid until its
        // validBefore and its holder can still send it, so it is WATCHED until
        // the chain shows it can no longer land. If it lands, it is owed back.
        const o = await outcomeOf(credential, { bounded: true });
        if (o.state !== "final" && o.state !== "pending") {
          const sideId = sideIdOf(tx);
          const gone = overFor(row, o);
          if (!gone && sideId) await store.insert(sideId, { kind: "watch", state: "watching", purchase: id, keyId, pack: packKey, cents, amountAtomic: row.amountAtomic, decimals: row.decimals, token: row.token, tokenLabel: row.tokenLabel, payer: row.payer, payers: row.payers, tx, txIds, validUntil, landBy: row.landBy, own: row.own, createdAt: now(), credential });
          const failed = await store.move(id, ["settling"], { state: "failed", charged: false, reason: "not_sent", failedAt: now(), credential: null, requestNewYork: null, released: false });
          if (failed) { counts.failed++; if (await releaseOf(failed)) await store.move(id, ["failed"], { released: true }); }
          return refuse402("verification-failed", "The payment was not sent; pay the fresh challenge.", { reason: "not-sent" });
        }
      }
      // A bounded number of reads (about confirmBoundMs in all), then 202.
      let after = await resolve(id, { bounded: true });
      for (let reads = Math.floor(confirmBoundMs / PURCHASE_CONFIRM_STEP_MS); after && after.state === "settling" && reads > 0; reads--) { await new Promise((r) => setTimeout(r, PURCHASE_CONFIRM_STEP_MS)); after = await resolve(id, { bounded: true }); }
      if (after?.state === "credited") return { http: 200, headers: { ...(typeof sent?.receipt === "string" && sent.receipt ? { "Payment-Receipt": sent.receipt } : {}) }, body: view(after) };
      if (after?.state === "refund_owed" || after?.state === "blocked") return { http: 409, body: view(after) };
      if (after?.state === "failed") return refuse402("verification-failed", "The payment did not land; pay the fresh challenge.", { reason: "not-landed" });
      counts.processing++;
      return { http: 202, headers: { Location: `/api/credits/purchases/${id}`, "Retry-After": "10" }, body: view(after || { ...row, id }) };
    } finally {
      if (challengeHeld && !challengeConsumed) await replayGuard.release(challengeLock).catch(() => {});
      await replayGuard.release(purchaseLock).catch(() => {});
    }
  }

  /** GET: the row's state for the key that owns it; a known id with no row is awaiting payment. */
  async function status(id, keyId) {
    if (!isPurchaseId(id)) return null;
    const row = await store.get(id);
    if (!row) return null;
    if (row.keyId !== keyId) return null;
    return view(row);
  }

  /**
   * Counts for the operator view (never an address, a key or a transaction),
   * and the alarms a person acts on: a payment final on chain and not yet
   * credited, an owed row not yet on the books, a row still settling long
   * after its transaction could land (the chain could not be read).
   */
  async function operatorView() {
    const open = { settling: 0, settled: 0, refundOwedUnbooked: 0, watching: 0, stuckSettling: 0, reservationsUnreleased: 0 };
    let oldestSettledAt = null;
    const rows = typeof store.listOpen === "function" ? await store.listOpen() : await store.list(["settling", "settled", "refund_owed", "watching", "failed"]);
    for (const r of rows) {
      if (r.state === "refund_owed") { if (r.owedBooked !== true) open.refundOwedUnbooked++; continue; }
      if (r.state === "failed") { if (r.released === false) open.reservationsUnreleased++; continue; }
      if (r.state === "watching") { open.watching++; continue; }
      open[r.state]++;
      if (r.state === "settling" && now() > (Number(r.landBy) || Infinity) + PURCHASE_STUCK_MS) open.stuckSettling++;
      if (r.state === "settled" && (oldestSettledAt == null || r.settledAt < oldestSettledAt)) oldestSettledAt = r.settledAt;
    }
    const totals = typeof store.countByState === "function" ? await store.countByState().catch(() => null) : null;
    const settledLate = oldestSettledAt != null && now() - oldestSettledAt > PURCHASE_STUCK_MS;
    // The rolling 12 months of credited top-ups by where the key is billed
    // (our own keys left out), and the watch on California's total.
    const places = typeof store.tally === "function" ? await store.tally(now() - 365 * 86_400_000).catch(() => null) : null;
    const usd = (c) => Number(((Number(c) || 0) / 100).toFixed(2));
    const california = places ? usd(places.filter((x) => x.country === "US" && (x.state === "CA" || String(x.state || "").replace(/[^A-Z]/g, "") === "CALIFORNIA")).reduce((a, x) => a + x.cents, 0)) : null;
    const tally12m = places ? { byPlace: places.map((x) => ({ place: x.country === "US" && x.state ? `US-${x.state}` : x.country || "unknown", usd: usd(x.cents), purchases: x.n })).sort((a, b) => b.usd - a.usd), flaggedForReview: places.reduce((a, x) => a + (x.flagged || 0), 0), californiaUsd: california, californiaAlarmUsd: PURCHASE_CA_ALARM_USD } : null;
    const alarms = [...(settledLate ? ["settled-not-credited"] : []), ...(open.refundOwedUnbooked ? ["owed-not-booked"] : []), ...(open.stuckSettling ? ["settling-past-validity"] : []), ...(california != null && california >= PURCHASE_CA_ALARM_USD ? ["california-12-month-total"] : [])];
    return { counts: { ...counts }, open, totals, tally12m, alarms, oldestSettledAt: oldestSettledAt ? new Date(oldestSettledAt).toISOString() : null, retentionYears: PURCHASE_RETENTION_YEARS };
  }

  return { idOf, quote, pay, status, resolve, sweep, releaseOrphans, replayAnswer, operatorView, refusedPush, rowOf: (id) => store.get(id), _counts: counts };
}

/**
 * A terms text's digest, kept on each purchase beside the version it accepted. The text is the terms alone
 * (src/terms.js termsText), never the rendered page, so the digest does not move with the site's navigation.
 * It is written with its form in front (`TERMS_DIGEST_FORM`): a purchase recorded before 2.29.15 keeps a bare
 * 64-character digest of the whole page as it was served then, and that record is never rewritten or compared with
 * a digest of another form (termsDigestForm tells them apart). Both say which terms the buyer accepted together
 * with the version date kept beside them; neither is recomputed for a past purchase.
 */
export const TERMS_DIGEST_FORM = "text-v2";
export const TERMS_DIGEST_PAGE_FORM = "page-v1";
export const termsHashOf = (text) => (typeof text === "string" && text ? `${TERMS_DIGEST_FORM}:${createHash("sha256").update(text).digest("hex")}` : null);
/** What a recorded terms digest is a digest of: the terms text ("text-v2"), the whole page as served before 2.29.15 ("page-v1"), or null for none or a form not known. */
const SHA256_HEX = /^[0-9a-f]{64}$/;
export const termsDigestForm = (hash) => (typeof hash !== "string" || !hash ? null
  : hash.startsWith(`${TERMS_DIGEST_FORM}:`) && SHA256_HEX.test(hash.slice(TERMS_DIGEST_FORM.length + 1)) ? TERMS_DIGEST_FORM
    : SHA256_HEX.test(hash) ? TERMS_DIGEST_PAGE_FORM : null);
/** Whether a recorded digest names this terms text: a record of the earlier form is never said to differ, since the text alone cannot rebuild a page's digest (null, not known). */
export const termsDigestMatches = (hash, text) => { const form = termsDigestForm(hash); return form === TERMS_DIGEST_FORM ? hash === termsHashOf(text) : null; };
