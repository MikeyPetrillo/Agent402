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
export const PURCHASE_STATES = Object.freeze(["settling", "settled", "credited", "failed", "refund_owed", "blocked"]);
const TERMINAL = new Set(["credited", "refund_owed", "blocked"]);
const ID_RE = /^cp_[0-9a-f]{24}$/;
export const isPurchaseId = (id) => typeof id === "string" && ID_RE.test(id);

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
 * must be a signed transaction (a transfer already sent is not taken here).
 * Pure, never throws. { ok: true, challenge, token, amountAtomic } or
 * { ok: false, reason, push }.
 */
export function checkPurchaseBinding(credentialText, { ours, keyId, packKey, cents, id, terms, tokens = null, decimals = 6, highS = null } = {}) {
  const bad = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  let credential;
  try { credential = readCredential(credentialText); } catch { return bad("credential does not deserialize"); }
  const ch = credential?.challenge;
  const notOurs = typeof ours === "function" ? ours(ch) : "no challenge check configured";
  if (notOurs) return bad(notOurs);
  const push = credential?.payload?.type === "hash";
  if (challengeKindOf(ch) !== CREDITS_PURCHASE_KIND) return bad("this challenge was not issued for a credits purchase", { push });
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
  return { ok: true, challenge: ch, token, amountAtomic: amount, expiresAtMs: Date.parse(ch.expires) };
}

// ---- the purchase store -----------------------------------------------------
// `insert` is the conditional insert that makes one writer per purchase id;
// `move` changes a row only while its state is one of `from` (the resolver's
// conditional update). Rows are never deleted here.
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
  };
}
export const createPurchaseStore = () => (stateDbEnabled() ? createPgPurchaseStore() : createMemoryPurchaseStore());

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
 *   credits                    src/credits.js walletTopup ({ eligibility, reserve, release, paid })
 *   packs()                    the packs on sale ({ id: { cents } })
 *   termsVersion(), termsHash()
 *   tokens()                   the token addresses this route accepts, in order; labelOf(token)
 *   mint({ amountBaseUnits, meta, description, credentialHeader, currencies })  -> WWW-Authenticate value
 *   ours(ch)                   the Tempo gate's own challenge check (null when ours)
 *   prove(credential, { who }) -> { status: "proven", address, addresses } | unavailable | retired | unproven
 *   screen(addresses)          -> { verdict: "clear" | "listed" | "blocked" | "unavailable", ... }
 *   validate(credential), broadcast(credential), confirm(credential, { bounded })
 *   txHashOf(credential), validBeforeMs(credential), highS(signature)
 *   replayGuard                { begin, release, settle }
 *   recordOwed(row)            -> "minted" | "exists" | "failed" (the refund ledger)
 *   ledgerHolds(tx)            -> whether the refund ledger holds a row for that transfer that is not void
 *   recordSanctions(ev), onPushRefused(credential, ctx)
 */
