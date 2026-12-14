// The Lightning rail: one invoice per 402, offered on every Lightning surface
// that 402 carries (the MPP `lightning` method, and in phase 2 the x402
// `lnbtc` scheme and L402), and one atomic claim that spends it.
//
// A Lightning payment is FINAL before the request runs: the buyer pays the
// invoice, learns the preimage, and presents it. So this rail is charged
// before the run, and a run that then fails (any answer of 400 or more, or a
// buyer who left before the first byte) is booked owed in the refund ledger,
// keyed on the payment hash, and repaid in sats on the buyer's claim
// (src/lightning-refunds.js). It takes no hang-up forgiveness ticket.
//
// What is never offered Lightning (decided per route at the 402 AND again at
// the claim, before the invoice is spent): an identity-bound route (Lightning
// names no payer), a route that buys from an outside seller or spends before
// its settlement, a route whose effect outlives the answer, a long-running
// route, a /ref copy, and a route priced under the Lightning floor. Lightning
// pays for our own tools only. No payer screen applies on this rail (owner decision:
// Lightning names no payer address); the region block runs before every gate.
//
// Never limit buyers: past the per-address or global mint budget, or with no
// fresh BTC/USD rate, or with the wallet service not answering (it is then
// handed no wallet at all, src/lightning-wallet-remote.js), only the
// Lightning option is left out of the 402. Every other way to pay is
// unchanged.
//
// A proof the region block refused is held, never owed (holdProof below,
// src/lightning-hold.js).
//
// The preimage is a bearer secret: it is never logged, stored or echoed. Rows
// and logs carry the payment hash only.
import { createHash, randomUUID } from "node:crypto";
import { decodeBolt11, paymentHashOfPreimage } from "./bolt11.js";
import { usdToSats } from "./btc-usd-rate.js";
import { limiterKey } from "./rate-limit.js";
import { lightningMinPriceUsd, lightningInvoiceExpirySeconds, lightningMintBudget, lightningSweepHighUsd } from "./lightning-config.js";
import { walletErrorClass } from "./lightning-wallet.js";
import { isHeldRow } from "./lightning-invoices.js";
import { withoutChargeSentences } from "./not-charged.js";
import { OFFER_PROOF, ANY_OFFER_PROOF } from "./lightning-refunds.js";
import { responseOnce } from "./response-events.js";

/** What a buyer sends to claim its refund, for the wire it paid on. */
const claimText = (url, surface) => `POST ${url} with JSON { preimage, offerProof, invoice }: offerProof is ${OFFER_PROOF[surface] || ANY_OFFER_PROOF}, and invoice is a BOLT11 invoice for the sats, payable for at least 24 hours.`;

/** A failure answer on a Lightning-paid run, as JSON text: the payment was
 *  final before the run, so any "nothing was charged" sentence a handler or
 *  a later refusal wrote is dropped, and the body says what happened to the
 *  payment. A body that is not a JSON object is left as it is. Exported for
 *  the suite. */
