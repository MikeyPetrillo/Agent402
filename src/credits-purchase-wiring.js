// Builds the credits purchase route's engine from the Tempo rail's own parts
// (src/mpp-tempo.js, src/tempo-confirm.js), so the top-up settles with the
// same primitives the Tempo gate is built from: one challenge mint, one
// challenge check, one sender proof, one validate, one broadcast, one chain
// confirmation. src/server.js calls this once, beside the Tempo gate, and
// shares that gate's replay guard: a challenge is claimed under the same key
// on both, so one challenge can never pay a call and a top-up.
//
// Funds arrive at this server's own Tempo address (the Tempo method's
// recipient), the address every other Tempo payment here arrives at.
import { readCredential } from "./mpp-credential.js";
import { keychainCallerOf, mintTempoChallenge, tempoChallengeNotOurs, proveTempoPullSender, validateTempoCredential, broadcastTempoCredential, tempoHighSSignature, tempoTransactionValidBeforeMs, tempoCurrencyLabels, tempoReceiptHeader } from "./mpp-tempo.js";
import { candidateTxIds, pullMemoBound, tempoPushTransfer, tempoPullOutcome } from "./tempo-confirm.js";
import { resolveTempoCurrency, tempoTokenLabel } from "./tempo-currencies.js";
import { createCreditsPurchase, createPurchaseStore, termsHashOf, PURCHASE_CHALLENGE_SECONDS, PURCHASE_OWED_WIRE, PURCHASE_RETENTION_YEARS } from "./credits-purchase.js";
import { createPurchaseScreen, rescreenWalletFundedKeys } from "./credits-purchase-screen.js";
import { creditsPurchaseHandlers } from "./credits-purchase-route.js";
import { termsPage } from "./terms.js";
import { creditsTermsVersion, creditsApiPurchaseOn, creditsApiPurchaseSwitch, creditsApiPurchaseMissing } from "./credits-sales.js";

