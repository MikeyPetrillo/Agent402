// The paid canary's CASHCAT leg on Robinhood Chain (eip155:4663): one call
// paid in CASHCAT through Permit2 by the same burner key as the USDG leg,
// when and only when production's own 402 offers a CASHCAT accept.
//
// The leg, in order:
//   0. The route: the cheapest flat route /api/pricing lists at or above the
//      CASHCAT gas floor it publishes (payment.otherAssetsByNetwork.robinhood
//      minPriceUsd; a route under it carries no CASHCAT accept) and within
//      CASHCAT_LEG_MAX_USD, pure code only (computePayable: never a metered,
//      quoted, model-backed or settle-first route). LEG_PATH first when it
//      qualifies; LEG_PATH alone when /api/pricing cannot be read.
//   1. The route's live 402. No CASHCAT accept on it while the server's
//      cashcatQuote word reads ok: the NEXT such route is tried, once (a
//      second unpaid request; still one payment a run, under the same cap),
//      and the outcome names the route that paid. No accept otherwise:
//      skipped (the switch is off or its quote is not current), nothing recorded.
//   2. The treasury for 4663 from /.well-known/x402. The accept must pay it;
//      an accept naming another payee is never signed.
//   3. CASHCAT's USD price read by this script from the chain's own pools
//      (src/cashcat-quote.js, the server's rules, our own eth_calls). The
//      accept's amount times that price must be at most CASHCAT_LEG_MAX_USD,
//      checked before anything is signed or approved.
//   4. The burner's CASHCAT balance (the amount plus a margin) and its ETH
//      (an approve's gas): either short is a skip that names the funding,
//      never a page here; the canary's low-water sweep reads the same figures.
//   5. The burner's CASHCAT allowance to the canonical Permit2. Under the
//      amount: ONE approve of a bounded amount (about CASHCAT_APPROVE_PAYMENTS
//      payments at this quote, never the unlimited maximum) to Permit2 and no
//      other spender, then its receipt is waited for.
//   6. One payment signed by the installed @x402/evm client as any buyer
//      signs it, held to the priced accept before and after signing; the
//      answer must be 200, its receipt must name 4663 and a transaction, and
//      that transaction's receipt on chain must carry CASHCAT's Transfer of
//      exactly the signed amount from the burner to the treasury.
//
// A failure once the accept is offered and the preconditions hold follows the
// USDG leg's rules: a 402 whose reason is funding-shaped WARNs, any other 402
// pages (canary-refusal-classify.js); another status or an error WARNs. Beyond
// the USDG leg, a 200 whose transfer is not the signed one to the treasury, an
// accept to another payee, and an accept above the cap page: money asked for
// or moved where it should not be.
//
// Pure apart from the deps passed in, so scripts/test-canary-cashcat.js drives
// it against a stub server and a stub chain with a throwaway key.
import { CASHCAT, createPoolReader, jsonRpcCaller, quoteFromReadings, cashcatQuoteSettings } from "../src/cashcat-quote.js";
import { PERMIT2_ADDRESS, X402_EXACT_PERMIT2_PROXY, ROBINHOOD_CAIP2 } from "../src/cashcat-accept.js";
import { legRefusalVerdict } from "./canary-refusal-classify.js";
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { resolveReplayableInput, openapiReader } from "./lib/replayable-example.js";
import { assertOwnPaidTarget } from "./lib/buyer-guard.js";

export const CASHCAT_LEG_PATH = "/api/hash";
// The most one run pays in CASHCAT, in USD at this script's own pool price:
// one payment a run, on a route at or just over the server's CASHCAT gas
// floor, with room for the price band and our own pool read differing from
// the server's.
export const CASHCAT_LEG_MAX_USD = 0.012;
// The largest list price a route the leg picks may carry (the cap less the
// server's band above the quote), so its CASHCAT amount stays under the cap.
export const CASHCAT_LEG_ROUTE_MAX_USD = 0.011;
// The approve covers this many payments at the current quote (one a day, so
// about a month), plus headroom for the server's price band above the quote.
export const CASHCAT_APPROVE_PAYMENTS = 30;
export const CASHCAT_APPROVE_HEADROOM_BPS = 500;
// The CASHCAT balance a run needs over the amount it pays.
export const CASHCAT_BALANCE_MARGIN_BPS = 1000;
// Gas for an approve when the estimate cannot be read, and the factor the
// ETH check holds over gas x gas price.
export const CASHCAT_APPROVE_GAS_FALLBACK = 100_000n;
export const CASHCAT_GAS_MARGIN = 2n;
export const ROBINHOOD_RPC_DEFAULT = "https://robinhood-rpc.publicnode.com";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const lc = (s) => String(s || "").toLowerCase();
const isAddr = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || ""));

