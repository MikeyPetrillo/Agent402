// Shared x402 BUYER primitive - the server acting as a paying client, used by
// the Smart Order Router's external-execution path (pay any indexed x402
// seller) and the seller-payability check.
//
// One spending wallet (X402_UPSTREAM_BUYER_KEY) signs every outbound payment: a
// DEDICATED low-balance hot wallet, never the treasury or the CI burner. Its
// bucketed balance is surfaced for the heartbeat alarm (upstreamBuyerStatus in
// src/upstream-buyer-status.js). Every buy is a spend-BEFORE-our-settle: a failed buyer
// settlement can cost us the one upstream payment (the LLM-gateway risk class),
// so the margin guard below refuses any upstream quote over the caller's cap.
import { maxOf, minOf } from "./spread-safe.js";
import { assertPublicUrl, ssrfDispatcher, freshSsrfDispatcher } from "./tools/fetch-guard.js";
import { isAbortError, isNameNotFound, isOurResolverFailure } from "./upstream-deadline.js";
import { fetchAgent } from "./fetch-dispatcher.js";
import { withDistrust } from "./tls-distrust.js";

// THE ADDRESS GUARD ON EVERY SELLER REQUEST. assertPublicUrl runs before the
// first byte and a pinned dispatcher carries every leg (bare, paid, resend),
// in this file and in the Tempo buyer. No call option turns it off. A suite
// whose seller is a stub on this host, or a stubbed fetch for a name that does
// not resolve, turns it off for its own process with
// __setBuyerAddressGuardForTest(false); that refuses under NODE_ENV=production.
let buyerAddressGuard = true;
export function __setBuyerAddressGuardForTest(on) {
  if (process.env.NODE_ENV === "production") throw new Error("the buyer address guard stays on in production");
  buyerAddressGuard = on !== false;
}
export function buyerAddressGuardOn() { return buyerAddressGuard; }
// The connection a suite gets with the guard off: no address pin, and still
// the distrusted-intermediate refusal.
const unguardedDispatcher = () => fetchAgent({ connect: withDistrust() });
// fresh: a new connection pool (the paid legs never reuse the bare leg's socket).
const sellerDispatcher = (fresh) => (!buyerAddressGuard ? unguardedDispatcher() : fresh ? freshSsrfDispatcher() : ssrfDispatcher);
import { ALGORAND_MAINNET_CAIP2, ALGORAND_MAINNET_LEGACY_CAIP2, canonicalAvmNetwork } from "./avm-network.js";

// What a seller sees in their logs when our router buys from them, from the
// one list of our User-Agents (src/user-agents.js), re-exported for the
// buyers that import it from here.
import { ROUTER_UA } from "./user-agents.js";
import { sellerLoad, noteHostRequest } from "./seller-load.js";
export { ROUTER_UA };
import { recordOutbound } from "./outbound-ledger.js";
import { createHash } from "node:crypto";
import { PAY_X402_TIMEOUT_MS, PAY_X402_MIN_LEG_MS } from "./buyer-timeouts.js";
import { recordSignedPurchase } from "./router-purchases.js";
export { PAY_X402_TIMEOUT_MS };
import { assertSigningAllowed } from "./signing-halt.js";
import { recordUpstreamSpend } from "./stats.js";
import { provenPayToMatches } from "./settlement-proof.js";
import { assertPayoutScreened } from "./tools/sanctions-kit.js";
import { usdcDomainVerdict, unsignableByStockBuyer, firstSignableAccept } from "./evm-usdc-domain.js";
import { disableVendorSpendControls } from "./x402-spend-controls.js";
import { assertNotOwnPayout } from "./own-wallets.js";
import { assertRouterBuysFrom } from "./router-listed-only.js";
import { readBytesCapped, readTextCapped, declaredLength, discardBody, decodeUtf8 } from "./capped-body.js";
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded } from "./shared-limits.js";
import { spendWindowCeilings, noteSpendWindowOver, noteSpendWindowRefused } from "./router-spend-window.js";
import { reserveUnprovenSellerSpend, releaseUnprovenSellerSpend, unprovenAllowanceAtomicFor } from "./base-unproven.js";
import { EVM_BUYER_CHAINS, isEvmBuyerChain, evmBuyerChainEnabled, evmAcceptDomainCheck } from "./evm-buyer-chains.js";
import { markNotSellerBody } from "./response-observation.js";
import { spendRefusalFields } from "./refusal-reason.js";
import { noteSellerDeliveryOutcome } from "./seller-reputation.js";
import { noteFundingReading } from "./funding-runway.js";
import { paymentIdentifierPlan, withPaymentIdentifier, paymentIdentifierOf, newPaymentId } from "./payment-identifier-buyer.js";

/** The buyer-visible 409 when a Base unproven daily cap refuses. It names which
 *  cap and never a figure: neither the cap nor what the lane has spent. */
const capChainName = (chain) => String(chain || "base").replace(/^./, (c) => c.toUpperCase());
export function unprovenCapMessage(payTo, capped, chain = "base") {
  const which = capped.code === "unproven_lane_daily_cap" ? "daily cap across all sellers" : "daily cap per seller";
  return `Seller ${String(payTo).slice(0, 10)}… is below the ${capChainName(chain)} settlement floor and has reached the unproven lane's ${which} - not paid`;
}

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
// The seller's own status rides on the error as a number (never its text), so
// a caller can tell an input refusal (400/422) from a gateway failure; the
// buyer-facing message stays status-only.
function sellerRejected(status) {
  const e = bad(`Seller rejected the paid retry (HTTP ${status})`, 502);
  e.sellerStatus = status;
  e.attribution = "upstream";
  return e;
}
// An answer the seller itself gave (a status, a redirect): the one class a
// caller may read as the seller's (attribution "upstream", the vocabulary of
// src/upstream-deadline.js). Everything else this payer throws is ours or
// unknown, and route-execute words it without blaming the seller.
const sellerSaid = (e) => Object.assign(e, { attribution: "upstream" });

/** The bare (price) leg that got no answer. Our own limit passing is ours
 *  and names the limit (the call's remaining budget when that cut the leg
 *  short); our resolver failing (a timeout, a refused or unavailable lookup)
 *  is ours; an answer that the seller's host name does not exist (NXDOMAIN,
 *  no data) is the seller's name, not our resolver, and like any other
 *  transport failure proves nothing about whose side failed. Never "Seller
 *  unreachable" for a leg our own clamp ended. */
export function bareLegFailure(err, { capMs, clamped = false } = {}) {
  const secs = Math.max(1, Math.round(Number(capMs) / 1000) || 1);
  if (isAbortError(err)) {
    return Object.assign(bad(clamped
      ? `Seller did not answer the price request within the ${secs} s left of our limit for this call`
      : `Seller did not answer the price request within our ${secs} s limit`, 502), { attribution: "ours", hint: "our-deadline" });
  }
  if (isNameNotFound(err)) {
    return Object.assign(bad("The seller's host name does not resolve; no request was sent", 502), { attribution: "unknown", hint: "connect-failed" });
  }
  if (isOurResolverFailure(err)) {
    return Object.assign(bad("This server's DNS lookup for the seller's host failed; no request was sent", 502), { attribution: "ours", hint: "our-egress" });
  }
  return Object.assign(bad(`Seller could not be reached from here: ${String(err?.message || err).slice(0, 80)}`, 502), { attribution: "unknown", hint: "connect-failed" });
}

// Per-chain buyer config. x402 v1 accepts label the network as a bare string
// ("base") not CAIP-2, and v2 uses CAIP-2; a seller may advertise either. The
// mainnet-USDC asset pin is what actually enforces the chain (that asset id
// only exists on the given MAINNET, so a testnet/other-chain entry can't match
// even if it borrows the label). Amounts are atomic 6dp on both chains (Circle
// USDC on Base and the USDC ASA on Algorand both have 6 decimals), so the
// margin guard and spend-window belt are chain-agnostic.
export const BUYER_CHAINS = {
  base: {
    caip2: "eip155:8453",
    networkLabels: new Set(["eip155:8453", "base", "base-mainnet"]),
    // Circle USDC on Base — the ONLY asset the EVM spending wallet holds and
    // will pay. Pinning the accept to it means a seller can't quote a cheap
    // decoy in USDC and get us to sign an expensive one in another token.
    asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  },
  // The other EVM chains the same spending wallet pays on (src/evm-buyer-chains.js):
  // CAIP-2 labels only, and the chain's own stablecoin from that table. Paid
  // only while SOR_EVM_CHAINS lists the chain (payX402 refuses otherwise).
  ...Object.fromEntries(Object.values(EVM_BUYER_CHAINS).filter((c) => c.name !== "base").map((c) => [c.name, {
    caip2: c.caip2, networkLabels: new Set([c.caip2]), asset: c.asset, symbol: c.symbol,
  }])),
  algorand: {
    caip2: ALGORAND_MAINNET_CAIP2,
    // A seller may spell mainnet as the CAIP-2 id or the full genesis hash
    // (src/avm-network.js); the signer accepts either (`algorand:*`).
    networkLabels: new Set([ALGORAND_MAINNET_CAIP2.toLowerCase(), ALGORAND_MAINNET_LEGACY_CAIP2.toLowerCase(), "algorand", "algorand-mainnet"]),
    asset: "31566704", // USDC ASA on Algorand mainnet
  },
  solana: {
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    // Mainnet labels ONLY: devnet's genesis hash is a different CAIP-2 suffix
    // and must never match (paying a devnet accept with mainnet USDC signs a
    // transaction that can never settle).
    networkLabels: new Set(["solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp", "solana", "solana-mainnet", "solana-mainnet-beta"]),
    // Circle USDC mint on Solana mainnet. Base58 is case-sensitive; the
    // lowercase compare in pickPayableAccept stays a valid equality test
    // because both sides are folded the same way.
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  },
};
const DEFAULT_MAX_BYTES = 512 * 1024;
// Seller-written bodies we read only to learn something small: a 402's accepts
// and the reason a paid retry was refused (logged, never relayed).
const MAX_402_BODY_BYTES = 256 * 1024;
const MAX_REFUSAL_BODY_BYTES = 4 * 1024;

// The resource a 402 challenge names: a URL string, or an object carrying
// one in `url` (x402 v2's ResourceInfo). Anything else names nothing.
function resourceUrlOf(res) {
  if (typeof res === "string") return res.trim() || null;
  if (res && typeof res === "object" && typeof res.url === "string") return res.url.trim() || null;
  return null;
}
const pathKey = (p) => { let d = String(p || "/"); try { d = decodeURIComponent(d); } catch { /* keep raw */ } return d.replace(/(?<!\/)\/+$/, "") || "/"; };
const queryKey = (search) => [...new URLSearchParams(search)].map(([k, v]) => `${k}=${v}`).sort();
/** Does the challenge's named resource (top level and the accept to be signed)
 *  name the URL requested? Same host and port, same path (trailing slash and
 *  percent-encoding aside), and, when the resource carries a query, the same
 *  parameters in any order. A resource naming http for an https request on the
 *  same host is the seller's TLS proxy talking, not another origin. A relative
 *  resource resolves against the request. A path that ends with the requested
 *  path at a segment boundary on the same origin (/paid/v1/x for /v1/x) is the
 *  same route mounted under a prefix by the seller's proxy. Unnamed is not a
 *  mismatch. Pure; exported for offline tests. */
export function challengeResourceVerdict(requestedUrl, paymentRequired, accept) {
  let want;
  try { want = new URL(String(requestedUrl)); } catch { return { ok: true, verdict: "unknown" }; }
  const named = [resourceUrlOf(paymentRequired?.resource), resourceUrlOf(accept?.resource)].filter(Boolean);
  if (!named.length) return { ok: true, verdict: "unnamed" };
  for (const raw of named) {
    let got;
    try { got = new URL(raw, want); } catch { return { ok: false, verdict: "mismatch", field: "resource" }; }
    const sameScheme = got.protocol === want.protocol || (got.protocol === "http:" && want.protocol === "https:");
    const port = (u) => u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
    const samePort = got.protocol === want.protocol ? port(got) === port(want) : (!got.port || got.port === "80") && port(want) === "443";
    if (!sameScheme || got.hostname.toLowerCase() !== want.hostname.toLowerCase() || !samePort) return { ok: false, verdict: "mismatch", field: "origin" };
    const gp = pathKey(got.pathname), wp = pathKey(want.pathname);
    // wp starts with "/", so a suffix match always falls on a segment boundary.
    const mounted = wp !== "/" && gp.length > wp.length && gp.endsWith(wp);
    if (gp !== wp && !mounted) return { ok: false, verdict: "mismatch", field: "path" };
    if (got.search && got.search !== "?" && queryKey(got.search).join("&") !== queryKey(want.search).join("&")) return { ok: false, verdict: "mismatch", field: "query" };
  }
  return { ok: true, verdict: "match" };
}

/** Pin the exact accept the client will sign for `chain` — right network label,
 *  scheme "exact", and the chain's mainnet USDC asset — or null. Pure; exported
 *  for offline tests (decoy-ordering and cross-chain confusion cases). */
export function pickPayableAccept(accepts, chain) {
  const cfg = BUYER_CHAINS[chain];
  if (!cfg) return null;
  const matches = (accepts || []).filter((a) =>
    a && cfg.networkLabels.has(String(a.network || "").toLowerCase()) &&
    String(a.scheme || "exact") === "exact" &&
    String(a.asset || "").toLowerCase() === cfg.asset.toLowerCase()
  );
  // The first one the stock signer can sign: an unsignable entry (another
  // rail's domain, a wrong name, a transfer-then-prove method) listed ahead of
  // a payable one must not decide the purchase. Every entry here is already the
  // chain's USDC, so whichever is picked is what the cap check reads.
  return firstSignableAccept(matches, cfg.caip2);
}

/** True only for a well-formed atomic-USDC quote at or under `maxAtomic`.
 *  Strict digit-string first: BigInt("") is 0n, so a missing/empty quote would
 *  otherwise sail under the ceiling and sign a malformed payment. */
export function quoteWithinCap(amountAtomic, maxAtomic) {
  if (!/^\d+$/.test(String(amountAtomic ?? ""))) return false;
  try { return BigInt(amountAtomic) <= BigInt(maxAtomic); } catch { return false; }
}

let buyerPromise = null;
/** Lazy singleton x402 client signing with the dedicated spending wallet.
 *  Throws 503 (self-explaining) when X402_UPSTREAM_BUYER_KEY is unset, so a
 *  fresh clone never tries to pay upstream without a funded wallet. */
export async function getUpstreamBuyer() {
  const pk = (process.env.X402_UPSTREAM_BUYER_KEY || "").trim();
  if (!pk) throw bad("Upstream buyer wallet not configured on this server - this path pays an upstream x402 seller and cannot run without a funded spending wallet", 503);
  buyerPromise ??= (async () => {
    const [{ privateKeyToAccount }, { x402Client, x402HTTPClient }, { registerExactEvmScheme }] = await Promise.all([
      import("viem/accounts"), import("@x402/core/client"), import("@x402/evm/exact/client"),
    ]);
    const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
    // Our bound is payX402's maxAtomic re-check + the spend guard, not the
    // vendor's default $1 / pegged-assets-only filter (x402-spend-controls.js).
    const client = disableVendorSpendControls(new x402Client());
    registerExactEvmScheme(client, { signer: account });
    return { client, http: new x402HTTPClient(client), address: account.address };
  })();
  return buyerPromise;
}

let avmBuyerPromise = null;
/** True when the DEDICATED Algorand spending wallet is configured — the gate
 *  route-execute uses to advertise/refuse Algorand external routing. */
export function avmBuyerConfigured() {
  return !!(process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC || "").trim();
}
/** Lazy singleton x402 client signing Algorand payments with the dedicated AVM
 *  spending wallet (ALGORAND_UPSTREAM_BUYER_MNEMONIC — a low-balance hot wallet
 *  opted in to the USDC ASA; NEVER the treasury or the CI burner). Signs with
 *  the protocol-max 1000-round validity window: external sellers settle AFTER
 *  their handler runs, so algokit's 10-round (~28s) default would make any
 *  slow seller a guaranteed dead-txn burn (the image-gen-premium lesson,
 *  sweep run 29974531159). algod rides the CF relay when configured — Nodely
 *  403s Railway's egress IP outright, so prod cannot reach the public bases. */
