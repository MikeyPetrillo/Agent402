// The issued-invoice table: every Lightning invoice this server minted, and
// the one atomic claim that spends it.
//
// A Lightning payment is final before the request runs, and its proof (the
// preimage) is a bearer secret. So a paid invoice pays for exactly ONE run,
// shared across every container and restart: the claim is one statement,
// `UPDATE ... SET consumed_at = now WHERE payment_hash = $1 AND consumed_at IS
// NULL RETURNING *`, so two sends of one preimage at once give one run. Only an
// invoice in this table is ever accepted: an invoice someone else minted, even
// under the same hosted signing key, pays for nothing here.
//
// Each row keeps what accounting needs for the records: the sats, the USD
// quote, the rate and its time, the route, the client country at the claim
// (from the CDN's header, when the request came through it), the outcome.
// Never the preimage.
//
// A proof the region block refused (src/sanctioned-regions.js) HOLDS its
// invoice: one statement sets consumed_at, held_at and the outcome
// `held:<reason>` on a row not yet spent, so it pays for nothing afterwards,
// the read-back of unspent invoices never books it owed, and no refund is
// claimed or sent for it (src/lightning-refunds.js, scripts/refund-run.js).
// A held payment is never repaid without a person's decision: the operator reads the list
// (GET /__operator/lightning/held.json) and decides.
//
// Backends: Postgres (the state database; required in production by
// src/lightning-config.js) or an in-memory map with the same semantics, which
// only the test wallet may use.
import { stateDbEnabled, stateDbSchema, stateQuery, withSchemaLock } from "./state-db.js";

/** The surfaces an invoice can be spent through (set at the claim; one invoice is offered on each surface its 402 carries). */
export const SURFACES = Object.freeze(["mpp", "lnbtc", "l402"]);
const HASH_RE = /^[0-9a-f]{64}$/;
const T = () => `${stateDbSchema()}.lightning_invoices`;

const rowOf = (r) => r && ({
  paymentHash: r.payment_hash,
  surface: r.surface,
  network: r.network,
  challengeId: r.challenge_id,
  walletId: r.wallet_id,
  invoice: r.invoice,
  sats: Number(r.sats),
  usdQuote: Number(r.usd_quote),
  rateUsd: Number(r.rate_usd),
  rateAt: Number(r.rate_at),
  route: r.route,
  slug: r.slug,
  requestHash: r.request_hash,
  createdAt: Number(r.created_at),
  expiresAt: Number(r.expires_at),
  consumedAt: r.consumed_at == null ? null : Number(r.consumed_at),
  country: r.country,
  outcome: r.outcome,
  reconciledAt: r.reconciled_at == null ? null : Number(r.reconciled_at),
  refundInvoice: r.refund_invoice || null,
  refundClaimedAt: r.refund_claimed_at == null ? null : Number(r.refund_claimed_at),
  heldAt: r.held_at == null ? null : Number(r.held_at),
  refundClosedAt: r.refund_closed_at == null ? null : Number(r.refund_closed_at),
});
/** True when a row is held (a proof the region block refused). */
export const isHeldRow = (row) => !!row && (row.heldAt != null || /^held:/.test(String(row.outcome || "")));

