// Payability check: buy ONE call from an x402 seller and report what happened.
//
// WHY (2026-09-11). Three sellers wrote to us in one week because their
// endpoints looked healthy and nobody was paying them, and in each case the
// answer was only visible from OUTSIDE: one advertised the wrong EIP-712
// domain name on its Base accept, so every stock buyer's signature recovered
// to nobody and nothing had settled for a month; one had a live 402 that
// disagreed with its own manifest; one was fine and had simply never been
// tried. We answered each by hand with scripts/external-seller-probe.js - a
// dispatch-only script that pays one call from the spending wallet and prints
// the raw legs. This is that script as a product: the seller-facing twin of
// seller-dossier, which reports what we already KNOW. This one goes and finds
// out, right now, with real money.
//
// WHAT IT RETURNS: the bare 402 decoded (accepts, payTo, asset, price, and the
// chain-truth verdict on the accept's EIP-712 domain name), whether the signed
// payment was accepted, the settle receipt and transaction, a bounded slice of
// the response body, and the wall time of each leg - then sentence FLAGS, no
// score. Every field is something we observed in this call; nothing is
// inferred from the index.
//
// MONEY. The upstream is the seller's own price, capped by `maxUsd` (default
// DEFAULT_MAX_USD, hard ceiling MAX_SPEND_USD) and re-checked by payX402 against the
// accept it actually signs, so a seller cannot quote one price and charge
// another. WE PAY NO GAS: the EIP-3009 transfer is broadcast by the SELLER's
// facilitator, not by us (an earlier draft of this comment said "plus Base
// gas" and was wrong). So the per-check cap keeps the margin rule.
//
// WHY A CALLER CANNOT FARM US - stated with its precondition, because the
// first version of this paragraph quietly assumed the part that can fail.
// Pointing the tool at your own endpoint to collect our payment loses money
// for the attacker ONLY IF our own payment settles: they pay the tool price to
// receive at most the per-check cap. The state worth naming is the one where it does NOT settle -
// @x402/express runs this handler and settles afterwards, so a buyer whose
// payment verifies and then fails to settle gets each check free. Four things
// bound that, and the 2026-09-11 review exists because three of them were
// named here before they were actually bound:
//   - the settle-failure breaker runs BEFORE this handler for every
//     wallet-only slug and refuses after a few failures per window;
//   - the Base wallet's rolling daily ceiling bounds a caller who rotates
//     wallets or IPs, which is what defeats every per-payer guard;
//   - the per-call cap is enforced against the accept actually SIGNED, not
//     against the probe's 402 (they can differ - the seller writes both);
//   - the handler is EVM-exact only and deadline-bounded, so it cannot outlive
//     the buyer's own authorization and turn a slow seller into a free check.
// The target must also pass the SSRF guard and answer a real 402. The seller's
// response body is third-party text, so it is truncated and marked untrusted.
import { capByCeiling } from "../run-ceiling.js";
import { limiterKey } from "../rate-limit.js";
import { RELAY_HEADER } from "../own-origin-only.js";
import { markUntrusted } from "./provenance.js";
import { evmCredentialBudgetMs, sellerSettleableMs, evmSellerSignBy, EVM_SELLER_ALLOWANCE_MS } from "../evm-validity.js";
import { maySpend as realMaySpend, noteSpend as realNoteSpend, adjustSpend as realAdjustSpend, reserveSpend as realReserveSpend, composeReserve, spendRefusalFields } from "../external-spend-guard.js";
import { usdcDomainVerdict, usdcDomainMismatchDetail } from "../evm-usdc-domain.js";
import { payerFromRequest } from "../payer.js";
import { live402Verdict } from "../seller-accept-warnings.js";
import { acceptsFromLive402, acceptsOfChallenge, challengeFromLive402, quoteFromAccepts } from "../x402-live-quote.js";
import { readTextCapped } from "../capped-body.js";
import { cachedSpendingWalletStatus, spendingWalletReadsLow, walletLowMessage } from "./route-execute.js";
import { notChargedOn } from "../not-charged.js";
import { handOffFamilyOf, handOffFamilyOfEndpoint } from "../capability-gaps.js";
import { routeExcludedCategory } from "../route-category.js";
import { peopleDataBarred } from "../router-people-delivery.js";

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

