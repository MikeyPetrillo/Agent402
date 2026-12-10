// The cheaper retry for regenerated clips (src/cheaper-retry.js), offline.
//
// Farming cases, each refused at full price (the gate's x402 EVM exact accept
// quotes list, and a discounted settle is refused before the facilitator is
// asked to move anything): a token used once already, a token from another
// payer, an expired token, a token for a different prompt, a forged token, a
// token for another route, a token past its chain, a non-EVM payment. The
// control: a valid token from its own payer for the same input is quoted the
// retry price on the quote and on the paid request, its settle claims the id
// once, and the answer carries the next token in the chain. Off by default and
// without a signing secret, every accept stays a fixed list price.
//
//   node scripts/test-cheaper-retry.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";

for (const k of Object.keys(process.env)) if (/^(CHEAPER_RETRY|NETWORK_PRICE_FLOORS|NETWORK_PREMIUMS)/.test(k)) delete process.env[k];
process.env.MPP_SECRET_KEY = "cheaper-retry-test-secret-" + randomBytes(8).toString("hex");
const R = await import("../src/cheaper-retry.js");
const { acceptsForItem } = await import("../src/payments.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "b2".repeat(20);
const DEF = { slug: "v1-videos-clip", price: "$0.250", route: "POST /v1/videos/clip" };
// A stand-in worst case (no real rate is typed): a share of list well under it.
const WORST = 0.1;
R.configureCheaperRetry({ worstUsd: (slug) => (R.CHEAPER_RETRY_SLUGS.has(slug) ? WORST : null) });
const EXPECT = R.retryPrice(DEF.price, R.CHEAPER_RETRY_DEFAULTS.discountBps);
const payment = (from, { scheme = "exact", network = "eip155:8453" } = {}) => Buffer.from(JSON.stringify({
  x402Version: 2, accepted: { scheme, network, amount: "200000" },
  payload: { signature: "0x11", authorization: { from, to: "0x" + "dd".repeat(20), value: "200000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomBytes(32).toString("hex") } },
})).toString("base64");
const resOf = () => Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false });
const reqOf = ({ token = null, pay = null, body = { prompt: "a red fox in snow", aspect_ratio: "16:9" } } = {}) => ({
  body, query: {}, res: resOf(), headers: { ...(token ? { "x-agent402-retry-token": token } : {}), ...(pay ? { "payment-signature": pay } : {}) },
  header(n) { return this.headers[String(n).toLowerCase()]; },
});
const INPUT = { prompt: "a red fox in snow", aspect_ratio: "16:9" };
const settleCtx = (req, from) => ({ transportContext: { request: { adapter: { req } } }, paymentPayload: { payload: { authorization: { from } } }, requirements: { network: "eip155:8453" } });
const rails = { evmCaip2: ["eip155:8453"], svmCaip2: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], stellarCaip2: [], avmCaip2: [], walletAddress: "0x" + "dd".repeat(20), solanaWallet: "So11111111111111111111111111111111111111112", stellarWallet: null, algorandWallet: null };
const evmExact = (accepts) => accepts.find((a) => a.network === "eip155:8453" && a.scheme === "exact" && !a.extra);
/** The token a first full-price answer from `payer` carries. */
const firstAnswerToken = (payer = W1, body = INPUT) => {
  const req = reqOf({ pay: payment(payer), body });
  const headers = {};
  const result = { data: "<clip>" };
  const offer = R.attachRetryOffer(req, DEF, () => body, result, (k, v) => { headers[k] = v; });
  return { offer, headers, result };
};

// ---- switch and settings ----
{
  ok(R.cheaperRetryConfig({}).enabled === false && R.cheaperRetryConfig({ CHEAPER_RETRY: "on" }).enabled === false, "off by default, and off with the switch but no signing secret");
  ok(R.cheaperRetryConfig({ CHEAPER_RETRY: "on", MPP_SECRET_KEY: "x" }).enabled === true && R.cheaperRetryConfig({ CHEAPER_RETRY: "true", MPP_SECRET_KEY: "x" }).enabled === false, "only `on` with a secret switches it on");
  const bad = R.cheaperRetryConfig({ CHEAPER_RETRY_DISCOUNT_BPS: "9000", CHEAPER_RETRY_MAX_CHAIN: "0", CHEAPER_RETRY_WINDOW_MINUTES: "abc" });
  ok(bad.discountBps === 2000 && bad.maxChain === 2 && bad.windowMs === 15 * 60_000, "a malformed or out-of-range value reads as the default, never a deeper discount");
  ok(R.cheaperRetryRouteRefusal(DEF) === null && R.cheaperRetryRouteRefusal({ slug: "hash", price: "$0.001" }) === "not listed" && R.cheaperRetryRouteRefusal({ ...DEF, quote: () => 1 }) === "priced per request", "only listed fixed-price clip routes");
  // No token issued and every accept fixed while off.
  ok(firstAnswerToken().offer === null, "switch off: a paid answer carries no token");
  const off = acceptsForItem(DEF, rails);
  ok(off.every((a) => typeof a.price === "string"), "switch off: every accept is a fixed price");
}

