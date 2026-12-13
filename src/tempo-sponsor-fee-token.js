// The token the Tempo gas sponsor pays a sponsored send's fee in, and its
// balance: what the subscription sponsor's low-water word and the per-call
// sponsorship's reserve read (src/mpp-subscriptions.js,
// src/tempo-charge-sponsor.js).
//
// mppx chooses the token, not this server (mppx tempo/internal/fee-token.js
// resolveFeeToken, called with defaultAllowedFeeTokens): the sponsor's own
// on-chain fee-token preference (the fee manager's userTokens), then the
// chain's fee token (our chain sets none, so the chain's default currency,
// USDC.e on mainnet), then mppx's default list (OUSD, USDC.e, PathUSD); the
// first whose balance covers the send. mppx offers no option to pin it, so the
// paying token is read in mppx's own order and named as the asset.
// scripts/test-tempo-sponsor-fee-token.js holds the order to the installed
// mppx, so an mppx release that reorders it fails there first.
//
// The low-water word and the reserve compare the TOTAL mppx can draw
// (`totalUsd`: every allowed token holding at least one send's budget), never
// the paying token alone: mppx moves to the next token once one runs under a
// send's budget, so a few cents of USDC.e sent to the sponsor's public address
// must not read the wallet as empty while PathUSD holds dollars. The read is
// kept SPONSOR_READ_TTL_MS, so the public status surface that asks for it on
// every hit adds no chain reads.
import { TEMPO_OUSD_ADDRESS, TEMPO_PATH_USD_ADDRESS, TEMPO_USDC_E_ADDRESS, tempoTokenLabel } from "./tempo-currencies.js";

export const SPONSOR_FEE_TOKEN_ORDER = Object.freeze([TEMPO_USDC_E_ADDRESS, TEMPO_OUSD_ADDRESS, TEMPO_PATH_USD_ADDRESS]);
export const TEMPO_FEE_MANAGER_ADDRESS = "0xfeec000000000000000000000000000000000000";
const USER_TOKENS_SELECTOR = "0xed498fa8"; // userTokens(address)
const BALANCE_OF_SELECTOR = "0x70a08231"; // balanceOf(address)
/** A balance under this does not cover one sponsored send (each is bounded at $0.01), so mppx passes over the token. */
export const SPONSOR_FEE_BUDGET_FLOOR_USD = 0.01;

/**
 * The token the sponsor will pay with: `userToken` (its on-chain preference,
 * or null) first when mppx allows it, then SPONSOR_FEE_TOKEN_ORDER; the first
 * whose balance covers a send. `balances` maps a lowercased address to its
 * dollars, or null when unread. Null when an unread balance comes before the
 * answer (it cannot be known); `{ none: true, usd: 0 }` when no token covers a send.
 * Every answer also carries `totalUsd`, the dollars mppx can draw across the
 * allowed tokens (each holding at least one send's budget), and `totalComplete`,
 * false when a balance was unread (then `totalUsd` is a lower bound).
 */
export function sponsorPayingToken(balances, userToken = null) {
  const allowed = SPONSOR_FEE_TOKEN_ORDER.map((a) => a.toLowerCase());
  const order = [];
  const u = String(userToken || "").toLowerCase();
  if (u && allowed.includes(u)) order.push(u);
  for (const a of allowed) if (!order.includes(a)) order.push(a);
  let totalUsd = 0, totalComplete = true;
  for (const a of order) {
    const usd = balances.get(a);
    if (usd === null || usd === undefined) totalComplete = false;
    else if (usd >= SPONSOR_FEE_BUDGET_FLOOR_USD) totalUsd += usd;
  }
  totalUsd = Math.round(totalUsd * 1e6) / 1e6;
  for (const a of order) {
    const usd = balances.get(a);
    if (usd === null || usd === undefined) return null;
    if (usd >= SPONSOR_FEE_BUDGET_FLOOR_USD) return { address: a, label: tempoTokenLabel(a), usd, totalUsd, totalComplete };
  }
  return { none: true, usd: 0, totalUsd, totalComplete };
}