/** A pricing row's list price in USD, or null. Pure. */
const listUsd = (row) => { const m = /^\$(\d+(?:\.\d+)?)$/.exec(String(row?.price ?? "")); return m ? Number(m[1]) : null; };

/**
 * The routes the leg may pay, cheapest first, from an /api/pricing answer:
 * flat, pure-code (computePayable) GET or POST routes at or above the CASHCAT
 * floor the server publishes and at most CASHCAT_LEG_ROUTE_MAX_USD, LEG_PATH
 * first among equals. Null when the answer names no CASHCAT floor (the accept
 * is off there). Pure.
 */
export function cashcatRoutesFrom(pricing, { maxUsd = CASHCAT_LEG_ROUTE_MAX_USD } = {}) {
  const other = pricing?.payment?.otherAssetsByNetwork?.robinhood;
  const cc = Array.isArray(other) ? other.find((a) => lc(a?.asset) === lc(CASHCAT.address)) : null;
  if (!cc) return null;
  const floor = Number.isFinite(Number(cc.minPriceUsd)) && Number(cc.minPriceUsd) >= 0 ? Number(cc.minPriceUsd) : 0;
  const rows = (Array.isArray(pricing?.endpoints) ? pricing.endpoints : []).filter((r) => {
    const usd = listUsd(r);
    return usd !== null && usd > 0 && usd >= floor && usd <= maxUsd
      && r.computePayable === true && !r.quoted && !r.pricedByModel && !r.modelBacked && !r.identityBound && !r.async && !r.mimeType
      && (r.method === "GET" || r.method === "POST") && typeof r.path === "string" && r.path.startsWith("/api/") && !r.path.includes("{")
      && (!Array.isArray(r.networks) || r.networks.includes(ROBINHOOD_CAIP2));
  });
  rows.sort((a, b) => (listUsd(a) - listUsd(b)) || ((b.path === CASHCAT_LEG_PATH) - (a.path === CASHCAT_LEG_PATH)) || a.path.localeCompare(b.path));
  return { floor, routes: rows.map((r) => ({ method: r.method, path: r.path, priceUsd: listUsd(r) })) };
}

/** The CASHCAT Permit2 accept of a 402 on 4663, or null. Pure. */
export function cashcatAcceptOf(paymentRequired) {
  return (paymentRequired?.accepts || []).find((a) => a?.scheme === "exact" && a?.network === ROBINHOOD_CAIP2
    && lc(a?.asset) === lc(CASHCAT.address) && a?.extra?.assetTransferMethod === "permit2") || null;
}

/** The treasury the manifest (/.well-known/x402) publishes for `network` on
 *  `resourceUrl`: a per-route payee first, then the per-network one, then the
 *  EVM payTo that serves every EVM rail. Null when none is an address. Pure. */
export function treasuryFor(manifest, { network = ROBINHOOD_CAIP2, resourceUrl = null } = {}) {
  const x = manifest?.payment?.x402;
  if (!x || typeof x !== "object") return null;
  const route = resourceUrl ? x.payToByRoute?.[resourceUrl]?.[network] : undefined;
  const v = route ?? x.payToByNetwork?.[network] ?? x.payTo;
  return isAddr(v) ? v : null;
}

/** USD at `usdPerToken` for CASHCAT base units. Pure. */
export function cashcatUsdOf(units, usdPerToken) {
  if (typeof units !== "bigint" || !(usdPerToken > 0)) return null;
  return (Number(units) / 10 ** CASHCAT.decimals) * usdPerToken;
}

/** The bounded allowance the one approve grants Permit2: the amount times
 *  CASHCAT_APPROVE_PAYMENTS, plus the band headroom, rounded up. Pure. */
