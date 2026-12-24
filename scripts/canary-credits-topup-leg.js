// The paid canary's credits top-up leg: one $2 pack added to a credits key of
// our own, paid in a stablecoin on Tempo over MPP
// (POST /api/credits/purchases, src/credits-purchase.js), when and only when
// production serves that route.
//
// The key is CANARY_CREDITS_KEY, an Actions secret (never printed). Its key
// id is listed in the server's OWN_CREDITS_KEY_IDS, so the purchase is booked
// internal like every other payment of ours and no public figure counts it.
// The payer is the canary's burner, which already holds the Tempo token the
// per-call Tempo leg pays with.
//
// The leg, in order:
//   1. No key configured: skipped, nothing recorded.
//   2. The request without a terms version. 404: the route is switched off,
//      skipped. 503 "closed": credits are not on sale, skipped. Its 400 names
//      the current terms version, which the next request accepts.
//   3. The request with the pack and the terms version. 409 "balance_cap":
//      the key has no room for the pack, skipped. Any other refusal of the
//      key warns (the key is ours to keep eligible).
//   4. The 402's tempo charge challenge for the token the burner holds must
//      name this server's published receiving address (/.well-known/x402
//      payment.x402.payTo, or CANARY_TEMPO_PAYTO), Tempo mainnet and exactly
//      the pack's price. Anything else pages: money asked for wrongly, and
//      nothing is signed.
//   5. One signed transaction, sent once with the same Idempotency-Key. 200
//      "credited" is the proof. 202 is read at the purchase's status URL
//      until it settles. A payment that arrived and was not credited pages; a
//      payment that was never sent warns.
// The paid request is never sent twice with a new signature: the same
// Idempotency-Key returns the same purchase.
import { randomUUID } from "node:crypto";
import { Challenge } from "mppx";
import { withConnRetry } from "./lib/conn-retry.js";

export const TOPUP_LEG_PATH = "/api/credits/purchases";
export const TOPUP_LEG_PACK = "credits-2";
export const TOPUP_LEG_USD = 2;
export const TOPUP_LEG_CHAIN_ID = 4217;
export const TOPUP_LEG_POLL_MS = 5000;
export const TOPUP_LEG_POLLS = 36;
const DECIMALS = 6;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const KEY_RE = /^a402_[A-Za-z0-9_-]{32,64}$/;
const lower = (s) => String(s || "").toLowerCase();

/** The canary's credits key from CANARY_CREDITS_KEY, or null. Never printed. */
export function canaryCreditsKey(env = process.env) {
  const raw = String(env.CANARY_CREDITS_KEY || "").trim();
  return KEY_RE.test(raw) ? raw : null;
}