/**
 * The Algorand client scheme, reading a seller's legacy network id (the full
 * genesis hash) as the CAIP-2 one. The @x402/avm scheme accepts only the CAIP-2
 * spelling when it picks the algod client and asset; the id selects only those, so it is
 * folded on the way in. The core client still echoes the seller's own accept
 * (`accepted`), so the payment matches the requirement the seller rebuilds.
 */
export function avmSchemeAcceptingLegacyNetwork(inner) {
  const fold = (req) => (req && canonicalAvmNetwork(req.network) !== req.network ? { ...req, network: canonicalAvmNetwork(req.network) } : req);
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "createPaymentPayload") return (version, requirements, opts) => target.createPaymentPayload(version, fold(requirements), opts);
      if (prop === "findDefaultAsset" && typeof target.findDefaultAsset === "function") return (asset, network) => target.findDefaultAsset(asset, canonicalAvmNetwork(network));
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export async function getUpstreamBuyerAvm() {
  const mnemonic = (process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC || "").trim();
  if (!mnemonic) throw bad("Algorand upstream buyer wallet not configured on this server - this path pays an Algorand x402 seller and cannot run without a funded AVM spending wallet", 503);
  avmBuyerPromise ??= (async () => {
    const [{ x402Client, x402HTTPClient }, { ExactAvmScheme }, { toClientAvmSigner }, algosdk, { AlgorandClient }] = await Promise.all([
      import("@x402/core/client"), import("@x402/avm/exact/client"), import("@x402/avm"),
      import("algosdk").then((m) => m.default ?? m), import("@algorandfoundation/algokit-utils/algorand-client"),
    ]);
    const account = algosdk.mnemonicToSecretKey(mnemonic);
    const relayUrl = (process.env.ALGORAND_RELAY_URL || "").trim().replace(/\/+$/, "");
    const relayToken = (process.env.ALGORAND_RELAY_TOKEN || "").trim();
    const algodConfig = relayUrl && relayToken
      ? { server: `${relayUrl}/algod`, token: { Authorization: `Bearer ${relayToken}` } }
      : { server: (process.env.ALGORAND_ALGOD_URL || "https://mainnet-api.algonode.cloud").trim(), token: "" };
    const algorandClient = AlgorandClient.fromConfig({ algodConfig }).setDefaultValidityWindow(1000);
    const client = disableVendorSpendControls(new x402Client());
    client.register("algorand:*", avmSchemeAcceptingLegacyNetwork(new ExactAvmScheme(toClientAvmSigner(Buffer.from(account.sk).toString("base64")), { algorandClient })));
    return { client, http: new x402HTTPClient(client), address: account.addr.toString() };
  })();
  return avmBuyerPromise;
}

// AVM spending-wallet balance status - the upstreamBuyerStatus pattern
// (src/upstream-buyer-status.js) applied to the Algorand hot wallet: when it runs dry,
// Algorand external routing fails 502s (buyers never charged) — the heartbeat
// alarms on "low" BEFORE that. Bucketed status only; the balance number never
// leaves the server. Also surfaces optedIn:false when the wallet has not
// opted in to the USDC ASA (settlement would fail on-chain — needs action).
const AVM_BUYER_LOW_USD = () => Number(process.env.ALGORAND_UPSTREAM_BUYER_LOW_USD || "0.5");
const AVM_STATUS_CACHE_MS = 5 * 60_000;
let avmStatusCache = null;
export async function avmBuyerStatus() {
  if (!avmBuyerConfigured()) return { configured: false, status: "unconfigured" };
  if (avmStatusCache && Date.now() - avmStatusCache.at < AVM_STATUS_CACHE_MS) return avmStatusCache.result;
  let result;
  try {
    const [algosdk, { ALGORAND_ALGOD_BASES, getJsonAcross }] = await Promise.all([
      import("algosdk").then((m) => m.default ?? m), import("./revenue-live.js"),
    ]);
    // A bad mnemonic is a CONFIG defect, not an RPC blip — name it so "unknown"
    // never hides it again (found 2026-07-23: a 24-word paste read as a silent
    // permanent "unknown", indistinguishable from a relay outage). The word
    // count is safe to log; the words never are.
    let address;
    try {
      address = algosdk.mnemonicToSecretKey((process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC || "").trim()).addr.toString();
    } catch {
      const words = (process.env.ALGORAND_UPSTREAM_BUYER_MNEMONIC || "").trim().split(/\s+/).filter(Boolean).length;
      console.error(`[avm-buyer] ALGORAND_UPSTREAM_BUYER_MNEMONIC does not decode (${words} words - Algorand mnemonics are 25)`);
      result = { configured: true, status: "unknown", reason: "mnemonic-invalid" };
      avmStatusCache = { at: Date.now(), result };
      return result;
    }
    // 404 = fresh unfunded account: real answer, not an error — balance 0.
    const { ok, status, json } = await getJsonAcross(ALGORAND_ALGOD_BASES, `/v2/accounts/${address}`, { okStatuses: [404] });
    if (!ok) {
      result = { configured: true, status: "unknown", reason: "rpc-unreachable" };
    } else if (status === 404) {
      result = { configured: true, status: "low", optedIn: false };
    } else {
      const asa = (json?.assets || []).find((a) => Number(a["asset-id"]) === 31566704);
      const usd = asa ? Number(asa.amount) / 1e6 : 0;
      if (asa) noteFundingReading("algorand", usd, AVM_BUYER_LOW_USD());
      result = {
        configured: true,
        status: !asa || usd < AVM_BUYER_LOW_USD() ? "low" : "ok",
        ...(asa ? {} : { optedIn: false }),
      };
    }
  } catch (e) {
    console.error(`[avm-buyer] status read failed: ${String(e?.message || e).slice(0, 120)}`);
    result = { configured: true, status: "unknown", reason: "rpc-unreachable" };
  }
  avmStatusCache = { at: Date.now(), result };
  return result;
}

// Pre-payment read (bare 200 = free tool, no spend yet): a bad body can throw
// safely because nothing was paid.
// Both readers stream (src/capped-body.js): a seller's body is never held in
// full before its size is known. The size rule is on the DECODED text: at most
// `maxBytes` characters (UTF-16 units), which is what these two readers have
// always delivered. No character takes more than 3 UTF-8 bytes, so reading
// stops at 4x that many bytes: a body past the byte ceiling is past the
// character ceiling too, and every body under it is decoded and judged whole.
const byteCeilingFor = (maxChars) => Math.max(0, Number(maxChars) || 0) * 4;
async function readCapped(res, maxBytes) {
  const byteCap = byteCeilingFor(maxBytes);
  if ((declaredLength(res) ?? 0) > byteCap) { discardBody(res); throw bad("Upstream response exceeded the size cap", 502); }
  const { bytes, truncated } = await readBytesCapped(res, byteCap);
  if (truncated) throw bad("Upstream response exceeded the size cap", 502);
  const text = decodeUtf8(bytes);
  if (text.length > maxBytes) throw bad("Upstream response exceeded the size cap", 502);
  try { return JSON.parse(text); } catch { throw bad("Upstream returned non-JSON", 502); }
}
// F3: POST-payment read. Once we've spent, throwing a 4xx/5xx would cancel the
// BUYER's settlement (@x402/express settles after the handler) — so we'd pay
// and not get paid, a forced free-drain when the attacker owns both seller and
// buyer. So NEVER throw here: oversize → truncated, non-JSON → wrapped string.
// The buyer gets a 200 (is charged, covering our spend) with a best-effort body.
export async function readAfterSpend(res, maxBytes) {
  let read;
  try { read = await readBytesCapped(res, byteCeilingFor(maxBytes)); } catch { return markNotSellerBody({ relayError: "upstream body unreadable" }, { kind: "unreadable" }); }
  const text = decodeUtf8(read.bytes);
  const truncated = read.truncated || text.length > maxBytes;
  const body = truncated ? text.slice(0, maxBytes) : text;
  try { const j = JSON.parse(body); return truncated ? (j && typeof j === "object" && !Array.isArray(j) ? markNotSellerBody({ ...j, _truncated: true }) : markNotSellerBody({ value: j, _truncated: true }, { wrapped: true })) : j; }
  // Not JSON: { raw } is our own reading of the bytes, never the seller's body.
  catch { return markNotSellerBody(truncated ? { raw: body.slice(0, 4000), _truncated: true } : { raw: body.slice(0, 4000) }, { kind: "raw" }); }
}

// REFUSE-THEN-SETTLE-LATE (2026-09-03). A refused paid retry falls through to
// the next seller ONLY once the credential we sent can no longer settle. The
// signed EIP-3009 authorization stays valid until its validBefore, and the
// scheme derives validBefore from the SELLER's maxTimeoutSeconds (300 s is
// common) - so with the old 8 s grace a seller could answer 402, wait, and
// settle after we had paid somebody else. Two parts: (1) we cap OUR
// validBefore at now + SOR_REFUSAL_WINDOW_S when signing (the facilitator only
// needs it in the future at verify, and a paid retry completes in seconds);
// (2) the refusal branch waits for that expiry, re-reads the chain, and only
// an authorization still unused AFTER expiry releases the hold. Solana's
// credential is a signed transaction bounded by its blockhash instead, so
// there the wait is "until isBlockhashValid says no" (~60-90 s). The whole
// wait is bounded by SOR_REFUSAL_MAX_WAIT_MS and by the caller's own budget
// (route-execute hands its remaining deadline in as refusalMaxWaitMs).
export const REFUSAL_EXPIRY_SLACK_S = 5; // clock skew between us and the facilitator
// How long past a credential's end the later charge reading may still poll.
const LATER_CHARGE_WAIT_MS = 3 * 60_000;
export function refusalWindowSeconds() {
  const n = Number(process.env.SOR_REFUSAL_WINDOW_S);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30;
}
export function refusalMaxWaitMsDefault() {
  const n = Number(process.env.SOR_REFUSAL_MAX_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 90_000;
}
/** The accept we hand the EVM scheme to SIGN: the seller's entry with
 *  maxTimeoutSeconds capped at the refusal window, so the authorization's
 *  validBefore is now + window at most. The accept ECHOED back to the seller
 *  keeps the seller's own value (payX402 restores it) because the facilitator
 *  deep-equals the echo against the seller's requirements. Pure; exported for
 *  the test. */
export function capEvmValidity(accept, windowS = refusalWindowSeconds()) {
  const theirs = Number(accept?.maxTimeoutSeconds);
  const capped = Number.isFinite(theirs) && theirs > 0 ? Math.min(theirs, windowS) : windowS;
  return { ...accept, maxTimeoutSeconds: capped };
}

// What this wallet holds for outside sellers per rolling window, whatever the
// buyers' settlements do. Two ceilings (src/router-spend-window.js): past
// SOR_SPEND_CAP_ATOMIC a purchase is still made and the status word reads
// over (the buyer is paying for it; the unsettled loss is bounded per payer
// and per chain per day in src/external-spend-guard.js), and a purchase that
// would pass SOR_SPEND_HARD_CAP_ATOMIC is refused, the stop for a runaway.
const SPEND_WINDOW_MS = 60_000;
const SPEND_REFUSED = "Upstream spend budget for this window is exhausted - try again shortly";
let spendWindowStart = 0, spentThisWindow = 0n;
// Reserve budget BEFORE signing (holds it against concurrent calls in the same
// tick), returning a window token. If the spend then never happens (sign throws,
// paid leg errors/times out, non-200) the caller releases the hold so a seller
// that reliably fails the paid leg can't inflate the counter into false 429s
// for everyone (self-DoS). Refund only within the SAME window — a rolled window
// already zeroed the counter.
// Sellers that REFUSED a payment we sent (402/401 on the paid retry, and the
// chain shows no debit). A seller whose verifier rejects stock x402 payments
// on a chain will reject the next one too, and while it ranks first every
// buyer's call spends one full 402 -> sign -> refuse round trip on it before
// the fallthrough reaches a seller that works (one Solana seller,
// 2026-09-02: the reference @x402/svm client got the same refusal). Kept per
// route and chain, TTL-bounded, size-bounded; consulted by the SOR resolver so
// the refusing route is skipped at resolve time, and forgotten after the TTL
// so a seller that fixes its rail is tried again without a redeploy.
//
// ONE ROUTE, TWO STRIKES, A REFUSAL THAT CARRIES THE SELLER'S OFFER. The memo
// steers where the router's money goes, so it records only what it describes:
// the seller's payment layer turning our credential away. That answer carries
// the seller's offer again (paidRefusalCarriesChallenge); a 402 or 401 the
// seller's own handler returned after the payment verified carries none and
// is an answer to the request the router's caller wrote. A strike is kept per
// route (origin + path) and chain, and it changes a routing decision only once
// a second one lands inside the TTL, the rule the delivery memo below already
// follows. A settled 200 from the route clears it.
const SELLER_REFUSAL_TTL_MS = Number(process.env.SOR_SELLER_REFUSAL_TTL_MS || 6 * 3600 * 1000);
const SELLER_REFUSAL_MAX = 500;
const SELLER_REFUSAL_MIN_STRIKES = 2;
const sellerRefusals = new Map(); // "chain|origin/path" -> { at, firstAt, status, strikes }
// BOTH MEMOS ARE SHARED BETWEEN REPLICAS (src/shared-limits.js). Each strike
// is also a member of a shared window keyed like the local map, so a strike
// one container records counts on the other. The local map stays the floor:
// readers answer from it synchronously, and refreshSellerMemos() folds the
// shared windows into it before a resolver reads them. A window the shared
// store answered empty clears a local entry that reached it (another replica
// saw a delivery); an entry whose shared write failed is kept.
const REFUSAL_MEMO = "sor-refusal";
const DELIVERY_MEMO = "sor-delivery";
let memoSeq = 0;
const MEMO_REPLICA = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const memoKeysWritten = new Set(); // "name\u0000key", so a test reset clears what it wrote
function memoShare(name, key, windowMs, status, now, entry, member = null) {
  if (!(windowMs > 0)) return;
  if (memoKeysWritten.size < 5000) memoKeysWritten.add(`${name}\u0000${key}`);
  void sharedWrite("sor-memo", shared.windowAdd(name, key, { windowMs, member: member || `${MEMO_REPLICA}:${++memoSeq}`, weight: Number(status) || 0, now })).then((r) => { if (r?.ok) entry.shared = true; });
}
/** Fold one shared window into a local memo map (strikes from every replica). */
function foldShared(map, key, r) {
  const local = map.get(key);
  if (!r?.ok) return;
  const entries = Array.isArray(r.entries) ? r.entries : [];
  if (!r.count) { if (local?.shared) map.delete(key); return; }
  const at = entries.length ? maxOf(entries.map((e) => e.score)) : (local?.at || Date.now());
  const firstAt = entries.length ? minOf(entries.map((e) => e.score)) : (local?.firstAt || at);
  const latest = entries.find((e) => e.score === at);
  if (local && local.at >= at && (local.strikes || 0) >= r.count) return;
  map.set(key, { ...(local || {}), at: Math.max(at, local?.at || 0), firstAt: Math.min(firstAt, local?.firstAt || firstAt), status: latest && latest.weight ? latest.weight : (local?.status ?? null), strikes: Math.max(r.count, local?.strikes || 0), shared: true });
}
/**
 * Read the shared strikes for these candidates into the local memos, so the
 * synchronous readers below see what every replica recorded. `items` are
 * { url, chain } (route refusals) and/or { origin, chain } (delivery
 * failures). Never throws; a store that does not answer leaves the local
 * floor as it is.
 */
export async function refreshSellerMemos(items = [], now = Date.now()) {
  const reads = [];
  for (const it of items) {
    if (!it?.chain) continue;
    const route = it.url ? refusalRoute(it.url) : null;
    if (route) reads.push({ map: sellerRefusals, key: `${it.chain}|${route}`, q: { name: REFUSAL_MEMO, key: `${it.chain}|${route}`, windowMs: SELLER_REFUSAL_TTL_MS } });
    const ttl = deliveryFailTtlMs();
    if (it.origin && ttl > 0) { const k = refusalKey(it.origin, it.chain); reads.push({ map: deliveryFailures, key: k, q: { name: DELIVERY_MEMO, key: k, windowMs: ttl } }); }
  }
  if (!reads.length) return;
  try {
    const r = await shared.windowReadMany(reads.map((x) => x.q), { now });
    if (!r?.ok) { noteSharedLimitsDegraded("sor-memo", r); return; }
    reads.forEach((x, i) => foldShared(x.map, x.key, { ok: true, ...(r.results?.[i] || {}) }));
  } catch (e) { noteSharedLimitsDegraded("sor-memo", { error: e?.message }); }
}

// THE DELIVERY MEMO'S KEY: one function for the writer and every reader. The
// memo is about a SELLER, and a seller is the index's seller key: an origin,
// or an origin plus a path prefix for a seller that shares its host. Scheme
// and host are lowercased, the prefix keeps its case (it is part of the key
// as the index stores it), a trailing slash is dropped.
export function deliveryMemoKey(seller, chain) {
  const raw = String(seller || "").replace(/(?<!\/)\/+$/, "");
  const scheme = raw.indexOf("://");
  const slash = scheme >= 0 ? raw.indexOf("/", scheme + 3) : -1;
  return `${chain}|${slash < 0 ? raw.toLowerCase() : raw.slice(0, slash).toLowerCase() + raw.slice(slash)}`;
}
const refusalKey = deliveryMemoKey;
/** The seller a purchase's delivery memo is written under: the index's seller
 *  key the caller bought from when it hands one in (route-execute does, for
 *  every candidate), else the origin of the URL paid. The resolver reads the
 *  memo under that same seller key, so a seller on a shared host is benched
 *  as itself and never as the host's root. */
export function deliveryMemoSeller(url, sellerKey = null) {
  if (typeof sellerKey === "string" && /^https?:\/\/[^/]/i.test(sellerKey.trim())) return sellerKey.trim();
  try { return new URL(String(url)).origin; } catch { return null; }
}
/** "https://host/path" for a route URL (query dropped, trailing slash dropped), or null. */
function refusalRoute(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `${u.origin.toLowerCase()}${u.pathname.replace(/(?<!\/)\/+$/, "")}`;
  } catch { return null; }
}
function originOf(originOrUrl) {
  try { return new URL(String(originOrUrl)).origin.toLowerCase(); } catch { return String(originOrUrl || "").toLowerCase().replace(/(?<!\/)\/+$/, ""); }
}
const refusalLive = (hit, now) => !!hit && now - hit.at <= SELLER_REFUSAL_TTL_MS;
const refusalActionable = (hit, now) => refusalLive(hit, now) && (hit.strikes || 0) >= SELLER_REFUSAL_MIN_STRIKES;