function memoryBackend() {
  const rows = new Map();
  return {
    kind: "memory",
    async ready() {},
    async insert(r) { if (rows.has(r.payment_hash)) return false; rows.set(r.payment_hash, { ...r }); return true; },
    async get(h) { const r = rows.get(h); return r ? { ...r } : null; },
    async getMany(hs) { return hs.map((h) => rows.get(h)).filter(Boolean).map((r) => ({ ...r })); },
    async claim(h, { now, country, surface }) {
      const r = rows.get(h);
      if (!r || r.consumed_at != null) return r ? { ...r, __taken: true } : null;
      r.consumed_at = now; r.country = country; r.surface = surface;
      return { ...r };
    },
    async setRefundInvoice(h, inv, now, replace, reopen) { const r = rows.get(h); if (!r || (r.refund_closed_at != null && !reopen) || (r.refund_invoice && !replace)) return false; r.refund_invoice = inv; r.refund_claimed_at = now; if (reopen) r.refund_closed_at = null; return true; },
    async closeRefundClaim(h, expect, now) { const r = rows.get(h); if (!r || r.held_at != null || (r.refund_invoice ?? null) !== expect) return false; if (r.refund_closed_at == null) r.refund_closed_at = now; return true; },
    async setOutcome(h, outcome) { const r = rows.get(h); if (r) r.outcome = outcome; return !!r; },
    async unconsumedExpired(before, limit) { return [...rows.values()].filter((r) => r.consumed_at == null && r.reconciled_at == null && r.expires_at < before).slice(0, limit).map((r) => ({ ...r })); },
    async markReconciled(h, now, outcome) { const r = rows.get(h); if (!r || r.reconciled_at != null) return false; r.reconciled_at = now; if (outcome) r.outcome = outcome; return true; },
    async consumedSince(since) { return [...rows.values()].filter((r) => r.consumed_at != null && r.consumed_at >= since).map((r) => ({ ...r })); },
    async hold(h, { now, outcome, country }) { const r = rows.get(h); if (!r || r.consumed_at != null) return false; r.consumed_at = now; r.held_at = now; r.outcome = outcome; r.country = country; return true; },
    async held(limit) { return [...rows.values()].filter((r) => r.held_at != null).sort((a, b) => b.held_at - a.held_at).slice(0, limit).map((r) => ({ ...r })); },
  };
}

