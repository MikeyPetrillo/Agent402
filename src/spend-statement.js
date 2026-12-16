// The spend statement: a buyer's own paid calls over a window, signed with
// the receipt key, free to fetch (GET /api/spend-statement).
//
// WHO. Never a parameter, and never a payment header (this route is unpaid,
// so nothing verifies one). The caller proves who it is in one of three ways:
//   - a credits key, `Authorization: Bearer a402_...`: that key's own charges
//     (src/credits.js spendView, the key's own record only);
//   - a wallet session, `X-Wallet-Session` (src/wallet-sign-in.js, scope
//     my-usage, served only while sign-in is on);
//   - a wallet proof for this request: `X-Agent402-Statement-Wallet: <0x
//     address>` and `X-Agent402-Statement-Proof: <unix seconds>.<signature>`
//     (headers of this route's own, never the returning-wallet offer's
//     X-Agent402-Wallet pair, which is named only while that offer is on), the wallet's
//     EIP-191 (personal_sign) signature over spendStatementProofMessage
//     (this server's host name, this route, the wallet in lowercase and the
//     same seconds), within PROOF_SKEW_SECONDS of this server's clock. A
//     proof is spent by its first use; a second request with it is refused.
// Anything else is a 401 that says how. A statement never holds another
// payer's rows: the wallet path reads the sales ledger by the proven wallet
// (the audit report's reader, src/tools/audit-report-kit.js), the credits path
// reads the presented key's own record.
//
// WHAT. The wallet statement is the audit report (each call's time, tool,
// route, amount, rail, network, settlement and kept receipt id, totals by tool
// and day, the refunds block) under this route's own document name and
// summary rail. The credits statement lists the key's charges in the window
// (the key's newest history entries; `complete: false` when older entries may
// have left it). Both carry `summaryReceipt`: a receipt-format JWS signed with
// the receipt key over the SHA-256 of JSON.stringify(report), rail
// SPEND_STATEMENT_RAIL, checkable offline with the published keys or at
// POST /api/receipts/verify.
//
// No write but the spent proofs: a proof is spent by what it signs (wallet,
// host, time), never by its signature bytes, since one signature has more than
// one valid encoding (its v byte, its high-s twin). The spent proofs are kept
// in this process's memory until their window closes, bounded, and in the
// shared store (`proofStore`, src/shared-limits.js: a counter keyed by a digest
// of what the proof signs, expiring with its window), so a proof spent on one
// replica is refused on another. A store that does not answer leaves this
// process's record to decide.
//
// HOW OFTEN. Past the per-address limiter in server.js, each proven account
// (the wallet a proof or session proved, the credits key the store
// recognized) has its own bound across replicas (`limit`,
// src/identity-read-limit.js): read only once the identity is proven, never
// on a header the request only names, and answered 429 with Retry-After.
import { createHash } from "node:crypto";
import { recoverMessageAddress } from "viem";
import { makeAuditReportHandler, auditWindowOf, reportDigest } from "./tools/audit-report-kit.js";
import { buildReceiptRecord, signReceipt, requestDigest, receiptKeys, receiptsServed, RECEIPT_KEYS_PATH, RECEIPT_VERIFY_PATH, RECEIPT_MAX_BYTES } from "./receipt-signing.js";
import { resolveRouteIdentity } from "./wallet-sign-in.js";

import { SPEND_STATEMENT_PATH, SPEND_STATEMENT_SLUG, SPEND_STATEMENT_DOCUMENT, SPEND_STATEMENT_RAIL, STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER } from "./spend-statement-names.js";

export { SPEND_STATEMENT_PATH, SPEND_STATEMENT_SLUG, SPEND_STATEMENT_DOCUMENT, SPEND_STATEMENT_RAIL, STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER };
export const PROOF_SKEW_SECONDS = 300;
export const PROOF_SEEN_MAX = 20_000;
/** Statements one proven account reads, across replicas (server.js wires src/identity-read-limit.js). */
export const SPEND_STATEMENT_ACCOUNT_PER_MIN = 6;
export const SPEND_STATEMENT_ACCOUNT_PER_HOUR = 60;
/** The most credits history entries a statement reads (src/credits.js HISTORY_MAX). */
export const CREDITS_ROWS_MAX = 300;

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const PROOF = /^(\d{9,11})\.(0x[0-9a-fA-F]{130})$/;
const bad = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