export function lightningFailureBody(text, { paymentHash, refundClaimUrl, surface }) {
  let body;
  try { body = JSON.parse(String(text)); } catch { return text; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return text;
  const out = { ...body };
  for (const k of ["error", "message", "detail", "hint", "note", "reason"]) if (typeof out[k] === "string") out[k] = withoutChargeSentences(out[k]) || out[k].replace(/(?<![^.])[^.]*charged[^.]*\.?/gi, "").trim() || "The request could not be completed.";
  if (out.charged === false) delete out.charged;
  return JSON.stringify({ ...out, charged: true, refundOwed: true, payment: `This call was paid over Lightning before it ran. The payment is ${OWED_TEXT}: ${claimText(refundClaimUrl, surface)}`, paymentHash, refundClaim: refundClaimUrl });
}

/** Grace after an invoice's expiry in which its proof is still taken (clock skew). */
export const LIGHTNING_EXPIRY_SKEW_MS = 60_000;
/** How long the 402 waits for a fresh invoice before it goes out without one. */
export const LIGHTNING_MINT_WAIT_MS = 1_500;
/** The text every surface uses when Lightning is offered (the honesty line). */
export const LIGHTNING_CHARGE_NOTE = "Lightning is paid in bitcoin before the tool runs; a run that then fails is recorded as owed and repaid in sats on your claim.";

/** Why a route is not offered Lightning, or null when it is. */
export function lightningOfferRefusal(item, { minUsd = lightningMinPriceUsd(), path = "" } = {}) {
  if (!item) return "not a priced route";
  if (String(path).startsWith("/ref/")) return "a marketplace copy";
  if (item.identityBound) return "an identity-bound route (Lightning names no payer)";
  if (item.paysThirdParty) return "a route that buys from an outside seller";
  // A route whose effect outlives the answer (memory writes, attest,
  // feedback, the route-execute tiers, seller-payability): Lightning is
  // limited to our own tools whose run ends with its answer.
  if (item.lastingEffect) return "a route whose effect outlives the answer";
  if (item.verifiedSenderRequired || item.spendsBeforeSettlement) return "a route that spends before its settlement";
  if (item.longRunning) return "a long-running route";
  const p = Number(item.priceUsd);
  if (!(p > 0)) return "not a priced route";
  if (p < minUsd) return "priced under the Lightning floor";
  return null;
}

/**
 * Per-address and global invoices per minute (sliding one-minute windows).
 * With `shared` (src/shared-limits.js: the Redis-backed windows the other
 * money guards use), the counts are the service's, across replicas and
 * restarts: an invoice is added to both windows and taken back when either is
 * over. A store that does not answer leaves the decision to this process's
 * own windows. take() resolves true when an invoice may be minted. Past the
 * budget a 402 just goes out without the Lightning offer: buyers are never
 * limited, only the mint.
 */
export function createMintBudget({ perIpPerMin, perMin, now = () => Date.now(), maxKeys = 50_000, shared = null } = {}) {
  const per = new Map();
  const all = [];
  const prune = (arr, t) => { while (arr.length && t - arr[0] >= 60_000) arr.shift(); };
  const counts = { granted: 0, refusedIp: 0, refusedGlobal: 0, sharedUnread: 0 };
  const local = (ip, t) => {
    prune(all, t);
    if (all.length >= perMin) { counts.refusedGlobal++; return false; }
    const k = String(ip || "-");
    let arr = per.get(k);
    if (!arr) { if (per.size >= maxKeys) per.delete(per.keys().next().value); arr = []; per.set(k, arr); }
    prune(arr, t);
    if (arr.length >= perIpPerMin) { counts.refusedIp++; return false; }
    arr.push(t); all.push(t);
    return true;
  };
  const sharedOk = shared && typeof shared.windowAdd === "function" && typeof shared.windowRemove === "function";
  return {
    async take(rawIp) {
      // Per client address as limiterKey reads it (an IPv6 /64 is one client).
      const ip = limiterKey(String(rawIp || "-"));
      const t = now();
      if (!local(ip, t)) return false;
      if (sharedOk) {
        const member = randomUUID();
        const opts = { windowMs: 60_000, member, now: t };
        const key = String(ip || "-");
        try {
          const [g, a] = await Promise.all([shared.windowAdd("ln-mint", "all", opts), shared.windowAdd("ln-mint-ip", key, opts)]);
          if (g?.ok && a?.ok) {
            const overGlobal = g.count > perMin, overIp = a.count > perIpPerMin;
            if (overGlobal || overIp) {
              await Promise.all([shared.windowRemove("ln-mint", "all", { member }), shared.windowRemove("ln-mint-ip", key, { member })]).catch(() => {});
              if (overGlobal) counts.refusedGlobal++; else counts.refusedIp++;
              return false;
            }
          } else counts.sharedUnread++;
        } catch { counts.sharedUnread++; }
      }
      counts.granted++;
      return true;
    },
    counts: () => ({ ...counts }),
  };
}

/**
 * Mint one invoice for a price and check what came back against what was
 * asked (network, amount, payment hash, expiry, description binding) before
 * anything is offered. Returns the offer, or null with `why`.
 */
export async function mintLightningOffer({ wallet, rate, network, priceUsd, expirySeconds = lightningInvoiceExpirySeconds(), memo = "", descriptionHash = null, now = () => Date.now() }) {
  const r = rate?.current?.();
  if (!r) return { offer: null, why: "rate" };
  const sats = usdToSats(priceUsd, r.usd);
  if (!sats) return { offer: null, why: "price" };
  let inv;
  try { inv = await wallet.createInvoice({ amountSats: sats, memo, descriptionHash, expirySeconds }); }
  catch (e) { return { offer: null, why: `wallet:${walletErrorClass(e)}` }; }
  const d = decodeBolt11(inv?.invoice);
  if (!d) return { offer: null, why: "invoice-unreadable" };
  if (d.network !== network) return { offer: null, why: "invoice-network" };
  if (d.amountMsat !== BigInt(sats) * 1000n) return { offer: null, why: "invoice-amount" };
  if (inv.paymentHash && inv.paymentHash !== d.paymentHash) return { offer: null, why: "invoice-hash" };
  if (descriptionHash && (d.descriptionHash !== descriptionHash || d.descriptionCount !== 0 || d.descriptionHashCount !== 1)) return { offer: null, why: "invoice-description" };
  const expiresAt = (d.timestamp + d.expirySeconds) * 1000;
  // An invoice that outlives what was asked would keep the rate exposed longer than the rail allows.
  if (d.expirySeconds > expirySeconds || expiresAt <= now() + 30_000) return { offer: null, why: "invoice-expiry" };
  return {
    offer: {
      invoice: inv.invoice, paymentHash: d.paymentHash, sats, usdQuote: Number(priceUsd), rateUsd: r.usd, rateAt: r.at,
      createdAt: d.timestamp * 1000, expiresAt, expirySeconds: d.expirySeconds, payee: d.payee, walletId: inv.id || null, network,
      descriptionHash: d.descriptionHash,
    },
    why: null,
  };
}

const PAYMENT_HEADERS = ["payment-signature", "x-payment", "payment-identifier", "x-pow-solution"];
const hasPaymentAttempt = (req) => !!(req.headers.authorization || PAYMENT_HEADERS.some((h) => req.headers[h]));

/**
 * The rail. Surfaces plug in as { name, enabled(), descriptionHashFor?(req),
 * bind(req, offer) -> { challengeId?, requestHash? }, onWriteHead?(req, res,
 * offer), receiptHeaders?(row) }. The offer is minted by minter() (after the
 * gates, so a proof the gates refused still gets a fresh offer) and written
 * by appender(name), mounted where that surface's header must be composed
 * (writeHead wrappers run last-mounted first).
 *
 * opts: priceFor(method, path, req) -> { priceUsd, slug, identityBound, paysThirdParty,
 *   verifiedSenderRequired, longRunning } | null; store; walletOf() -> wallet|null;
 *   rate; network; isCrawler(req); clientIpOf(req); countryOf(req);
 *   recordOwed(row) and recordChargedFailure(slug, status) (the refund ledger);
 *   isSynthetic(req); refundClaimUrl.
 */
export function createLightningRail({ priceFor, store, walletOf, rate, network, surfaces = [], isCrawler = () => false, clientIpOf = (req) => req.ip, countryOf = () => null, recordOwed = () => {}, recordChargedFailure = () => {}, isSynthetic = () => false, refundClaimUrl = "/api/lightning/refund-claim", mintWaitMs = LIGHTNING_MINT_WAIT_MS, now = () => Date.now(), log = (l) => console.warn(l), shared = null } = {}) {
  const budget = createMintBudget({ ...lightningMintBudget(), now, shared });
  const counts = { held: 0, minted: 0, mintSkipped: 0, mintFailed: 0, mintSlow: 0, claimed: 0, refusedBeforeClaim: 0, replayed: 0, expiredOwed: 0, owed: 0, served: 0, storeUnavailable: 0 };
  const lastMintFailure = { at: 0, why: null };
  let lastMintOkAt = 0;
  const active = () => surfaces.filter((s) => s.enabled());

  // ---- the offer: minted before the paywall answers, appended at writeHead by each surface.
  function minter() {
    return async function lightningOfferMinter(req, res, next) {
      try {
        const on = active();
        if (!on.length || req.method === "HEAD" || req.method === "OPTIONS" || hasPaymentAttempt(req) || isCrawler(req)) return next();
        const item = priceFor(req.method, req.path, req);
        if (!item || lightningOfferRefusal(item, { path: req.path })) return next();
        const wallet = await walletOf();
        if (!wallet) return next();
        if (!(await budget.take(clientIpOf(req)))) { counts.mintSkipped++; return next(); }
        // One invoice serves every surface on this 402; a surface that binds
        // the request (lnbtc) names the description hash it must commit to.
        let descriptionHash = null;
        for (const s of on) { const h = typeof s.descriptionHashFor === "function" ? s.descriptionHashFor(req) : null; if (h) { descriptionHash = h; break; } }
        const minting = (async () => {
          const { offer, why } = await mintLightningOffer({ wallet, rate, network, priceUsd: item.priceUsd, memo: `agent402 ${String(item.slug || "").slice(0, 60)}`, descriptionHash, now });
          if (!offer) { counts.mintFailed++; lastMintFailure.at = now(); lastMintFailure.why = why; return null; }
          lastMintOkAt = now();
          const bindings = {};
          for (const s of on) Object.assign(bindings, s.bind ? s.bind(req, offer) || {} : {});
          await store.record({ paymentHash: offer.paymentHash, network, challengeId: bindings.challengeId || null, walletId: offer.walletId, invoice: offer.invoice, sats: offer.sats, usdQuote: offer.usdQuote, rateUsd: offer.rateUsd, rateAt: offer.rateAt, route: `${req.method} ${req.path}`.slice(0, 200), slug: item.slug || null, requestHash: bindings.requestHash || null, createdAt: offer.createdAt, expiresAt: offer.expiresAt });
          counts.minted++;
          return { ...offer, ...bindings };
        })().catch((e) => { counts.mintFailed++; lastMintFailure.at = now(); lastMintFailure.why = `store:${walletErrorClass(e)}`; return null; });
        let timer;
        const offer = await Promise.race([minting, new Promise((r) => { timer = setTimeout(() => { counts.mintSlow++; r(null); }, mintWaitMs); })]);
        clearTimeout(timer);
        if (offer) Object.defineProperty(req, "__lightningOffer", { value: offer, enumerable: false, configurable: true });
      } catch { /* an optional offer never breaks a 402 */ }
      return next();
    };
  }

  /** Install one surface's writeHead hook; it reads the offer when the 402 is written. */
  function appender(name) {
    return function lightningAppender(req, res, next) {
      const s = surfaces.find((x) => x.name === name);
      if (!s || !s.enabled() || typeof s.onWriteHead !== "function") return next();
      const origWriteHead = res.writeHead;
      res.writeHead = function lightningWriteHead(...args) {
        try {
          const offer = Object.hasOwn(req, "__lightningOffer") ? req.__lightningOffer : null;
          if (offer && res.statusCode === 402) s.onWriteHead(req, res, offer);
        } catch { /* never break a 402 over an optional offer */ }
        res.writeHead = origWriteHead;
        return origWriteHead.apply(this, args);
      };
      return next();
    };
  }

  /**
   * Admit a Lightning proof for this request: { ok: true } once the invoice
   * is spent for it, else { ok: false, problem: { kind, detail, status,
   * details } }. `bindingCheck(row)` is the surface's own proof that this
   * invoice was offered for what the proof claims ({ ok } or { ok: false,
   * kind, detail }).
   */
  async function admit(req, res, { surface, preimage, expectedHash = null, bindingCheck = () => ({ ok: true }) }) {
    const bad = (kind, detail, extra = {}) => ({ ok: false, problem: { kind, detail, status: extra.status || 402, details: extra.details } });
    const hash = paymentHashOfPreimage(preimage);
    if (!hash) return bad("malformed-credential", "The preimage must be 64 lowercase hexadecimal characters.");
    if (expectedHash && hash !== expectedHash) return bad("verification-failed", "The preimage does not hash to this challenge's payment hash.");
    let row;
    try { row = await store.get(hash); } catch { counts.storeUnavailable++; return bad("internal-payment-error", "The invoice store did not answer; nothing was spent. Retry in a few seconds.", { status: 503, details: { reason: "store-unavailable", charged: false } }); }
    if (!row) return bad("invalid-challenge", "This proof is not for an invoice this server issued.");
    const b = bindingCheck(row);
    if (!b?.ok) return bad(b?.kind || "invalid-challenge", b?.detail || "This proof does not match the offer it answers.");
    const item = priceFor(req.method, req.path, req);
    const why = lightningOfferRefusal(item, { path: req.path });
    if (why) {
      counts.refusedBeforeClaim++;
      return bad("method-unsupported", `Lightning does not pay this route (${why}). The invoice was not spent: present the same proof on a route Lightning pays before it expires, or it is ${OWED_TEXT}.`, { details: { reason: "route-not-offered", spent: false } });
    }
    if (Number(item.priceUsd) > row.usdQuote + 1e-9) {
      counts.refusedBeforeClaim++;
      return bad("payment-insufficient", `This invoice was quoted for $${row.usdQuote} and this route is priced higher. The invoice was not spent: present it on a route at or under that price before it expires, or it is ${OWED_TEXT}.`, { details: { reason: "amount-short", spent: false } });
    }
    let c;
    try { c = await store.claim(hash, { surface, now: now(), country: countryOf(req) }); }
    catch { counts.storeUnavailable++; return bad("internal-payment-error", "The invoice store did not answer; nothing was spent. Retry in a few seconds.", { status: 503, details: { reason: "store-unavailable", charged: false } }); }
    if (!c.ok && isHeldRow(c.row)) { counts.replayed++; return bad("invalid-challenge", "This invoice's payment is held: its proof was first refused by the region check. It pays for no request and is not repaid without a person's decision.", { details: { reason: "held" } }); }
    if (!c.ok) { counts.replayed++; return bad("invalid-challenge", "This invoice has already paid for a request. Request the resource again for a fresh invoice.", { details: { reason: "consumed" } }); }
    // Spent: from here a refusal is a charged failure, owed.
    if (now() > c.row.expiresAt + LIGHTNING_EXPIRY_SKEW_MS) {
      counts.expiredOwed++;
      bookOwed(req, c.row, { httpStatus: 402, note: "paid invoice presented after it expired" });
      void store.setOutcome(hash, "owed:expired").catch(() => {});
      return bad("payment-expired", `This invoice expired before its proof arrived. Your payment is ${OWED_TEXT}: ${claimText(refundClaimUrl, surface)}`, { details: { reason: "expired-invoice", charged: true, owed: true, refundClaim: refundClaimUrl, paymentHash: hash } });
    }
    counts.claimed++;
    settle(req, res, c.row, surface);
    return { ok: true, row: c.row };
  }

  /**
   * Hold the invoice a refused proof paid (the region block,
   * src/lightning-hold.js): true when this call held it. Never books owed.
   */
  async function holdProof({ paymentHash, reason = "region", country = null } = {}) {
    if (!/^[0-9a-f]{64}$/.test(String(paymentHash))) return false;
    const held = await store.hold(paymentHash, { reason, country, now: now() });
    if (held) { counts.held++; log(`[lightning] a paid invoice is held (${reason}); it is not repaid without a person's decision`); }
    return held;
  }

  function bookOwed(req, row, { httpStatus, note = null, hangupReason = null }) {
    counts.owed++;
    try {
      const slug = row.slug || "unknown";
      const synthetic = !!isSynthetic(req);
      const r = recordOwed({ slug, network: "lightning", payer: null, priceUsd: row.usdQuote, tx: row.paymentHash, httpStatus, synthetic, wire: wireOf(row.surface), hangupReason, note: `sats=${row.sats}${note ? `; ${note}` : ""}` });
      if (!synthetic && httpStatus !== 499) recordChargedFailure(slug, httpStatus);
      return r;
    } catch { return null; }
  }

  function settle(req, res, row, surface) {
    for (const h of PAYMENT_HEADERS) delete req.headers[h];
    delete req.headers.authorization;
    const payment = Object.freeze({ paymentHash: row.paymentHash, sats: row.sats, usdQuote: row.usdQuote, rateUsd: row.rateUsd, rateAt: row.rateAt, surface, network: "lightning", slug: row.slug });
    for (const [k, v] of [["lightningSettling", true], ["lightningSettled", true], ["mppLightningCredential", true], ["lightningPayment", payment]]) {
      Object.defineProperty(req, k, { value: v, enumerable: true, configurable: true, writable: false });
    }
    // A failure answer says the payment was taken and is owed; no handler's
    // "nothing was charged" survives it (src/not-charged.js).
    const origSend = res.send;
    res.send = function lightningFailureSend(chunk) {
      try {
        if (res.statusCode >= 400 && typeof chunk === "string" && /json/i.test(String(res.getHeader("Content-Type") || "application/json"))) chunk = lightningFailureBody(chunk, { paymentHash: row.paymentHash, refundClaimUrl, surface });
      } catch { /* the answer goes out as written */ }
      return origSend.call(this, chunk);
    };
    // Each surface's receipt rides a successful answer only.
    const s = surfaces.find((x) => x.name === surface);
    const origWriteHead = res.writeHead;
    res.writeHead = function lightningReceipt(...args) {
      try {
        const code = typeof args[0] === "number" ? args[0] : res.statusCode;
        if (code < 400 && s && typeof s.receiptHeaders === "function") for (const [k, v] of Object.entries(s.receiptHeaders(row) || {})) if (v) res.setHeader(k, v);
        res.setHeader("Cache-Control", "no-store");
      } catch { /* a receipt never breaks the answer */ }
      res.writeHead = origWriteHead;
      return origWriteHead.apply(this, args);
    };
    // The run's end decides the row's outcome; a failure is owed. A buyer
    // who left before the first byte is booked by the hang-up recorder
    // (src/server.js recordHangupDebt), on the same payment hash.
    let done = false;
    const end = () => {
      if (done) return; done = true;
      const code = res.statusCode;
      if (code >= 400) {
        bookOwed(req, row, { httpStatus: code });
        void store.setOutcome(row.paymentHash, `owed:${code}`).catch(() => {});
      } else if (res.writableFinished) {
        counts.served++;
        void store.setOutcome(row.paymentHash, "served").catch(() => {});
      } else {
        void store.setOutcome(row.paymentHash, "owed:disconnected").catch(() => {});
      }
    };
    responseOnce(res, "finish", end);
    responseOnce(res, "close", end);
  }

  /**
   * Invoices minted, never spent and long expired: read back from the wallet.
   * One that was paid (a buyer paid and never presented the proof, or was
   * refused before the claim) is booked owed; the rest are closed.
   * Bounded per pass: at most `limit` rows (oldest first), `concurrency` wallet
   * reads at a time, and no read started past `deadlineMs` of wall time; the
   * rest wait for the next pass (`deferred`), so a backlog never turns one
   * pass into thousands of wallet calls or outlasts its lease.
   */
  async function reconcileOnce({ graceMs = 10 * 60_000, limit = 50, concurrency = 4, deadlineMs = 60_000, clock = () => Date.now() } = {}) {
    const wallet = await walletOf();
    if (!wallet) return { read: 0, owed: 0, closed: 0, unknown: 0, deferred: 0 };
    const rows = await store.unconsumedExpired(now() - graceMs, Math.max(1, Math.min(limit, 500)));
    const out = { read: 0, owed: 0, closed: 0, unknown: 0, deferred: 0 };
    const until = clock() + deadlineMs;
    let next = 0;
    const one = async (row) => {
      let st = "unknown";
      try { st = row.walletId ? await wallet.invoiceStatus(row.walletId) : "unknown"; } catch { st = "unknown"; }
      if (st === "paid") {
        if (await store.markReconciled(row.paymentHash, "owed:unpresented")) {
          out.owed++;
          bookOwed({ headers: {} }, row, { httpStatus: 402, note: "paid invoice never spent on a request" });
        }
      } else if (st === "expired" || st === "failed" || st === "pending") {
        // pending past expiry plus the grace cannot settle any more.
        if (await store.markReconciled(row.paymentHash, "expired")) out.closed++;
      } else out.unknown++;
    };
    const worker = async () => {
      while (next < rows.length && clock() < until) {
        const row = rows[next++];
        out.read++;
        await one(row);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, rows.length || 1)) }, worker));
    out.deferred = rows.length - out.read;
    return out;
  }

  // ---- status words (one word each publicly; counts for the operator).
  let balance = { at: 0, usd: null, word: "unknown" };
  async function readBalance() {
    const wallet = await walletOf();
    const r = rate?.current?.();
    if (!wallet || !r) { balance = { at: now(), usd: null, word: "unknown" }; return balance; }
    try {
      const b = await wallet.balanceSats();
      const usd = ((Number(b.available) || 0) + (Number(b.incoming) || 0)) / 1e8 * r.usd;
      balance = { at: now(), usd, word: usd >= lightningSweepHighUsd() ? "sweep_due" : "ok" };
    } catch { balance = { at: now(), usd: null, word: "unknown" }; }
    return balance;
  }
  function walletWord(walletState) {
    if (walletState !== "ok") return walletState === "starting" ? "starting" : walletState === "off" ? "off" : "unavailable";
    // Mints failing for the last ten minutes with none succeeding reads attention.
    if (lastMintFailure.at && now() - lastMintFailure.at < 10 * 60_000 && lastMintOkAt < lastMintFailure.at - 5 * 60_000) return "attention";
    return "ok";
  }
  return {
    minter,
    appender,
    admit,
    holdProof,
    bookOwed,
    reconcileOnce,
    readBalance,
    status({ walletState, full = false }) {
      const words = { lightning: { status: walletWord(walletState) }, lightningRate: { status: rate?.word?.() || "stale" }, lightningBalance: { status: balance.word } };
      if (full) {
        words.lightning = { ...words.lightning, counts: { ...counts, ...budget.counts() }, lastMintFailure: lastMintFailure.why, surfaces: active().map((s) => s.name) };
        words.lightningBalance = { ...words.lightningBalance, readAt: balance.at || null };
        words.lightningRate = { ...words.lightningRate, lastError: rate?.lastError?.() || null };
      }
      return words;
    },
    counts: () => ({ ...counts }),
  };
}

export const OWED_TEXT = "recorded as owed and repaid in sats on your claim";
const wireOf = (surface) => ({ mpp: "mpp-lightning", lnbtc: "x402-lnbtc", l402: "l402" }[surface] || "mpp-lightning");

/** sha256 hex of a string or bytes. */
export const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");