/** Hard ceiling on what one check may spend upstream, whatever `maxUsd` asks
 *  for. This keeps the worst case inside the margin rule
 *  even when a caller asks for the maximum. */
export const MAX_SPEND_USD = 0.02;
const DEFAULT_MAX_USD = 0.01;
const BODY_SLICE = 2000;
const PROBE_TIMEOUT_MS = 15_000;
// The unpaid call's body is read to decode a v1 402 and to show a slice. The
// URL is the caller's choice, so the body's size is too: it is streamed and
// reading stops here, whatever the endpoint sends.
const BARE_BODY_MAX_BYTES = 256 * 1024;
const PAY_TIMEOUT_MS = 45_000;
// The whole handler's budget, threaded into the payer as both its per-fetch
// timeout and its refusal wait (2026-09-11 review).
//
// Where the worst case actually comes from, measured rather than assumed: NOT
// the refusal wait. On Base that wait is already capped near 35 s, because
// capEvmValidity caps the signed validBefore at SOR_REFUSAL_WINDOW_S and the
// check polls to that absolute deadline; the 90 s SOR_REFUSAL_MAX_WAIT_MS
// default is only live on Solana, and this route is Base-pinned. The ~150 s
// comes from payX402 running THREE sequential 45 s fetches (the bare 402, the
// paid retry, the X-PAYMENT-by-name resend) after our own 15 s probe. Passing
// the remaining budget bounds all of them.
//
// Why it matters: settlement runs AFTER the handler, so a handler that outlives
// the buyer's authorization means we paid the seller and nobody paid us. The
// realistic case is not an attacker, it is a SLOW HONEST SELLER answering 200
// at 30 to 60 s - the same shape as the 69 s scrape that cost us a Tempo leg
// and forced SOR_TEMPO_BUDGET_MS. The structural half of the fix is the
// LONG_RUNNING_SLUGS entry, which stops the paywall advertising rails that
// cannot settle a run this long.
const DEADLINE_MS = 55_000;

/** Accept the shapes a buyer actually types. Returns a validated https URL. */
export function normalizeTarget(raw) {
  const s = String(raw ?? "").trim();
  if (!s) throw bad('"url" is required - the seller endpoint to check, e.g. https://api.example.com/tool');
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { throw bad(`"${s.slice(0, 80)}" is not a URL`); }
  if (u.protocol !== "https:") throw bad("Only https endpoints are checked - an x402 seller that settles real money should not be served over http");
  if (u.username || u.password) throw bad("Credentials in the URL are not accepted");
  return u.toString();
}