function pgBackend() {
  let ready = null;
  const ensure = () => (ready ||= withSchemaLock(async (c) => {
    await c.query(`CREATE TABLE IF NOT EXISTS ${T()} (
      payment_hash  TEXT PRIMARY KEY,
      surface       TEXT,
      network       TEXT NOT NULL,
      challenge_id  TEXT,
      wallet_id     TEXT,
      invoice       TEXT NOT NULL,
      sats          BIGINT NOT NULL,
      usd_quote     DOUBLE PRECISION NOT NULL,
      rate_usd      DOUBLE PRECISION NOT NULL,
      rate_at       BIGINT NOT NULL,
      route         TEXT,
      slug          TEXT,
      request_hash  TEXT,
      created_at    BIGINT NOT NULL,
      expires_at    BIGINT NOT NULL,
      consumed_at   BIGINT,
      country       TEXT,
      outcome       TEXT,
      reconciled_at BIGINT,
      refund_invoice TEXT,
      refund_claimed_at BIGINT,
      held_at       BIGINT
    )`);
    await c.query(`ALTER TABLE ${T()} ADD COLUMN IF NOT EXISTS held_at BIGINT`);
    await c.query(`ALTER TABLE ${T()} ADD COLUMN IF NOT EXISTS refund_closed_at BIGINT`);
    await c.query(`CREATE INDEX IF NOT EXISTS lightning_invoices_held ON ${T()} (held_at) WHERE held_at IS NOT NULL`);
    await c.query(`CREATE INDEX IF NOT EXISTS lightning_invoices_unconsumed ON ${T()} (expires_at) WHERE consumed_at IS NULL AND reconciled_at IS NULL`);
  }).catch((e) => { ready = null; throw e; }));
  const COLS = ["payment_hash", "network", "challenge_id", "wallet_id", "invoice", "sats", "usd_quote", "rate_usd", "rate_at", "route", "slug", "request_hash", "created_at", "expires_at"];
  return {
    kind: "pg",
    ready: ensure,
    async insert(r) {
      await ensure();
      const q = await stateQuery(`INSERT INTO ${T()} (${COLS.join(",")}) VALUES (${COLS.map((_, i) => `$${i + 1}`).join(",")}) ON CONFLICT (payment_hash) DO NOTHING RETURNING payment_hash`, COLS.map((c) => r[c] ?? null));
      return q.rowCount === 1;
    },
    async get(h) { await ensure(); const q = await stateQuery(`SELECT * FROM ${T()} WHERE payment_hash = $1`, [h]); return q.rows[0] || null; },
    async getMany(hs) { await ensure(); const q = await stateQuery(`SELECT * FROM ${T()} WHERE payment_hash = ANY($1::text[])`, [hs], { idempotent: true }); return q.rows; },
    async claim(h, { now, country, surface }) {
      await ensure();
      const q = await stateQuery(`UPDATE ${T()} SET consumed_at = $2, country = $3, surface = $4 WHERE payment_hash = $1 AND consumed_at IS NULL RETURNING *`, [h, now, country, surface]);
      if (q.rows[0]) return q.rows[0];
      const r = await stateQuery(`SELECT * FROM ${T()} WHERE payment_hash = $1`, [h]);
      return r.rows[0] ? { ...r.rows[0], __taken: true } : null;
    },
    async setRefundInvoice(h, inv, now, replace, reopen) { await ensure(); const q = await stateQuery(`UPDATE ${T()} SET refund_invoice = $2, refund_claimed_at = $3, refund_closed_at = CASE WHEN $5 THEN NULL ELSE refund_closed_at END WHERE payment_hash = $1 AND (refund_closed_at IS NULL OR $5) AND (refund_invoice IS NULL OR $4)`, [h, inv, now, !!replace, !!reopen]); return q.rowCount === 1; },
    async closeRefundClaim(h, expect, now) { await ensure(); const q = await stateQuery(`UPDATE ${T()} SET refund_closed_at = COALESCE(refund_closed_at, $3) WHERE payment_hash = $1 AND held_at IS NULL AND refund_invoice IS NOT DISTINCT FROM $2`, [h, expect, now]); return q.rowCount === 1; },
    async setOutcome(h, outcome) { await ensure(); const q = await stateQuery(`UPDATE ${T()} SET outcome = $2 WHERE payment_hash = $1`, [h, outcome], { idempotent: true }); return q.rowCount === 1; },
    async unconsumedExpired(before, limit) { await ensure(); const q = await stateQuery(`SELECT * FROM ${T()} WHERE consumed_at IS NULL AND reconciled_at IS NULL AND expires_at < $1 ORDER BY expires_at LIMIT $2`, [before, limit]); return q.rows; },
    async markReconciled(h, now, outcome) { await ensure(); const q = await stateQuery(`UPDATE ${T()} SET reconciled_at = $2, outcome = COALESCE($3, outcome) WHERE payment_hash = $1 AND reconciled_at IS NULL AND consumed_at IS NULL`, [h, now, outcome ?? null]); return q.rowCount === 1; },
    async consumedSince(since) { await ensure(); const q = await stateQuery(`SELECT * FROM ${T()} WHERE consumed_at >= $1`, [since]); return q.rows; },
    async hold(h, { now, outcome, country }) { await ensure(); const q = await stateQuery(`UPDATE ${T()} SET consumed_at = $2, held_at = $2, outcome = $3, country = $4 WHERE payment_hash = $1 AND consumed_at IS NULL`, [h, now, outcome, country]); return q.rowCount === 1; },
    async held(limit) { await ensure(); const q = await stateQuery(`SELECT * FROM ${T()} WHERE held_at IS NOT NULL ORDER BY held_at DESC LIMIT $1`, [limit]); return q.rows; },
  };
}