export function approveAmountFor(amount) {
  if (typeof amount !== "bigint" || amount <= 0n) throw new Error("approve amount needs a positive amount");
  return (amount * BigInt(CASHCAT_APPROVE_PAYMENTS) * BigInt(10_000 + CASHCAT_APPROVE_HEADROOM_BPS) + 9_999n) / 10_000n;
}

/** The CASHCAT balance a run needs: the amount plus the margin. Pure. */
export function balanceNeededFor(amount) {
  return (amount * BigInt(10_000 + CASHCAT_BALANCE_MARGIN_BPS) + 9_999n) / 10_000n;
}

/** How a paid answer that was not a proven 200 is treated, by the USDG leg's
 *  rules: a 402 pages unless its reason is funding-shaped, everything else
 *  warns. Pure. */
export function cashcatPaidVerdict({ status, reason = null }) {
  if (status === 402) return legRefusalVerdict(reason) === "page" ? "page" : "warn";
  return "warn";
}

/** True when a mined receipt carries `token`'s Transfer of exactly `amount`
 *  from `owner` to `to`. Pure. */
export function transferProven(receipt, { token, owner, to, amount }) {
  if (!receipt || !(receipt.status === "success" || receipt.status === "0x1" || receipt.status === 1)) return false;
  const topicAddr = (t) => `0x${String(t || "").slice(-40)}`.toLowerCase();
  for (const l of receipt.logs || []) {
    try {
      const t = l.topics || [];
      if (lc(l.address) !== lc(token) || lc(t[0]) !== TRANSFER_TOPIC || t.length !== 3) continue;
      if (topicAddr(t[1]) === lc(owner) && topicAddr(t[2]) === lc(to) && BigInt(l.data) === amount) return true;
    } catch { /* a malformed log proves nothing */ }
  }
  return false;
}

/** The low-water lines the canary's funding sweep adds for this leg: only
 *  for a run whose 402 offered CASHCAT and whose balances were read. Pure. */
export function cashcatFundingLow(funding, { chainLowWater }) {
  if (!funding?.measured) return [];
  const low = [];
  if (Number.isFinite(funding.cashcatUsd) && (funding.cashcatUsd < chainLowWater || funding.cashcatShort)) low.push("Robinhood Chain (CASHCAT) under its low-water mark");
  if (funding.ethShort) low.push("Robinhood Chain (ETH for the Permit2 approve) under one approve's gas");
  return low;
}

const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "o", type: "address" }, { name: "s", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
];

/**
 * Run the leg. Deps: `target` (our service), `account` (the burner, a viem
 * local account), `synthFetch` (fetch with the canary's heartbeat mark),
 * `rpcUrl` (4663), `log`. Answers { kind, detail, ... } with kind one of
 * "skip" (nothing recorded), "ok", "warn" (recorded, no page), "page".
 */