/** The decoded 402, or a reason it could not be read. Never throws. */
export function readChallenge({ header, body }) {
  const accepts = acceptsFromLive402({ header, body }) || [];
  if (!accepts.length) return { readable: false, reason: "the 402 carried no accepts we could parse (neither the PAYMENT-REQUIRED header nor the body)", accepts: [] };
  const quote = quoteFromAccepts(accepts) || {};
  return {
    readable: true,
    networks: [...new Set(accepts.map((a) => a?.network).filter((n) => typeof n === "string"))].slice(0, 16),
    priceUsd: quote.price ?? null,
    payTo: typeof quote.payTo === "string" ? quote.payTo.slice(0, 80) : null,
    asset: typeof quote.asset === "string" ? quote.asset.slice(0, 80) : null,
    pricedFrom: quote.network ?? null,
    accepts: accepts.slice(0, 16).map((a) => ({
      scheme: typeof a?.scheme === "string" ? a.scheme.slice(0, 24) : null,
      network: typeof a?.network === "string" ? a.network.slice(0, 60) : null,
      asset: typeof a?.asset === "string" ? a.asset.slice(0, 80) : null,
      payTo: typeof a?.payTo === "string" ? a.payTo.slice(0, 80) : null,
      amount: a?.amount ?? a?.maxAmountRequired ?? null,
      domainName: typeof a?.extra?.name === "string" ? a.extra.name.slice(0, 40) : null,
      // Kept beside the name because the pair, not the name alone, is what
      // separates Circle's Gateway rail from a mistyped token domain.
      verifyingContract: typeof a?.extra?.verifyingContract === "string" ? a.extra.verifyingContract.slice(0, 42) : null,
      // How the accept asks to be paid, when it says (a transfer proved
      // afterwards is a method a stock signer cannot make).
      paymentMethod: (() => { const m = typeof a?.paymentMethod === "string" ? a.paymentMethod : a?.extra?.paymentMethod; return typeof m === "string" ? m.slice(0, 40) : null; })(),
      maxTimeoutSeconds: Number.isFinite(Number(a?.maxTimeoutSeconds)) ? Number(a.maxTimeoutSeconds) : null,
    })),
  };
}

/** The EIP-712 domain verdict for every EVM accept we could judge. A wrong
 *  name is the defect that made a whole catalog unpayable for a month, and it
 *  is readable from the accept alone - see src/evm-usdc-domain.js. */
export function domainFindings(accepts) {
  const out = [];
  for (const a of accepts || []) {
    const v = usdcDomainVerdict({ asset: a.asset, name: a.domainName, verifyingContract: a.verifyingContract, paymentMethod: a.paymentMethod }, a.network);
    if (v.verdict === "unknown") continue;
    out.push({ network: a.network, verdict: v.verdict, advertisedName: v.advertisedName ?? a.domainName, expectedName: v.expectedName, chain: v.chain, ...(v.verifyingContract ? { verifyingContract: v.verifyingContract } : {}), ...(v.paymentMethod ? { paymentMethod: v.paymentMethod } : {}) });
  }
  return out;
}

/** Sentence flags, in the order a seller should act on them. No score: a
 *  number reads as a verdict we did not measure (the dossier's own rule). */
export function payabilityFlags({ bare, challenge, domains, paid, receipt, settled, terms = null }) {
  const flags = [];
  if (bare?.status === 200) flags.push("the endpoint answered 200 to an unpaid call: it is not paywalled, so an x402 buyer never pays for it");
  else if (bare?.status !== 402) flags.push(`an unpaid call answered HTTP ${bare?.status ?? "nothing"}, not 402: a buyer's client sees no payment challenge and stops here`);
  if (bare?.status === 402 && !challenge?.readable) flags.push(`the 402 could not be parsed: ${challenge?.reason}`);
  for (const d of domains || []) {
    if (d.verdict === "wrong_domain") flags.push(`${usdcDomainMismatchDetail(d)} - fix extra.name on the ${d.network} accept`);
    // Not a flag against the seller: a dossier that tells a Gateway seller to
    // "fix" a rail Circle ships would be wrong, and the seller would be right
    // to ignore the whole report after reading it.
    else if (d.verdict === "payment_method_unsupported") flags.push(`${usdcDomainMismatchDetail(d)} - offer the exact scheme (a signed authorization the facilitator settles) on the ${d.network} accept`);
    else if (d.verdict === "gateway_batched") flags.push(`${usdcDomainMismatchDetail(d)} - a stock-buyer router (this one included) will skip the ${d.network} accept until it speaks the rail; offering one plain EIP-3009 accept beside it makes you payable by both`);
  }
  // What a stock client refuses, by the free seller check's own judgment. Our
  // payer can be more lenient, so a paid call does not clear these. A token
  // name already flagged above is not said twice.
  if (terms?.canPay === false) {
    const said = (domains || []).some((d) => d.verdict === "wrong_domain" || d.verdict === "payment_method_unsupported");
    for (const w of terms.warnings.filter((x) => x.stops && !(said && ["extra.name", "extra.version", "paymentMethod"].includes(x.field))).slice(0, 5)) flags.push(`a stock x402 client cannot pay this 402: ${w.option ? `option ${w.option}, ` : ""}${w.field} ${w.message}`);
  }
  if (challenge?.readable && challenge.priceUsd == null) flags.push("the accepts carry no amount we could price: a buyer that checks the quote before paying cannot");
  if (paid && paid.status === 402) flags.push("the signed payment was refused and the route answered 402 again: the credential your gate rejected is the one a stock client produces");
  else if (paid && paid.status >= 400) flags.push(`the paid call answered HTTP ${paid.status}: the payment was accepted or not, but the buyer got no result`);
  if (settled === false && paid?.status === 200) flags.push("the call answered 200 with no settlement receipt: the buyer was served for free, which is money you are not collecting");
  if (settled && paid?.status === 200 && !flags.length) flags.push("a stock buyer can pay this endpoint and get a result: nothing to fix");
  return flags;
}