// ---- one discount: the price never depends on our cost; the cost check is internal ----
{
  ok(EXPECT === "$0.2", `20% off list by default (${EXPECT})`);
  ok(R.retryPrice.length === 2 && R.retryPrice("$0.25", 5000) === "$0.125" && R.retryPrice("$0.02", 2000) === "$0.016", "the retry price is the one discount off list, for any route, with no cost input");
  ok(R.retryCostAllows("$0.2", 0.1) && R.retryCostAllows("$0.2", 0.18) && !R.retryCostAllows("$0.2", 0.181) && !R.retryCostAllows("$0.2", null), `the internal check: the worst case within ${R.CHEAPER_RETRY_MAX_COST_SHARE} of the retry price, an unknown one never`);
}

process.env.CHEAPER_RETRY = "on";
const accepts = acceptsForItem(DEF, rails);
const exact = evmExact(accepts);
const priceAt = (req) => exact.price({ adapter: { req } });
// List, as the gate quotes it with no token (premium and floor included).
const LIST = await priceAt(reqOf());
ok(LIST !== EXPECT && typeof LIST === "string", `list is ${LIST}, the retry price ${EXPECT}`);
ok(typeof exact?.price === "function" && accepts.filter((a) => a !== exact).every((a) => typeof a.price === "string"), "switch on: only the EVM exact accept is priced per request");

// ---- the control: the valid case ----
{
  const { offer, headers, result } = firstAnswerToken();
  ok(offer && headers["X-Agent402-Retry-Token"] === offer.token && result.cheaperRetry?.token === offer.token && offer.price === EXPECT && offer.retriesLeft === 2, "a full-price x402 exact EVM answer carries a signed token in the answer header and the body");
  const quoteReq = reqOf({ token: offer.token });
  ok(await priceAt(quoteReq) === EXPECT, `CONTROL the quote with the token is the retry price (${EXPECT})`);
  const paid = reqOf({ token: offer.token, pay: payment(W1) });
  ok(await priceAt(paid) === EXPECT, "CONTROL the paid request from the token's payer is priced at the retry price");
  const settle = await R.cheaperRetrySettleDecision(settleCtx(paid, W1));
  ok(settle === undefined && R.cheaperRetryOf(paid)?.claimed === true, "CONTROL its settle goes on and claims the token");
  // The retry's own answer carries the next token in the chain, inside the original's window.
  const h2 = {};
  const next = R.attachRetryOffer(paid, DEF, () => INPUT, {}, (k, v) => { h2[k] = v; });
  const p1 = R.readRetryToken(offer.token), p2 = next && R.readRetryToken(next.token);
  ok(next && p2.n === 2 && p2.e === p1.e && next.retriesLeft === 1, "the retry's answer carries the second step, same window");
  // ---- refused: reused ----
  ok(await priceAt(reqOf({ token: offer.token })) === LIST && await priceAt(reqOf({ token: offer.token, pay: payment(W1) })) === LIST, "REFUSED a token used once is quoted list");
  const racer = reqOf({ token: offer.token, pay: payment(W1) });
  // The chain ends: step 2's answer carries no third token at the default.
  const paid2 = reqOf({ token: next.token, pay: payment(W1) });
  ok(await priceAt(paid2) === EXPECT && (await R.cheaperRetrySettleDecision(settleCtx(paid2, W1))) === undefined, "CONTROL the second step is honored");
  ok(R.attachRetryOffer(paid2, DEF, () => INPUT, {}, () => {}) === null, "REFUSED the chain ends at its last step: no further token");
  void racer;
}

