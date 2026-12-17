// The token the Tempo gas sponsor pays a sponsored send's fee in, and its
// balances: what the subscription sponsor's low-water word and the per-call
// sponsorship's reserve read (src/mpp-subscriptions.js,
// src/tempo-charge-sponsor.js).
//
// The two rails spend the one wallet differently.
//
// SUBSCRIPTIONS: mppx chooses the token, not this server (mppx
// tempo/server/Subscription.js calls resolveFeeToken over
// defaultAllowedFeeTokens and its subscription method takes no `feeToken`):
// the sponsor's own on-chain fee-token preference (the fee manager's
// userTokens), then the chain's fee token (our chain sets none, so the chain's
// default currency, USDC.e on mainnet), then mppx's default list (OUSD,
// USDC.e, PathUSD); the first whose balance covers the send. So the paying
// token is read in mppx's own order and named as the asset, and the
// subscription line compares the TOTAL mppx can draw (`totalUsd`: every
// allowed token holding at least the largest budget a send may ask), never the paying token
// alone: mppx moves to the next token once one runs under a send's budget, so
// a few cents of USDC.e sent to the sponsor's public address must not read the
// wallet as empty while PathUSD holds dollars.
//
// PER-CALL CHARGES: mppx's charge method DOES take a pinned `feeToken`
// (tempo/server/Charge.js: `configuredFeeToken ?? resolveFeeToken(...)`), and
// ours pins PathUSD (src/mpp-tempo.js sponsorMethod). A sponsored charge can
// pay its fee in PathUSD only, so the charge rail's reserve and its share of
// the low-water word read PathUSD alone (sponsorTokenUsd): counting the other
// tokens would let anyone keep sponsorship on, by sending USDC.e or OUSD to the
// public address, after the PathUSD that pays it is spent.
//
// One read (every allowed token's balance and the preference) serves both and
// is kept SPONSOR_READ_TTL_MS, so the public status surface that asks for it on
// every hit adds no chain reads.
import { TEMPO_OUSD_ADDRESS, TEMPO_PATH_USD_ADDRESS, TEMPO_USDC_E_ADDRESS, tempoTokenLabel } from "./tempo-currencies.js";
import { readJsonCapped } from "./capped-body.js";

export const SPONSOR_FEE_TOKEN_ORDER = Object.freeze([TEMPO_USDC_E_ADDRESS, TEMPO_OUSD_ADDRESS, TEMPO_PATH_USD_ADDRESS]);
export const TEMPO_FEE_MANAGER_ADDRESS = "0xfeec000000000000000000000000000000000000";
const USER_TOKENS_SELECTOR = "0xed498fa8"; // userTokens(address)
const BALANCE_OF_SELECTOR = "0x70a08231"; // balanceOf(address)
/** A balance under this does not cover one sponsored send (each is bounded at $0.01), so mppx passes over the token. */
export const SPONSOR_FEE_BUDGET_FLOOR_USD = 0.01;
/**
 * The most one sponsored SUBSCRIPTION send may budget for its fee: mppx's
 * default fee-payer policy `maxTotalFee`, which our subscription policy keeps
 * (src/mpp-subscriptions.js subscriptionFeePayerPolicy sets maxGas alone).
 * mppx asks a fee token to cover the send's own budget (gas times the gas
 * price, up to this), so a balance under it may be passed over by a costly
 * send (an activation at a high gas price) though a cheap renewal spends it.
 * The drawable total the low-water word reads counts a token only at or over
 * this, so dust of another token (OUSD or USDC.e someone sends to the
 * sponsor's public address) never holds the word at ok while the token that
 * pays every send runs low (scripts/test-tempo-sponsor-fee-token.js runs
 * mppx's own selection over its own budget to hold this).
 */
export const SPONSOR_SUBSCRIPTION_SEND_MAX_USD = 0.05;

/**
 * The dollars one named `token` holds for the sponsor's fees, from a read
 * (readSponsorFeeTokens): null when that balance was not read (it cannot be
 * known), 0 when it does not cover one send (as `totalUsd` counts it), else
 * the balance. For a method that pins its fee token: only that token can pay.
 */
export function sponsorTokenUsd(read, token) {
  if (!read?.balances) return null;
  const usd = read.balances.get(String(token).toLowerCase());
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return null;
  return usd >= SPONSOR_FEE_BUDGET_FLOOR_USD ? usd : 0;
}