/** The Tempo tokens the route's challenges name: the ones the Tempo method is set to take, in its order. */
export function purchaseTokens(env = process.env) {
  const raw = String(env.TEMPO_CURRENCY || "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...new Set(raw.map(resolveTempoCurrency))].map((a) => String(a).toLowerCase());
}
const signedTxOf = (credential) => { try { return readCredential(credential)?.payload?.signature || null; } catch { return null; } };
/** The evidence key of a wind-down's owed row for the unspent share of one wallet payment (beside the payment's own hash). */
export const WINDDOWN_OWED_SUFFIX = ":credits-refund";
export const windDownOwedEvidence = (tx) => `${String(tx || "").toLowerCase()}${WINDDOWN_OWED_SUFFIX}`;

/**
 * IF THE SERVICE STOPS: book the unspent share one wallet payment still funds
 * as owed in the refund ledger, to the wallet that paid, for the hand-run
 * refund. Built whether or not the route is switched on (credit bought while
 * it was on outlives the switch). The paying address comes from the purchase
 * row and from nowhere else; it is screened first, and a listed wallet's share
 * is held with a record for a person and nothing owed. Answers "minted" |
 * "exists" | "failed" | "blocked" | "unavailable" | "no_record" |
 * "already_owed" (the refund ledger already holds the payment itself, so a
 * person looks before anything more is owed on it).
 *
 * `screenOnly: true` is the read the wind-down makes of every paying wallet
 * of a key BEFORE anything of that key leaves it (src/credits.js
 * windDownWalletScreen): the same record check and the same screen, with
 * nothing booked. It answers "clear" in place of a booking. A listed wallet
 * is recorded once either way (the purchase row keeps `listedAt`, the mark
 * the re-screen reads, so neither records it a second time).
 */
export function createWalletCreditWindDown({ store, screen, recordOwed, ledgerKnows = async () => false, recordSanctions = async () => null, log = console.warn, now = () => Date.now() }) {
  return async function bookOwed({ keyId, purchase, tx, cents, token = null, screenOnly = false }) {
    const row = purchase ? await store.get(purchase) : null;
    const hash = String(tx || "").toLowerCase();
    if (!row || row.kind || row.keyId !== keyId || row.state !== "credited" || !/^0x[0-9a-f]{40}$/.test(String(row.payer || "")) || String(row.tx || "").toLowerCase() !== hash || !(cents > 0) || cents > Number(row.cents)) return "no_record";
    if (!screenOnly) {
      // This share already on the books: nothing is owed twice.
      if (await ledgerKnows(windDownOwedEvidence(hash))) return "exists";
      // The payment itself on the books (a credited payment never should be):
      // no share of it is booked beside that row, and it is not marked booked.
      if (await ledgerKnows(hash)) return "already_owed";
    }
    const v = screen.screen(Array.isArray(row.payers) && row.payers.length ? row.payers : [row.payer]);
    if (v.verdict === "unavailable") return "unavailable";
    const label = row.tokenLabel || token || row.token;
    if (v.verdict === "listed") {
      if (row.listedAt) return "blocked";
      try { await recordSanctions({ kind: "blocked-credit", address: v.address || row.payer, rail: "mpp-tempo", network: "tempo", amountUsd: cents / 100, asset: label || null, route: "/api/credits/purchases", listPublishDate: v.publishDate || null, via: "credits-purchase-winddown", paymentRef: hash, dueFrom: Date.parse(String(v.publishDate || "")) || null, detail: `credits purchase ${purchase}: the paying wallet was listed when the service stopped; the unspent share is held, nothing owed` }); }
      catch (e) { log(`[credits-purchase] wind-down: a held share was not recorded (${String(e?.message || e).slice(0, 80)}); tried again at the next pass`); return "unavailable"; }
      try { if (typeof store.move === "function") await store.move(purchase, ["credited"], { listedAt: now(), listPublishDate: v.publishDate || null }); } catch { /* the record stands; a second one is the worst a missing mark costs */ }
      return "blocked";
    }
    if (screenOnly) return "clear";
    try { return await recordOwed({ slug: `credits:${row.pack}`, network: "tempo", payer: row.payer, priceUsd: cents / 100, tx: windDownOwedEvidence(hash), httpStatus: 200, synthetic: row.own === true, wire: PURCHASE_OWED_WIRE, note: `winddown-credits: unspent share of credits purchase ${purchase}; token ${label}` }); }
    catch { return "failed"; }
  };
}

/**
 * A share booked as owed above closes on the key only once the refund ledger
 * shows its row paid (the hand-run refund's own mark). Reads the keys' open
 * by-hand parts and the ledger; changes nothing else. Answers { closed }.
 */
export async function settleWalletOwedByHand({ credits, ledgerRowOf }) {
  if (typeof credits?.walletTopup?.owedParts !== "function") return { closed: 0 };
  let closed = 0;
  for (const p of await credits.walletTopup.owedParts()) {
    if (!p.booked) continue;
    const row = await Promise.resolve(ledgerRowOf(windDownOwedEvidence(p.tx))).catch(() => null);
    if (row?.status === "paid" && await credits.walletTopup.closeOwed(p.keyId, p.purchase, { paidTx: row.paidTx || row.paid_tx || null })) closed++;
  }
  return { closed };
}

/**
 * @param {object} d
 * @param {object} d.credits            src/credits.js createCredits()
 * @param {object} d.replayGuard        the Tempo gate's replay guard
 * @param {Function} d.verifyOriginalKey   the Tempo gate's own
 * @param {string} d.secretKey, d.realm, d.baseUrl
 * @param {()=>object} d.packs          the packs on sale
 * @param {Function} d.recordOwed       src/refund-ledger.js recordRefundOwedVerdict
 * @param {Function} d.ledgerHolds      (tx) => the refund ledger holds a live row for that transfer
 * @param {Function} d.ledgerKnows      (tx) => the refund ledger holds any row for that transfer
 * @param {Function} d.ledgerRowOf      (evidence) => the refund ledger's row, or null
 * @param {Function} d.saleOf           (tx) => the sales ledger holds a sale paid by that transfer
 * @param {Function} d.recordSanctions  src/sanctions-events.js recordSanctionsEvent
 * @param {object} [d.io]               the Tempo calls, for a test: { validate, broadcast, prove, pullOutcome, pushTransfer }
 */
export function createCreditsPurchaseService({ credits, replayGuard, verifyOriginalKey, secretKey, realm, baseUrl, packs, recordOwed, ledgerHolds, ledgerKnows = ledgerHolds, ledgerRowOf = async () => null, saleOf = async () => false, recordSanctions, termsText = () => termsPage(baseUrl), isOwnKey = () => false, rateLimited, countryOf = () => null, regionOf = () => null, isEuUk = () => false, whoOf = keychainCallerOf, store = createPurchaseStore(), screen = createPurchaseScreen(), io = {}, log = null }) {
  if (typeof log !== "function") log = (...a) => console.warn(...a);
  const tokens = () => { const t = purchaseTokens(); return t.length ? t : null; };
  const ours = (ch) => tempoChallengeNotOurs(ch, { secretKey, realm });
  const validate = io.validate || validateTempoCredential, broadcast = io.broadcast || broadcastTempoCredential;
  const prove = io.prove || ((credential, { who } = {}) => proveTempoPullSender(credential, { verifyOriginalKey, who }));
  const pullOutcome = io.pullOutcome || tempoPullOutcome, pushTransfer = io.pushTransfer || tempoPushTransfer;
  const engine = createCreditsPurchase({
    secretKey, realm, baseUrl, store, credits: credits.walletTopup, packs, termsVersion: creditsTermsVersion, termsHash: () => termsHashOf(termsText()),
    tokens, labelOf: (t) => tempoTokenLabel(t) || t, decimals: () => 6,
    mint: ({ amountBaseUnits, meta, description, credentialHeader, currencies }) => mintTempoChallenge({ priceUsd: Number(amountBaseUnits) / 1e6, amountBaseUnits, description, realm, secretKey, timeoutSeconds: PURCHASE_CHALLENGE_SECONDS, meta, currencies, credentialHeader, pullOnly: true }),
    ours,
    prove: (credential, opts) => prove(credential, opts),
    screen: (addresses) => screen.screen(addresses),
    validate: (credential) => validate(credential),
    // The receipt goes out as the Payment-Receipt header's own text.
    broadcast: async (credential) => {
      const sent = await broadcast(credential);
      if (!sent || sent.ok === false || sent.receipt == null || typeof sent.receipt === "string") return sent;
      let header = null;
      try { header = tempoReceiptHeader(sent.receipt) || null; } catch { header = null; }
      return { ...sent, receipt: header };
    },
    // What the chain says of the transaction: final (the token, the recipient,
    // the amount, the challenge's memo), not yet final, gone for good, or not
    // read. Credit follows only the first; "nothing was charged" only the third.
    confirm: (credential) => pullOutcome(credential, { rpcTimeoutMs: 4000, currencies: tokens() || [] }),
    txHashOf: (credential) => { const tx = signedTxOf(credential); try { return tx ? candidateTxIds(tx)[0] || null : null; } catch { return null; } },
    txIdsOf: (credential) => { const tx = signedTxOf(credential); try { return tx ? candidateTxIds(tx) : []; } catch { return []; } },
    validBeforeMs: (credential) => { const tx = signedTxOf(credential); try { return tx ? tempoTransactionValidBeforeMs(tx) : null; } catch { return null; } },
    memoBound: pullMemoBound,
    highS: (tx) => { try { return tempoHighSSignature(tx) === true; } catch { return false; } },
    replayGuard, recordOwed, ledgerHolds, ledgerKnows, saleOf, recordSanctions, isEuUk, log,
    // A transfer already sent: what the chain shows it moved to this server
    // under the challenge's memo, in a token this route takes.
    pushTransfer: (credential) => pushTransfer(credential, { currencies: tokens() || [] }),
  });
  const served = () => creditsApiPurchaseSwitch() && creditsApiPurchaseMissing().length === 0;
  const handlers = creditsPurchaseHandlers({
    engine, credits, selling: () => creditsApiPurchaseOn(), served, rateLimited, packs, termsVersion: creditsTermsVersion,
    credentialVerifies: (text) => { try { return ours(readCredential(text)?.challenge) == null; } catch { return false; } },
    screenUnavailable: () => screen.listsUnavailable(), baseUrl, countryOf, regionOf, whoOf, isOwnKey,
    tokensPhrase: () => { const n = tempoCurrencyLabels().length; return n > 1 ? "stablecoins" : "a stablecoin"; },
    warn: log,
  });
  /**
   * Screen again the paying wallets of the keys that still hold wallet-bought
   * credit (run when a list is refreshed, and hourly). Only the purchases
   * with an unspent share are read: one walk of the keys, then one row each.
   */
  async function rescreen() {
    let funded = null;
    const keys = async () => (funded ||= await credits.walletTopup.fundedKeys());
    return rescreenWalletFundedKeys({
      rows: async () => {
        const ids = [...new Set((await keys()).flatMap((k) => Object.entries(k.bySession || {}).filter(([, cents]) => cents > 0).map(([id]) => id)))];
        const rows = [];
        for (const id of ids) { const row = await store.get(id); if (row && !row.kind && row.state === "credited") rows.push(row); }
        return rows;
      },
      screen: (a) => screen.screen(a), fundedKeys: keys,
      freeze: (keyId) => credits.walletTopup.freezeListed(keyId), recordSanctions, mark: (id, patch) => store.move(id, ["credited"], patch), log,
    });
  }
  // The lists as they stood at the last re-screen (fetch times and
  // publication dates of both): when either list is refreshed, the re-screen
  // runs at the next check instead of waiting for the hour.
  let screenedUnder = null;
  async function rescreenIfListsMoved() {
    if (screen.listsUnavailable()) return { ran: false };
    const mark = typeof screen.listsMark === "function" ? screen.listsMark() : null;
    if (mark != null && mark === screenedUnder) return { ran: false };
    const out = await rescreen();
    if (!out.skipped) screenedUnder = mark;
    return { ran: true, ...out };
  }
  /** The wind-down's shares owed by hand: book the ones not yet on the books, close the ones the ledger shows paid. */
  const windDownOwed = createWalletCreditWindDown({ store, screen, recordOwed, ledgerKnows, recordSanctions, log });
  const settleOwedByHand = () => settleWalletOwedByHand({ credits, ledgerRowOf });
  /** Remove purchase records past their retention period, never one still open or held as blocked (dry run unless `apply`). */
  const prune = ({ apply = false, now = Date.now() } = {}) => {
    const d = new Date(now); d.setUTCFullYear(d.getUTCFullYear() - PURCHASE_RETENTION_YEARS);
    return typeof store.prune === "function" ? store.prune(d.getTime(), { apply }) : 0;
  };
  /**
   * The operator view: counts and dollar totals only (never an address, a key
   * or a transaction). `cover`: unspent wallet-bought credit by token, the
   * figure that has to be covered; a key frozen for a listed wallet is held
   * and reported apart, never inside that figure.
   */
  async function operatorView() {
    const view = await engine.operatorView();
    const cover = { byToken: {}, usd: 0, keys: 0 }, held = { usd: 0, keys: 0 };
    try {
      for (const k of await credits.walletTopup.fundedKeys()) {
        if (!(k.unspentCents > 0)) continue;
        if (k.listed) { held.usd += k.unspentCents / 100; held.keys++; continue; }
        cover.keys++; cover.usd += k.unspentCents / 100;
        for (const [t, c] of Object.entries(k.byToken || {})) cover.byToken[t] = Number((((cover.byToken[t] || 0) * 100 + c) / 100).toFixed(2));
      }
      cover.usd = Number(cover.usd.toFixed(2)); held.usd = Number(held.usd.toFixed(2));
    } catch { cover.error = "the keys could not be read"; }
    const lists = screen.listsUnavailable();
    return { switch: creditsApiPurchaseSwitch(), selling: creditsApiPurchaseOn(), missing: creditsApiPurchaseMissing(), screen: lists ? "unavailable" : "ok", ...view, cover, heldForListedWallet: held, alarms: [...view.alarms, ...(lists && creditsApiPurchaseOn() ? ["screen-unavailable"] : [])] };
  }
  /**
   * One word for /api/gateway-status and /status: off (not selling, and no
   * alarm stands), ok, attention (an alarm of the operator view stands,
   * selling or not) or unknown (the records could not be read). Reads the
   * purchase records' counts only, never the keys.
   */
  async function statusWord() {
    const selling = creditsApiPurchaseOn();
    try {
      const view = await engine.operatorView();
      // An alarm of a purchase already made stands whether or not the route
      // sells now: turning sales off never hides a payment that still needs
      // a person. The lists matter to this word only while something is sold.
      if (view.alarms.length || (selling && screen.listsUnavailable())) return "attention";
      return selling ? "ok" : "off";
    } catch { return "unknown"; }
  }
  return { engine, handlers, screen, store, served, rescreen, rescreenIfListsMoved, windDownOwed, settleOwedByHand, prune, operatorView, statusWord, sweep: () => engine.sweep(), releaseOrphans: () => engine.releaseOrphans() };
}

/**
 * THE ROUTE CLOSED WITH RECORDS BEHIND IT. `records()` answers the purchase
 * records' counts by kind and state (the store's countByState). With none on
 * record nothing is built: { service: null, records: 0 }. With any, `build()`
 * makes the service (the same one the open route uses; it sells nothing while
 * the route is closed) for the caller to run its sweeps on. Throws what
 * `records()` throws, so the caller can ask again.
 */
export async function keptCreditsPurchase({ records, build }) {
  const totals = await records();
  const n = Object.values(totals || {}).reduce((a, v) => a + (Number(v) || 0), 0);
  if (!(n > 0)) return { service: null, records: 0 };
  return { service: build(), records: n };
}