/** The tempo charge challenges in a WWW-Authenticate value. */
export function topupChallengesOf(www) {
  if (!www) return [];
  try { return Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": String(www) })).filter((c) => c.method === "tempo" && c.intent === "charge"); }
  catch { return []; }
}

/** Why a purchase challenge is not one the canary may pay, or null. Pure. */
export function topupChallengeRefusal(ch, { payTo, usd = TOPUP_LEG_USD } = {}) {
  const r = ch?.request || {};
  const d = r.methodDetails || {};
  if (!ADDRESS_RE.test(String(payTo || "")) || lower(r.recipient) !== lower(payTo)) return "the top-up challenge's recipient is not the server's published receiving address";
  if (Number(d.chainId) !== TOPUP_LEG_CHAIN_ID) return "the top-up challenge is not on Tempo mainnet";
  if (d.feePayer) return "the top-up challenge asks for fee sponsorship the server does not offer";
  if (!/^\d+$/.test(String(r.amount || "")) || BigInt(r.amount) !== BigInt(Math.round(usd * 10 ** DECIMALS))) return "the top-up challenge's amount is not exactly the pack's price";
  return null;
}

/**
 * Run the leg. Returns { kind: skip|ok|warn|page, detail }.
 * `credentialOf(challenge)` signs one transaction for the challenge and
 * returns the `Payment ...` credential (the canary's capped Tempo client);
 * `currencies` are the token addresses the payer holds, in order of preference.
 */
export async function runCreditsTopupLeg({ target, fetchImpl = fetch, keyOf = () => canaryCreditsKey(), credentialOf, currencies = [], env = process.env, log = console.warn, retryPauseMs = 500, pollMs = TOPUP_LEG_POLL_MS, polls = TOPUP_LEG_POLLS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), idempotencyKey = `canary-${randomUUID()}` } = {}) {
  const key = keyOf();
  if (!key) return { kind: "skip", detail: "no canary credits key configured" };
  const url = `${target}${TOPUP_LEG_PATH}`;
  const headers = { "content-type": "application/json", "X-Api-Key": key, "Idempotency-Key": idempotencyKey };
  // An unpaid request, retried once on a transport reset (never the paid one).
  const unpaid = (body, what) => withConnRetry(() => fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body) }), {
    pauseMs: retryPauseMs,
    onRetry: (e) => log(`      credits-topup: connection reset before an answer on the ${what} (${e?.cause?.code || e?.code || e?.message}); one retry`),
  });
  const jsonOf = async (res) => { try { return await res.json(); } catch { return {}; } };

  const first = await unpaid({ pack: TOPUP_LEG_PACK }, "terms read");
  const firstBody = await jsonOf(first);
  if (first.status === 404) return { kind: "skip", detail: "the top-up route is not served (switched off)" };
  if (first.status === 503 && firstBody.code === "closed") return { kind: "skip", detail: "credits are not on sale" };
  if (first.status !== 400 || firstBody.code !== "terms_version" || typeof firstBody.termsVersion !== "string") return { kind: "warn", detail: `the request without a terms version answered ${first.status}${firstBody.code ? ` (${String(firstBody.code).slice(0, 40)})` : ""}, not the terms version` };
  const body = { pack: TOPUP_LEG_PACK, terms: firstBody.termsVersion };

  const offer = await unpaid(body, "unpaid 402 read");
  const offerBody = await jsonOf(offer);
  if (offer.status === 409 && offerBody.code === "balance_cap") return { kind: "skip", detail: "the canary's key has no room for the pack" };
  if (offer.status !== 402) return { kind: "warn", detail: `the unpaid request answered ${offer.status}${offerBody.code ? ` (${String(offerBody.code).slice(0, 40)})` : ""}${offerBody.reason ? ` ${String(offerBody.reason).slice(0, 40)}` : ""}, not 402` };
  const offered = topupChallengesOf(offer.headers.get("www-authenticate"));
  const wanted = currencies.map(lower);
  const ch = offered.find((c) => wanted.includes(lower(c.request?.currency)));
  if (!ch) return { kind: "warn", detail: "the 402 offers no tempo charge challenge in a token the canary holds" };

  let payTo = String(env.CANARY_TEMPO_PAYTO || "").trim();
  if (!payTo) {
    try {
      const m = await (await withConnRetry(() => fetchImpl(`${target}/.well-known/x402`), { pauseMs: retryPauseMs })).json();
      payTo = typeof m?.payment?.x402?.payTo === "string" ? m.payment.x402.payTo : "";
    } catch { payTo = ""; }
    if (!ADDRESS_RE.test(payTo)) return { kind: "warn", detail: "the server's published receiving address could not be read; nothing signed" };
  }
  const refusal = topupChallengeRefusal(ch, { payTo });
  if (refusal) return { kind: "page", detail: refusal };

  let credential;
  try { credential = await credentialOf(ch); }
  catch (e) { return { kind: "warn", detail: `no transaction was signed (funding or the chain): ${String(e?.message || e).slice(0, 120)}` }; }
  if (!/^Payment /.test(String(credential || ""))) return { kind: "warn", detail: "the client produced no Payment credential; nothing sent" };

  // What a purchase's answer means for the leg.
  const verdictOf = (b) => {
    if (b?.status === "credited") return { kind: "ok", detail: `one $${TOPUP_LEG_USD} pack credited to our own key`, purchase: b.id };
    if (b?.status === "failed") return { kind: "warn", detail: `the purchase ended not charged (${String(b.reason || "not_paid").slice(0, 40)})` };
    if (b?.status === "refund_owed" || b?.status === "held") return { kind: "page", detail: `a top-up payment arrived and was not credited (${b.status})` };
    return null;
  };
  let paid;
  try { paid = await fetchImpl(url, { method: "POST", headers: { ...headers, Authorization: credential }, body: JSON.stringify(body) }); }
  catch (e) { paid = null; log(`      credits-topup: the paid request got no answer (${String(e?.cause?.code || e?.code || e?.message).slice(0, 60)}); reading the purchase's state`); }
  const paidBody = paid ? await jsonOf(paid) : {};
  if (paid && paid.status === 200) {
    const v = verdictOf(paidBody);
    if (v) return v.kind === "ok" && !paid.headers.get("payment-receipt") ? { kind: "page", detail: "the credited top-up's 200 carries no Payment-Receipt" } : v;
    return { kind: "page", detail: "the paid request answered 200 without a credited purchase" };
  }
  if (paid && paid.status === 402) return { kind: "warn", detail: `the signed transaction was refused before it was sent (${String(paidBody.reason || paidBody.code || paidBody.type || "402").slice(0, 60)})` };
  // 202, a 5xx or no answer: the purchase's own record says what happened.
  let statusUrl = typeof paidBody.statusUrl === "string" && paidBody.statusUrl.startsWith(`${TOPUP_LEG_PATH}/`) ? paidBody.statusUrl : null;
  // The wait is on the clock (polls x pollMs of wall time), never on a count of pauses a loaded runner stretches.
  for (const until = Date.now() + polls * pollMs; Date.now() < until;) {
    await sleep(pollMs);
    let res;
    try {
      // The same request again returns the same purchase (and its status URL) without a second payment.
      res = statusUrl ? await fetchImpl(`${target}${statusUrl}`, { headers: { "X-Api-Key": key } }) : await fetchImpl(url, { method: "POST", headers: { ...headers, Authorization: credential }, body: JSON.stringify(body) });
    } catch { continue; }
    const b = await jsonOf(res);
    if (!statusUrl && typeof b.statusUrl === "string" && b.statusUrl.startsWith(`${TOPUP_LEG_PATH}/`)) statusUrl = b.statusUrl;
    const v = verdictOf(b);
    if (v) return v;
  }
  return { kind: "page", detail: "a top-up whose transaction was sent stayed unconfirmed past the leg's wait" };
}