/**
 * The token the sponsor will pay with: `userToken` (its on-chain preference,
 * or null) first when mppx allows it, then SPONSOR_FEE_TOKEN_ORDER; the first
 * whose balance covers a send. `balances` maps a lowercased address to its
 * dollars, or null when unread. Null when an unread balance comes before the
 * answer (it cannot be known); `{ none: true, usd: 0 }` when no token covers a send.
 * Every answer also carries `totalUsd`, the dollars mppx can draw across the
 * allowed tokens for any send (each holding at least the largest budget one
 * send may ask, SPONSOR_SUBSCRIPTION_SEND_MAX_USD), and `totalComplete`,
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
    else if (usd >= SPONSOR_SUBSCRIPTION_SEND_MAX_USD) totalUsd += usd;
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
    const hex = (await readJsonCapped(res))?.result;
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
export async function readSponsorPayingToken(address, env = process.env, opts = {}) {
  return (await readSponsorFeeTokens(address, env, opts))?.paying ?? null;
}

/**
 * The same kept read, whole: `{ balances, userToken, paying }`, where
 * `balances` maps each allowed token (lowercased) to its dollars or null when
 * unread, and `paying` is readSponsorPayingToken's answer. Null when nothing
 * was read. sponsorTokenUsd reads one token's balance from it.
 */
export async function readSponsorFeeTokens(address, env = process.env, { maxAgeMs = SPONSOR_READ_TTL_MS, now = Date.now() } = {}) {
  const rpcUrl = String(env.TEMPO_RPC_URL || "https://rpc.tempo.xyz").trim();
  const key = `${rpcUrl}|${String(address).toLowerCase()}`;
  const hit = readCache.get(key);
  if (hit?.pending) return hit.pending;
  if (hit && maxAgeMs > 0 && now - hit.at < (!hit.value?.paying ? Math.min(maxAgeMs, SPONSOR_READ_FAIL_TTL_MS) : maxAgeMs)) return hit.value;
  const entry = { at: now, value: null, pending: null };
  entry.pending = readSponsorFeeTokensNow(address, rpcUrl)
    .catch(() => null)
    .then((value) => { entry.value = value; entry.at = Date.now(); entry.pending = null; return value; });
  readCache.delete(key);
  readCache.set(key, entry);
  while (readCache.size > READ_CACHE_MAX) readCache.delete(readCache.keys().next().value);
  return entry.pending;
}
/** Forget every kept read (tests). */
export function resetSponsorReadCache() { readCache.clear(); }

async function readSponsorFeeTokensNow(address, rpcUrl) {
  const owner = String(address).toLowerCase().slice(2).padStart(64, "0");
  const [pref, ...bals] = await Promise.all([
    ethCall(rpcUrl, TEMPO_FEE_MANAGER_ADDRESS, USER_TOKENS_SELECTOR + owner),
    ...SPONSOR_FEE_TOKEN_ORDER.map((a) => ethCall(rpcUrl, a, BALANCE_OF_SELECTOR + owner)),
  ]);
  const balances = new Map(SPONSOR_FEE_TOKEN_ORDER.map((a, i) => [a.toLowerCase(), bals[i] === null ? null : Number(BigInt(bals[i])) / 1e6]));
  // An unread preference leaves the paying token unknown (mppx tries it
  // first); a pinned token's balance does not depend on it.
  const userToken = pref === null ? undefined : BigInt(pref) === 0n ? null : `0x${pref.slice(2).padStart(40, "0").slice(-40)}`;
  if (pref === null && bals.every((b) => b === null)) return null;
  return { balances, userToken, paying: userToken === undefined ? null : sponsorPayingToken(balances, userToken) };
}

/**
 * The token a Tempo transaction that names no `feeToken` and pays its own fee
 * is charged in, when its call is not a TIP-20 transfer (an escrow settle or
 * close): the sender's fee-manager preference (`userToken`) when it has one,
 * else PathUSD, the chain's default (measured live: a sender holding USDC.e
 * alone was refused for want of PathUSD; scripts/fund-tempo-fee-payer.js).
 * A low-water line over such a sender reads this token only.
 */
export function selfPaidFeeToken(userToken) {
  const u = String(userToken || "").toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(u) && BigInt(u) !== 0n ? u : TEMPO_PATH_USD_ADDRESS.toLowerCase();
}
/** The fee manager's userTokens(address) view, for a viem readContract. */
export const FEE_MANAGER_USER_TOKENS_ABI = Object.freeze([{ type: "function", name: "userTokens", stateMutability: "view", inputs: [{ name: "user", type: "address" }], outputs: [{ type: "address" }] }]);