/**
 * Is this a refusal of the payment itself? The seller's payment layer answers
 * a credential it will not take with its offer: the PAYMENT-REQUIRED header on
 * x402 v2 (X-PAYMENT-REQUIRED on some edges), the { x402Version, accepts }
 * body on v1, a WWW-Authenticate: Payment challenge on MPP.
 */
export function paidRefusalCarriesChallenge(headers, bodyText = "") {
  const get = (n) => { try { return headers?.get?.(n) ?? null; } catch { return null; } };
  if (String(get("payment-required") || "").trim() || String(get("x-payment-required") || "").trim()) return true;
  if (/(^|,)\s*Payment\s/i.test(String(get("www-authenticate") || ""))) return true;
  try {
    const j = JSON.parse(String(bodyText || ""));
    return !!(j && typeof j === "object" && typeof j.x402Version === "number" && Array.isArray(j.accepts) && j.accepts.length > 0);
  } catch { return false; }
}

/**
 * Does a refusal of a payment we sent name the authorization's time window
 * (validBefore or validAfter, an expired authorization)? Read from the
 * refusal's own error fields only (the `error` of the PAYMENT-REQUIRED header
 * the seller sent back, and `error` / `message` / `reason` of a JSON body, or
 * the body itself when it is not JSON), never from the offer it echoes, whose
 * field names would match. Literal alternations only, on capped text.
 */
const VALIDITY_TEXT = /(valid_?before|valid_?after|authorization[_ ]expired|expired authorization|authorization has expired)/i;
export function refusalNamesValidity(headers, bodyText = "") {
  const get = (n) => { try { return headers?.get?.(n) ?? null; } catch { return null; } };
  const said = [];
  const errOf = (j) => {
    if (!j || typeof j !== "object") return;
    for (const k of ["error", "message", "reason", "errorReason", "invalidReason"]) {
      const v = j[k];
      if (typeof v === "string") said.push(v);
      else if (v && typeof v === "object") for (const kk of ["message", "code", "reason"]) if (typeof v[kk] === "string") said.push(v[kk]);
    }
  };
  const raw = String(get("payment-required") || get("x-payment-required") || "").trim();
  if (raw) { try { errOf(JSON.parse(decodeUtf8(Buffer.from(raw.slice(0, 16384), "base64")))); } catch { /* not readable */ } }
  const text = String(bodyText || "").slice(0, 4096);
  try { errOf(JSON.parse(text)); } catch { said.push(text); }
  return said.some((t) => VALIDITY_TEXT.test(String(t).slice(0, 1000)));
}

/** Record one refusal of the route `url` on `chain` (a strike; see above). */
export function noteSellerRefusal(url, chain, status, { kind = "paid-retry" } = {}) {
  const route = refusalRoute(url);
  if (!route || !chain) return;
  const key = `${chain}|${route}`;
  const now = Date.now();
  const prev = sellerRefusals.get(key);
  const live = refusalLive(prev, now) ? prev : null;
  // Re-inserted at the tail, so eviction takes the least recently refused.
  sellerRefusals.delete(key);
  if (sellerRefusals.size >= SELLER_REFUSAL_MAX) sellerRefusals.delete(sellerRefusals.keys().next().value);
  // `kind`: "offer" is the seller's 402 offer itself refused before anything
  // was signed (a wrong domain, a split price, another resource); "paid-retry"
  // is the seller's payment layer turning away a payment we sent. The record
  // says which, so it never claims a payment was refused when none was sent.
  const entry = { at: now, firstAt: live ? live.firstAt : now, status, kind: kind === "offer" ? "offer" : "paid-retry", strikes: (live?.strikes || 0) + 1 };
  sellerRefusals.set(key, entry);
  memoShare(REFUSAL_MEMO, key, SELLER_REFUSAL_TTL_MS, status, now, entry);
}
// WHOSE REFUSAL IS IT? A refusal of a payment we sent is the seller's only if
// sellers on that chain take our payments otherwise. When many DIFFERENT
// sellers on one chain refuse our paid retries inside a short window with no
// settle on that chain between them, the shared factor is our side (how we
// sign on that chain), and noting each route would bench every seller there
// for the TTL. So past that point no route strike is written for the chain
// until a payment on it settles again; the refusals still release their holds.
// Only sellers the resolver admitted as proven count toward the pattern: an
// unproven seller has never shown that it takes payments, so its refusal is
// its own and a handful of new origins cannot pause every route note on a
// chain. The hold logs once when it starts and is listed on
// /__operator/tool-failures.json (chainRefusalHolds).
const CHAIN_REFUSAL_WINDOW_MS = Number(process.env.SOR_CHAIN_REFUSAL_WINDOW_MS) > 0 ? Number(process.env.SOR_CHAIN_REFUSAL_WINDOW_MS) : 30 * 60_000;
const CHAIN_REFUSAL_OURS_MIN = Number.isInteger(Number(process.env.SOR_CHAIN_REFUSAL_OURS_MIN)) && Number(process.env.SOR_CHAIN_REFUSAL_OURS_MIN) >= 2 ? Number(process.env.SOR_CHAIN_REFUSAL_OURS_MIN) : 5;
const chainRefusals = new Map(); // chain -> Map(origin -> last refusal at)
const chainSettledAt = new Map(); // chain -> last settled delivery at
const chainHeldSince = new Map(); // chain -> when the current hold started
/** Record a refusal of a payment we sent; false when the pattern says it is ours. */
export function postSendRefusalIsSellers(url, chain, { proven = true, now = Date.now() } = {}) {
  const origin = originOf(url);
  if (!origin || !chain || !proven) return true;
  let m = chainRefusals.get(chain);
  if (!m) { m = new Map(); chainRefusals.set(chain, m); }
  const since = Math.max(now - CHAIN_REFUSAL_WINDOW_MS, chainSettledAt.get(chain) || 0);
  for (const [o, at] of m) if (at < since) m.delete(o);
  m.delete(origin); m.set(origin, now);
  while (m.size > 200) m.delete(m.keys().next().value);
  if (m.size < CHAIN_REFUSAL_OURS_MIN) { chainHeldSince.delete(chain); return true; }
  if (!chainHeldSince.has(chain)) {
    chainHeldSince.set(chain, now);
    console.warn(`[x402-buyer] ${m.size} sellers on ${chain} refused our paid retries with no settle on ${chain} between them: not noting their routes as refusing until a payment on ${chain} settles`);
  }
  return false;
}
/** A settled payment on a chain: refusals before it are each seller's own again. */
export function noteChainSettled(chain, now = Date.now()) {
  if (!chain) return;
  chainSettledAt.set(chain, now);
  chainRefusals.delete(chain);
  chainHeldSince.delete(chain);
}
/** Operator view: each chain whose route notes are paused, with the count of
 *  distinct proven sellers that refused inside the window. */
export function chainRefusalHolds(now = Date.now()) {
  const out = [];
  for (const [chain, startedAt] of chainHeldSince) {
    const m = chainRefusals.get(chain);
    const since = Math.max(now - CHAIN_REFUSAL_WINDOW_MS, chainSettledAt.get(chain) || 0);
    const sellers = m ? [...m.values()].filter((at) => at >= since).length : 0;
    if (sellers < CHAIN_REFUSAL_OURS_MIN) continue; // aged out; the next refusal clears it
    out.push({ chain, since: new Date(startedAt).toISOString(), sellers, threshold: CHAIN_REFUSAL_OURS_MIN, windowMinutes: Math.round(CHAIN_REFUSAL_WINDOW_MS / 60_000) });
  }
  return out;
}
/** Test seam. */
export function __resetChainRefusalsForTest() { chainRefusals.clear(); chainSettledAt.clear(); chainHeldSince.clear(); }
/** A settled delivery from the route forgets its strikes. */
export function clearSellerRefusal(url, chain) {
  const route = refusalRoute(url);
  if (!route || !chain) return;
  sellerRefusals.delete(`${chain}|${route}`);
  void sharedWrite("sor-memo", shared.windowClear(REFUSAL_MEMO, `${chain}|${route}`));
}
/** Is the route `url` benched on `chain` right now? What the resolver asks. */
export function sellerRouteRefusedRecently(url, chain, now = Date.now()) {
  const route = refusalRoute(url);
  if (!route) return null;
  const key = `${chain}|${route}`;
  const hit = sellerRefusals.get(key);
  if (!hit) return null;
  if (!refusalLive(hit, now)) { sellerRefusals.delete(key); return null; }
  return refusalActionable(hit, now) ? { ...hit, route } : null;
}
/** The newest benched route under an origin on `chain`, for the seller's record. */
export function sellerRefusedRecently(origin, chain, now = Date.now()) {
  const o = originOf(origin);
  if (!o || !chain) return null;
  const prefix = `${chain}|${o}`;
  let best = null;
  for (const [k, hit] of sellerRefusals) {
    if (!k.startsWith(prefix)) continue;
    const rest = k.slice(prefix.length);
    if (rest && !rest.startsWith("/")) continue;
    if (!refusalLive(hit, now)) { sellerRefusals.delete(k); continue; }
    if (refusalActionable(hit, now) && (!best || hit.at > best.at)) best = { ...hit, route: `${o}${rest}` };
  }
  return best;
}
function clearSharedMemoKeys(name) {
  for (const nk of memoKeysWritten) {
    const [n, k] = nk.split("\u0000");
    if (n !== name) continue;
    memoKeysWritten.delete(nk);
    void sharedWrite("sor-memo", shared.windowClear(n, k));
  }
}
export function __resetSellerRefusalsForTest() { sellerRefusals.clear(); clearSharedMemoKeys(REFUSAL_MEMO); }

// Sellers whose PAID call did not DELIVER. The memo above is the opposite
// outcome and the milder one: the seller declined the payment and nobody was
// charged. This one is the credential going out and nothing coming back.
//
// Measured 2026-09-11 on one of our own top-ranked rows: the index ranked it
// #1 for its task and labelled the row callable, a paid probe from the burner
// answered HTTP 500 after 120 seconds with no Payment-Receipt, and a buyer had
// reported exactly that through the wish board eleven days earlier. The
// dispatch verdict is built from crawl readiness and settlement EVIDENCE,
// which is history, so it has no memory of delivery at all - a seller that
// reliably fails after payment keeps its top ranking indefinitely.
//
// SINGLE STRIKE, CLEARED BY A SINGLE SUCCESS. The asymmetry is deliberate:
// skipping a seller that had one transient 500 costs a fallthrough to the next
// of several thousand candidates and lasts at most the TTL, while not skipping
// one that is genuinely down costs every buyer a paid call that returns
// nothing. A delivered 200 forgets the memo immediately, so a seller that
// recovers is back the moment anything reaches it (a direct call, or the TTL
// lapsing) - we never need a redeploy to un-blacklist anyone.
//
// TTL is a day rather than the refusal memo's six hours because the two
// failures have different lifetimes: a refusal is a verifier disagreement that
// a seller fixes with one deploy, while a backend that 500s after payment is
// measured in days - this one had been doing it for eleven.
// TTL read at CALL TIME, and a malformed value falls back to the DEFAULT.
// Two lessons, both already paid for elsewhere in this tree. A module-level
// const meant the kill switch needed a container restart to take effect, which
// is the wrong property for the one lever that disarms this thing in a hurry.
// And `Number("1d")` is NaN, which makes `now - at > NaN` false forever - so a
// typo selected PERMANENT BLACKLIST, the most dangerous mode. The rule here is
// the one the Stellar fee bid and the wallet ceiling already follow: malformed
// reads as the default, never as the dangerous setting. `0` or `off` disables.
const DELIVERY_FAIL_TTL_DEFAULT_MS = 24 * 3600 * 1000;
function deliveryFailTtlMs() {
  const raw = process.env.SOR_SELLER_DELIVERY_FAIL_TTL_MS;
  if (raw === undefined || raw === "") return DELIVERY_FAIL_TTL_DEFAULT_MS;
  if (/^(off|false|disabled)$/i.test(String(raw).trim())) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DELIVERY_FAIL_TTL_DEFAULT_MS;
  return n; // 0 = disabled, deliberately reachable
}

// TWO STRIKES, NOT ONE. A single 5xx is not evidence about a seller: this repo's
// own probe-classify doctrine says 502/503/504 are reported and never fatal,
// because a CDN blip or a container swap produces exactly that and our own
// deploys produce it several times a day. One strike also made the memo a
// one-shot weapon for anyone who could induce a single failure. Two failures
// inside the TTL is a pattern; one is weather.
const DELIVERY_FAIL_MIN_STRIKES = 2;
const DELIVERY_FAIL_MAX = 500;
const deliveryFailures = new Map(); // "chain|origin" -> { at, firstAt, status, ms, strikes }

/**
 * Record one failure to deliver after payment.
 *
 * ONLY the router calls this, and only through payX402's `memoizeDelivery`
 * option, which defaults to FALSE. That default is the security control: this
 * map decides where our money goes, and payX402 is not router-private - it is
 * also reached by `seller-payability`, a $0.10 tool whose CALLER supplies the
 * url, method and body. Without the opt-in, one paid call was a 24-hour
 * routing ban against any origin on the internet, chosen by the buyer.
 */