/** The text a wallet signs (EIP-191) to read its own statement. */
export function spendStatementProofMessage({ host, wallet, time }) {
  return `Agent402 spend statement\nhost: ${String(host).toLowerCase()}\nroute: GET ${SPEND_STATEMENT_PATH}\nwallet: ${String(wallet).toLowerCase()}\ntime: ${time}`;
}

/** The proof header's parts ({ time, signature }), or null. Header reader timed by scripts/test-redos-request-headers.js. */
export function statementProofShape(raw) {
  if (typeof raw !== "string" || raw.length > 200) return null;
  const m = PROOF.exec(raw.trim());
  return m ? { time: m[1], signature: m[2] } : null;
}

const headerOf = (req, name) => {
  try { const v = req?.headers?.[name.toLowerCase()]; return typeof v === "string" ? v : Array.isArray(v) ? v[0] : null; } catch { return null; }
};

/**
 * The statement service. `credits` is the credits store (spendView), a
 * function answering it per request (null while credits are not served), or null;
 * `host` this server's host name (a proof names it); `iss` the issuer;
 * `routeOf(slug)` a tool's route. Readers are injectable for tests.
 */
export function createSpendStatement({ credits = null, host = null, iss = "", routeOf = () => null, now = () => Date.now(), signer = () => (receiptsServed() ? receiptKeys().signer : null), auditDeps = {}, limit = null, proofStore = null } = {}) {
  const serverHost = typeof host === "string" && host.trim() ? host.trim().toLowerCase() : null;
  const seen = new Map(); // signed content (wallet|host|time) -> expiry ms, oldest first
  /** True when the proof was not spent before, here or (with a store) on any replica. */
  async function spendShared(content, expiresAt, t) {
    if (!spend(content, expiresAt, t)) return false;
    if (!proofStore || typeof proofStore.counterAdd !== "function") return true;
    let r = null;
    try { r = await proofStore.counterAdd("stmt-proof", sha256Hex(content).slice(0, 40), 1, Math.max(1_000, expiresAt - t + 1_000), { now: t }); } catch { r = null; }
    return !(r?.ok && Number(r.value) > 1);
  }
  /** The account's own bound: null to serve, or the 429 answer. */
  async function limited(subject) {
    if (typeof limit !== "function") return null;
    let r = null;
    try { r = await limit(subject); } catch { r = null; }
    if (!r?.limited) return null;
    const s = Math.max(1, Math.ceil(Number(r.retryAfterSeconds) || 60));
    return { status: 429, headers: { "Retry-After": String(s) }, body: { error: `Too many statement requests for this account; retry in ${s} seconds.`, reason: "rate_limited", retryAfterSeconds: s } };
  }
  function spend(content, expiresAt, t) {
    // Entries go in time order: drop the closed ones from the front, then the
    // oldest while the map is full (a proof dropped early is still bounded by
    // its own time window, at most PROOF_SKEW_SECONDS either way).
    for (const [k, exp] of seen) { if (exp > t) break; seen.delete(k); }
    while (seen.size >= PROOF_SEEN_MAX) seen.delete(seen.keys().next().value);
    const key = content;
    if (seen.has(key)) return false;
    seen.set(key, expiresAt);
    return true;
  }

  /** The proven wallet of a request's proof headers, or an error. */
  async function provenWallet(req) {
    const hint = (headerOf(req, STATEMENT_WALLET_HEADER) || "").trim();
    const shape = statementProofShape(headerOf(req, STATEMENT_PROOF_HEADER));
    if (!hint && !shape) return { none: true };
    if (!ADDR.test(hint) || !shape) return { error: bad(`Send ${STATEMENT_WALLET_HEADER} (an EVM address) with ${STATEMENT_PROOF_HEADER}: <unix seconds>.<signature>, the wallet's personal_sign signature over the statement proof message.`, 401) };
    if (!serverHost) return { error: bad("This server names no host, so a wallet proof cannot be checked here.", 503) };
    const t = now();
    const time = Number(shape.time);
    if (!(Math.abs(t / 1000 - time) <= PROOF_SKEW_SECONDS)) return { error: bad(`The proof's time is more than ${PROOF_SKEW_SECONDS} seconds from this server's clock; sign a new one.`, 401) };
    const wallet = hint.toLowerCase();
    let signer = null;
    try { signer = await recoverMessageAddress({ message: spendStatementProofMessage({ host: serverHost, wallet, time: shape.time }), signature: shape.signature }); } catch { signer = null; }
    if (typeof signer !== "string" || signer.toLowerCase() !== wallet) return { error: bad("The proof does not recover to the named wallet: sign the statement proof message with that wallet.", 401) };
    if (!(await spendShared(`${wallet}|${serverHost}|${time}`, (time + PROOF_SKEW_SECONDS) * 1000, t))) return { error: bad("This proof was already used; sign a new one for each request.", 401) };
    return { wallet };
  }

  const walletStatement = (wallet) => makeAuditReportHandler({
    ...auditDeps,
    payerOf: () => wallet,
    path: SPEND_STATEMENT_PATH, method: "GET", slug: SPEND_STATEMENT_SLUG, document: SPEND_STATEMENT_DOCUMENT, summaryRail: SPEND_STATEMENT_RAIL,
    signer: auditDeps.signer || signer,
    now: auditDeps.now || now,
  });

  function sign(subject, input, sha) {
    const s = signer();
    if (!s) return null;
    const record = buildReceiptRecord({
      iss: iss || null, method: "GET", path: SPEND_STATEMENT_PATH, slug: SPEND_STATEMENT_SLUG,
      requestSha256: requestDigest("GET", SPEND_STATEMENT_PATH, input), responseSha256: sha,
      priceUsd: null, rail: SPEND_STATEMENT_RAIL, network: null, payer: subject, settlement: null, replay: false, now: now(),
    });
    const jws = signReceipt(record, s);
    return jws.length <= RECEIPT_MAX_BYTES ? jws : null;
  }

  const creditsStore = () => { try { return typeof credits === "function" ? credits() : credits; } catch { return null; } };
  async function creditsStatement(store, key, input) {
    const w = auditWindowOf({ from: input.from, to: input.to }, now());
    const view = await store.spendView(key, { limit: CREDITS_ROWS_MAX });
    if (!view) return null;
    const refused = await limited(`credits:${view.keyId}`);
    if (refused) return { refused };
    const all = Array.isArray(view.rows) ? view.rows : [];
    const inWindow = all.filter((r) => r.type === "charge").map((r) => ({ ...r, ms: Date.parse(r.at) })).filter((r) => Number.isFinite(r.ms) && r.ms >= w.fromMs && r.ms <= w.toMs).sort((a, b) => a.ms - b.ms);
    const oldest = all.reduce((m, r) => { const ms = Date.parse(r.at); return Number.isFinite(ms) ? Math.min(m, ms) : m; }, Infinity);
    const complete = !(view.more && oldest >= w.fromMs);
    const micro = (usd) => Math.round(Number(usd || 0) * 1e6);
    const byTool = new Map();
    const byDay = new Map();
    let total = 0;
    for (const r of inWindow) {
      const m = micro(r.amountUsd); total += m;
      const t = byTool.get(r.tool) || { slug: r.tool, calls: 0, m: 0 }; t.calls++; t.m += m; byTool.set(r.tool, t);
      const day = r.at.slice(0, 10);
      const d = byDay.get(day) || { day, calls: 0, m: 0 }; d.calls++; d.m += m; byDay.set(day, d);
    }
    const usd = (m) => Number((m / 1e6).toFixed(6));
    const report = {
      document: SPEND_STATEMENT_DOCUMENT,
      version: 1,
      issuer: iss || null,
      account: { kind: "credits-key", keyId: view.keyId },
      generatedAt: new Date(now()).toISOString(),
      window: { from: new Date(w.fromMs).toISOString(), to: new Date(w.toMs).toISOString() },
      currency: "USD",
      returned: inWindow.length,
      matched: complete ? inWindow.length : null,
      complete,
      truncated: !complete,
      totals: { calls: inWindow.length, paidUsd: usd(total), tools: byTool.size, days: byDay.size },
      byTool: [...byTool.values()].map((t) => ({ slug: t.slug, calls: t.calls, usd: usd(t.m) })),
      byDay: [...byDay.values()].map((d) => ({ day: d.day, calls: d.calls, usd: usd(d.m) })),
      rows: inWindow.map((r) => ({ at: r.at, slug: r.tool, route: (r.tool && routeOf(r.tool)) || null, priceUsd: r.amountUsd })),
      receipts: { onThisPage: 0, note: "A credits call's receipt rides on its answer (Agent402-Receipt) and is not kept by this server, so these rows name none." },
    };
    const reportSha256 = reportDigest(report);
    return { report, reportSha256, summaryReceipt: sign(`credits:${view.keyId}`, { from: input.from ?? null, to: input.to ?? null }, reportSha256) };
  }

  /**
   * Answer one request: { status, body, headers? } or { binary, contentType,
   * headers }. `input` is the query (from, to, limit, cursor, format).
   */
  async function answer(req, input = {}) {
    const q = {};
    for (const k of ["from", "to", "limit", "cursor", "format"]) if (typeof input[k] === "string" && input[k] !== "") q[k] = input[k].slice(0, 256);
    const verification = { keys: `${iss}${RECEIPT_KEYS_PATH}`, verify: `${iss}${RECEIPT_VERIFY_PATH}`, summary: `POST ${RECEIPT_VERIFY_PATH} with { "receipt": <summaryReceipt>, "body": JSON.stringify(report) }; offline, check the JWS with the published Ed25519 key named by its kid, and that its responseSha256 equals the SHA-256 of JSON.stringify(report), its rail is ${SPEND_STATEMENT_RAIL} and its payer is the account this statement covers.` };
    try {
      if (!signer()) return { status: 503, body: { error: "Spend statements are signed with this server's receipt key, and none is loaded here.", reason: "signing-off" } };
      const auth = String(headerOf(req, "authorization") || "");
      if (/^Bearer a402_/.test(auth)) {
        const store = creditsStore();
        if (!store || typeof store.spendView !== "function") return { status: 404, body: { error: "Credits are not served on this server." } };
        if (q.format && q.format !== "json") return { status: 400, body: { error: "A credits statement is JSON only." } };
        const out = await creditsStatement(store, auth.slice(7).trim(), q);
        if (!out) return { status: 401, body: { error: "Unknown credits key.", reason: "unknown-key" }, badKey: true };
        if (out.refused) return out.refused;
        return { status: 200, body: { ...out, verification } };
      }
      let wallet = null;
      const session = resolveRouteIdentity(req, "my-usage", null);
      if (session.error) return { status: session.error.status, body: { error: session.error.message } };
      if (session.wallet) wallet = session.wallet;
      if (!wallet) {
        const p = await provenWallet(req);
        if (p.error) return { status: p.error.statusCode, body: { error: p.error.message } };
        wallet = p.wallet || null;
      }
      if (!wallet) {
        return { status: 401, body: {
          error: "A spend statement covers the caller's own account: present a credits key, a wallet session or a wallet proof.",
          ways: {
            creditsKey: "Authorization: Bearer a402_<key>",
            walletProof: { headers: [STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER], proof: "<unix seconds>.<signature>", message: spendStatementProofMessage({ host: serverHost || "<host>", wallet: "<wallet, lowercase>", time: "<unix seconds>" }), signWith: "EIP-191 personal_sign from that wallet; one request per proof" },
            walletSession: "X-Wallet-Session (scope my-usage), where wallet sign-in is on",
          },
        } };
      }
      const refused = await limited(`wallet:${String(wallet).toLowerCase()}`);
      if (refused) return refused;
      const out = await walletStatement(wallet)(q, req);
      if (out && out.__binary) return { binary: out.__binary, contentType: out.contentType, headers: out.headers || {} };
      return { status: 200, body: { ...out, verification: { ...out.verification, ...verification } } };
    } catch (e) {
      const status = Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
      return { status, body: { error: status === 500 ? "The statement could not be read; retry shortly." : String(e.message || "").slice(0, 400) } };
    }
  }

  return { answer, provenWallet, _seen: seen };
}

/** sha256 hex of a text (for tests and readers that recompute the digest). */
export const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
