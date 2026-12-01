// The Lightning rail's switches, read in one place.
//
// The rail is OFF unless every one of these is set (a money rail holding a hot
// wallet key is never on by a key's presence alone):
//   LIGHTNING_WALLET_MNEMONIC  the receive wallet's seed (Railway only, never printed)
//   MPP_LIGHTNING=on           the explicit switch for the MPP `lightning` charge method
//   LIGHTNING_NETWORK          mainnet | signet | regtest (no default)
//   MPP_SECRET_KEY             the MPP challenge-signing secret
//   STATE_DATABASE_URL         the issued-invoice table: a paid invoice is single use
//                              across restarts and containers, so no durable store, no rail
// Phase 2 adds two switches on top of the same wallet and store, each off by default:
//   X402_LNBTC=on              the x402 `exact` scheme on `lnbtc` (mainnet only: the
//                              scheme names no signet or regtest network)
//   L402=on                    the L402 header pair (macaroon and invoice)
// With any piece missing nothing is offered anywhere and the boot log names
// the missing settings (names only, never a value).
//
// Optional knobs (each clamped): LIGHTNING_MIN_PRICE_USD (the floor, 0.005),
// LIGHTNING_INVOICE_EXPIRY_SECONDS (600, 120..900), LIGHTNING_MINT_MAX_PER_IP_MIN
// (20), LIGHTNING_MINT_MAX_PER_MIN (600), LIGHTNING_SWEEP_HIGH_USD (25).
import { stateDbEnabled } from "./state-db.js";

export const LIGHTNING_NETWORKS = Object.freeze(["mainnet", "signet", "regtest"]);
/** The test wallet's mnemonic setting: `test-fake:<seed>`. Never a BIP39 phrase. */
export const FAKE_WALLET_PREFIX = "test-fake:";

const on = (v) => String(v ?? "").trim().toLowerCase() === "on";
const num = (v, dflt, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) && String(v ?? "").trim() !== "" ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** The configured network, or null when unset or not one of LIGHTNING_NETWORKS. */
export function lightningNetwork(env = process.env) {
  const n = String(env.LIGHTNING_NETWORK || "").trim().toLowerCase();
  return LIGHTNING_NETWORKS.includes(n) ? n : null;
}

/** True when the configured wallet is the in-memory test wallet. */
export function fakeWalletConfigured(env = process.env) {
  return String(env.LIGHTNING_WALLET_MNEMONIC || "").startsWith(FAKE_WALLET_PREFIX);
}

/** Whether the test wallet may run here: never in production. */
export function fakeWalletAllowed(env = process.env) {
  return String(env.NODE_ENV || "").trim().toLowerCase() !== "production";
}

/** The base settings every Lightning surface needs: the wallet, its network,
 *  the challenge secret and the durable store. Names of the missing ones. */
export function lightningBaseMissing(env = process.env) {
  const missing = [];
  if (!String(env.LIGHTNING_WALLET_MNEMONIC || "").trim()) missing.push("LIGHTNING_WALLET_MNEMONIC");
  else if (fakeWalletConfigured(env) && !fakeWalletAllowed(env)) missing.push("LIGHTNING_WALLET_MNEMONIC (the test wallet is refused in production)");
  if (!lightningNetwork(env)) missing.push("LIGHTNING_NETWORK");
  if (!String(env.MPP_SECRET_KEY || "").trim()) missing.push("MPP_SECRET_KEY");
  if (!stateDbEnabled(env) && !(fakeWalletConfigured(env) && fakeWalletAllowed(env) && on(env.LIGHTNING_MEMORY_STORE))) missing.push("STATE_DATABASE_URL");
  return missing;
}

/** Names of the settings the MPP `lightning` method lacks ([] = on). */
export function mppLightningMissing(env = process.env) {
  return [...(on(env.MPP_LIGHTNING) ? [] : ["MPP_LIGHTNING=on"]), ...lightningBaseMissing(env)];
}
/** Names of the settings the x402 `lnbtc` scheme lacks ([] = on). */
export function x402LnbtcMissing(env = process.env) {
  const out = [...(on(env.X402_LNBTC) ? [] : ["X402_LNBTC=on"]), ...lightningBaseMissing(env)];
  if (lightningNetwork(env) && lightningNetwork(env) !== "mainnet") out.push("LIGHTNING_NETWORK=mainnet (lnbtc names mainnet only)");
  return out;
}
/** Names of the settings L402 lacks ([] = on). */
export function l402Missing(env = process.env) {
  return [...(on(env.L402) ? [] : ["L402=on"]), ...lightningBaseMissing(env)];
}

export const mppLightningEnabled = (env = process.env) => mppLightningMissing(env).length === 0;
export const x402LnbtcEnabled = (env = process.env) => x402LnbtcMissing(env).length === 0;
export const l402Enabled = (env = process.env) => l402Missing(env).length === 0;
/** True when any Lightning surface is on (the wallet, rate and status words run). */
export const lightningAnyEnabled = (env = process.env) => mppLightningEnabled(env) || x402LnbtcEnabled(env) || l402Enabled(env);

/** A route under this price is never offered Lightning (a whole-sat amount
 *  rounds the cheapest calls up by more than they cost). */
export const LIGHTNING_MIN_PRICE_USD_DEFAULT = 0.005;
export function lightningMinPriceUsd(env = process.env) {
  return num(env.LIGHTNING_MIN_PRICE_USD, LIGHTNING_MIN_PRICE_USD_DEFAULT, 0.001, 1000);
}
/** How long a minted invoice (and its challenge) stays payable. */
export function lightningInvoiceExpirySeconds(env = process.env) {
  return Math.round(num(env.LIGHTNING_INVOICE_EXPIRY_SECONDS, 600, 120, 900));
}
/** Invoices minted per client address per minute, and for everyone per minute. */
export function lightningMintBudget(env = process.env) {
  return {
    perIpPerMin: Math.round(num(env.LIGHTNING_MINT_MAX_PER_IP_MIN, 20, 1, 10_000)),
    perMin: Math.round(num(env.LIGHTNING_MINT_MAX_PER_MIN, 600, 1, 1_000_000)),
  };
}
/** The received balance (USD at the current rate) past which a sweep is due. */
export function lightningSweepHighUsd(env = process.env) {
  return num(env.LIGHTNING_SWEEP_HIGH_USD, 25, 1, 1_000_000);
}

/** One boot line per surface: on, or off with the names of what is missing. */
export function lightningBootLines(env = process.env) {
  const line = (name, missing) => (missing.length ? `${name}: off (missing ${missing.join(", ")})` : `${name}: on (${lightningNetwork(env)})`);
  return [line("lightning mpp", mppLightningMissing(env)), line("lightning x402 lnbtc", x402LnbtcMissing(env)), line("lightning l402", l402Missing(env))];
}