/** The descriptions a 402 carries about what it sells (v2 `resource`, v1 accepts). */
export function challengeDescriptions({ header, body } = {}) {
  const c = challengeFromLive402({ header, body });
  if (!c) return [];
  return [c.resource?.description, c.resource?.name, c.description, ...(acceptsOfChallenge(c) || []).slice(0, 4).map((a) => a?.description)].filter((d) => typeof d === "string" && d.trim());
}

/** Why this check never pays an endpoint, or null. The rules route-execute
 *  applies before it buys: a job the router hands off (messages, calls and mail
 *  to people; data whose source bars resale) and personal data about people.
 *  Read from the index's listings of the URL when it has any, and from what the
 *  endpoint's path and its own 402 say. */
export function notCoveredReason({ url, listings = [], descriptions = [] }) {
  const family = listings.map((t) => handOffFamilyOf(t)).find(Boolean)
    || handOffFamilyOfEndpoint({ path: listings.length ? "" : new URL(url).pathname, descriptions });
  if (family) return family.handOff;
  if (listings.some((t) => routeExcludedCategory(t) !== null) || peopleDataBarred(url)) return "the router does not buy personal data about individuals";
  return null;
}

/** Deps are injectable so the whole flow is testable offline with a stub
 *  seller; the defaults are the real spend guard, the real payer and the real
 *  SSRF-guarded fetch. */