/** The invoice store over the state database, or memory when `memory` is set. */
export function createLightningInvoiceStore({ memory = !stateDbEnabled() } = {}) {
  const b = memory ? memoryBackend() : pgBackend();
  return {
    kind: b.kind,
    ready: () => b.ready(),
    /** Record a minted invoice. True when new. */
    async record({ paymentHash, network, challengeId = null, walletId = null, invoice, sats, usdQuote, rateUsd, rateAt, route = null, slug = null, requestHash = null, createdAt = Date.now(), expiresAt }) {
      if (!HASH_RE.test(String(paymentHash))) throw new Error("invalid invoice record");
      return b.insert({ payment_hash: paymentHash, network, challenge_id: challengeId, wallet_id: walletId, invoice, sats: Math.round(sats), usd_quote: usdQuote, rate_usd: rateUsd, rate_at: rateAt, route, slug, request_hash: requestHash, created_at: createdAt, expires_at: expiresAt });
    },
    async get(paymentHash) { return HASH_RE.test(String(paymentHash)) ? rowOf(await b.get(paymentHash)) : null; },
    /** Several rows in one read (at most 1000 hashes; an unreadable hash is skipped). */
    async getMany(paymentHashes) {
      const hs = [...new Set((Array.isArray(paymentHashes) ? paymentHashes : []).map(String).filter((h) => HASH_RE.test(h)))].slice(0, 1000);
      return hs.length ? (await b.getMany(hs)).map(rowOf) : [];
    },
    /**
     * Spend an invoice for one run. { ok: true, row } for the one claim that
     * wins; { ok: false, reason: "unknown" | "consumed", row? } otherwise.
     */
    async claim(paymentHash, { now = Date.now(), country = null, surface } = {}) {
      if (!HASH_RE.test(String(paymentHash)) || !SURFACES.includes(surface)) return { ok: false, reason: "unknown" };
      const r = await b.claim(paymentHash, { now, surface, country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null });
      if (!r) return { ok: false, reason: "unknown" };
      if (r.__taken) return { ok: false, reason: "consumed", row: rowOf(r) };
      return { ok: true, row: rowOf(r) };
    },
    /** Close a refund's claim window (the sweep, src/lightning-refunds.js), as
     *  one conditional update on the row: only while the refund invoice on file
     *  is still exactly `expectInvoice` (null, or the expired one the sweep
     *  judged) and the row is not held. True when the row is closed (now or
     *  before, with that invoice); a claim that saved an invoice first makes it
     *  false. A closed row takes no refund invoice (setRefundInvoice). */
    closeRefundClaim: (paymentHash, expectInvoice = null, now = Date.now()) => (HASH_RE.test(String(paymentHash)) ? b.closeRefundClaim(paymentHash, expectInvoice == null ? null : String(expectInvoice), now) : Promise.resolve(false)),
    /** A buyer's refund invoice for an owed payment, kept once (the first claim
     *  stands), never on a row whose claim window the sweep closed unless
     *  `reopen`: a judged claim (src/lightning-refunds.js judgeRefundClaim)
     *  reopens the window in the same update that keeps its invoice, and the
     *  claim and the sweep each move the ledger row back to owed after it. */
    setRefundInvoice: (paymentHash, invoice, now = Date.now(), { replace = false, reopen = false } = {}) => (HASH_RE.test(String(paymentHash)) ? b.setRefundInvoice(paymentHash, String(invoice), now, replace, reopen) : Promise.resolve(false)),
    /** The run's outcome on its row: served, failed:<status>, owed:<why>. */
    setOutcome: (paymentHash, outcome) => b.setOutcome(paymentHash, String(outcome).slice(0, 60)),
    /** Invoices minted, never spent, expired before `before` and not yet read back. */
    async unconsumedExpired(before, limit = 200) { return (await b.unconsumedExpired(before, limit)).map(rowOf); },
    markReconciled: (paymentHash, outcome = null, now = Date.now()) => b.markReconciled(paymentHash, now, outcome),
    async consumedSince(since) { return (await b.consumedSince(since)).map(rowOf); },
    /**
     * Hold an invoice not yet spent: its proof was refused by the region
     * block. True when this call held it (false: unknown, already spent or
     * already held). `reason` is a short word (region, location-unreadable).
     */
    async hold(paymentHash, { reason = "region", country = null, now = Date.now() } = {}) {
      if (!HASH_RE.test(String(paymentHash))) return false;
      return b.hold(paymentHash, { now, outcome: `held:${String(reason).replace(/[^a-z-]/g, "").slice(0, 40) || "region"}`, country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null });
    },
    /** Held invoices, newest first (the operator's list). */
    async held(limit = 200) { return (await b.held(Math.max(1, Math.min(1000, Number(limit) || 200)))).map(rowOf); },
  };
}

let shared = null;
/** The process's store. */
export function lightningInvoices() { return (shared ||= createLightningInvoiceStore()); }
export function __setLightningInvoicesForTests(store) { shared = store; }