// ---- a route whose cost the discount would cross: same token, quoted list, nothing said ----
{
  R.configureCheaperRetry({ worstUsd: (slug) => (R.CHEAPER_RETRY_SLUGS.has(slug) ? 0.19 : null) });
  const { offer, result } = firstAnswerToken(W2);
  ok(offer && offer.price === EXPECT && result.cheaperRetry?.price === EXPECT, "the offer is made and named at the one retry price whatever the route costs (eligibility never shows cost)");
  const q = reqOf({ token: offer.token, pay: payment(W2) });
  ok(await priceAt(q) === LIST && R.cheaperRetryOf(q)?.applied !== true && JSON.stringify(R.cheaperRetryOf(q) || {}).indexOf("cost") === -1, "the retry is quoted list, silently, when the discounted price would fall under the cost share");
  R.configureCheaperRetry({ worstUsd: (slug) => (R.CHEAPER_RETRY_SLUGS.has(slug) ? WORST : null) });
}

// ---- concurrent paid uses of one token: one runs at the retry price ----
// The id is held in the shared store when a paid request is priced (before
// its handler), so the others are quoted list (their lower payment no longer
// matches: 402 before any upstream work); the hold is given back when that
// request ends without a settled claim.
{
  const N = 6;
  const { offer } = firstAnswerToken(W1);
  const reqs = Array.from({ length: N }, () => reqOf({ token: offer.token, pay: payment(W1) }));
  const prices = await Promise.all(reqs.map((r) => priceAt(r)));
  ok(prices.filter((p) => p === EXPECT).length === 1 && prices.filter((p) => p === LIST).length === N - 1, `REFUSED ${N} concurrent paid uses of one token: one is priced at the retry price, the rest at list (${prices.join(",")})`);
  const winner = reqs[prices.indexOf(EXPECT)];
  // The winner's run fails (no settle): the token is given back.
  winner.res.statusCode = 502; winner.res.writableFinished = true; winner.res.emit("finish");
  const again = reqOf({ token: offer.token, pay: payment(W1) });
  ok(await priceAt(again) === EXPECT, "CONTROL a run that ended without a settle gives the token back: the next paid use is priced at the retry price");
  // A refused settle (here, another signer) also gives it back when the answer ends.
  const mis = await R.cheaperRetrySettleDecision(settleCtx(again, W2));
  ok(mis?.abort === true, "control: the settle with another signer is refused");
  again.res.statusCode = 402; again.res.emit("close");
  const third = reqOf({ token: offer.token, pay: payment(W1) });
  ok(await priceAt(third) === EXPECT, "CONTROL a refused settle gives the token back");
  ok((await R.cheaperRetrySettleDecision(settleCtx(third, W1))) === undefined, "CONTROL that use settles and claims the token");
  third.res.emit("finish");
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W1) })) === LIST, "REFUSED after a settled use the token is quoted list");
  // An unpaid quote never holds the token.
  const { offer: o2 } = firstAnswerToken(W1);
  const quotes = await Promise.all(Array.from({ length: 3 }, () => priceAt(reqOf({ token: o2.token }))));
  ok(quotes.every((p) => p === EXPECT) && await priceAt(reqOf({ token: o2.token, pay: payment(W1) })) === EXPECT, "CONTROL unpaid quotes are all the retry price and hold nothing");
}

// ---- the claim at settle stays the final word ----
// Two decisions that both hold a discount (here the hold store lets both
// through, as one whose hold expired mid-run would): only the first settle
// claims the token, the second is refused before settlement (nothing charged).
{
  const { shared } = await import("../src/shared-limits.js");
  const fresh = firstAnswerToken();
  const a = reqOf({ token: fresh.offer.token, pay: payment(W1) }), b = reqOf({ token: fresh.offer.token, pay: payment(W1) });
  const savedAdd = shared.counterAdd;
  shared.counterAdd = async (name, ...rest) => (name === "cheaper-retry-hold" ? { ok: true, value: 1 } : savedAdd.call(shared, name, ...rest));
  const pa = await priceAt(a), pb = await priceAt(b);
  shared.counterAdd = savedAdd;
  ok(pa === EXPECT && pb === EXPECT, "control: both decisions hold the discount");
  const sa = await R.cheaperRetrySettleDecision(settleCtx(a, W1)), sb = await R.cheaperRetrySettleDecision(settleCtx(b, W1));
  ok(sa === undefined && sb?.abort === true && sb.reason === R.CHEAPER_RETRY_USED, "REFUSED the second settle of one token is refused before settlement (nothing charged)");
}

// ---- refused: another payer ----
{
  const { offer } = firstAnswerToken(W1);
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W2) })) === LIST, "REFUSED a token paid from another wallet is priced at list (its lower payment no longer matches: 402, nothing charged)");
  // Defense in depth: a decision made for W1 whose settle shows another signer.
  const paid = reqOf({ token: offer.token, pay: payment(W1) });
  await priceAt(paid);
  const d = await R.cheaperRetrySettleDecision(settleCtx(paid, W2));
  ok(d?.abort === true && d.reason === R.CHEAPER_RETRY_MISMATCH, "REFUSED a discounted settle whose signer is not the token's payer is refused before settlement");
}