export function buildSellerPayabilityTool({
  pay, spendChain = "base", fetchImpl, assertPublicUrl, now = () => Date.now(),
  maySpend = realMaySpend, noteSpend = realNoteSpend, adjustSpend = realAdjustSpend, reserveSpend = null,
  spendingWalletStatus = cachedSpendingWalletStatus, listingsOf = () => [],
} = {}) {
  async function handler(input, req) {
    const url = normalizeTarget(input?.url);
    const method = String(input?.method ?? "POST").toUpperCase();
    if (!["GET", "POST"].includes(method)) throw bad('"method" must be GET or POST - a payability check never sends a verb that could mutate the seller');
    let body;
    if (input?.body !== undefined) {
      if (input.body === null || typeof input.body !== "object" || Array.isArray(input.body)) throw bad('"body" must be a JSON object (the input the seller\'s route expects)');
      body = input.body;
    }
    const asked = input?.maxUsd === undefined ? DEFAULT_MAX_USD : Number(input.maxUsd);
    if (!Number.isFinite(asked) || asked <= 0) throw bad('"maxUsd" must be a positive number of dollars');
    if (asked > MAX_SPEND_USD) throw bad(`"maxUsd" is capped at $${MAX_SPEND_USD} per check - a seller quoting above that is not checked here (the check costs $0.10 and cannot carry more)`);
    const maxUsd = asked;

    // SSRF before anything: paying an arbitrary URL is egress abuse with a
    // wallet attached, so resolve and refuse a private target up front. The
    // payer re-guards and pins the connection before it signs.
    try { await assertPublicUrl(url); } catch { throw bad("That URL resolves to a private or blocked address", 400); }

    // The wallet's daily ceiling, the same guard route-execute books against.
    // Keyed on the chain, so this tool cannot walk past the day's bound even
    // if every caller asks at once.
    // Key the buyer in, exactly as route-execute does. A null payer takes the
    // guard's "not attributable" branch (external-spend-guard.js), so the
    // per-payer unsettled ceiling is skipped entirely and the spend carries no
    // operator attribution.
    //
    // HONEST SCOPE, from the 2026-09-11 review: this is consistency and
    // attribution, NOT a money hole, and the first draft of this comment
    // overstated it. The real bounds on an uncharged spend here were already
    // in place and still are - the settle-failure breaker runs BEFORE this
    // handler for every wallet-only slug and refuses after a few failures per
    // window, and the Base wallet's daily chain ceiling is what actually bounds
    // a caller rotating wallets or IPs. The per-payer ceiling is far above one
    // check's cap, so it alone would refuse only after many calls.
    // Keep it anyway: it costs three lines, it puts this route in
    // exposureSnapshot() beside route-execute, and it is the bound that starts
    // mattering the moment the cap is raised or the breaker is retuned.
    //
    // Tempo buyers have no x402 header (the gate strips it), hence the
    // fallback chain; the IP last so nobody is unkeyed. The Tempo key is the
    // sender the gate VERIFIED (null when unproven, so the IP applies), never
    // the credential's client-supplied `source`.
    const spendPayer = payerFromRequest(req)
      || (req?.mppTempoSender ? `tempo:${req.mppTempoSender}` : null)
      || (req?.ip ? `ip:${limiterKey(String(req.ip))}` : null);
    // Check and book in one step; injected maySpend/noteSpend (tests) compose into the same shape.
    const reserve = reserveSpend || (maySpend === realMaySpend && noteSpend === realNoteSpend ? realReserveSpend : composeReserve(maySpend, noteSpend));
    const allowed = await reserve(spendPayer, maxUsd, { chain: spendChain });
    if (!allowed?.ok) {
      throw Object.assign(bad(allowed?.code === "wallet_daily_ceiling"
        ? "The Base spending wallet has reached its daily ceiling; payability checks resume tomorrow (nobody was charged)"
        : "Upstream spend is paused right now; try again shortly (nobody was charged)", 429), spendRefusalFields(allowed));
    }
    const spendHandle = allowed.handle ?? null;
    // server.js resolves this on the post-settlement finish hook; without it
    // the worst-case booking stands for the whole window whatever happened.
    if (spendHandle && req && typeof req === "object") req.__externalSpend = spendHandle;

    const t0 = now();
    // The paid leg's deadline is DEADLINE_MS, or sooner when the buyer's own
    // EVM authorization ends first (its validBefore less the facilitator's
    // settle rule and a margin, src/evm-validity.js): a paid leg that outlives
    // it has paid a seller for a payment that can no longer settle. A short
    // window gets a shorter paid leg; a stock client (300 s) keeps the full
    // 55 s. The unpaid call spends nothing and keeps its own timeout, and the
    // seller is paid only if enough of the window is left after it (below).
    const credentialMs = evmCredentialBudgetMs(req, { nowMs: t0 });
    const deadlineMs = credentialMs != null && credentialMs < DEADLINE_MS ? Math.max(0, credentialMs) : DEADLINE_MS;
    // LEG 1: the bare call. What a buyer's client sees before it pays.
    let bare = { status: null, error: null };
    let challenge = { readable: false, reason: "no 402 was returned" };
    let descriptions = [], terms = null;
    try {
      const res = await fetchImpl(url, {
        method,
        // Marked as a relay of a caller-chosen URL (both legs), so this
        // server's own-origin-only routes refuse it as they refuse a page on
        // another site (src/own-origin-only.js).
        headers: { Accept: "application/json", [RELAY_HEADER]: "1", ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(capByCeiling(PROBE_TIMEOUT_MS)),
      });
      const text = await readTextCapped(res, BARE_BODY_MAX_BYTES).catch(() => "");
      bare = { status: res.status, contentType: (res.headers.get("content-type") || "").slice(0, 80) || null, error: null };
      if (res.status === 402) challenge = readChallenge({ header: res.headers.get("payment-required"), body: text.slice(0, 64_000) });
      if (res.status === 402) descriptions = challengeDescriptions({ header: res.headers.get("payment-required"), body: text.slice(0, 64_000) });
      if (res.status === 402 && challenge.readable) {
        let parsed; try { parsed = JSON.parse(text.slice(0, 64_000)); } catch { /* not JSON: the header alone */ }
        terms = live402Verdict({ header: res.headers.get("payment-required") || undefined, body: parsed && typeof parsed === "object" ? parsed : undefined, headersKnown: true });
      }
      bare.bodySlice = text.slice(0, 400);
    } catch (e) {
      bare = { status: null, error: String(e?.message || e).slice(0, 120) };
    }
    const bareMs = now() - t0;

    const domains = challenge.readable ? domainFindings(challenge.accepts) : [];

    // LEG 2: pay it, but only when the first leg says a payment is possible
    // and the quote is inside the cap. A 200 or an unreadable challenge means
    // there is nothing to buy, and we never spend to learn that twice.
    let paid = null, receipt = null, settled = null, result = null, payError = null, payMs = null;
    const quoted = challenge.readable ? challenge.priceUsd : null;
    const payable = bare.status === 402 && challenge.readable;
    const overCap = payable && quoted != null && quoted > maxUsd;
    if (payable && !overCap) {
      // Never paid: what route-execute hands off, whoever asks for the check.
      const notCovered = notCoveredReason({ url, listings: listingsOf(url, method) || [], descriptions });
      if (notCovered) {
        adjustSpend(spendHandle, 0);
        throw bad(`The payability test does not cover this kind of seller: ${notCovered}. The seller was not paid.${notChargedOn(req)}`, 409);
      }
      // The seller is paid only while the buyer's authorization can still
      // settle after it answers; otherwise nothing is signed and nothing is
      // charged (504), and the day's booking is given back.
      const settleableMs = sellerSettleableMs(req, { nowMs: now() });
      if (settleableMs != null && settleableMs < EVM_SELLER_ALLOWANCE_MS) {
        adjustSpend(spendHandle, 0);
        throw bad(`Too little of your payment authorization's life is left to pay the seller and still settle this check (EVM credentials expire at their validBefore, and must still be valid 6 s after the check ends). Nothing was spent.${notChargedOn(req)} Retry with a fresh authorization: a stock client signs 300 s ahead.`, 504);
      }
      // Nothing is signed from a wallet that reads low (a cached reading).
      if (spendChain === "base" && await spendingWalletReadsLow(spendingWalletStatus)) {
        adjustSpend(spendHandle, 0);
        throw bad(walletLowMessage(req), 503);
      }
      const t1 = now();
      try {
        const out = await pay(url, {
          maxAtomic: BigInt(Math.round(maxUsd * 1e6)),
          method,
          headers: { [RELAY_HEADER]: "1" },
          ...(method === "POST" ? { body: body ?? {} } : {}),
          chain: spendChain,
          // Both bounds carry the request's REMAINING budget, so no leg of the
          // payer can push the handler past its deadline.
          timeoutMs: Math.max(1_000, Math.min(PAY_TIMEOUT_MS, deadlineMs - (now() - t0))),
          refusalMaxWaitMs: Math.max(0, deadlineMs - (now() - t0)),
          ...(evmSellerSignBy(req, { nowMs: now() }) != null ? { signBy: evmSellerSignBy(req, { nowMs: now() }) } : {}),
        });
        paid = { status: 200 };
        receipt = out?.receipt ?? null;
        settled = !!(receipt && (receipt.success === true || receipt.transaction || receipt.tx));
        result = typeof out?.result === "string" ? out.result.slice(0, BODY_SLICE) : JSON.stringify(out?.result ?? null).slice(0, BODY_SLICE);
        // Correct the day's booking down to what we ACTUALLY SIGNED, which is
        // `out.quote.usd` - never `quoted`, which came from LEG 1's 402.
        // payX402 issues its own bare request and signs whatever THAT 402
        // names, and the seller writes both responses: a cheap probe quote
        // beside an expensive paying quote would have booked ~nothing against
        // the wallet's daily ceiling while the real money left. That is the
        // ratchet adjustSpend's own docstring warns about - one
        // seller-controlled document setting our debt ceiling - and it is
        // worse here than the route-execute case it was written for, because
        // the number came from a DIFFERENT response than the one paid.
        const signedUsd = Number(out?.quote?.usd);
        if (Number.isFinite(signedUsd)) adjustSpend(spendHandle, signedUsd);
      } catch (e) {
        // payX402's own refusals carry a statusCode; a 402 means the seller
        // rejected the credential a stock client produces, which is the
        // single most useful thing this check can tell a seller.
        payError = String(e?.message || e).slice(0, 300);
        // A paid request that got no answer has no status to report.
        paid = { status: e?.paidUnanswered === true ? null : e?.statusCode === 402 || /refused the payment/i.test(payError) ? 402 : (e?.statusCode ?? null) };
        settled = false;
        // Nothing was signed unless the payer says it committed, so give the
        // day's budget back rather than holding the worst case for the window.
        // A committed attempt keeps what it signed (`signedUsd`), the most
        // the credential can move.
        if (e?.committed !== true) adjustSpend(spendHandle, 0);
        else if (e?.signedUsd != null && Number.isFinite(Number(e.signedUsd))) adjustSpend(spendHandle, Number(e.signedUsd));
      }
      payMs = now() - t1;
    } else {
      // No payment was attempted at all - a 200, a non-402, an unreadable
      // challenge or an over-cap quote. This is the COMMON outcome for a tool
      // whose job is diagnosing sellers, and the worst-case booking would
      // otherwise hold the per-check cap against the chain's day for the full window on every
      // such check, quietly starving route-execute and attest.
      adjustSpend(spendHandle, 0);
    }

    const flags = payabilityFlags({ bare, challenge, domains, paid, receipt, settled, terms });
    if (paid && paid.status !== 200 && deadlineMs < DEADLINE_MS) flags.unshift(`this check ran inside your payment authorization's remaining life (about ${Math.round(deadlineMs / 1000)} s of the usual ${DEADLINE_MS / 1000} s), so a slow seller may have been cut short - sign a longer window (a stock client signs 300 s ahead) to give it the full time`);
    if (overCap) flags.unshift(`the seller quotes $${quoted}, above the $${maxUsd} cap this check was asked to spend, so no payment was attempted - raise maxUsd (up to $${MAX_SPEND_USD}) to buy it`);

    return markUntrusted({
      url,
      method,
      checkedAt: new Date(now()).toISOString(),
      payable: paid?.status === 200 && settled === true,
      unpaidCall: { status: bare.status, contentType: bare.contentType ?? null, error: bare.error, ms: bareMs, bodySlice: bare.bodySlice ?? null },
      challenge,
      domainFindings: domains,
      payment: paid
        ? { attempted: true, status: paid.status, settled, error: payError, ms: payMs, receipt: receipt ? { network: receipt.network ?? null, payer: receipt.payer ?? null, transaction: receipt.transaction ?? receipt.tx ?? null, success: receipt.success ?? null } : null }
        : { attempted: false, reason: overCap ? "quote above the cap" : bare.status === 402 ? "the 402 could not be parsed" : "the endpoint did not answer 402", settled: null },
      responseSlice: result,
      flags,
    });
  }

  return {
    route: "POST /api/seller-payability",
    name: "x402 seller payability check",
    slug: "seller-payability",
    aliases: ["payability-check", "can-i-pay-this", "seller-payment-check", "x402-payability"],
    category: "x402",
    // Pays the seller from our own Base wallet inside the handler, before the
    // buyer's payment settles. Read by spendsBeforeSettlement.
    spendsOwnWallet: true,
    // Buys from an outside seller with our wallet: sold for a wallet payment only,
    // never for prepaid credits or a card (src/third-party-routes.js).
    paysThirdPartySeller: true,
    price: "$0.10",
    description:
      "Buy one call from an x402 seller endpoint right now and report exactly what happened: the unpaid call's status, the 402 decoded (accepts, chains, payTo, asset, price), whether the accept's EIP-712 domain name matches the token it names (the defect that silently makes a whole catalog unpayable), whether a stock client's signed payment was accepted, the settlement receipt and transaction, a slice of the response body, and the time each leg took. Ends in written flags, never a score. This is the live counterpart to seller-dossier, which reports what we already know: this one spends real USDC from our own wallet to find out. Point it at your own endpoint before you launch, or at a seller you are about to route money to. Up to $0.02 of the seller's price per check.",
    tags: ["x402", "seller", "payability", "payment", "402", "check", "verify", "settlement", "debug", "pre-launch",
      "is my endpoint payable", "why is nobody paying me", "test my x402 endpoint", "can an agent pay this", "eip-712", "domain"],
    discovery: {
      bodyType: "json",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "The seller endpoint to check (https), e.g. https://api.example.com/tools/summarize" },
          method: { type: "string", description: "GET or POST (default POST) - never a verb that could mutate the seller" },
          body: { type: "object", description: "Optional JSON body the seller's route expects (POST only)" },
          maxUsd: { type: "number", description: `Most to spend on the seller's own price, default ${DEFAULT_MAX_USD}, capped at ${MAX_SPEND_USD}` },
        },
        required: ["url"],
      },
      // The documented example points at a route on THIS host, and that is
      // deliberate twice over. A placeholder host answers no 402, so the tool
      // refused its own example 400 before any payment - the one tool in the
      // catalog that could not demonstrate itself (found 2026-09-11 when a
      // registration sweep tried to buy it). And the standing rule keeps
      // third-party hostnames out of committed text, so the only live seller
      // this file may name is us. /api/hash is $0.001, pure CPU and always up,
      // so the example is a HEALTHY seller end to end: a real 402 decoded, a
      // real signature, a real settlement, and flags that say nothing to fix.
      input: { url: "https://agent402.tools/api/hash", method: "POST", body: { text: "hello" } },
      output: {
        example: {
          url: "https://agent402.tools/api/hash",
          method: "POST",
          checkedAt: "2026-09-11T02:00:00.000Z",
          payable: true,
          unpaidCall: { status: 402, contentType: "application/json", error: null, ms: 180, bodySlice: "{}" },
          challenge: { readable: true, networks: ["eip155:8453"], priceUsd: 0.01, payTo: "0x…", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", pricedFrom: "eip155:8453", accepts: [] },
          domainFindings: [{ network: "eip155:8453", verdict: "matches", advertisedName: "USD Coin", expectedName: "USD Coin", chain: "Base" }],
          payment: { attempted: true, status: 200, settled: true, error: null, ms: 2400, receipt: { network: "eip155:8453", payer: "0x…", transaction: "0x…", success: true } },
          responseSlice: "{\"summary\":\"…\"}",
          flags: ["a stock buyer can pay this endpoint and get a result: nothing to fix"],
        },
      },
    },
    handler,
  };
}