export function createCreditsPurchase({
  secretKey, realm, baseUrl = "", store, credits, packs, termsVersion, termsHash = () => null,
  tokens, labelOf = (t) => t, decimals = () => 6, mint, ours, prove, screen, validate, broadcast, confirm,
  txHashOf, validBeforeMs = () => null, highS = null, replayGuard,
  recordOwed, ledgerHolds = async () => false, recordSanctions = async () => null, onPushRefused = async () => {},
  confirmBoundMs = PURCHASE_CONFIRM_BOUND_MS, now = () => Date.now(), log = console.warn,
} = {}) {
  const idOf = (keyId, idempotencyKey) => purchaseIdOf(secretKey, keyId, idempotencyKey);
  const view = (row) => purchaseView(row, { baseUrl });
  const counts = { quoted: 0, credited: 0, processing: 0, failed: 0, refundOwed: 0, blocked: 0, refusedBeforePayment: 0, screenUnavailable: 0, screenListed: 0 };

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
  async function bookOwed(row) {
    let verdict = "failed";
    try { verdict = await recordOwed({ slug: `credits:${row.pack}`, network: "tempo", payer: row.payer, priceUsd: row.cents / 100, tx: row.tx, httpStatus: 409, synthetic: row.own === true, wire: PURCHASE_OWED_WIRE, note: `credits purchase ${row.id}: paid, not credited (${row.reason || "key closed"}); token ${row.tokenLabel || row.token}` }); } catch { verdict = "failed"; }
    if (verdict === "minted" || verdict === "exists") await store.move(row.id, ["refund_owed"], { owedBooked: true });
    else log(`[credits-purchase] ${row.id}: the owed row was not written; the sweep books it`);
    return verdict;
  }
  async function resolve(id, { bounded = false } = {}) {
    let row = await store.get(id);
    if (!row) return null;
    if (row.state === "settling") {
      const landed = row.credential ? await confirm(row.credential, { bounded }) : null;
      if (landed) {
        const exact = String(landed.amountAtomic) === String(row.amountAtomic);
        row = (await store.move(id, ["settling"], { state: "settled", tx: String(landed.txId || row.tx).toLowerCase(), settledAt: now(), ...(exact ? {} : { reason: "amount_mismatch", landedAtomic: String(landed.amountAtomic) }) })) || await store.get(id);
      } else if (now() > (Number(row.landBy) || 0)) {
        // Past its validity the transaction can no longer land: one last
        // read, then nothing was charged and the id can be used again.
        const late = row.credential ? await confirm(row.credential, { bounded: true }) : null;
        if (late) return resolve(id, { bounded });
        const failed = await store.move(id, ["settling"], { state: "failed", charged: false, reason: "not_landed", failedAt: now(), credential: null, released: false });
        if (failed) { counts.failed++; if (await releaseOf(failed)) await store.move(id, ["failed"], { released: true }); }
        return failed || store.get(id);
      } else return row;
    }
    if (row?.state === "settled") {
      // Screened again just before credit: the list may have changed since the broadcast.
      const second = screen(row.payers || [row.payer]);
      if (second.verdict === "unavailable") return row;
      if (second.verdict === "listed") {
        const held = await store.move(id, ["settled"], { state: "blocked", blockedAt: now(), screen2: { verdict: "listed", publishDate: second.publishDate || null, at: now() }, credential: null });
        if (held) {
          counts.blocked++;
          await releaseOf(held);
          try { await recordSanctions({ kind: "blocked-payment", address: second.address || held.payer, rail: "mpp-tempo", network: "tempo", amountUsd: held.cents / 100, asset: held.tokenLabel || held.token, route: "/api/credits/purchases", listPublishDate: second.publishDate || null, via: "credits-purchase", paymentRef: held.tx, detail: `credits purchase ${held.id}: the paying wallet was listed when the payment was final; no credit, nothing repaid` }); } catch { /* the row is the record */ }
        }
        return held || store.get(id);
      }
      const owedAlready = await ledgerHolds(row.tx).catch(() => false);
      let paid = null;
      if (row.reason !== "amount_mismatch" && !owedAlready) {
        try { paid = await credits.paid(row.keyId, { id, cents: row.cents, pack: row.pack, tx: row.tx, token: row.tokenLabel || row.token, wallet: row.payer, terms: row.terms, termsHash: row.termsHash || null }); }
        catch (e) { log(`[credits-purchase] ${id}: the credit write failed (${String(e?.message || e).slice(0, 80)}); the sweep credits it`); return row; }
      }
      if (paid?.ok) {
        const done = await store.move(id, ["settled"], { state: "credited", creditedAt: now(), balanceUsd: centsOrMicroUsd(paid.balanceMicro), screen2: { verdict: "clear", publishDate: second.publishDate || null, at: now() }, credential: null });
        // The sale row is booked by the credit itself (src/credits.js loadPaid calls onLoad once per purchase id).
        if (done) counts.credited++;
        return done || store.get(id);
      }
      const owed = await store.move(id, ["settled"], { state: "refund_owed", owedAt: now(), reason: row.reason || (owedAlready ? "already_owed" : paid?.why || "key_closed"), credential: null });
      if (owed) { counts.refundOwed++; await releaseOf(owed); await bookOwed(owed); }
      return owed || store.get(id);
    }
    return row;
  }
  const centsOrMicroUsd = (micro) => (Number.isFinite(Number(micro)) ? (Math.round(Number(micro) / 100) / 10000).toFixed(2) : null);

  /** Every row not at an end is read again: a process that stopped mid-purchase, a credit write that failed, an owed row not yet on the books. */
  async function sweep() {
    let moved = 0;
    for (const row of await store.list(["settling", "settled"])) { const after = await resolve(row.id, { bounded: true }).catch(() => null); if (after && after.state !== row.state) moved++; }
    for (const row of await store.list(["refund_owed"])) if (row.owedBooked !== true) { await bookOwed(row); moved++; }
    for (const row of await store.list(["failed"])) if (row.released === false && await releaseOf(row)) { await store.move(row.id, ["failed"], { released: true }); moved++; }
    return moved;
  }

  /**
   * THE PAID REQUEST. `credential` is the Payment credential text. Answers
   * { http, body, headers?, challenge? } (challenge: a fresh WWW-Authenticate
   * value the route attaches to a 402).
   */
  async function pay({ keyId, id, packKey, cents, credential, country = null, who = null, own = false, keyInAuthorization = false }) {
    const fresh = () => quote({ keyId, packKey, cents, id, keyInAuthorization })?.header || null;
    const refuse402 = (kind, detail, extra = {}) => { counts.refusedBeforePayment++; return { http: 402, challenge: fresh(), problem: { kind, detail, details: { charged: false, ...extra } } }; };
    const again = replayAnswer(await store.get(id), { packKey });
    if (again) return again;

    const terms = termsVersion();
    const binding = checkPurchaseBinding(credential, { ours, keyId, packKey, cents, id, terms, tokens: tokens(), decimals: decimals(), highS });
    if (!binding.ok) {
      // A transfer already sent pays nothing here: it is put on record to be
      // repaid to its sender (the hook books it only when the chain shows it).
      if (binding.push) { try { await onPushRefused(credential, { keyId, id, packKey, cents }); } catch { /* the hook logs */ } return { http: 402, challenge: fresh(), problem: { kind: "invalid-challenge", detail: `Credential was not accepted: ${binding.reason}.`, details: { reason: "push-not-accepted", note: "If a transfer was already sent for this challenge, it is recorded and repaid to the wallet address that sent it." } } }; }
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

      // THE RECORD, before money moves.
      const tx = String(txHashOf(credential) || "").toLowerCase() || null;
      const validUntil = Number(validBeforeMs(credential)) || binding.expiresAtMs || (now() + PURCHASE_CHALLENGE_SECONDS * 1000);
      const row = {
        state: "settling", keyId, pack: packKey, cents, amountAtomic: String(binding.amountAtomic), decimals: decimals(),
        challengeId: binding.challenge.id, token: binding.token, tokenLabel: labelOf(binding.token), recipient: String(binding.challenge.request?.recipient || "").toLowerCase(),
        payer: proof.address, payers: allPayers, envelope: proof.envelope || null, tx, validUntil, landBy: validUntil + PURCHASE_LAND_MARGIN_MS,
        country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null,
        terms, termsHash: termsHash() || null, valueMethod: "par, pack price", own: own === true,
        screen1: { verdict: "clear", publishDate: s1.clear.publishDate || null, fetchedAt: s1.clear.fetchedAt || null, at: now() },
        createdAt: now(), credential,
      };
      const prior = await store.get(id);
      const written = prior ? Boolean(await store.move(id, ["failed"], { ...row, charged: null, reason: null, failedAt: null, released: null })) : await store.insert(id, row);
      if (!written) { return replayAnswer(await store.get(id), { packKey }) || { http: 409, headers: { "Retry-After": "2" }, body: { error: "This purchase is being processed by another request.", code: "idempotent_request_in_flight", id } }; }
      // From here the challenge is spent whatever happens: its transfer may land.
      challengeConsumed = true;
      await replayGuard.settle(challengeLock).catch(() => {});

      // BROADCAST, then the chain's own proof.
      let sent = null;
      try { sent = await broadcast(credential); } catch (e) { sent = { ok: false, error: String(e?.message || e) }; }
      if (sent && sent.ok === false && (sent.cls === "screen-rejected" || sent.cls === "wallet-blocked" || sent.connectPhase === true || [401, 403, 429].includes(Number(sent.relayStatus)))) {
        // The relay never acted on it (it refused before sending, or was never reached): one read, then nothing was charged.
        const landed = await confirm(credential, { bounded: true }).catch(() => null);
        if (!landed) {
          const failed = await store.move(id, ["settling"], { state: "failed", charged: false, reason: "not_sent", failedAt: now(), credential: null, released: false });
          if (failed) { counts.failed++; if (await releaseOf(failed)) await store.move(id, ["failed"], { released: true }); }
          return refuse402("verification-failed", "The payment was not sent; pay the fresh challenge.", { reason: "not-sent" });
        }
      }
      // A bounded number of reads (about confirmBoundMs in all), then 202.
      let after = await resolve(id, { bounded: true });
      for (let reads = Math.floor(confirmBoundMs / PURCHASE_CONFIRM_STEP_MS); after && after.state === "settling" && reads > 0; reads--) { await new Promise((r) => setTimeout(r, PURCHASE_CONFIRM_STEP_MS)); after = await resolve(id, { bounded: true }); }
      if (after?.state === "credited") return { http: 200, headers: { ...(sent?.receipt ? { "Payment-Receipt": sent.receipt } : {}) }, body: view(after) };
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

  /** Counts by state, for the operator view (never an address or a key). */
  async function operatorView() {
    const open = { settling: 0, settled: 0, refundOwedUnbooked: 0 };
    let oldestSettledAt = null;
    for (const r of await store.list(["settling", "settled", "refund_owed"])) {
      if (r.state === "refund_owed") { if (r.owedBooked !== true) open.refundOwedUnbooked++; continue; }
      open[r.state]++;
      if (r.state === "settled" && (oldestSettledAt == null || r.settledAt < oldestSettledAt)) oldestSettledAt = r.settledAt;
    }
    return { counts: { ...counts }, open, oldestSettledAt: oldestSettledAt ? new Date(oldestSettledAt).toISOString() : null, retentionYears: PURCHASE_RETENTION_YEARS };
  }

  return { idOf, quote, pay, status, resolve, sweep, replayAnswer, operatorView, rowOf: (id) => store.get(id), _counts: counts };
}

/** A terms text's digest, kept on each purchase beside the version it accepted. */
export const termsHashOf = (text) => (typeof text === "string" && text ? createHash("sha256").update(text).digest("hex") : null);