// ---- refused: expired ----
{
  const cfg = R.cheaperRetryConfig();
  const old = R.signRetryToken({ slug: DEF.slug, payer: W1, input: INPUT, now: Date.now() - cfg.windowMs - 1000, cfg });
  ok(await priceAt(reqOf({ token: old.token })) === LIST && await priceAt(reqOf({ token: old.token, pay: payment(W1) })) === LIST, "REFUSED an expired token is quoted list");
  const live = R.signRetryToken({ slug: DEF.slug, payer: W1, input: INPUT, now: Date.now() - cfg.windowMs + 60_000, cfg });
  ok(await priceAt(reqOf({ token: live.token, pay: payment(W1) })) === EXPECT, "CONTROL a token inside its window is honored");
}

// ---- refused: a different prompt or shape ----
{
  const { offer } = firstAnswerToken(W1);
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W1), body: { prompt: "a blue whale", aspect_ratio: "16:9" } })) === LIST, "REFUSED a token for a different prompt is priced at list");
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W1), body: { prompt: "a red fox in snow", aspect_ratio: "9:16" } })) === LIST, "REFUSED the same prompt in another shape is priced at list");
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W1), body: { aspect_ratio: "16:9", prompt: "a red fox in snow" } })) === EXPECT, "CONTROL the same input with its keys in another order is the same input");
}

// ---- refused: forged, other route, other rail, other payment shape ----
{
  const { offer } = firstAnswerToken(W1);
  const [body, sig] = offer.token.split(".");
  const p = JSON.parse(Buffer.from(body, "base64url").toString());
  const forged = Buffer.from(JSON.stringify({ ...p, e: p.e + 86_400_000 })).toString("base64url") + "." + sig;
  ok(await priceAt(reqOf({ token: forged })) === LIST, "REFUSED a token whose payload was changed is quoted list");
  ok(await priceAt(reqOf({ token: offer.token.slice(0, -2) + "AA" })) === LIST && await priceAt(reqOf({ token: "x".repeat(700) })) === LIST, "REFUSED a bad signature or an oversized token is quoted list");
  const other = { slug: "v1-images-fast", price: "$0.020", route: "POST /v1/images/fast" };
  const otherExact = evmExact(acceptsForItem(other, rails));
  ok(await otherExact.price({ adapter: { req: reqOf({ token: offer.token, pay: payment(W1) }) } }) === await otherExact.price({ adapter: { req: reqOf() } }), "REFUSED a token for another route is priced at that route's list");
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W1, { scheme: "upto" }) })) === LIST, "REFUSED a payment that is not x402 exact is priced at list");
  ok(R.attachRetryOffer(reqOf({ pay: payment(W1, { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }) }), DEF, () => INPUT, {}, () => {}) === null && R.attachRetryOffer(reqOf({}), DEF, () => INPUT, {}, () => {}) === null, "no token for a payer we cannot identify (another chain, or no payment)");
  // Another key cannot read our token, and the settle hook leaves list-priced requests alone.
  ok(R.readRetryToken(offer.token, R.cheaperRetryConfig({ CHEAPER_RETRY: "on", MPP_SECRET_KEY: "another-secret" })) === null, "a token signed under another secret does not verify");
  const listReq = reqOf({ pay: payment(W1) });
  await priceAt(listReq);
  ok(R.cheaperRetrySettleDecision(settleCtx(listReq, W1)) === undefined, "CONTROL a list-priced request's settle is untouched, synchronously");
}

// ---- a store that cannot answer never gives a discount ----
{
  const { shared } = await import("../src/shared-limits.js");
  const { offer } = firstAnswerToken(W1);
  const saved = shared.counterGet;
  shared.counterGet = async () => ({ ok: false });
  ok(await priceAt(reqOf({ token: offer.token, pay: payment(W1) })) === LIST, "REFUSED a store that cannot be read quotes list");
  shared.counterGet = saved;
  const paid = reqOf({ token: offer.token, pay: payment(W1) });
  await priceAt(paid);
  const savedAdd = shared.counterAdd;
  shared.counterAdd = async () => ({ ok: false });
  const d = await R.cheaperRetrySettleDecision(settleCtx(paid, W1));
  shared.counterAdd = savedAdd;
  ok(d?.abort === true, "REFUSED a store that cannot record the claim refuses the discounted settle");
}