export async function runCashcatLeg({ target, account, synthFetch = fetch, rpcUrl = ROBINHOOD_RPC_DEFAULT, log = console.log, receiptWaitMs = 90_000, settings = cashcatQuoteSettings() }) {
  // Signs only for our own service (or the explicit override), checked here as
  // well as by the caller, so no other caller can point this leg elsewhere.
  assertOwnPaidTarget(target, "canary-cashcat-leg", { throwOnRefuse: true });
  const [{ x402Client, x402HTTPClient }, { ExactEvmScheme }, viem] = await Promise.all([
    import("@x402/core/client"), import("@x402/evm/exact/client"), import("viem"),
  ]);
  const { createPublicClient, createWalletClient, http, defineChain, encodeFunctionData, getAddress } = viem;
  const funding = { measured: false };
  const skip = (detail) => ({ kind: "skip", detail, funding });

  // The vendor's spend control is off, as on every client we build
  // (src/x402-spend-controls.js); the policy and hooks below hold this one to
  // the priced CASHCAT accept and the cap was checked before it signs.
  const signerClient = disableVendorSpendControls(new x402Client());
  const httpClient = new x402HTTPClient(signerClient);

  // 0. The routes, cheapest first, at or above the server's CASHCAT floor.
  let picked = null;
  // Every read and the paid call answer from the target itself: a redirect is
  // never followed (a paid call's 3xx is a failed leg), so no heartbeat mark
  // or signed payment header travels to another host.
  try { picked = cashcatRoutesFrom(await (await synthFetch(`${target}/api/pricing`, { redirect: "manual", signal: AbortSignal.timeout(20_000) })).json()); } catch { picked = null; }
  const routes = picked ? picked.routes : [{ method: "POST", path: CASHCAT_LEG_PATH }];
  if (!routes.length) return skip(`CASHCAT not offered on any flat route within the per-run cap (the server's CASHCAT floor is $${picked.floor})`);

  // 1. The live 402 of a route, and its CASHCAT accept.
  const readOpenapi = openapiReader(target, { fetchImpl: synthFetch });
  const offerOf = async (route) => {
    const u = `${target}${route.path}`;
    const bareInit = route.path === CASHCAT_LEG_PATH ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "cashcat-canary" }) }
      : route.method === "POST" ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" } : { method: "GET" };
    const res = await synthFetch(u, { ...bareInit, redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if (res.status !== 402) return { route, why: `the route answered HTTP ${res.status}, not a 402` };
    let pr;
    try { pr = httpClient.getPaymentRequiredResponse((n) => res.headers.get(n), await res.json().catch(() => undefined)); } catch { return { route, why: "the 402 could not be read" }; }
    return { route, paymentRequired: pr, accept: cashcatAcceptOf(pr), bareInit };
  };
  let offer = await offerOf(routes[0]);
  let fallback = false;
  if (!offer.accept && routes.length > 1) {
    // The server says CASHCAT is quoted, and this route does not carry it:
    // the next route, once.
    let word = null;
    try { word = (await (await synthFetch(`${target}/api/gateway-status`, { redirect: "manual", signal: AbortSignal.timeout(20_000) })).json())?.cashcatQuote?.status ?? null; } catch { word = null; }
    if (word === "ok") {
      log(`      cashcat: ${routes[0].path} carries no CASHCAT accept while cashcatQuote reads ok; trying ${routes[1].path}`);
      offer = await offerOf(routes[1]);
      fallback = true;
    }
  }
  if (!offer.accept) return skip(offer.why ? `CASHCAT not offered (${offer.why})` : "CASHCAT not offered");
  const route = offer.route;
  const paymentRequired = offer.paymentRequired;
  const accept = offer.accept;
  const url0 = `${target}${route.path}`;
  // The paid request: LEG_PATH's own body, else the 402's example input.
  let url = url0, reqInit = offer.bareInit;
  if (route.path !== CASHCAT_LEG_PATH) {
    const input = await resolveReplayableInput(paymentRequired?.extensions?.bazaar?.info?.input || {}, { method: route.method, path: route.path, readOpenapi });
    if (!input) return { kind: "warn", detail: `${route.path}: the 402's example input is shortened and /openapi.json carries no full example; nothing signed`, funding, route: route.path };
    if (route.method === "GET") {
      const q = new URLSearchParams(Object.entries(input.queryParams || {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])).toString();
      url = q ? `${url0}?${q}` : url0;
      reqInit = { method: "GET" };
    } else reqInit = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input.body ?? {}) };
  }
  let amount;
  try { amount = BigInt(String(accept.amount)); } catch { amount = 0n; }
  if (!/^\d+$/.test(String(accept.amount)) || amount <= 0n) return { kind: "page", detail: `the CASHCAT accept names an unreadable amount ${JSON.stringify(accept.amount)}; nothing signed`, funding };

  // 2. The treasury the service publishes for 4663.
  let manifest = null;
  try { manifest = await (await synthFetch(`${target}/.well-known/x402`, { redirect: "manual", signal: AbortSignal.timeout(20_000) })).json(); } catch { manifest = null; }
  const treasury = treasuryFor(manifest, { resourceUrl: paymentRequired?.resource?.url || null });
  if (!treasury) return { kind: "warn", detail: "the treasury for eip155:4663 could not be read from /.well-known/x402; nothing signed", funding };
  if (lc(accept.payTo) !== lc(treasury)) return { kind: "page", detail: `the CASHCAT accept pays ${accept.payTo}, not the treasury /.well-known/x402 publishes for eip155:4663 (${treasury}); nothing signed`, funding };

  // 3. Our own price, and the cap, before anything is signed or approved.
  const call = jsonRpcCaller(rpcUrl, { timeoutMs: 10_000 });
  let quote;
  try {
    const reader = createPoolReader(call);
    quote = quoteFromReadings(await reader.read(await reader.discover(), settings.twapSeconds), settings);
  } catch (e) { quote = { usdPerToken: null, why: `read failed (${String(e?.message || e).slice(0, 80)})` }; }
  if (!quote.usdPerToken) return skip(`CASHCAT could not be priced from the chain's pools (${quote.why}); nothing signed`);
  const usd = cashcatUsdOf(amount, quote.usdPerToken);
  if (!(usd <= CASHCAT_LEG_MAX_USD)) return { kind: "page", detail: `refused to sign: the CASHCAT accept asks ${amount} units, $${usd} at the pools' price, over the per-run cap $${CASHCAT_LEG_MAX_USD}`, funding };

  // 4. The burner's balances.
  const chain = defineChain({ id: 4663, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const pub = createPublicClient({ chain, pollingInterval: 1_000, transport: http(rpcUrl, { timeout: 15_000 }) });
  const owner = getAddress(account.address);
  const token = getAddress(CASHCAT.address);
  const permit2 = getAddress(PERMIT2_ADDRESS);
  const approveData = encodeFunctionData({ abi: ERC20, functionName: "approve", args: [permit2, approveAmountFor(amount)] });
  let balance, eth, allowance, approveCostWei;
  try {
    [balance, eth, allowance] = await Promise.all([
      pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [owner] }),
      pub.getBalance({ address: owner }),
      pub.readContract({ address: token, abi: ERC20, functionName: "allowance", args: [owner, permit2] }),
    ]);
    const gasPrice = await pub.getGasPrice();
    let gas;
    try { gas = await pub.estimateGas({ account: owner, to: token, data: approveData }); } catch { gas = CASHCAT_APPROVE_GAS_FALLBACK; }
    approveCostWei = gas * gasPrice * CASHCAT_GAS_MARGIN;
  } catch (e) { return skip(`the burner's balances on Robinhood Chain could not be read (${String(e?.message || e).slice(0, 80)}); nothing signed`); }
  const cashcatShort = balance < balanceNeededFor(amount);
  const ethShort = eth < approveCostWei;
  Object.assign(funding, { measured: true, cashcatUsd: cashcatUsdOf(balance, quote.usdPerToken), cashcatShort, ethShort, amount, approveCostWei });
  if (cashcatShort || ethShort) {
    const need = [cashcatShort ? `CASHCAT (holds ${balance} units, a run needs ${balanceNeededFor(amount)})` : null, ethShort ? `ETH (holds ${eth} wei, an approve needs ${approveCostWei})` : null].filter(Boolean).join(" and ");
    return skip(`burner needs CASHCAT/ETH on Robinhood Chain: ${need}`);
  }

  // 5. The one bounded approve, to Permit2 only, when the allowance is short.
  let approveTx = null;
  if (allowance < amount) {
    try {
      const wallet = createWalletClient({ account, chain, transport: http(rpcUrl, { timeout: 15_000 }) });
      approveTx = await wallet.sendTransaction({ to: token, data: approveData });
      log(`      cashcat: approved Permit2 for ${approveAmountFor(amount)} CASHCAT units (about ${CASHCAT_APPROVE_PAYMENTS} payments at this quote); tx: https://robinhoodchain.blockscout.com/tx/${approveTx}`);
      const rc = await pub.waitForTransactionReceipt({ hash: approveTx, timeout: receiptWaitMs });
      if (rc?.status !== "success") return { kind: "warn", detail: `the Permit2 approve ${approveTx} did not succeed (status ${rc?.status}); nothing signed`, funding, approveTx };
    } catch (e) { return { kind: "warn", detail: `the Permit2 approve${approveTx ? ` ${approveTx}` : ""} did not complete (${String(e?.message || e).slice(0, 120)}); nothing signed`, funding, approveTx }; }
  }

  // 6. One payment, signed as a buyer signs it, held to the priced accept.
  const same = (a) => a?.scheme === "exact" && a?.network === ROBINHOOD_CAIP2 && lc(a?.asset) === lc(token) && lc(a?.payTo) === lc(treasury)
    && String(a?.amount) === String(amount) && a?.extra?.assetTransferMethod === "permit2";
  signerClient.register(ROBINHOOD_CAIP2, new ExactEvmScheme(account));
  signerClient.registerPolicy((_v, reqs) => reqs.filter(same));
  signerClient.onBeforePaymentCreation(async ({ selectedRequirements }) => (same(selectedRequirements) ? undefined : { abort: true, reason: "not the priced CASHCAT accept" }));
  signerClient.onAfterPaymentCreation(async ({ paymentPayload }) => {
    const p2 = paymentPayload?.payload?.permit2Authorization;
    if (!p2 || paymentPayload?.payload?.authorization || lc(p2.permitted?.token) !== lc(token) || String(p2.permitted?.amount) !== String(amount)
      || lc(p2.spender) !== lc(X402_EXACT_PERMIT2_PROXY) || lc(p2.witness?.to) !== lc(treasury) || lc(p2.from) !== lc(owner)) {
      throw new Error("signed payment refused before sending: not a Permit2 transfer of the priced amount to the treasury");
    }
  });
  const payload = await signerClient.createPaymentPayload({ ...paymentRequired, accepts: [accept] });
  const paid = await synthFetch(url, { ...reqInit, headers: { ...reqInit.headers, ...httpClient.encodePaymentSignatureHeader(payload) }, redirect: "manual", signal: AbortSignal.timeout(60_000) });
  if (paid.status >= 300 && paid.status < 400) {
    return { kind: "page", detail: `the paid call answered HTTP ${paid.status} (a redirect), which was not followed: nothing was paid to another address`, funding, approveTx, route: route.path, fallback };
  }
  const body = await paid.json().catch(() => ({}));
  if (paid.status !== 200 || !body || typeof body !== "object" || (route.path === CASHCAT_LEG_PATH && typeof body.hex !== "string")) {
    let reason = null;
    for (const name of ["payment-response", "x-payment-response"]) {
      const h = paid.headers.get(name);
      if (!h) continue;
      try { const r = JSON.parse(Buffer.from(h, "base64").toString("utf8")); if (r?.success === false) reason = r.errorReason || r.errorMessage || null; } catch { /* unread */ }
    }
    if (reason === null) { try { reason = JSON.parse(Buffer.from(paid.headers.get("payment-required") || "", "base64").toString("utf8"))?.error ?? null; } catch { /* unread */ } }
    const kind = cashcatPaidVerdict({ status: paid.status, reason });
    return { kind, detail: paid.status === 402 ? `did NOT settle (HTTP 402, payer ${owner}) - reason: ${JSON.stringify(reason)}` : `HTTP ${paid.status} ${JSON.stringify(body).slice(0, 120)}`, funding, approveTx, route: route.path, fallback };
  }
  let receipt = null;
  try { receipt = JSON.parse(Buffer.from(paid.headers.get("payment-response") || paid.headers.get("x-payment-response") || "", "base64").toString("utf8")); } catch { receipt = null; }
  const tx = typeof receipt?.transaction === "string" && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction) ? receipt.transaction : null;
  if (receipt?.success !== true || receipt?.network !== ROBINHOOD_CAIP2 || !tx) {
    return { kind: "page", detail: `answered 200 but its receipt does not name a settled eip155:4663 transaction (${JSON.stringify(receipt).slice(0, 160)})`, funding, approveTx };
  }
  let mined = null;
  try { mined = await pub.waitForTransactionReceipt({ hash: tx, timeout: receiptWaitMs }); } catch { mined = null; }
  if (!mined) return { kind: "warn", detail: `settled ${tx}, but its receipt could not be read on chain to prove the transfer`, funding, approveTx, payTx: tx };
  if (!transferProven(mined, { token, owner, to: treasury, amount })) {
    return { kind: "page", detail: `settled ${tx}, but that transaction does not move exactly ${amount} CASHCAT units from ${owner} to the treasury ${treasury}`, funding, approveTx, payTx: tx };
  }
  return { kind: "ok", detail: `settled ${amount} CASHCAT units ($${usd.toFixed(6)} at the pools' price) for ${route.path}${fallback ? " (the second route tried)" : ""} on Robinhood Chain to the treasury (payer ${owner})`, funding, approveTx, payTx: tx, route: route.path, fallback };
}
