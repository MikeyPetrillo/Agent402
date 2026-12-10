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
const EXPECT = R.retryPrice(DEF.price, R.CHEAPER_RETRY_DEFAULTS.discountBps, WORST);
const payment = (from, { scheme = "exact", network = "eip155:8453" } = {}) => Buffer.from(JSON.stringify({
  x402Version: 2, accepted: { scheme, network, amount: "200000" },
  payload: { signature: "0x11", authorization: { from, to: "0x" + "dd".repeat(20), value: "200000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomBytes(32).toString("hex") } },
})).toString("base64");
const reqOf = ({ token = null, pay = null, body = { prompt: "a red fox in snow", aspect_ratio: "16:9" } } = {}) => ({
  body, query: {}, headers: { ...(token ? { "x-agent402-retry-token": token } : {}), ...(pay ? { "payment-signature": pay } : {}) },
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

// ---- the price floor: never under our worst case over the cost share ----
{
  ok(EXPECT === "$0.2", `20% off list by default (${EXPECT})`);
  const tight = R.retryPrice("$0.25", 5000, 0.23);
  ok(tight === null, `no room when worst / ${R.CHEAPER_RETRY_MAX_COST_SHARE} reaches list (${tight})`);
  const floored = R.retryPrice("$0.25", 5000, 0.18);
  ok(floored === "$0.2", `a deep discount stops at worst / cost share (${floored})`);
  ok(R.retryPrice("$0.25", 2000, null) === null, "a route whose worst case cannot be read is not discounted");
  for (const [price, bps, worst] of [["$0.02", 5000, 0.009], ["$0.05", 3000, 0.03], ["$0.25", 2000, 0.175]]) {
    const p = R.retryPrice(price, bps, worst);
    ok(p === null || Number(p.slice(1)) * R.CHEAPER_RETRY_MAX_COST_SHARE >= worst - 1e-9, `retry price ${p} at ${bps} bps keeps worst ${worst} inside the cost share`);
  }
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
  // A request that read the token before it was claimed (a concurrent use) is refused at its settle.
  const fresh = firstAnswerToken();
  const a = reqOf({ token: fresh.offer.token, pay: payment(W1) }), b = reqOf({ token: fresh.offer.token, pay: payment(W1) });
  ok(await priceAt(a) === EXPECT && await priceAt(b) === EXPECT, "two concurrent uses each read the token unused");
  const sa = await R.cheaperRetrySettleDecision(settleCtx(a, W1)), sb = await R.cheaperRetrySettleDecision(settleCtx(b, W1));
  ok(sa === undefined && sb?.abort === true && sb.reason === R.CHEAPER_RETRY_USED, "REFUSED the second concurrent use is refused before settlement (nothing charged)");
  void racer;
  // The chain ends: step 2's answer carries no third token at the default.
  const paid2 = reqOf({ token: next.token, pay: payment(W1) });
  ok(await priceAt(paid2) === EXPECT && (await R.cheaperRetrySettleDecision(settleCtx(paid2, W1))) === undefined, "CONTROL the second step is honored");
  ok(R.attachRetryOffer(paid2, DEF, () => INPUT, {}, () => {}) === null, "REFUSED the chain ends at its last step: no further token");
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
  const server = await import("node:fs").then((f) => f.readFileSync(new URL("../src/server.js", import.meta.url), "utf8"));
  ok(/attachRetryOffer\(req, tool, \(\) => handlerInputOf\(req, tool\), result, \(name, value\) => setAnswerHeader\(req, res, name, value\)\)/.test(server), "the dispatcher attaches the offer through the answer-header recorder");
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
      const p = def ? R.retryPrice(def.price, R.CHEAPER_RETRY_DEFAULTS.discountBps, worst) : null;
      // No figure is printed: only whether the default discount fits above cost.
      ok(Number.isFinite(worst) && (p === null || Number(p.slice(1)) * R.CHEAPER_RETRY_MAX_COST_SHARE >= worst - 1e-9), `${slug}: the default retry price keeps the worst case inside the cost share (${p === null ? "no room: list" : "discounted"})`);
    });
  }
}

delete process.env.CHEAPER_RETRY;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