// ---- the settle hook is registered on the x402 server ----
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  ok(/registerCheaperRetrySettleHook\(server\);/.test(src) && /refusingHook\(HOOK_NAMES\.cheaperRetry/.test(src), "payments.js registers the refusing cheaper-retry settle hook");
  const server = (await import("./lib/server-source.js")).serverSource();
  ok(/attachRetryOffer\(req, tool, \(\) => handlerInputOf\(req, tool\), result, \(name, value\) => setAnswerHeader\(req, res, name, value\)\)/.test(server), "the dispatcher attaches the offer through the answer-header recorder");
}

// ---- the REAL settle hook, run by the vendor's settle loop ----
// registerCheaperRetrySettleHook on an @x402/core x402ResourceServer whose
// facilitator is a stub that counts settles: a refused discounted payment
// never reaches the facilitator, an accepted one does exactly once.
{
  const { x402ResourceServer } = await import("@x402/core/server");
  const { registerCheaperRetrySettleHook } = await import("../src/payments.js");
  let settles = 0;
  const fac = { getSupported: async () => ({ kinds: [] }), verify: async () => ({ isValid: true }), settle: async () => { settles++; return { success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:8453" }; } };
  const srv = new x402ResourceServer(fac);
  registerCheaperRetrySettleHook(srv);
  const settleVia = (req, from) => srv.settlePayment({ x402Version: 2, payload: { authorization: { from } } }, { scheme: "exact", network: "eip155:8453", amount: "200000" }, {}, { request: { adapter: { req } } })
    .then((r) => ({ success: r?.success === true }), (e) => ({ success: false, reason: e?.errorReason || e?.response?.errorReason || String(e?.message || e) }));
  const logW = console.warn; console.warn = () => {};
  try {
    const { offer } = firstAnswerToken(W1);
    const wrong = reqOf({ token: offer.token, pay: payment(W1) });
    ok(await priceAt(wrong) === EXPECT, "control: the request is priced at the retry price");
    const r1 = await settleVia(wrong, W2);
    ok(r1.success === false && settles === 0, `REFUSED the real hook stops a discounted settle signed by another wallet before the facilitator (${r1.reason}, facilitator settles ${settles})`);
    wrong.res.statusCode = 402; wrong.res.emit("close");
    const good = reqOf({ token: offer.token, pay: payment(W1) });
    ok(await priceAt(good) === EXPECT, "control: the token is free again after the refused settle");
    const r2 = await settleVia(good, W1);
    ok(r2.success === true && settles === 1, `CONTROL the token's own payer settles through the facilitator once (${JSON.stringify(r2)}, settles ${settles})`);
    good.res.emit("finish");
    // The same discounted payment settled a second time: the claim refuses it.
    const { offer: o3 } = firstAnswerToken(W1);
    const a = reqOf({ token: o3.token, pay: payment(W1) });
    ok(await priceAt(a) === EXPECT, "control: a fresh token is priced at the retry price");
    ok((await settleVia(a, W1)).success === true && settles === 2, "CONTROL its first settle goes through");
    const r4 = await settleVia(a, W1);
    ok(r4.success === false && settles === 2, `REFUSED the same token's second settle is stopped before the facilitator (${r4.reason})`);
  } finally { console.warn = logW; }
}

// ---- the real rows: every listed route has room for a retry price above our cost ----
{
  const { costsOrStandInFromCatalog } = await import("./lib/stand-in-costs.js");
  const COSTS = await costsOrStandInFromCatalog("test-cheaper-retry");
  const { clipRouteWorstUsd, IMAGES_FAST_TOOLS } = await import("../src/tools/llm-images-fast-kit.js");
  for (const slug of R.CHEAPER_RETRY_SLUGS) {
    const def = IMAGES_FAST_TOOLS.find((t) => t.slug === slug);
    ok(def && R.cheaperRetryRouteRefusal(def) === null, `${slug}: a fixed-price catalog route the retry can serve`);
    COSTS.rate(`${slug}: retry price inside the cost share`, () => {
      const worst = clipRouteWorstUsd(slug);
      const p = def ? R.retryPrice(def.price, R.CHEAPER_RETRY_DEFAULTS.discountBps) : null;
      // No figure is printed: only whether the default discount fits above cost.
      ok(Number.isFinite(worst) && p !== null && R.retryCostAllows(p, worst), `${slug}: the default retry price keeps the worst case inside the cost share`);
    });
  }
}

delete process.env.CHEAPER_RETRY;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