export function noteSellerDeliveryFailure(origin, chain, { status = null, ms = null, input = null, payer = null, url = null, method = null } = {}) {
  if (!origin || !chain) return;
  // A purchase that did not deliver puts the seller back on the normal crawl
  // cycle (src/seller-load.js), so a changed document is read promptly.
  void sellerLoad.resetRevisit(origin, "router-buy-failed").catch(() => {});
  const key = refusalKey(origin, chain);
  const prev = deliveryFailures.get(key);
  const ttl = deliveryFailTtlMs();
  // A strike older than the TTL is not part of this pattern; start again.
  const live = prev && ttl > 0 && Date.now() - prev.at <= ttl ? prev : null;
  // ONE PAYER'S SAME REQUEST IS ONE STRIKE, UNTIL IT REPEATS. A request the
  // same payer sends again and that fails again is what that payer's input
  // does, so its repeat adds no strike; every DELIVERY_SAME_INPUT_RECOUNT-th
  // repeat counts again, so one payer's same request benches a seller that
  // keeps failing it by its third failure. The same request from ANOTHER
  // payer is its own strike: a parameterless route, or a popular input,
  // failing for two payers is the seller failing. A call that names no payer
  // or no input is counted per call.
  const seen = live?.seen && typeof live.seen === "object" ? live.seen : {};
  const repeatKey = typeof input === "string" && input && typeof payer === "string" && payer ? deliveryRepeatKey(payer, input) : null;
  const repeats = repeatKey ? (seen[repeatKey] || 0) + 1 : 1;
  if (repeatKey && live && repeats > 1 && (repeats - 1) % DELIVERY_SAME_INPUT_RECOUNT !== 0) {
    live.seen = { ...seen, [repeatKey]: repeats };
    live.at = Date.now();
    live.status = Number.isFinite(status) ? status : live.status;
    return;
  }
  // A struck failure is also a delivery observation for the seller's public
  // reputation (src/seller-reputation.js), counted under the same repeat rule.
  noteSellerDeliveryOutcome(origin, { ok: false, url, method: method || "GET" });
  // Re-insert at the TAIL. Map.set on an EXISTING key keeps its original
  // insertion slot, so the plain `set` this started as meant the seller that
  // had failed fifty times was evicted FIRST and 499 one-off failures sat
  // safely behind it - the eviction order was anti-correlated with how broken
  // the seller was. Deleting first makes eviction genuinely least-recently-
  // failed. (The first test could not see it: 520 DISTINCT keys never exercise
  // the update path.)
  deliveryFailures.delete(key);
  if (deliveryFailures.size >= DELIVERY_FAIL_MAX) deliveryFailures.delete(deliveryFailures.keys().next().value);
  let nextSeen = seen;
  if (repeatKey) {
    nextSeen = { ...seen, [repeatKey]: repeats };
    const keys = Object.keys(nextSeen);
    if (keys.length > DELIVERY_SEEN_MAX) for (const k of keys.slice(0, keys.length - DELIVERY_SEEN_MAX)) delete nextSeen[k];
  }
  const entry = {
    at: Date.now(),
    firstAt: live ? live.firstAt : Date.now(),
    status: Number.isFinite(status) ? status : null,
    ms: Number.isFinite(ms) ? Math.round(ms) : null,
    strikes: (live?.strikes || 0) + 1,
    ...(Object.keys(nextSeen).length ? { seen: nextSeen } : {}),
  };
  deliveryFailures.set(key, entry);
  // Shared under the payer's request and its repeat count, so the same
  // strike written on another replica is the same member.
  memoShare(DELIVERY_MEMO, key, ttl, status, entry.at, entry, repeatKey ? `in:${repeatKey}:${repeats}` : null);
}
// Every second repeat of one payer's same request counts again (strikes at
// its 1st, 3rd, 5th failure): one stray failure and one retry never bench a
// seller, and what one payer's request can cost our wallet at a seller that
// takes the payment and fails is bounded at three payments.
const DELIVERY_SAME_INPUT_RECOUNT = 2;
const DELIVERY_SEEN_MAX = 16;
function deliveryRepeatKey(payer, input) {
  return createHash("sha256").update(`${payer}\n${input}`).digest("hex").slice(0, 24);
}

/** The request a delivery strike is about: method, URL (with the query the
 *  caller's params built) and body, hashed. Exported for the test. */
export function deliveryInputKey(method, url, body) {
  let b = "";
  try { b = body === undefined ? "" : (typeof body === "string" ? body : JSON.stringify(body)); } catch { b = "(unserializable)"; }
  return createHash("sha256").update(`${String(method || "GET").toUpperCase()}\n${String(url || "")}\n${b}`).digest("hex").slice(0, 24);
}

/**
 * A 500 whose body names the REQUEST as the problem (a validation message, a
 * missing or invalid field, JSON our caller's body did not parse as) is the
 * seller's handler failing on the input it was given: the same answer a 400
 * gives, with the wrong status. Not a delivery strike. 502, 503 and 504 are
 * the seller's infrastructure and always strike; so does a 500 whose body
 * names anything else. The body is read capped and matched with anchored
 * literal alternations only.
 */
const INPUT_FAULT_TEXT = /\b(validation (?:error|failed)|invalid (?:input|param(?:eter)?s?|argument|request(?: body)?|body|json|field|value|query)|(?:missing|required) (?:field|param(?:eter)?|argument|property|query|input)|is required|must be (?:a|an|one of|provided)|malformed|bad request|unexpected token|unprocessable)\b/i;
export function deliveryFailureIsInputFault(status, bodyText = "") {
  if (Number(status) !== 500) return false;
  return INPUT_FAULT_TEXT.test(String(bodyText || "").slice(0, 2000));
}

/**
 * A charged 4xx the BUYER's own input can produce (2026-09-28). route-execute
 * forwards the caller's params as the seller's request body, and a seller that
 * settles before its handler (stock mppx, an upfront x402 flow) takes the
 * payment and then answers 400 for a malformed body. Striking on those would
 * let anyone bench an honest seller with two bad bodies, at our expense: the
 * attacker's own settlement is cancelled by our 502 and we pay the seller
 * twice. So a charged 400/413/415/422 is the seller answering the request we
 * forwarded, not a delivery failure. A 404, 403, 405 or a charged 402/401 is
 * about the seller's route or payment layer, which no buyer input selects
 * (the path and method come from the index), and still strikes; a 5xx always
 * does.
 */
export const CALLER_INPUT_STATUSES = Object.freeze([400, 413, 415, 422]);
export function isCallerInputStatus(status) {
  return CALLER_INPUT_STATUSES.includes(Number(status));
}

/** A DELIVERED, SETTLED call is proof the seller works; forget the memo. */
export function clearSellerDeliveryFailure(origin, chain) {
  if (!origin || !chain) return;
  deliveryFailures.delete(refusalKey(origin, chain));
  void sharedWrite("sor-memo", shared.windowClear(DELIVERY_MEMO, refusalKey(origin, chain)));
}

/**
 * Is this seller memoized as failing to deliver, right now?
 *
 * Returns null below the strike threshold: the first failure is recorded (so
 * the second can see it) but changes no routing decision.
 */
export function sellerDeliveryFailingRecently(origin, chain, now = Date.now()) {
  const ttl = deliveryFailTtlMs();
  if (ttl <= 0) return null; // disarmed
  const k = refusalKey(origin, chain);
  const hit = deliveryFailures.get(k);
  if (!hit) return null;
  if (now - hit.at > ttl) { deliveryFailures.delete(k); return null; }
  if ((hit.strikes || 0) < DELIVERY_FAIL_MIN_STRIKES) return null;
  return hit;
}

/** Which "chain|origin" keys read as failing right now, as one string: two
 *  equal stamps mean every sellerDeliveryFailingRecently verdict is the same,
 *  so a memoized set of dispatch labels is still the one a fresh pass gives. */
export function sellerDeliveryFailingStamp(now = Date.now()) {
  const ttl = deliveryFailTtlMs();
  if (ttl <= 0) return "";
  const keys = [];
  for (const [k, v] of deliveryFailures) if (now - v.at <= ttl && (v.strikes || 0) >= DELIVERY_FAIL_MIN_STRIKES) keys.push(k);
  return keys.join("\n");
}

/** Counts only, for the operator surface. Never a routing input. */
export function sellerDeliveryMemoEntries(now = Date.now()) {
  const ttl = deliveryFailTtlMs();
  const out = [];
  for (const [k, v] of deliveryFailures) {
    if (ttl > 0 && now - v.at > ttl) continue;
    const i = k.indexOf("|");
    out.push({ chain: k.slice(0, i), origin: k.slice(i + 1), ...v, actionable: (v.strikes || 0) >= DELIVERY_FAIL_MIN_STRIKES });
  }
  return out;
}

export const DELIVERY_FAIL_STRIKES_REQUIRED = DELIVERY_FAIL_MIN_STRIKES;
/** The live TTL, for the operator surface. 0 = disarmed. */
export const deliveryFailTtlMsNow = () => deliveryFailTtlMs();
export function __resetSellerDeliveryFailuresForTest() { deliveryFailures.clear(); clearSharedMemoKeys(DELIVERY_MEMO); }

/** Does a response carry a settle receipt that says the payment SETTLED
 *  (`success: true`)? A receipt with no success flag, or one that fails to
 *  decode, says nothing. */
export function receiptSaysSettled(headers) {
  const raw = headers?.get?.("payment-response") || headers?.get?.("x-payment-response");
  if (!raw) return false;
  try { return JSON.parse(Buffer.from(raw, "base64").toString("utf8"))?.success === true; } catch { return false; }
}