/**
 * The dollars to hold against a low line: the total mppx can draw, or null
 * when it cannot be known. A partial total (a balance unread) still answers
 * when it already clears `line` (a lower bound over it is enough), else null.
 */
export function sponsorDrawableUsd(paying, line = 0) {
  if (!paying) return null;
  const total = Number(paying.totalUsd);
  if (!Number.isFinite(total)) return paying.none ? 0 : null;
  if (paying.totalComplete === false && !(total >= line)) return null;
  return total;
}

async function ethCall(rpcUrl, to, data) {
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
      signal: AbortSignal.timeout(8000),
    });
    const hex = (await res.json())?.result;
    return typeof hex === "string" && /^0x[0-9a-fA-F]*$/.test(hex) ? (hex === "0x" ? "0x0" : hex) : null;
  } catch { return null; }
}

/** How long one read of the sponsor's tokens is reused (a failed read: SPONSOR_READ_FAIL_TTL_MS). */
export const SPONSOR_READ_TTL_MS = 60_000;
export const SPONSOR_READ_FAIL_TTL_MS = 15_000;
const READ_CACHE_MAX = 8;
const readCache = new Map(); // `${rpcUrl}|${address}` -> { at, value, pending }

/**
 * Read the sponsor `address`'s paying token over TEMPO_RPC_URL (an operator
 * setting): its preference and each allowed token's balance, in parallel.
 * Null when it cannot be known (a read failed); else sponsorPayingToken's answer.
 * One read is reused for `maxAgeMs` (SPONSOR_READ_TTL_MS), and callers that
 * arrive while it runs share it.
 */
export async function readSponsorPayingToken(address, env = process.env, { maxAgeMs = SPONSOR_READ_TTL_MS, now = Date.now() } = {}) {
  const rpcUrl = String(env.TEMPO_RPC_URL || "https://rpc.tempo.xyz").trim();
  const key = `${rpcUrl}|${String(address).toLowerCase()}`;
  const hit = readCache.get(key);
  if (hit?.pending) return hit.pending;
  if (hit && maxAgeMs > 0 && now - hit.at < (hit.value === null ? Math.min(maxAgeMs, SPONSOR_READ_FAIL_TTL_MS) : maxAgeMs)) return hit.value;
  const entry = { at: now, value: null, pending: null };
  entry.pending = readSponsorPayingTokenNow(address, rpcUrl)
    .catch(() => null)
    .then((value) => { entry.value = value; entry.at = Date.now(); entry.pending = null; return value; });
  readCache.delete(key);
  readCache.set(key, entry);
  while (readCache.size > READ_CACHE_MAX) readCache.delete(readCache.keys().next().value);
  return entry.pending;
}
/** Forget every kept read (tests). */
export function resetSponsorReadCache() { readCache.clear(); }

async function readSponsorPayingTokenNow(address, rpcUrl) {
  const owner = String(address).toLowerCase().slice(2).padStart(64, "0");
  const [pref, ...bals] = await Promise.all([
    ethCall(rpcUrl, TEMPO_FEE_MANAGER_ADDRESS, USER_TOKENS_SELECTOR + owner),
    ...SPONSOR_FEE_TOKEN_ORDER.map((a) => ethCall(rpcUrl, a, BALANCE_OF_SELECTOR + owner)),
  ]);
  if (pref === null) return null;
  const userToken = BigInt(pref) === 0n ? null : `0x${pref.slice(2).padStart(40, "0").slice(-40)}`;
  const balances = new Map(SPONSOR_FEE_TOKEN_ORDER.map((a, i) => [a.toLowerCase(), bals[i] === null ? null : Number(BigInt(bals[i])) / 1e6]));
  return sponsorPayingToken(balances, userToken);
}
