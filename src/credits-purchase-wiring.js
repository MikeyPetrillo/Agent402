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
import { keychainCallerOf, mintTempoChallenge, tempoChallengeNotOurs, proveTempoPullSender, validateTempoCredential, broadcastTempoCredential, tempoHighSSignature, tempoTransactionValidBeforeMs, tempoCurrencyLabels } from "./mpp-tempo.js";
import { candidateTxIds, tempoPushTransfer } from "./tempo-confirm.js";
import { resolveTempoCurrency, tempoTokenLabel } from "./tempo-currencies.js";
import { createCreditsPurchase, createPurchaseStore, termsHashOf, PURCHASE_CHALLENGE_SECONDS, PURCHASE_OWED_WIRE } from "./credits-purchase.js";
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

/**
 * @param {object} d
 * @param {object} d.credits            src/credits.js createCredits()
 * @param {object} d.replayGuard        the Tempo gate's replay guard
 * @param {Function} d.verifyOriginalKey, d.confirmSettlement   the Tempo gate's own
 * @param {string} d.secretKey, d.realm, d.baseUrl
 * @param {()=>object} d.packs          the packs on sale
 * @param {Function} d.recordOwed       src/refund-ledger.js recordRefundOwedVerdict
 * @param {Function} d.ledgerHolds      (tx) => the refund ledger holds a live row for that transfer
 * @param {Function} d.recordSanctions  src/sanctions-events.js recordSanctionsEvent
 */
export function createCreditsPurchaseService({ credits, replayGuard, verifyOriginalKey, confirmSettlement, secretKey, realm, baseUrl, packs, recordOwed, ledgerHolds, recordSanctions, termsText = () => termsPage(baseUrl), isOwnKey = () => false, rateLimited, countryOf = () => null, whoOf = keychainCallerOf, store = createPurchaseStore(), screen = createPurchaseScreen(), log = null }) {
  if (typeof log !== "function") log = (...a) => console.warn(...a);
  const tokens = () => { const t = purchaseTokens(); return t.length ? t : null; };
  const ours = (ch) => tempoChallengeNotOurs(ch, { secretKey, realm });
  const engine = createCreditsPurchase({
    secretKey, realm, baseUrl, store, credits: credits.walletTopup, packs, termsVersion: creditsTermsVersion, termsHash: () => termsHashOf(termsText()),
    tokens, labelOf: (t) => tempoTokenLabel(t) || t, decimals: () => 6,
    mint: ({ amountBaseUnits, meta, description, credentialHeader, currencies }) => mintTempoChallenge({ priceUsd: Number(amountBaseUnits) / 1e6, amountBaseUnits, description, realm, secretKey, timeoutSeconds: PURCHASE_CHALLENGE_SECONDS, meta, currencies, credentialHeader, pullOnly: true }),
    ours,
    prove: (credential, { who } = {}) => proveTempoPullSender(credential, { verifyOriginalKey, who }),
    screen: (addresses) => screen.screen(addresses),
    validate: (credential) => validateTempoCredential(credential),
    broadcast: (credential) => broadcastTempoCredential(credential),
    // Credit follows only a transfer the chain shows final: the token, the recipient, the amount and the challenge's memo.
    confirm: (credential, { bounded = false } = {}) => confirmSettlement(credential, { requireFinalized: true, attempts: bounded ? 1 : 4, delayMs: 1500, rpcTimeoutMs: 4000 }),
    txHashOf: (credential) => { const tx = signedTxOf(credential); try { return tx ? candidateTxIds(tx)[0] || null : null; } catch { return null; } },
    validBeforeMs: (credential) => { const tx = signedTxOf(credential); try { return tx ? tempoTransactionValidBeforeMs(tx) : null; } catch { return null; } },
    highS: (tx) => { try { return tempoHighSSignature(tx) === true; } catch { return false; } },
    replayGuard, recordOwed, ledgerHolds, recordSanctions, log,
    // A transfer already sent against a purchase challenge credits nothing.
    // When the chain shows it paid this server, it is put on the books as
    // owed to the address that sent it, for the hand-run refund.
    onPushRefused: async (credential, { id, cents }) => {
      const t = await tempoPushTransfer(credential).catch(() => null);
      let hash = null;
      try { hash = String(readCredential(credential)?.payload?.hash || "").toLowerCase(); } catch { hash = null; }
      if (!t?.from || !/^0x[0-9a-f]{64}$/.test(hash || "")) return;
      await recordOwed({ slug: "credits:top-up", network: "tempo", payer: t.from, priceUsd: cents / 100, tx: hash, httpStatus: 402, wire: PURCHASE_OWED_WIRE, note: `credits purchase ${id}: a transfer already sent is not taken on this route; token ${tempoTokenLabel(t.currency) || t.currency}` });
    },
  });
  const served = () => creditsApiPurchaseSwitch() && creditsApiPurchaseMissing().length === 0;
  const handlers = creditsPurchaseHandlers({
    engine, credits, selling: () => creditsApiPurchaseOn(), served, rateLimited, packs, termsVersion: creditsTermsVersion,
    credentialVerifies: (text) => { try { return ours(readCredential(text)?.challenge) == null; } catch { return false; } },
    screenUnavailable: () => screen.listsUnavailable(), baseUrl, countryOf, whoOf, isOwnKey,
    tokensPhrase: () => { const n = tempoCurrencyLabels().length; return n > 1 ? "stablecoins" : "a stablecoin"; },
    warn: log,
  });
  /** Screen the paying wallets of credited purchases again (run after the lists refresh). */
  const rescreen = () => rescreenWalletFundedKeys({
    rows: () => store.list(["credited"]), screen: (a) => screen.screen(a), fundedKeys: () => credits.walletTopup.fundedKeys(),
    freeze: (keyId) => credits.walletTopup.freezeListed(keyId), recordSanctions, mark: (id, patch) => store.move(id, ["credited"], patch), log,
  });
  return { engine, handlers, screen, store, served, rescreen, sweep: () => engine.sweep() };
}