// Resolve-time "does this seller serve the requested model" check. An LLM
// task carries a model id in its params, and the model namespace is
// seller-specific: on Solana, "chat completions" with model gpt-4o-mini
// resolved to a seller that settled the payment and then answered 400
// model_not_found - and keeps the money on a 400 (measured 2026-09-02; our
// chain check saw the debit and correctly did not fall through). Some sellers
// serve that id and some do not, and every OpenAI-shaped
// seller on the list publishes GET .../models for free. So before a candidate
// is probed or paid, read its model list once (cached 10 min per list URL,
// SSRF-guarded, bounded) and SKIP a seller whose list is readable and does
// not carry the model. Fail OPEN on anything else: no list, an empty list, a
// non-chat route, or no model requested is "unknown" and changes nothing,
// because a seller that maps or ignores the model id (one answered
// gpt-4o-mini with MiniMax) is not a defect to refuse on.
const CHAT_ROUTE_RE = /\/(chat\/completions|completions|messages|responses)\/?$/i;
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
const MODEL_LIST_MAX = 500;
const MODEL_LIST_MAX_BYTES = 512 * 1024;
const modelLists = new Map(); // modelsUrl -> { at, ids | null }
/** The seller's model-list URL for a chat-shaped route, else null. */
export function modelsUrlFor(url) {
  try {
    const u = new URL(String(url || ""));
    if (!CHAT_ROUTE_RE.test(u.pathname)) return null;
    u.pathname = u.pathname.replace(CHAT_ROUTE_RE, "/models");
    u.search = ""; u.hash = "";
    return u.toString();
  } catch { return null; }
}
/** Provider-prefix tolerant: "openai/gpt-4o-mini" serves "gpt-4o-mini" and vice versa. */
export function modelListed(ids, model) {
  const m = String(model || "").trim().toLowerCase();
  if (!m) return true;
  return (ids || []).some((raw) => {
    const id = String(raw || "").trim().toLowerCase();
    return id === m || id.endsWith(`/${m}`) || m.endsWith(`/${id}`);
  });
}
async function readModelList(modelsUrl, { fetchImpl }) {
  try {
    if (buyerAddressGuard) await assertPublicUrl(modelsUrl);
    noteHostRequest(modelsUrl, "router-buy");
    const r = await fetchImpl(modelsUrl, {
      // Part of a paying caller's purchase, so it says so like the buy does.
      headers: { Accept: "application/json", "User-Agent": ROUTER_UA, "X-Agent402-Via": "router" },
      dispatcher: sellerDispatcher(false),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return null;
    const text = await readTextCapped(r, MODEL_LIST_MAX_BYTES);
    const j = JSON.parse(text);
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : Array.isArray(j) ? j : null;
    if (!list) return null;
    const ids = list.map((m) => (typeof m === "string" ? m : (m?.id || m?.name || ""))).map((x) => String(x).trim()).filter(Boolean);
    return ids.length ? ids : null;
  } catch { return null; }
}
/**
 * { verdict: "served" | "not-served" | "unknown", reason?, ids?, modelsUrl? }.
 * Only "not-served" is a decision; "unknown" must leave routing unchanged.
 */
export async function sellerServesModel(url, model, { fetchImpl = fetch, now = Date.now() } = {}) {
  if (typeof model !== "string" || !model.trim()) return { verdict: "unknown", reason: "no model requested" };
  const modelsUrl = modelsUrlFor(url);
  if (!modelsUrl) return { verdict: "unknown", reason: "not a chat-shaped route" };
  let entry = modelLists.get(modelsUrl);
  if (!entry || now - entry.at > MODEL_LIST_TTL_MS) {
    if (modelLists.size >= MODEL_LIST_MAX) modelLists.delete(modelLists.keys().next().value);
    entry = { at: now, ids: await readModelList(modelsUrl, { fetchImpl }) };
    modelLists.set(modelsUrl, entry);
  }
  if (!entry.ids) return { verdict: "unknown", reason: "no readable model list", modelsUrl };
  return modelListed(entry.ids, model)
    ? { verdict: "served", ids: entry.ids.length, modelsUrl }
    : { verdict: "not-served", ids: entry.ids.length, modelsUrl };
}
export function __resetModelListsForTest() { modelLists.clear(); }

// Shared across replicas (src/shared-limits.js): the same ceilings also read a shared
// counter per fixed minute, reserved before signing and given back on release.
// Without a shared store the reserve is synchronous as before; with one it
// returns a promise of the token (payX402 awaits it). A store that does not
// answer leaves the decision to this process's own window.
const SPEND_SHARED = sharedLimitsEnabled();
const spendBucket = (now) => String(Math.floor(now / SPEND_WINDOW_MS));
export function reserveSpend(atomic) {
  const now = Date.now();
  if (now - spendWindowStart > SPEND_WINDOW_MS) { spendWindowStart = now; spentThisWindow = 0n; }
  const amt = BigInt(atomic);
  const { alarmAtomic, hardAtomic } = spendWindowCeilings();
  const refuse = () => { if (alarmAtomic !== 0n) noteSpendWindowRefused(now); return Object.assign(bad(SPEND_REFUSED, 429), spendRefusalFields({ code: "router_minute_ceiling" })); };
  if (spentThisWindow + amt > hardAtomic) throw refuse();
  spentThisWindow += amt;
  if (spentThisWindow > alarmAtomic) noteSpendWindowOver(now);
  // The token names the window this hold belongs to, and the fixed minute the
  // shared counter booked it under (the two differ: the local window rolls
  // from its first spend, the shared one is the clock's minute).
  const token = { window: spendWindowStart, bucket: spendBucket(now) };
  if (!SPEND_SHARED) return token;
  return (async () => {
    const r = await shared.counterAdd("x402-buyer-window", token.bucket, Number(amt), SPEND_WINDOW_MS * 2);
    if (!r.ok) { noteSharedLimitsDegraded("x402-buyer", r); return token; }
    const all = BigInt(Math.trunc(r.value));
    if (all > hardAtomic) {
      void sharedWrite("x402-buyer", shared.counterAdd("x402-buyer-window", token.bucket, -Number(amt), SPEND_WINDOW_MS * 2));
      releaseLocal(amt, token);
      throw refuse();
    }
    if (all > alarmAtomic) noteSpendWindowOver(now);
    return token;
  })();
}
function releaseLocal(amt, token) {
  if (token?.window !== spendWindowStart) return; // window rolled: the hold is already gone
  spentThisWindow = spentThisWindow > amt ? spentThisWindow - amt : 0n;
}
export function releaseSpend(atomic, token) {
  const amt = BigInt(atomic);
  releaseLocal(amt, token);
  // The shared hold lives in the minute it was booked under; one from a minute
  // that has since rolled has already expired there, and a release that lands
  // after that only makes the next minute's count lower by what was never spent.
  if (SPEND_SHARED && token?.bucket) void sharedWrite("x402-buyer", shared.counterAdd("x402-buyer-window", token.bucket, -Number(amt), SPEND_WINDOW_MS * 2));
}
export function _spentThisWindow() { return spentThisWindow; } // test hook

// Errors that prove no byte of a request left us: name resolution failed, the
// SSRF guard refused the address, or the TCP connection was never made. Every
// other failure of a request that carried our payment header (a timeout, a
// reset, a socket closed mid-exchange) may have delivered it. An aggregate
// (several addresses tried) counts only when every attempt was of this kind.
const NEVER_SENT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ESSRFBLOCKED"]);
export function neverLeftUs(err) {
  for (let e = err, i = 0; e && i < 6; e = e.cause, i++) {
    if (Array.isArray(e.errors) && e.errors.length) return e.errors.every((x) => neverLeftUs(x));
    if (typeof e.code === "string" && NEVER_SENT_CODES.has(e.code)) return true;
  }
  return false;
}

/** A seller-written price for an error message a buyer reads: at most 30
 *  digits, else the words "a non-numeric value". Never the seller's text. */
export function atomicForMessage(v) {
  const s = typeof v === "bigint" ? v.toString() : (typeof v === "string" || typeof v === "number") ? String(v) : "";
  return /^\d{1,30}$/.test(s) ? s : "a non-numeric value";
}

/**
 * Pay one x402 seller endpoint and return { result, quote, receipt }.
 *
 * @param url        the seller endpoint (http/https). Always address-guarded:
 *                   assertPublicUrl first, a pinned dispatcher on every leg.
 * @param maxAtomic  hard ceiling on the upstream quote in atomic USDC (6dp) —
 *                   the margin guard. A quote above it fails 502, never signs.
 * @param method/body  request shape (POST body is a JSON-serializable object).
 * @param timeoutMs / maxBytes  bounds: timeoutMs is the most one seller
 *                   request may take.
 * @param deadlineMs the whole call's time budget, from this call's start
 *                   (null = none). One deadline is fixed when the call
 *                   starts; every seller request gets the lesser of
 *                   timeoutMs and the time left, a request is not started
 *                   with under minLegMs left, and nothing is signed or sent
 *                   once it has passed.
 * @param refusalMaxWaitMs  the caller's remaining request budget, from this
 *                   call's start: the refusal branch's wait for the
 *                   credential to expire ends by then, whatever the seller
 *                   legs before it took; a wait that hits the bound keeps
 *                   the hold.
 *
 * @param onSigned   called once, when the payment has been signed and before
 *                   it is sent, with { url, payTo, chain, amountAtomic, asset }
 *                   of the accept signed. It records the purchase as our own
 *                   (default: src/router-purchases.js) and may return a
 *                   function that takes the record back; that function is
 *                   called only when the payment provably moved nothing.
 *
 * A 200 on the bare request means the endpoint is free — returned with no
 * spend. Only a 402 triggers a payment; anything else is a 502.
 */
/** The `error` a seller's PAYMENT-REQUIRED header names on a refused paid
 *  retry (base64 JSON, x402 v2), control characters removed and capped at
 *  200 characters, or null. For the server log only: never relayed to a
 *  buyer (a seller's words are its own). Never throws. */
export function paymentRequiredErrorOf(res) {
  try {
    const h = res?.headers?.get?.("payment-required");
    if (typeof h !== "string" || !h || h.length > 64 * 1024) return null;
    const env = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
    const e = env && typeof env === "object" && typeof env.error === "string" ? env.error : null;
    const clean = e ? e.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) : "";
    return clean || null;
  } catch { return null; }
}

export async function payX402(url, { maxAtomic, method = "GET", body, headers = {}, timeoutMs = PAY_X402_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, chain = "base", provenPayTo = null, evidenceWallets = null, sellerProof = null, notDebited = null, allowUnproven = false, refusalMaxWaitMs = refusalMaxWaitMsDefault(), memoizeDelivery = false, payer = null, slug = null, signBy = null, sellerKey = null, deadlineMs = null, minLegMs = PAY_X402_MIN_LEG_MS, now = Date.now, onSigned = recordSignedPurchase, admit = null } = {}) {
  assertSigningAllowed("an external x402 payment");
  // A seller the router lists and never buys from is never paid, whoever
  // calls this and whatever its label said (src/router-listed-only.js).
  assertRouterBuysFrom(url);
  // ONE DEADLINE FOR THE CALL, fixed here. A caller whose own buyer's payment
  // lives a short time (a Solana blockhash, an Algorand round window) hands
  // in what is left of it; the legs below share it instead of each taking a
  // whole timeout, so the seller is never paid after that payment has lapsed.
  const callEndAt = deadlineMs != null && Number.isFinite(Number(deadlineMs)) ? now() + Math.max(0, Number(deadlineMs)) : null;
  const callLeftMs = () => (callEndAt == null ? Infinity : callEndAt - now());
  const legTimeoutMs = () => Math.max(1, Math.min(timeoutMs, callLeftMs()));
  const legFloorMs = Math.max(0, Number(minLegMs) || 0);
  // The refusal wait ends at a fixed time from this call's start, so a seller
  // that never answers the paid request cannot add its timeout on top of it.
  const refusalEndAt = Date.now() + Math.max(0, Number(refusalMaxWaitMs) || 0);
  // Set when OUR refusal window cut the seller's own maxTimeoutSeconds short
  // on the authorization we sign (capEvmValidity): a refusal naming the
  // authorization's validity is then about our window, not the seller.
  let validityShortened = false;
  if (maxAtomic == null) throw bad("payX402 requires maxAtomic (the margin-guard ceiling)", 500);
  const chainCfg = BUYER_CHAINS[chain];
  if (!chainCfg) throw bad(`payX402: unknown chain "${chain}" (known: ${Object.keys(BUYER_CHAINS).join(", ")})`, 500);
  // THE EVM FAMILY. Every EVM chain the spending wallet pays on gets the same
  // pre-sign and post-send discipline Base has (the domain check, the split
  // price refusal, the evidence wallets, the capped validity, the signed
  // amount assert and the chain-truth refusal read). A chain outside the
  // operator's SOR_EVM_CHAINS list is not paid at all, whoever calls this.
  const isEvm = isEvmBuyerChain(chain);
  if (isEvm && !evmBuyerChainEnabled(chain)) throw bad(`Paying sellers on ${chain} is not enabled on this host. Nothing was signed.`, 409);
  const chainTitle = chain === "base" ? "Base" : chain;
  if (buyerAddressGuard) {
    // SSRF: paying an arbitrary URL with a real wallet is the same egress-abuse
    // risk as any fetch — resolve + pin to a public address before spending.
    try { await assertPublicUrl(url); }
    catch { throw bad("Seller URL resolves to a private/blocked address", 400); }
  }
  // A GET/HEAD with a body is refused by undici with a message that reads as
  // "seller unreachable" — fail it loudly as OUR bug instead. Callers convert
  // params to query strings for GET sellers (route-execute does).
  if (body !== undefined && (method === "GET" || method === "HEAD")) {
    throw bad(`payX402: ${method} request cannot carry a body - pass params in the URL`, 400);
  }
  const buyer = chain === "algorand" ? await getUpstreamBuyerAvm()
    : chain === "solana" ? await (await import("./solana-buyer.js")).getUpstreamBuyerSvm()
    : await getUpstreamBuyer();
  const { client, http } = buyer;
  const reqInit = {
    method,
    // SAY WHO WE ARE ON A PAID CALL (2026-09-21). The crawler has identified
    // itself since it existed, through safeFetch's User-Agent and the page that
    // string points at. This path is not safeFetch - it is a bare fetch with the
    // SSRF dispatcher - and it set no User-Agent at all, so undici sent `node`
    // and a real purchase from our router was indistinguishable at the seller
    // from any other script on the internet. Raised by a seller separating our
    // probes from our purchases in their own logs, which they could not do.
    //
    // AFTER the caller's `headers` on purpose: who we are is not a parameter a
    // tool can override or strip, and some of the values that reach a router
    // call are shaped by the buyer's own input.
    //
    // A distinct UA rather than reusing CRAWLER_UA, because separating a probe
    // from a purchase is the whole ask and not every seller logs headers. Same
    // shape and same `Agent402` token, so anything already tolerating the
    // crawler tolerates this, and it points at the same page.
    headers: {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
      "User-Agent": ROUTER_UA,
      "X-Agent402-Via": "router",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    // F1: pin every connection to the validated IP and re-validate each redirect
    // hop (ssrfDispatcher) — a one-shot assertPublicUrl is TOCTOU-rebindable and
    // wouldn't re-check a redirect target. redirect:"manual" + reject any 3xx so
    // a public seller can't 302 us onto an internal host (which would relay
    // internal data or forward our signed X-PAYMENT header).
    dispatcher: sellerDispatcher(false),
    redirect: "manual",
  };
  // Too little of the call's budget left to ask for the price and still pay:
  // refused before the seller is contacted at all.
  if (callLeftMs() < legFloorMs) throw bad("Too little of this call's time budget is left to pay a seller. Nothing was signed.", 504);
  const reject3xx = (r) => { if (r.status >= 300 && r.status < 400) throw sellerSaid(bad("Seller returned a redirect - refusing to follow off the validated host", 502)); };
  let bare;
  const bareCapMs = legTimeoutMs();
  noteHostRequest(url, "router-buy"); // the request log /crawler describes (src/seller-load.js)
  try { bare = await fetch(url, { ...reqInit, signal: AbortSignal.timeout(bareCapMs) }); }
  catch (e) { throw bareLegFailure(e, { capMs: bareCapMs, clamped: bareCapMs < timeoutMs }); }
  reject3xx(bare);
  if (bare.status === 200) return { result: await readCapped(bare, maxBytes), quote: null, receipt: null };
  if (bare.status === 404) throw sellerSaid(bad("Seller returned 404 for that request", 404));
  if (bare.status !== 402) throw sellerSaid(bad(`Seller upstream error (HTTP ${bare.status})`, 502));

  let paymentRequired;
  try {
    // A bounded prefix of the seller's 402 body. v2 carries the challenge in
    // the header, so a body past the cap only loses the v1 body form.
    let bareBody;
    try { bareBody = JSON.parse(await readTextCapped(bare, MAX_402_BODY_BYTES)); } catch { bareBody = undefined; }
    paymentRequired = http.getPaymentRequiredResponse((n) => bare.headers.get(n), bareBody);
  } catch { throw sellerSaid(bad("Seller sent an unparseable 402 challenge", 502)); }

  // F2: pin to the EXACT accept the client will actually sign — the requested
  // chain + scheme "exact" + that chain's mainnet USDC asset — and cap-check
  // THAT entry, not a decoy accepts[0]. A seller can't slip a cheap non-exact/
  // other-asset decoy first and an expensive exact/USDC entry behind it: we
  // hand the client a single validated accept, so what we cap-check is what
  // we sign.
  const payable = pickPayableAccept(paymentRequired.accepts, chain);
  if (!payable) throw sellerSaid(bad(`Seller offers no ${chain}/exact/${chainCfg.symbol || "USDC"} accept - cannot pay from the ${chain} spending wallet`, 502));
  // THE CHALLENGE MUST BE FOR THE URL WE ASKED FOR. A 402 names the resource
  // it sells (x402 v2 at the top level, v1 on each accept); a challenge for
  // another origin or path is not an offer for this request, whatever it
  // costs, so it is refused before anything is signed. Unnamed is unknown and
  // does not block. Seller text never reaches the message.
  const resourceVerdict = challengeResourceVerdict(url, paymentRequired, payable);
  if (!resourceVerdict.ok) {
    // A query that differs is the caller's params against the seller's echo
    // of them, not the seller offering another resource: no strike.
    if (memoizeDelivery && resourceVerdict.field !== "query") noteSellerRefusal(url, chain, 402, { kind: "offer" });
    const e = bad(`Seller's 402 challenge names a different ${resourceVerdict.field} than the URL requested; refusing to sign a payment for another resource. Nothing was signed.`, 502);
    e.refused = true;
    throw e;
  }
  // THE ACCEPT'S EIP-712 DOMAIN NAME MUST BE THE TOKEN'S OWN (2026-09-10).
  // The scheme signs the authorization under `extra.name` from the accept it
  // is handed, so a Base accept advertising "USDC" (the token signs under
  // "USD Coin") yields a signature that recovers to nobody: the facilitator
  // refuses it, the seller answers 402, and the chain-truth wait below would
  // then spend the whole refusal window proving nothing moved. Refuse HERE,
  // before anything is signed, and memoize the seller like any other refusal
  // so the resolver skips it for the TTL. Positive mismatch only: another
  // asset or a nameless accept is unknown and the scheme's registry default
  // applies (src/evm-usdc-domain.js).
  if (isEvm) {
    const domain = usdcDomainVerdict(payable);
    // Both refusing verdicts stop us here - we cannot sign either - but only
    // wrong_domain is the seller's defect. A Gateway-rail accept settles fine
    // for a batch facilitator, so the refusal must say "we cannot pay this",
    // not "you are broken", or the router's own logs libel a working seller.
    if (unsignableByStockBuyer(domain)) {
      // The memo steers the router, so only the router writes it (see the
      // refusal memo below): a check whose URL the caller chose reports the
      // accept and changes no routing decision. Only wrong_domain is the
      // seller's defect; a Gateway-rail or transfer-then-prove accept is a
      // method this signer cannot make, which is ours, and strikes nothing
      // (the index labels those rows gateway_rail_unsupported and
      // payment_method_unsupported already).
      if (memoizeDelivery && domain.verdict === "wrong_domain") noteSellerRefusal(url, chain, 402, { kind: "offer" });
      const e = bad(domain.verdict === "payment_method_unsupported"
        ? `Seller's ${chainTitle} accept asks for paymentMethod ${JSON.stringify(domain.paymentMethod)} (a transfer proved afterwards), which this stock x402 signer does not make. Nothing was signed.`
        : domain.verdict === "gateway_batched"
        ? `Seller's ${chainTitle} accept stands on Circle's Gateway rail (extra.name ${JSON.stringify(domain.advertisedName)}${domain.verifyingContract ? `, verifyingContract ${domain.verifyingContract}` : ""}): it is signed under the GatewayWallet domain and settled by a batch facilitator, which this stock x402 signer does not speak. Nothing was signed, and nothing on the seller's side is wrong.`
        : `Seller's ${chainTitle} ${chainCfg.symbol || "USDC"} accept advertises EIP-712 name ${JSON.stringify(domain.advertisedName)} but the token signs under ${JSON.stringify(domain.expectedName)} - no stock x402 signature can verify against it. Nothing was signed.`, 502);
      e.refused = true;
      throw e;
    }
    // Off Base the domain is also checked against the token's own from our
    // table (src/evm-buyer-chains.js): the stock signer signs under whatever
    // name and version the accept carries, and a chain whose token the
    // verified table above does not hold (Robinhood's USDG) would otherwise
    // read "unknown" and be signed under the seller's word.
    if (chain !== "base") {
      const own = evmAcceptDomainCheck(payable, chain);
      if (!own.ok) {
        if (memoizeDelivery) noteSellerRefusal(url, chain, 402, { kind: "offer" });
        const e = bad(`Seller's ${chain} ${chainCfg.symbol || "USDC"} accept advertises EIP-712 ${own.field} ${JSON.stringify(own.advertised)} but the token signs under ${JSON.stringify(own.expected)}. Nothing was signed.`, 502);
        e.refused = true;
        throw e;
      }
    }
  }
  // THE PAYMENT-IDENTIFIER EXTENSION (src/payment-identifier-buyer.js). A
  // seller that declares it gets one fresh id for this purchase, attached to
  // the payload as the spec says; a seller that REQUIRES it in a shape this
  // buyer cannot fill is refused here, before any hold or signature, since
  // its answer to any payload of ours would be a 400. That refusal is about
  // what this buyer can make, not about the seller: no memo, no strike, and
  // the router moves on to its next candidate (nothing was signed).
  const paymentIdPlan = paymentIdentifierPlan(paymentRequired);
  if (paymentIdPlan.kind === "unsupported") {
    const e = bad(`Seller's 402 requires the x402 payment-identifier extension, and ${paymentIdPlan.reason}, so this buyer cannot attach one it would accept. Nothing was signed.`, 502);
    e.unsupportedExtension = "payment-identifier";
    throw e;
  }
  // One id per purchase, never reused: every send of this payment (the
  // header-name resend, the transport fallback, the recovery resend) carries
  // the same signed payload and so the same id, and the purchase's records
  // keep it.
  const paymentId = paymentIdPlan.kind === "attach" ? newPaymentId() : null;
  // x402 v1 signs `maxAmountRequired` and v2 signs `amount`. An accept that
  // carries both with different values could pass the cap on one figure and be
  // signed for the other, so it is refused before anything is held or signed.
  const sameAtomic = (a, b) => { try { return BigInt(String(a)) === BigInt(String(b)); } catch { return false; } };
  // Memoized like the domain refusal above, so the router benches the route
  // instead of meeting the same split price on every call.
  if (payable.amount != null && payable.maxAmountRequired != null && !sameAtomic(payable.amount, payable.maxAmountRequired)) {
    if (memoizeDelivery) noteSellerRefusal(url, chain, 402, { kind: "offer" });
    const e = bad(`Seller accept quotes amount ${atomicForMessage(payable.amount)} but maxAmountRequired ${atomicForMessage(payable.maxAmountRequired)}; refusing to sign an ambiguous price. Nothing was signed.`, 502);
    e.refused = true;
    throw e;
  }
  const quotedAtomic = payable.amount ?? payable.maxAmountRequired;
  if (!quoteWithinCap(quotedAtomic, maxAtomic)) {
    const shown = atomicForMessage(quotedAtomic);
    throw bad(shown === "a non-numeric value"
      ? `Seller quote is a non-numeric value, not within the ${maxAtomic} atomic cap - refusing to pay`
      : `Seller quote ${shown} atomic exceeds the ${maxAtomic} cap - refusing to pay`, 402);
  }
  // THE ADDRESS THAT EARNED PROVEN-NESS MUST BE THE ADDRESS WE PAY.
  //
  // The router's reliability gate joins an origin's ADVERTISED payTo to
  // settlements we watched arrive on-chain, so the evidence is about an
  // address, never about the origin. Nothing in the wire stops a seller
  // advertising an address it does not own: name a heavily-settled wallet,
  // inherit its history, clear the gate, then ask for payment somewhere else.
  //
  // resolveExternalSeller already refuses a PROBE whose 402 names a different
  // address, but this is a second, independent request and the seller writes
  // both answers - so that check alone is defeated by anyone who reads it. This
  // one runs against `payable`, the single accept we are about to sign, for the
  // same reason F2 cap-checks that entry rather than accepts[0]: what we verify
  // has to be what we sign.
  //
  // Refuses ONLY on a positive mismatch. No address on record (a seller proven
  // by a source that cannot name one) and an unreadable payTo are both UNKNOWN,
  // and unknown must not block an honest seller - see provenPayToMatches.
  if (provenPayTo) {
    // The address FAMILY follows the chain we are paying on. Both families
    // normalize to a bounded charset (hex, or uppercase base32), which is the
    // invariant the message below rests on - a future rail whose addresses do
    // not must widen that check, not just this one.
    const verdict = provenPayToMatches({ provenPayTo, livePayTo: payable.payTo, family: chain === "algorand" ? "algorand" : "evm" });
    if (verdict.verdict === "mismatch") {
      // Report the NORMALIZED addresses off the verdict, never the raw
      // `payable.payTo`. That string is written by the seller and this message
      // is relayed to the buyer (route-execute) and read by operators, so it
      // must not be an unbounded attacker-controlled span. Today the raw value
      // happens to be safe - a "mismatch" verdict is only reachable once the
      // address matched /^0x[0-9a-f]{40}$/ - but that is an invariant owned by
      // another module, and widening it there (a non-EVM rail is the obvious
      // reason to) would silently turn this line into an injection surface.
      // The verdict already vouches for what it returns, so use that.
      throw bad(
        `Refusing to pay ${verdict.livePayTo}: ${verdict.reason} (proven ${verdict.provenPayTo}). ` +
        `Nothing was signed.`,
        502,
      );
    }
  }
  // THE WALLETS AN INHERITED HISTORY BELONGS TO MUST BE THE WALLET WE PAY
  // (2026-09-28). The resolver clears a seller on settlement history measured
  // at a wallet and, when that history was inherited, checks that the PROBE's
  // 402 pays one of the wallets it came from. The probe is one request and this
  // is another, and the seller answers both, so a seller could show the bound
  // wallet to the probe and any other address here. `evidenceWallets` carries
  // that binding to the accept we are about to sign.
  //
  // Unlike provenPayTo above, an unreadable payTo REFUSES here: the history
  // belongs to a specific wallet, and an address we cannot read is not shown
  // to be it (the same rule baseLiveGate applies to the probe). Base only - the
  // binding is a Base construct. Reports the normalized address or the words
  // "an unreadable address", never the seller's raw string.
  if (isEvm && Array.isArray(evidenceWallets) && evidenceWallets.length) {
    const bound = new Set(evidenceWallets.map((w) => String(w || "").toLowerCase()));
    const raw = typeof payable.payTo === "string" ? payable.payTo : "";
    const live = /^0x[0-9a-f]{40}$/i.test(raw) ? raw.toLowerCase() : null;
    if (!live || !bound.has(live)) {
      throw bad(
        `Refusing to pay ${live || "an unreadable address"}: the settlement history that made this seller eligible belongs to a different wallet. Nothing was signed.`,
        502,
      );
    }
  }
  // SANCTIONS: never sign a payment to a listed address, and never sign one
  // to an address that was not screened.
  //
  // Checked HERE, against `payable.payTo` - the single accept we are about to
  // sign - for the same reason the payTo-binding above is: what we verify has
  // to be what we sign, and the 402 is the only authoritative statement of
  // where the money actually goes. One rule for every chain this payer signs
  // on (Base, Solana, Algorand), with the kit's case rules: an EVM address is
  // compared lowercased, every other address exactly as written.
  //
  // assertPayoutScreened (src/tools/sanctions-kit.js) throws before anything
  // is signed:
  //   - 403 when the address is on the list;
  //   - 503 when no list is held at all (none downloaded and no stored copy
  //     read), so the address cannot be screened; the router stops on this
  //     refusal rather than trying another seller into the same answer;
  //   - 502 when the address is unreadable.
  // A list older than its refresh period still screens. The payout map is
  // stored with each download and read back before the server listens, so a
  // restart screens at once instead of waiting for the next download.
  // Never one of our own wallets, whatever the index recorded for the seller.
  await assertNotOwnPayout(payable.payTo);
  await assertPayoutScreened(payable.payTo, { label: String(payable.payTo).slice(0, 64) });

  // SOLANA PROVEN-SELLER GATE (pay time, fail closed - the Tempo lesson):
  // the address that gets paid is only authoritative on THIS 402's accept, so
  // the chain evidence is checked against `payable.payTo` right before
  // signing. sellerProof is injectable for offline tests; the default reads
  // mainnet. Non-Solana chains have their own gates (Base: settled/payers in
  // the resolver; Algorand: registry verifications; Tempo: payTempo's own).
  if (chain === "solana") {
    const { assertProvenSolanaSeller, svmUnprovenAllowanceAtomic } = await import("./solana-buyer.js");
    // `allowUnproven` is set by route-execute only for a candidate the
    // resolver admitted under the unproven allowance (after every proven
    // candidate was exhausted); the gate then accepts a thin history when the
    // quote is within that allowance, and still refuses an unreadable chain.
    await (sellerProof || assertProvenSolanaSeller)(payable.payTo, allowUnproven
      ? { allowUnprovenUpToAtomic: svmUnprovenAllowanceAtomic(), quotedAtomic }
      : {});
  }
  // UNPROVEN TIER (src/base-unproven.js): the resolver admitted this seller
  // below the settlement floor. The ceiling that admitted it is the paying
  // chain's own (Base's, or a listed chain's; 0 on every other chain) and is
  // checked against the quote actually being SIGNED, so a seller quoting the
  // probe inside the ceiling and the payment above it is refused here.
  let unprovenHold = null;
  const unprovenLane = allowUnproven && isEvm;
  if (unprovenLane) {
    const ceiling = unprovenAllowanceAtomicFor(chain);
    // A chain the operator has not listed is never paid under the lane.
    if (chain !== "base" && !(ceiling > 0n)) {
      const e = new Error(`The unproven lane is not on for ${chain}; a seller below the settlement floor there is not paid`);
      e.statusCode = 409;
      throw e;
    }
    let quote = null;
    try { quote = quotedAtomic != null ? BigInt(String(quotedAtomic)) : null; } catch { quote = null; }
    if (!(ceiling > 0n) || quote == null || !(quote > 0n) || quote > ceiling) {
      const e = new Error(`Seller ${String(payable.payTo).slice(0, 10)}… is below the ${capChainName(chain)} settlement floor and quotes ${quote ?? "an unreadable amount"} atomic, above the unproven ceiling ${ceiling} - not paid`);
      e.statusCode = 409;
      throw e;
    }
    console.log(`[x402-buyer] paying UNPROVEN ${chain} seller ${String(payable.payTo).slice(0, 10)}… - quote ${quote} atomic is within the unproven ceiling ${ceiling}`);
  }
  // The caller's last word on this exact payment (the amount quoted, the wallet
  // it goes to), before anything is signed: a throw refuses it, nothing spent.
  if (typeof admit === "function") await admit({ usd: Number(quotedAtomic) / 1e6, payTo: payable.payTo });
  const spendToken = await reserveSpend(quotedAtomic); // before signing (throws 429 only at the hard stop; past the alarm it serves)
  let committed = false;
  // What a caller judging the seller reads off a failure: `chargeShown`, a
  // settle receipt or an exact debit seen, and `laterCharge`, the same question
  // asked again once the credential can no longer settle (src/seller-loss-guard.js).
  let chargeShown = false, laterCharge = null;
  const stampCharge = (e) => { e.chargeShown = chargeShown; Object.defineProperty(e, "laterCharge", { value: laterCharge, enumerable: false, configurable: true }); return e; };
  // Set once a line for this payment is in the outbound ledger; a post-commit
  // failure no other path recorded is recorded in the catch below.
  let outboundRecorded = false;
  // Takes back this call's own-purchase record (set when the payment is signed).
  let retractOwnPurchase = null;
  try {
    // UNPROVEN DAILY CAPS (src/base-unproven.js), one day across every chain
    // the lane pays on: the seller's and the
    // whole lane's, checked and the signed amount reserved in one step, keyed
    // on this accept's payTo and the seller's origin, before anything is
    // signed. A path-scoped seller is keyed on the index's seller key
    // (origin plus its prefix), handed in as `sellerKey`, not on the host it
    // shares with other sellers (the delivery memo below takes the same key). A refusal here is pre-commit (the finally gives the budget hold
    // back); the reservation is given back by the same finally only when
    // nothing could have moved.
    if (unprovenLane) {
      const capped = await reserveUnprovenSellerSpend({ payTo: payable.payTo, origin: url, sellerKey, atomic: quotedAtomic });
      if (!capped.ok) {
        const e = new Error(unprovenCapMessage(payable.payTo, capped, chain));
        e.statusCode = 409;
        throw e;
      }
      unprovenHold = capped.handle;
    }
    // Normalize v1-style accepts before signing: sellers that quote ONLY via
    // maxAmountRequired (no `amount`) crash the scheme's BigInt(amount) with
    // "Cannot convert undefined to a BigInt" — hit live 2026-07-23 buying
    // Stelar's /telemetry. quotedAtomic already read either field; sign the
    // same value we cap-checked.
    // Both price fields carry the value that passed the cap, so the v1 signer
    // (which reads maxAmountRequired) and the v2 signer (amount) sign it.
    const signable = { ...payable, amount: String(quotedAtomic), ...(payable.maxAmountRequired != null ? { maxAmountRequired: String(quotedAtomic) } : {}) };
    // SOLANA: build the payload WITHOUT @x402/svm's scheme, whose kit RPC
    // transport throws undici "invalid content-length header" after any
    // custom-dispatcher (ssrf) seller fetch - see createSvmPaymentPayload.
    // Every other chain uses the registered scheme unchanged.
    // EVM: the scheme signs validBefore = now + accept.maxTimeoutSeconds, so
    // the accept it SIGNS carries the refusal window as its ceiling
    // (capEvmValidity), and the accept it ECHOES is restored to the seller's
    // own entry below - the facilitator deep-equals the echo against the
    // seller's requirements, and maxTimeoutSeconds is one of the compared
    // fields, while the signature itself covers only the authorization.
    // signBy: the caller's buyer can no longer settle a payment signed after
    // this moment (route-execute / seller-payability hand in the EVM buyer's
    // validBefore less the settle rule and the seller allowance). Refused
    // before anything is signed, so nothing is committed and the hold goes back.
    if (Number.isFinite(signBy) && Date.now() > signBy) throw bad("Too little of the buyer's payment authorization is left to pay this seller and still settle. Nothing was signed.", 504);
    // The call's own deadline, read at the moment of signing: the unpaid
    // request, the screens and the chain reads above have spent part of it,
    // and a credential is signed only while a paid request can still finish.
    if (callLeftMs() < legFloorMs) throw bad("Too little of this call's time budget is left to pay this seller and read its answer. Nothing was signed.", 504);
    const signAccept = isEvm ? capEvmValidity(signable) : signable;
    validityShortened = isEvm && Number(signable?.maxTimeoutSeconds) > Number(signAccept?.maxTimeoutSeconds);
    // The challenge the signer sees: the seller's own, with this purchase's
    // id attached only when the seller declared the extension. A seller that
    // did not is signed exactly as before.
    const signRequired = paymentId ? withPaymentIdentifier(paymentRequired, paymentId) : paymentRequired;
    const payload = chain === "solana"
      ? await (await import("./solana-buyer.js")).createSvmPaymentPayload(buyer.signer, { ...signRequired, accepts: [signable] })
      : await client.createPaymentPayload({ ...signRequired, accepts: [signAccept] });
    if (isEvm && payload && typeof payload === "object" && payload.accepted && signAccept !== signable) {
      const accepted = { ...payload.accepted };
      if (signable.maxTimeoutSeconds === undefined) delete accepted.maxTimeoutSeconds;
      else accepted.maxTimeoutSeconds = signable.maxTimeoutSeconds;
      payload.accepted = accepted;
    }
    // The signed EVM authorization must move exactly the capped quote; anything
    // else is refused here, before the payment leaves this process.
    const signedValue = payload?.payload?.authorization?.value;
    if (isEvm && (signedValue == null || !sameAtomic(signedValue, quotedAtomic))) {
      const e = bad(`The signed authorization (${signedValue == null ? "missing" : atomicForMessage(signedValue)}) does not equal the capped quote ${atomicForMessage(quotedAtomic)}; refusing to pay. Nothing was sent.`, 502);
      e.refused = true;
      throw e;
    }
    // The built payload must carry this purchase's id, or a seller that
    // asked for one answers 400 to a payment we would then hold for.
    if (paymentId && paymentIdentifierOf(payload) !== paymentId) {
      const e = bad("The built payment does not carry the payment identifier the seller declared; refusing to pay. Nothing was sent.", 502);
      e.unsupportedExtension = "payment-identifier";
      throw e;
    }
    // OUR OWN PURCHASE, RECORDED AS IT IS SIGNED. From here a credential
    // exists that can move our wallet's money to this accept's payTo, so the
    // purchase is written down now, under the address actually signed for:
    // a seller's settlement evidence is reduced by every payment of ours,
    // whatever the index knew about its wallet. Bookkeeping never stops a
    // payment.
    if (typeof onSigned === "function") {
      try {
        const undo = onSigned({ url, payTo: payable.payTo, chain, amountAtomic: String(quotedAtomic), asset: payable.asset ?? null, ...(paymentId ? { paymentId } : {}) });
        if (typeof undo === "function") retractOwnPurchase = undo;
      } catch { /* best effort */ }
    }
    // Signing can read the chain (a Solana blockhash). A credential signed
    // inside the deadline and not sent before it never leaves this process.
    if (callLeftMs() <= 0) throw bad("This call's time budget ended while the payment was being signed. Nothing was sent.", 504);
    const payHeaders = http.encodePaymentSignatureHeader(payload);
    // Header-name compatibility: @x402/core emits only PAYMENT-SIGNATURE; some
    // sellers read only the X-PAYMENT name (Stelar, found 2026-07-23). Mirror
    // the identical value under both so either implementation sees the payment.
    // ...but ONLY for a v1 challenge. A v2 seller may read X-PAYMENT FIRST and
    // treat its presence as "v1 client" - one Solana seller does, and its v1 path
    // has no Solana branch, so every mirrored v2 SVM payment came back
    // "payment_payload_invalid" while the same credential under
    // PAYMENT-SIGNATURE alone cleared verification (measured 2026-09-02, both
    // with our builder and with @x402/fetch). The v2 spec names one header;
    // sending two lets the seller pick the wrong one.
    // So: NO send-time mirror. @x402/core already emits X-PAYMENT (alone) for a
    // v1 challenge and PAYMENT-SIGNATURE (alone) for v2. The one v2 seller that
    // reads ONLY X-PAYMENT (Stelar, 2026-07-23) says so in its 402 body, and is
    // handled by the single evidence-driven resend below.
    // Fresh timeout AND a fresh pinned connection for the paid leg. The
    // per-request timeout does not inherit the bare leg's spent time (the
    // call's deadline, when the caller set one, does), and the paid
    // retry must not reuse the bare leg's kept-alive socket: a live seller's
    // edge corrupts the connection after its 402 (2026-09-01, a seller -
    // the reused socket died as an uncaught "invalid content-length header"
    // inside undici, with our signed payment never delivered). guardedLookup
    // still pins the IP, so the SSRF discipline is unchanged.
    const paidDispatcher = sellerDispatcher(true);
    const paidHeaders = { ...reqInit.headers, ...payHeaders, "Access-Control-Expose-Headers": "PAYMENT-RESPONSE,X-PAYMENT-RESPONSE" };
    // Wall-clock mark BEFORE the payment header leaves: the chain-truth check
    // after a refusal asks "did our wallet move since here".
    const sentAtUnix = Math.floor(Date.now() / 1000);
    const sentAtMs = Date.now();
    // The seller's origin, for the two memos. Computed once, before anything
    // can throw, so a failure path never has to reconstruct it.
    const sellerOrigin = (() => { try { return new URL(url).origin; } catch { return null; } })();
    // The seller the delivery memo is keyed on (deliveryMemoSeller): the
    // outbound ledger keeps the origin actually paid.
    const memoSeller = deliveryMemoSeller(url, sellerKey);
    const deliveryInput = deliveryInputKey(method, url, body);
    // THE CHAIN'S ANSWER TO "DID THE CREDENTIAL WE SENT MOVE MONEY". One
    // reader for the two outcomes that leave that question open: a paid retry
    // the seller answered with something other than 200, and a paid request
    // that got no answer at all. On Base the answer is EXACT: the EIP-3009
    // nonce we signed is either consumed on the USDC contract
    // (authorizationState) or it is not (src/evm-authorization-state.js). On
    // Solana it is our own wallet's USDC account since the header went out.
    // Both reads wait for the credential's own expiry (validBefore + slack,
    // or the finalized chain passing the blockhash's last valid height),
    // bounded by refusalMaxWaitMs. Returns the verdict, or
    // null when this chain has no such read or the read failed - and null
    // never releases anything.
    // The most this credential can move: the amount we signed. Carried on
    // every error thrown after the paid request is dispatched, so a caller
    // books what may have left the wallet rather than its worst-case cap.
    const signedUsd = Number(quotedAtomic) / 1e6;
    const evmAuth = isEvm ? payload?.payload?.authorization : null;
    const evmCheckable = !!(evmAuth && /^0x[0-9a-fA-F]{64}$/.test(String(evmAuth.nonce || "")) && /^0x[0-9a-fA-F]{40}$/.test(String(signable?.asset || "")) && /^\d+$/.test(String(evmAuth.validBefore || "")));
    const svmBlockhash = chain === "solana" && typeof payload?.recentBlockhash === "string" ? payload.recentBlockhash : null;
    // Known only for a blockhash our own RPC issued; else the read bounds it itself.
    const svmLastValid = chain === "solana" && Number.isSafeInteger(payload?.lastValidBlockHeight) ? payload.lastValidBlockHeight : null;
    const chainCheckable = chain === "solana" || evmCheckable;
    const readChainVerdict = async (where) => {
      if (!chainCheckable) return null;
      const maxWaitMs = Math.max(0, refusalEndAt - Date.now());
      try {
        const check = notDebited || (chain === "solana"
          ? (await import("./solana-buyer.js")).confirmSvmNotDebited
          : (await import("./evm-authorization-state.js")).confirmEvmAuthorizationUnused);
        return chain === "solana"
          ? await check({ wallet: buyer.address, sinceUnix: sentAtUnix, blockhash: svmBlockhash, lastValidBlockHeight: svmLastValid, maxWaitMs })
          : await check({ token: signable.asset, authorizer: evmAuth.from || buyer.address, nonce: evmAuth.nonce, chain, wallet: buyer.address, sinceUnix: sentAtUnix, untilUnix: Number(evmAuth.validBefore) + REFUSAL_EXPIRY_SLACK_S, maxWaitMs });
      } catch (e) {
        console.warn(`[x402-buyer] ${where}: chain check unreadable (${String(e?.message || e).slice(0, 80)}) - keeping the hold`);
        return null;
      }
    };
    // True when the credential moved money to this seller, false when it expired
    // unused, null when that could not be read. Runs after the request ended.
    laterCharge = async () => {
      if (chain === "algorand") return (await import("./avm-charge.js")).avmPaymentCharged(payload, { maxWaitMs: 50 * 60_000, pollMs: 60_000 }); // its validity is 1,000 rounds
      if (!chainCheckable) return null;
      const check = notDebited || (chain === "solana"
        ? (await import("./solana-buyer.js")).confirmSvmNotDebited
        : (await import("./evm-authorization-state.js")).confirmEvmAuthorizationUnused);
      const until = evmCheckable ? Number(evmAuth.validBefore) + REFUSAL_EXPIRY_SLACK_S : null;
      const v = chain === "solana"
        ? await check({ wallet: buyer.address, sinceUnix: sentAtUnix, blockhash: svmBlockhash, lastValidBlockHeight: svmLastValid, maxWaitMs: LATER_CHARGE_WAIT_MS, pollMs: 10_000, onlyTo: payable.payTo })
        : await check({ token: signable.asset, authorizer: evmAuth.from || buyer.address, nonce: evmAuth.nonce, chain, wallet: buyer.address, sinceUnix: sentAtUnix, untilUnix: until, pollMs: 10_000, maxWaitMs: Math.max(0, until * 1000 - Date.now()) + LATER_CHARGE_WAIT_MS });
      return v?.debited === true ? true : v?.debited === false && v.expired === true ? false : null;
    };
    // A PAID REQUEST THAT GOT NO ANSWER MAY STILL HAVE BEEN PAID. Once the
    // request carrying our payment header has been handed to the connection,
    // a timeout or a reset says nothing about whether the seller received it:
    // it may already hold a signed authorization it can settle until the
    // credential expires. So the attempt is COMMITTED (the hold stands, and a
    // caller trying several sellers does not move on to another one in this
    // request) unless one of two things is true: the failure is a connect-
    // phase error, where no byte of the request left us, or the chain shows
    // the credential expired unused. The second releases the hold and says so
    // on the error (`committed:false`), but the error still carries
    // `paidUnanswered`, which tells a caller not to try another seller here.
    // `delivered`: an earlier attempt already received response headers, so
    // the credential reached the seller whatever this error says.
    const unansweredPaidLeg = async (err, { delivered = false } = {}) => {
      if (!delivered && neverLeftUs(err)) return err;
      const where = (() => { try { return new URL(url).host; } catch { return "seller"; } })();
      const what = String(err?.name === "TimeoutError" ? "no answer before the timeout" : (err?.cause?.code || err?.code || err?.message || err)).slice(0, 80);
      committed = true;
      const verdict = await readChainVerdict(where);
      const unused = !!(verdict && verdict.debited === false && verdict.expired === true);
      if (unused) committed = false; // provably unpaid: the finally releases the hold
      console.warn(`[x402-buyer] ${where} did not answer the paid request (${what}) - ${unused ? "the credential expired unused, so the seller was paid nothing" : "the payment may have settled, hold kept"}`);
      if (!outboundRecorded) {
        outboundRecorded = true;
        try {
          recordOutbound({
            chain, payTo: payable?.payTo ?? null, amountAtomic: quotedAtomic,
            asset: payable?.asset ?? null, usd: Number(quotedAtomic) / 1e6,
            slug: slug || null, origin: sellerOrigin, result: unused ? "refused" : "unknown", tx: null, paymentId,
          });
        } catch { /* bookkeeping never throws into the payment path */ }
      }
      // Worded for any caller: what a caller does next (route-execute tries
      // no other seller) is the caller's to say.
      const e = bad(unused
        ? "Seller did not answer the paid request; the credential expired unused, so the seller was paid nothing"
        : "Seller did not answer the paid request; the payment may have settled", 502);
      e.paidUnanswered = true;
      chargeShown = evmCheckable && verdict?.debited === true;
      stampCharge(e);
      e.committed = committed;
      e.signedUsd = signedUsd;
      e.paidTo = payable.payTo;
      if (paymentId) e.paymentId = paymentId;
      e.cause = err;
      return e;
    };
    // RECOVERY UNDER THE PAYMENT IDENTIFIER. A seller that declared the
    // extension answers the same id from its first answer, so a paid request
    // that got no answer (a timeout, a reset: the header may have reached it)
    // is sent once more with the IDENTICAL header: the same signed payment and
    // the same id, never a new authorization, so it can settle at most once
    // whatever the seller does. Only while the call's deadline leaves a leg
    // and the signed credential is still valid; a connect-phase failure sent
    // nothing and takes the ordinary path. A seller without the extension is
    // never resent to.
    const resendUnderPaymentId = async (err) => {
      if (!paymentId || neverLeftUs(err) || callLeftMs() < legFloorMs) return null;
      if (evmAuth && Math.floor(Date.now() / 1000) >= Number(evmAuth.validBefore) - REFUSAL_EXPIRY_SLACK_S) return null;
      const host = (() => { try { return new URL(url).host; } catch { return "seller"; } })();
      console.warn(`[x402-buyer] ${host} did not answer the paid request; resending the same payment under its payment identifier (once)`);
      const again = sellerDispatcher(true);
      try {
        noteHostRequest(url, "router-buy");
        return await fetch(url, { ...reqInit, dispatcher: again, signal: AbortSignal.timeout(legTimeoutMs()), headers: paidHeaders });
      } catch (e2) {
        console.warn(`[x402-buyer] ${host}: the resend under the payment identifier got no answer either (${String(e2?.name === "TimeoutError" ? "timeout" : (e2?.cause?.code || e2?.code || e2?.message || e2)).slice(0, 80)})`);
        return null;
      } finally {
        again.close().catch(() => {});
      }
    };
    let paid;
    try {
      noteHostRequest(url, "router-buy");
      paid = await fetch(url, { ...reqInit, dispatcher: paidDispatcher, signal: AbortSignal.timeout(legTimeoutMs()), headers: paidHeaders });
    } catch (fetchErr) {
      // SELLER-EDGE COMPAT (measured live 2026-09-01 on one seller): their
      // edge emits response framing that undici's fetch() path rejects as
      // "invalid content-length header" through ANY explicit dispatcher, while
      // undici.request() on the SAME pinned agent reads it fine - and a plain
      // browser or default fetch also tolerates it. The signed payment was
      // never being delivered. Retry ONCE over request() with the SAME
      // dispatcher (same guardedLookup pin - SSRF discipline unchanged), with
      // a manually capped body read, and wrap the result as a Response so the
      // rest of this function cannot tell the difference. Only this exact
      // cause takes the fallback; every other failure still throws.
      const cause = String(fetchErr?.cause || "");
      if (!/invalid content-length/i.test(cause)) {
        paidDispatcher.close().catch(() => {});
        // A TIMEOUT IS NOT EVIDENCE ABOUT THE SELLER, so nothing is memoized
        // here. It reads like the cleanest signal there is - we paid, we
        // waited, nothing came back - and it is the one an attacker controls
        // most cheaply: route-execute forwards the CALLER'S `params` as the
        // seller's request body, so a caller can hand a scrape or render
        // seller a URL of their own that accepts the connection and never
        // answers, and our 20 s bound then blames the seller. Our own egress
        // being slow produces the identical error. Neither is the seller's
        // fault, and there is no way to tell those apart from here.
        // (It is still evidence about OUR money: see unansweredPaidLeg.)
        const resent = await resendUnderPaymentId(fetchErr);
        if (!resent) throw await unansweredPaidLeg(fetchErr);
        paid = resent;
      } else {
        // The same credential again is still a send: not past the deadline.
        if (callLeftMs() <= 0) throw await unansweredPaidLeg(fetchErr, { delivered: true });
        console.warn(`[x402-buyer] paid leg fell back to undici.request for ${(() => { try { return new URL(url).host; } catch { return "seller"; } })()} (fetch rejected: ${cause.slice(0, 80)})`);
        try {
          const { request } = await import("undici");
          const r = await request(url, {
            dispatcher: paidDispatcher,
            method,
            headers: paidHeaders,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(legTimeoutMs()),
            maxRedirections: 0,
          });
          const chunks = []; let total = 0;
          for await (const c of r.body) {
            total += c.length;
            if (total > maxBytes) { r.body.destroy?.(); break; }
            chunks.push(c);
          }
          const flat = {};
          for (const [k, v] of Object.entries(r.headers)) flat[k] = Array.isArray(v) ? v.join(", ") : String(v);
          // Response refuses bodies on 204/304 and any status < 200; none of
          // those carries a deliverable paid result anyway.
          const bodyBuf = Buffer.concat(chunks);
          paid = new Response(r.statusCode >= 200 && ![204, 304].includes(r.statusCode) ? bodyBuf : null, { status: r.statusCode, headers: flat });
        } catch (fallbackErr) {
          // The retry carried the same payment header, so the same rule holds,
          // and the first attempt already got response headers back: the
          // credential was delivered, so a connect-phase error here proves nothing.
          throw await unansweredPaidLeg(fallbackErr, { delivered: true });
        }
      }
    } finally {
      // close() waits for in-flight bodies; never block the buy on teardown.
      paidDispatcher.close().catch(() => {});
    }
    // ANY seen response (2xx/3xx/4xx/5xx) means the signed X-PAYMENT header
    // reached the seller and the authorization may have been broadcast — keep
    // the spend hold. A paid leg with NO response is handled above
    // (unansweredPaidLeg): the hold is released only when no byte left us or
    // the chain shows the credential expired unused.
    committed = true;
    // X-PAYMENT-BY-NAME RESEND (once). A v2 seller that reads only the legacy
    // header name answers the spec header with a 402 whose body names
    // X-PAYMENT ("X-PAYMENT header required", Stelar 2026-07-23). That body is
    // the evidence; a seller that took the payment and failed says something
    // else. Resend the IDENTICAL credential under both names exactly once;
    // any other 402 (a seller's payment_payload_invalid included) never triggers
    // it. Same credential, so no second authorization exists to double-spend.
    if ((paid.status === 402 || paid.status === 401) && payHeaders["PAYMENT-SIGNATURE"] && !paidHeaders["X-PAYMENT"]) {
      let sniff = "";
      try { sniff = (await readTextCapped(paid.clone(), MAX_REFUSAL_BODY_BYTES)).slice(0, 2000); } catch { sniff = ""; }
      // Sent only while the call's deadline leaves room for another request.
      if (/x-payment/i.test(sniff) && callLeftMs() >= legFloorMs) {
        const host = (() => { try { return new URL(url).host; } catch { return "seller"; } })();
        console.warn(`[x402-buyer] ${host} asked for X-PAYMENT by name on a v2 challenge - resending the same credential under both header names (once)`);
        try {
          noteHostRequest(url, "router-buy");
          paid = await fetch(url, { ...reqInit, dispatcher: sellerDispatcher(true), signal: AbortSignal.timeout(legTimeoutMs()), headers: { ...paidHeaders, "X-PAYMENT": payHeaders["PAYMENT-SIGNATURE"] } });
        } catch (e) {
          console.warn(`[x402-buyer] ${host}: X-PAYMENT resend failed (${String(e?.message || e).slice(0, 80)}) - keeping the first response`);
        }
      }
    }
    // Every throw from here on is POST-COMMIT: the signed authorization
    // reached the seller and MAY have been settled. Stamp committed on it so a
    // caller trying multiple sellers (route-execute's fallthrough) knows this
    // is NOT safe to retry elsewhere - we cannot prove we were not charged, so
    // a second seller would be a second, uncorrelated spend. Pre-commit throws
    // (unreachable, bad 402, cap, sign failure) never reach here and carry no
    // such flag, so those ARE safe to fall through on.
    try {
    // A 3xx/non-200 residual (paid, no deliverable result) is inherent to
    // spend-before-settle; bounded by the window budget + low wallet balance.
    reject3xx(paid);
    if (paid.status !== 200) {
      // Log WHY, because the status alone cannot distinguish "their backend
      // broke" from "they refused our payment" - and that distinction decides
      // whether we wait or fix something. Measured 2026-08-30: an upstream we
      // pay went 500 on every paid retry for two days and the only evidence we
      // had kept was the number 500. Same gap as the facilitator diagnostics,
      // where 200 characters of Cloudflare HTML hid an outage-vs-egress-block.
      //
      // Server-side ONLY. The buyer-facing message stays status-only: a
      // seller's error body is their text, and relaying it verbatim to our
      // buyers is the leak the 2026-08-19 review closed for the MPP relay.
      let why = "";
      let refusalText = "";
      let inputFaultPending = false;
      try {
        refusalText = await readTextCapped(paid, MAX_REFUSAL_BODY_BYTES);
        why = refusalText.slice(0, 400).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
      } catch { why = "(body unreadable)"; }
      const where = (() => { try { return new URL(url).host; } catch { return "seller"; } })();
      // A v2 seller's refusal says WHY in its PAYMENT-REQUIRED `error` (its
      // verify's reason code), which its body often leaves out: logged
      // beside the body, server-side only, like the body.
      const prError = paymentRequiredErrorOf(paid);
      console.warn(`[x402-buyer] ${where} rejected the paid retry: HTTP ${paid.status} content-type=${paid.headers.get("content-type") || "-"} body=${why || "(empty)"}${prError ? ` payment-required-error=${prError}` : ""}`);
      // DELIVERY vs REFUSAL. A 5xx with no settle receipt is the seller's own
      // backend failing AFTER our credential reached it: whether or not the
      // payment settled, the buyer got nothing, and every buyer we send there
      // next gets the same. Memoized here, BEFORE the chain-truth checks
      // below, because those only run on Base and Solana - a Tempo or Algorand
      // seller that 500s after payment would otherwise be recorded nowhere.
      // A 402/401 is the refusal shape and is handled by its own memo further
      // down; the two are kept separate because they need different answers.
      // The money left and nothing came back. Before this, the case with the
      // most to explain afterwards was the one that recorded least. Recorded
      // for every caller; only the steering memo is the router's own.
      if (paid.status >= 500 && !(paid.headers.get("payment-response") || paid.headers.get("x-payment-response"))) {
        outboundRecorded = true; recordOutbound({
          chain, payTo: payable?.payTo ?? null, amountAtomic: quotedAtomic,
          asset: payable?.asset ?? null, usd: Number(quotedAtomic) / 1e6,
          slug: slug || null, origin: sellerOrigin, result: "undelivered", tx: null, paymentId,
        });
      }
      if (memoizeDelivery && paid.status >= 500 && !(paid.headers.get("payment-response") || paid.headers.get("x-payment-response"))) {
        // A 500 naming the request as the problem may be the caller's input
        // (deliveryFailureIsInputFault), but its text is the seller's own: it
        // goes unstruck only when the chain read below proves the credential
        // expired unused. A rail with no such read, a debit, a live
        // credential or an unreadable chain strikes, since we may have paid.
        if (deliveryFailureIsInputFault(paid.status, refusalText)) {
          inputFaultPending = true;
          console.warn(`[x402-buyer] ${where} answered HTTP ${paid.status} naming the request as the problem - struck unless the chain proves nothing was charged`);
        } else {
          noteSellerDeliveryFailure(memoSeller, chain, { status: paid.status, ms: Date.now() - sentAtMs, input: deliveryInput, payer, url, method });
          console.warn(`[x402-buyer] ${where} failed to deliver after payment (HTTP ${paid.status}, no receipt, ${Date.now() - sentAtMs}ms) - noted on ${chain}; the resolver skips it after two strikes`);
        }
      }
      // A 4xx AFTER A CHARGE (2026-09-28). The memo above sees only a 5xx, so a
      // seller that took the payment and answered 400 (or 402) wrote nothing,
      // and every buyer the router sent next paid for the same answer. A stock
      // x402 seller never settles a >= 400, so a charge beside a 4xx is either
      // the seller saying so (a success receipt on the 4xx, any chain) or the
      // chain saying so (the EIP-3009 nonce we signed was consumed, Base, read
      // below). Both are exact about THIS payment. A Solana debit is not: that
      // read is our wallet's movement in a window, which a concurrent buy can
      // produce, so it records nothing here. A 4xx with neither is the seller
      // answering the request our caller wrote, and records nothing. So is a
      // CHARGED 400/413/415/422 (isCallerInputStatus): an upfront-settling
      // seller takes the payment before reading the body the caller wrote.
      let deliveryStruck = false;
      const strikeInputFault = () => {
        if (!inputFaultPending) return;
        inputFaultPending = false;
        noteSellerDeliveryFailure(memoSeller, chain, { status: paid.status, ms: Date.now() - sentAtMs, input: deliveryInput, payer, url, method });
        console.warn(`[x402-buyer] ${where} answered HTTP ${paid.status} after payment and the chain does not prove it uncharged - noted on ${chain}`);
      };
      const strikeChargedFailure = (how) => {
        if (deliveryStruck || !(paid.status >= 400 && paid.status < 500) || isCallerInputStatus(paid.status)) return;
        deliveryStruck = true;
        outboundRecorded = true; recordOutbound({
          chain, payTo: payable?.payTo ?? null, amountAtomic: quotedAtomic,
          asset: payable?.asset ?? null, usd: Number(quotedAtomic) / 1e6,
          slug: slug || null, origin: sellerOrigin, result: "undelivered", tx: null, paymentId,
        });
        if (!memoizeDelivery) return;
        noteSellerDeliveryFailure(memoSeller, chain, { status: paid.status, ms: Date.now() - sentAtMs, input: deliveryInput, payer, url, method });
        console.warn(`[x402-buyer] ${where} took the payment and answered HTTP ${paid.status} (${how}) - memoized as failing on ${chain}`);
      };
      if (receiptSaysSettled(paid.headers)) { chargeShown = true; strikeChargedFailure("its own settle receipt"); }
      // A 402/401 on the PAID retry is the seller refusing the payment; a 4xx/5xx
      // is the seller failing after it. Their word alone is not proof we were
      // not charged (they control the status line), but on Solana the CHAIN is: if our wallet's USDC did not move
      // since the header went out, nothing settled, the hold is released and
      // the caller may try the next seller. An unreadable chain, or a debit,
      // keeps the post-commit stance. On Base the answer is EXACT: the EIP-3009
      // nonce we signed is either consumed on the USDC contract
      // (authorizationState) or it is not - no wallet window, no confusion
      // from a concurrent buy (src/evm-authorization-state.js, 2026-09-02).
      // Any non-200 on Solana is checked the same way: a seller's 400 on our
      // input, or its 5xx, after a payment that never settled is equally
      // provable from our wallet, and equally safe to try elsewhere (2026-09-02:
      // a seller answers 400 to a model id it does not serve, uncharged).
      //
      // "NO DEBIT" IS FINAL ONLY ONCE THE CREDENTIAL HAS EXPIRED (2026-09-03).
      // The seller's answer does not retire the credential: an EIP-3009
      // authorization settles until its validBefore and a Solana transaction
      // broadcasts until its blockhash expires, so a reading taken inside that
      // window can be overtaken by a late settle after we have paid the next
      // candidate. The chain check is therefore asked to run until the
      // credential's own expiry (validBefore + slack on Base, the blockhash
      // on Solana), bounded by refusalMaxWaitMs, and it reports whether the
      // expiry was reached. A debit seen at ANY point keeps the post-commit
      // stance; unused-but-still-live (the bound cut the wait short, or a
      // checker that could not attach an expiry) keeps it too - only
      // expired + unused releases the hold and falls through.
      // One read, before any branch: a 500 naming the request (held above)
      // strikes unless this verdict proves the credential expired unused. A
      // rail with no such read has no verdict, so it strikes.
      const maxWaitMs = Math.max(0, refusalEndAt - Date.now());
      let verdict = null;
      if (chainCheckable) { try { verdict = await readChainVerdict(where); } catch { verdict = null; } }
      if (!(verdict && verdict.debited === false && verdict.expired === true)) strikeInputFault();
      // A Solana debit is our wallet's, which another purchase can make: not shown.
      if (evmCheckable && verdict?.debited === true) chargeShown = true;
      if (chainCheckable) {
        if (evmCheckable && verdict && verdict.debited === true) strikeChargedFailure("the signed authorization was consumed on chain");
        if (verdict && verdict.debited === false && verdict.expired === true) {
          committed = false; // provably unpaid: the finally releases the hold
          // The chain just PROVED nobody was charged, so this is a refusal and
          // not a delivery failure - and the two carry different penalties on
          // purpose. A seller whose middleware answers 500 instead of 402 to a
          // signature it dislikes would otherwise collect BOTH memos, with the
          // harsher label, for a textbook refusal that cost nobody anything.
          // Only the router's own purchase writes or clears either memo (the
          // same opt-in as the delivery memo's write), so a check whose URL a
          // caller chose cannot erase what the router learned.
          if (memoizeDelivery) clearSellerDeliveryFailure(memoSeller, chain);
          // THE REFUSAL MEMO STEERS THE ROUTER, so it is written only for what
          // it describes: the router's own purchase (memoizeDelivery, the
          // opt-in only route-execute passes) turned away by the seller's
          // payment layer - a 402/401 that carries the seller's offer again.
          // A 400 or 422, or a 402/401 with no offer, is the seller's handler
          // answering the REQUEST, which the router's caller wrote; a check
          // whose URL and body a caller chose is not the router's purchase at
          // all. All of them still release the hold on the chain's word; none
          // of them decides where anyone else's money goes.
          // A refusal that names the authorization's validity while our own
          // window was shorter than the seller asked for is about our window:
          // not the seller's refusal, no strike.
          const ourWindow = validityShortened && refusalNamesValidity(paid.headers, refusalText);
          const memoize = memoizeDelivery && !ourWindow && (paid.status === 402 || paid.status === 401) && paidRefusalCarriesChallenge(paid.headers, refusalText) && postSendRefusalIsSellers(url, chain, { proven: !allowUnproven });
          if (memoize) noteSellerRefusal(url, chain, paid.status);
          console.warn(`[x402-buyer] ${where} refused the payment and the chain shows no debit after the credential expired (${verdict.observed} tx read) - not charged${memoize ? `, route noted as refusing on ${chain}` : ""}`);
          const e = bad(`Seller refused the payment (HTTP ${paid.status}); the credential expired unused, so the seller was paid nothing`, 502);
          e.refused = true;
          e.sellerStatus = paid.status;
          throw e;
        }
        if (verdict && verdict.debited === false) {
          console.warn(`[x402-buyer] ${where} refused the payment and the chain shows no debit yet, but the credential is still live (wait bound ${maxWaitMs}ms) - keeping the hold, not trying another seller`);
          // Buyer-facing text stays status-only (test-buyer-rejection-diagnostics pins it); the warn line above carries the reason.
          throw sellerRejected(paid.status);
        }
      }
      throw sellerRejected(paid.status);
    }
    } catch (postCommitErr) {
      // ONE source of truth: the `committed` variable, which the finally also
      // reads to release the hold. The chain-truth refusal path above is the
      // only place that flips it back to false, after the wallet was read;
      // every other post-commit throw carries true, as before. (Stamping a
      // literal here let a mutation that never flipped the variable pass the
      // suite - the error said "not committed" while the hold stood.)
      if (postCommitErr && typeof postCommitErr === "object") { postCommitErr.committed = committed; postCommitErr.signedUsd = signedUsd; postCommitErr.paidTo = payable.payTo; if (paymentId) postCommitErr.paymentId = paymentId; stampCharge(postCommitErr); }
      // Every signed payment gets one outbound line: a paid request that got
      // no answer, or a refusal, is recorded here unless a path above already
      // recorded it ("refused" once the chain proved the credential unused,
      // "unknown" while it may still settle).
      if (!outboundRecorded) {
        outboundRecorded = true;
        try {
          recordOutbound({
            chain, payTo: payable?.payTo ?? null, amountAtomic: quotedAtomic,
            asset: payable?.asset ?? null, usd: Number(quotedAtomic) / 1e6,
            slug: slug || null, origin: (() => { try { return new URL(url).origin; } catch { return null; } })(), result: committed ? "unknown" : "refused", tx: null, paymentId,
          });
        } catch { /* bookkeeping never throws into the payment path */ }
      }
      throw postCommitErr;
    }

    // Pull the settle tx out of the receipt header for our own receipt.
    let tx = null, net = null;
    const receiptHdr = paid.headers.get("payment-response") || paid.headers.get("x-payment-response");
    if (receiptHdr) {
      try { const r = JSON.parse(Buffer.from(receiptHdr, "base64").toString("utf8")); tx = r?.transaction || null; net = r?.network || null; } catch { /* best-effort */ }
    }
    // Forget the memo only on a 200 that also SETTLED. A bare 200 proves the
    // route answers; a 200 with a receipt proves the seller took payment and
    // delivered, which is the thing the memo is about. The weaker rule made
    // the memo purchasable: anyone, the seller included, could pay $0.10 for a
    // seller-payability check against a route they know works and erase it -
    // and because the key is origin-wide they could clear it using a different
    // route from the one that fails. Gated on the same opt-in as the record,
    // so a diagnostic can never clear what the router learned.
    if (tx) noteChainSettled(chain);
    if (memoizeDelivery && tx) { clearSellerDeliveryFailure(memoSeller, chain); clearSellerRefusal(url, chain); noteSellerDeliveryOutcome(memoSeller, { ok: true, url, method }); }
    recordUpstreamSpend("x402-buyer", Number(quotedAtomic) / 1e6);
    // The aggregate above answers "what did upstream cost". This answers
    // "which payment, to whom, on what chain, did it arrive" - what an
    // incident asks and the aggregate cannot.
    recordOutbound({
      chain, payTo: payable?.payTo ?? null, amountAtomic: quotedAtomic,
      asset: payable?.asset ?? null, usd: Number(quotedAtomic) / 1e6,
      slug: slug || null, origin: sellerOrigin, result: "delivered", tx: tx, paymentId,
    });
    return {
      // F3: post-spend read never throws — the buyer must be charged (we paid).
      result: await readAfterSpend(paid, maxBytes),
      quote: { atomic: String(quotedAtomic), usd: Number(quotedAtomic) / 1e6, network: chainCfg.caip2 },
      receipt: { transaction: tx, network: net },
      // The address the signed payment names, for the caller's own records.
      paidTo: payable.payTo,
      // The payment-identifier id it was sent with, when the seller declared one.
      ...(paymentId ? { paymentId } : {}),
    };
  } finally {
    // Refund the hold ONLY when no payment could have been taken:
    // createPaymentPayload threw, the paid request failed before a byte left
    // us, or the chain shows the credential expired unused. A seen response
    // (any status) and an unanswered request leave committed=true, so the
    // hold stands.
    if (!committed) {
      releaseSpend(quotedAtomic, spendToken);
      releaseUnprovenSellerSpend(unprovenHold);
      // The same proof takes the own-purchase record back: nothing was bought.
      if (retractOwnPurchase) { try { retractOwnPurchase(); } catch { /* best effort */ } }
    }
  }
}
