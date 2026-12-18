// The batch tool (src/tools/batch-kit.js): one catalog tool on many inputs for
// one payment, off unless BATCH_JOBS=on. Every refusal has a control.
//
//   1. Which tools: a fixed-price JSON tool is batchable; proof-of-work, per
//      request, model-backed, settle-first, lasting-effect, bytes, credits
//      only and identity-bound tools are not (each with its reason).
//   2. The quote: the tool's list price times the inputs, read from the body
//      before anything runs, less BATCH_DISCOUNT_BPS from
//      BATCH_DISCOUNT_MIN_ITEMS inputs (rounded up to the tenth of a cent,
//      never above list); a slug in REFERRAL_SLUGS is batched at list price
//      (control: another slug is discounted); an unreadable body quotes the
//      list price.
//   3. The answer is whole: every input answered in order, or one 422 naming
//      the caller's inputs, or a 502/503 for the source's side: never a 200
//      with an input missing, so an undelivered input is never charged.
//      A rate-limited source starts no further input; the concurrency bound
//      holds; an item's handler sees no payment on its request; the answer
//      size bound is a 422.
//   4. Booted: off, the route is a free 503 with no payment challenge
//      (control: a listed route still answers its 402); on, the 402 asks
//      the quote for the body sent, discounted from ten inputs, the same
//      amount on every read of the same body; with a referral slug and a
//      Base floor set, the referral slug quotes list and a discounted total
//      under the floor quotes the floor; FREE_MODE runs the published example.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";

const kit = await import("../src/tools/batch-kit.js");
const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");
const { LASTING_EFFECT_SLUG_LIST } = await import("../src/lasting-effect-slugs.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };

// ---- 1. which tools ----
const seen = [];
let inFlight = 0, maxInFlight = 0;
const paid = {
  slug: "fixed-tool", price: "$0.004", route: "POST /api/fixed-tool",
  handler: async (input, req) => {
    seen.push(req);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    if (input.fail === "caller") throw Object.assign(new Error("bad url"), { statusCode: 400 });
    if (input.fail === "source") throw Object.assign(new Error("upstream down"), { statusCode: 503 });
    if (input.fail === "throttled") throw Object.assign(new Error("slow down"), { statusCode: 429, throttled: true });
    if (input.big) return { blob: "x".repeat(input.big) };
    return { echo: input.n };
  },
};
const powSlug = [...FREE_TIER_SLUGS][0];
const lasting = LASTING_EFFECT_SLUG_LIST[0];
const fn = async () => ({});
const catalog = {
  a: paid,
  b: { slug: powSlug, price: "$0.001", handler: fn },
  c: { slug: "quoted", price: "$0.01", quote: () => 1, handler: fn },
  d: { slug: "model", price: "$0.01", modelBacked: true, handler: fn },
  e: { slug: "settles-first", price: "$0.01", handler: fn },
  f: { slug: lasting, price: "$0.01", handler: fn },
  g: { slug: "picture", price: "$0.01", mimeType: "image/png", handler: fn },
  h: { slug: "credits-only", price: "$0.01", creditsOnly: true, handler: fn },
  i: { slug: "mine", price: "$0.01", identityBound: true, handler: fn },
  j: { slug: "free", price: "$0", handler: fn },
  k: { slug: "batch", price: "$0.001", quote: kit.batchQuote, handler: fn },
};
const n = kit.configureBatch({ catalog, settleFirst: new Set(["settles-first"]) });
ok(n === 1 && kit.eligibleBatchSlugs().join() === "fixed-tool", `only the fixed-price JSON tool is batchable (${kit.eligibleBatchSlugs().join(", ")})`);
const reasons = Object.fromEntries(Object.values(catalog).map((d) => [d.slug, kit.batchRefusalOf(d, { settleFirst: new Set(["settles-first"]) })]));
ok(/proof of work/.test(reasons[powSlug]) && /per request/.test(reasons.quoted) && /model/.test(reasons.model) && /settled before/.test(reasons["settles-first"]) && /outlives/.test(reasons[lasting]) && /bytes/.test(reasons.picture) && /credits/.test(reasons["credits-only"]) && /identity/.test(reasons.mine) && /price/.test(reasons.free) && /itself/.test(reasons.batch), "each refused kind names its reason");
ok(kit.BATCH_TOOLS_ALL[0].quoteMinUsd === 0.004 && kit.BATCH_TOOLS_ALL[0].quoteMaxUsd === 0.004 * kit.BATCH_ITEMS_DEFAULT, "the quote range runs from one input of the cheapest to the most inputs of the dearest");

// ---- 2. the quote ----
const body = (k) => ({ slug: "fixed-tool", inputs: Array.from({ length: k }, (_, i) => ({ n: i })) });
ok(kit.batchQuote(body(1)) === 0.004 && kit.batchQuote(body(7)) === 0.028 && kit.batchQuote(body(9)) === 0.036, "under ten inputs the quote is the tool's list price times the inputs");
ok(kit.batchQuote(body(10)) === 0.036 && kit.batchQuote(body(20)) === 0.072, "from ten inputs each input is 10% off (10 inputs: 0.036, 20: 0.072)");
ok(kit.batchPriceOf("x", 2500, 10).totalMicro === 23000 && kit.batchPriceOf("x", 1000, 11).totalMicro === 10000 && kit.batchPriceOf("x", 1, 10).totalMicro === 10, "a discounted total is rounded up to the tenth of a cent and never above list");
{
  const env = { REFERRAL_SLUGS: "other-tool, fixed-tool" };
  const ref = kit.readBatch(body(12), { env });
  ok(ref.totalMicro === 48000 && ref.discountBps === 0, "a slug in REFERRAL_SLUGS is batched at list price (12 inputs: 0.048)");
  // The list is read the way the /ref gate serves it (src/referral-slugs.js):
  // a slug written in another case or with spaces is the same slug.
  const cased = kit.readBatch(body(12), { env: { REFERRAL_SLUGS: "other-tool, Fixed-Tool " } });
  ok(cased.totalMicro === 48000 && cased.discountBps === 0, "a referral slug written in another case is still batched at list price (the gate serves /ref/fixed-tool)");
  const ctl = kit.readBatch(body(12), { env: { REFERRAL_SLUGS: "other-tool,Fixed-Tool-2" } });
  ok(ctl.totalMicro === 44000 && ctl.discountBps === 1000, "control: a slug the list does not name is discounted (12 inputs: 0.044)");
  ok(kit.readBatch(body(12), { env: { BATCH_DISCOUNT_BPS: "2000", BATCH_DISCOUNT_MIN_ITEMS: "12" } }).totalMicro === 39000 && kit.readBatch(body(11), { env: { BATCH_DISCOUNT_BPS: "2000", BATCH_DISCOUNT_MIN_ITEMS: "12" } }).discountBps === 0, "the discount and its first input count are the settings' (20% from 12 inputs)");
  ok(kit.readBatch(body(12), { env: { BATCH_DISCOUNT_BPS: "0" } }).totalMicro === 48000 && kit.batchDiscountText({ BATCH_DISCOUNT_BPS: "0" }) === "", "BATCH_DISCOUNT_BPS=0 turns the discount and its words off");
  ok(kit.batchDiscountBps({ BATCH_DISCOUNT_BPS: "9000" }) === 1000 && kit.batchDiscountBps({ BATCH_DISCOUNT_BPS: "x" }) === 1000 && kit.batchDiscountMinItems({ BATCH_DISCOUNT_MIN_ITEMS: "1" }) === 10, "a discount past its ceiling or a first count under 2 reads the default");
  ok(kit.batchDiscountText({}) === "10% off each input when a call holds 10 or more inputs" && kit.batchDiscountText({ BATCH_DISCOUNT_BPS: "1250", BATCH_DISCOUNT_MIN_ITEMS: "5" }) === "12.5% off each input when a call holds 5 or more inputs", "the discount in words is read from the settings");
  ok(kit.BATCH_TOOLS_ALL[0].description.includes(kit.batchDiscountText()), "the tool's description states the discount in the settings' words");
}
ok(kit.batchQuote({ slug: "fixed-tool", inputs: [] }) === 0.001 && kit.batchQuote({ slug: powSlug, inputs: [{}] }) === 0.001 && kit.batchQuote(body(kit.BATCH_ITEMS_DEFAULT + 1)) === 0.001, "an unreadable body (no inputs, a tool that is not batchable, too many inputs) quotes the list price");
const e400 = await rejects(Promise.resolve().then(() => kit.readBatch({ slug: powSlug, inputs: [{}] })));
ok(e400?.statusCode === 400 && /proof of work/.test(e400.message), "a free proof-of-work tool is refused 400, naming why (it stays free one call at a time)");
ok((await rejects(Promise.resolve().then(() => kit.readBatch({ slug: "fixed-tool", inputs: [1] }))))?.statusCode === 400, "an input that is not an object is refused 400");
ok(kit.readBatch(body(kit.BATCH_ITEMS_DEFAULT)).inputs.length === kit.BATCH_ITEMS_DEFAULT && kit.readBatch(body(30), { env: { BATCH_MAX_ITEMS: "30" } }).inputs.length === 30, "control: the most inputs is read (BATCH_MAX_ITEMS raises it)");
ok(kit.batchMaxItems({ BATCH_MAX_ITEMS: "1000" }) === kit.BATCH_ITEMS_DEFAULT && kit.batchMaxItems({ BATCH_MAX_ITEMS: "x" }) === kit.BATCH_ITEMS_DEFAULT, "a BATCH_MAX_ITEMS past the ceiling or unreadable reads the default");

// ---- 3. the answer is whole ----
const h = kit.makeBatchHandler({ enabled: () => true });
const req = { ip: "198.51.100.5", headers: { "payment-signature": "x", authorization: "Bearer a402_ck_x" }, creditsKeyId: "k1", res: { once() {} } };
{
  const out = await h(body(6), req);
  ok(out.complete && out.items === 6 && out.results.map((r) => r.answer.echo).join() === "0,1,2,3,4,5" && out.pricing.priceUsd === 0.024 && out.pricing.priceUsd === kit.batchQuote(body(6)), "every input is answered in order and the answer's price is the 402 quote");
  const big = await h(body(12), req);
  ok(big.pricing.priceUsd === kit.batchQuote(body(12)) && big.pricing.discountBps === 1000 && big.pricing.listUsd === 0.048, "a discounted answer's pricing block carries the list total, the discount and the 402 quote");
  ok(maxInFlight <= kit.BATCH_CONCURRENCY && maxInFlight > 1, `at most ${kit.BATCH_CONCURRENCY} inputs run at once (${maxInFlight})`);
  ok(seen.every((r) => Object.keys(r.headers).length === 0 && !r.res && !r.creditsKeyId && r.ip === "198.51.100.5"), "an item's handler sees no payment, no response and no credits key on its request (the caller's address kept)");
}
{
  const b = body(5); b.inputs[1] = { fail: "caller" }; b.inputs[3] = { fail: "caller" };
  const e = await rejects(h(b, req));
  ok(e?.statusCode === 422 && /inputs\[1\]/.test(e.message) && e.failedInputs.includes(1) && /not started/.test(e.message), "an input the tool refuses when it runs fails the batch with one 422 naming it, and the inputs after it are not started (no 200, so nothing is charged)");
}
{
  const b = body(4); b.inputs[2] = { fail: "source" };
  const e = await rejects(h(b, req));
  ok(e?.statusCode === 503 && e.attribution === "upstream", "a source failure fails the batch with the source's status (no partial answer)");
}
{
  seen.length = 0;
  const b = { slug: "fixed-tool", inputs: [{ fail: "throttled" }, ...Array.from({ length: 9 }, (_, i) => ({ n: i }))] };
  const e = await rejects(h(b, req));
  ok(e?.statusCode === 503 && seen.length < 10, `a rate-limited source starts no further input (${seen.length} of 10 started)`);
}
{
  const small = kit.makeBatchHandler({ enabled: () => true, maxAnswerBytes: 10_000 });
  const e = await rejects(small({ slug: "fixed-tool", inputs: [{ big: 6000 }, { big: 6000 }] }, req));
  ok(e?.statusCode === 422 && e.error === "batch_answer_too_large", "an answer past the size bound is a 422 asking for fewer inputs");
  ok((await small({ slug: "fixed-tool", inputs: [{ big: 6000 }] }, req)).complete === true, "control: one input under the bound is answered");
}
ok((await rejects(kit.makeBatchHandler({ enabled: () => false })(body(1), req)))?.statusCode === 503, "switch off: the handler answers 503 before anything runs");
ok(!kit.batchJobsEnabled({}) && !kit.batchJobsEnabled({ BATCH_JOBS: "ON" }) && kit.batchJobsEnabled({ BATCH_JOBS: "on" }) && kit.batchToolsEnabled({}).length === 0, "off by default; only the exact word on lists it");

// ---- 3b. the pentest findings (settlement-accounting F1, F2, F3, F5) ----
{
  const { markSpentBeforeAnswer: _m, spentBeforeAnswer, isSpendGuardedSlug, isExpensiveCompositeSlug } = await import("../src/composite-spend-guard.js");
  const { hasLastingEffect } = await import("../src/lasting-effect-slugs.js");
  let runs = 0;
  const checked = {
    slug: "checked-tool", price: "$0.002", route: "POST /api/checked-tool",
    discovery: { inputSchema: { type: "object", required: ["q"], properties: { q: { type: "string" } } } },
    validateInput: (x) => { if (String(x.q).trim() === "") throw Object.assign(new Error('"q" is empty'), { statusCode: 400 }); },
    handler: async (input) => { runs++; if (input.q === "runtime-bad") throw Object.assign(new Error("refused when it ran"), { statusCode: 400 }); return { q: input.q }; },
  };
  const onramp = { slug: "onramp-like", price: "$0.001", ownOriginOnly: true, handler: async () => ({ onrampUrl: "x" }) };
  const faucet = { slug: "testnet-fund", price: "$0.001", handler: async () => ({ funded: true }) };
  const contracted = { slug: "weather-current", price: "$0.002", handler: async (x) => (x.full ? { lat: 1, lon: 2, current: { t: 1 } } : { lat: 1, lon: 2, current: {} }) };
  kit.configureBatch({ catalog: { checked, onramp, faucet, contracted, a: paid } });
  ok(/one-time link/.test(kit.batchRefusalOf(onramp)) && kit.batchRefusalOf({ ...onramp, ownOriginOnly: false }) === null, "F2: an own-origin-only tool is refused (control: the same tool without the mark is batchable)");
  ok(hasLastingEffect("testnet-fund") && /outlives/.test(kit.batchRefusalOf(faucet)), "F3: testnet-fund has a lasting effect and is refused");
  ok(isSpendGuardedSlug("batch") && !isExpensiveCompositeSlug("batch") && isSpendGuardedSlug("research") && !isSpendGuardedSlug("fixed-tool"), "F1: batch is under the per-buyer spend guard without becoming composite work (control: an ordinary tool is not guarded)");
  // F1a: every input's own check runs before any input runs.
  const many = { slug: "checked-tool", inputs: [...Array.from({ length: 19 }, (_, i) => ({ q: `ok${i}` })), { q: "" }] };
  const hc = kit.makeBatchHandler({ enabled: () => true });
  const r1 = {};
  const pre = await rejects(hc(many, r1));
  ok(pre?.statusCode === 400 && pre.error === "invalid_inputs" && pre.failedInputs.join() === "19" && runs === 0 && !spentBeforeAnswer(r1), `F1: valid inputs plus one bad input last is refused 400 before any input runs (${pre?.statusCode}, ${runs} ran)`);
  const missing = await rejects(hc({ slug: "checked-tool", inputs: [{ q: "a" }, {}] }, {}));
  ok(missing?.statusCode === 400 && /inputs\[1\]/.test(missing.message) && runs === 0, "F1: a missing required field is refused the same way");
  ok(kit.batchQuote(many) === 0.001, "F1: the quote of such a body is the list price (the paid request is refused 400, uncharged)");
  const bdef = kit.BATCH_TOOLS_ALL[0];
  ok((() => { try { bdef.validateInput(many); return false; } catch (e) { return e.statusCode === 400; } })() && (() => { try { bdef.validateInput({ slug: "checked-tool", inputs: [{ q: "a" }] }); return true; } catch { return false; } })(), "F1: the batch's own validateInput refuses it for the gates that check before payment (control: a good body passes)");
  const good = await hc({ slug: "checked-tool", inputs: [{ q: "a" }, { q: "b" }] }, {});
  ok(good.complete && runs === 2, "F1 control: valid inputs all run and are answered");
  // F1c: every tool a batch can run, read from the kits as they ship. A tool
  // whose handler checks its input declares that check (validateInput), so a
  // bad input last is refused before any input runs; and the batch refuses
  // nothing the direct call serves, in every form the tool's own words accept.
  {
    const { readdirSync } = await import("node:fs");
    const dir = new URL("../src/tools/", import.meta.url);
    const defs = new Map();
    for (const f of readdirSync(dir).filter((x) => /(-kit2?|^kit|^search|^page-images)\.js$/.test(x))) {
      const m = await import(new URL(f, dir));
      for (const v of Object.values(m)) if (Array.isArray(v) && v[0]?.route) for (const d of v) if (!defs.has(d.slug)) defs.set(d.slug, d);
    }
    const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
    const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js").then((m) => ({ LLM_GATEWAY_TOOLS: Object.values(m).filter((v) => Array.isArray(v) && v[0]?.route).flat() }));
    kit.configureBatch({ catalog: Object.fromEntries([...defs.values()].map((d) => [d.route, d])), settleFirst: settleFirstSlugs(LLM_GATEWAY_TOOLS) });
    const slugs = kit.eligibleBatchSlugs();
    ok(slugs.length > 250, `the kits' batchable tools are read (${slugs.length})`);
    // No input a handler would refuse (or none at all), or no source read behind it.
    const NOTHING_TO_CHECK = new Set(["action-gate", "audit-report", "onchain-sql-schema", "crypto-trending", "global-defi", "perp-dexs", "treasury-yield-curve", "treasury-yield-history", "yield-curve-spread", "treasury-debt", "treasury-avg-rates", "fx-dashboard", "sahm-rule", "cpi-yoy", "unemployment-rate", "fed-funds", "mev-recent-blocks", "mev-builder-share", "xlsx-create", "docx-create", "pptx-create", "my-usage", "receipts", "x402-trending", "demand-radar"]);
    const bare = slugs.filter((x) => typeof defs.get(x).validateInput !== "function" && !NOTHING_TO_CHECK.has(x) && !/^v1-chat-/.test(x));
    ok(bare.length === 0, `every batchable tool that checks its input declares the check (${bare.join(", ") || "all"})`);
    const accepts = (slug, input) => { try { kit.readBatch({ slug, inputs: [input] }); return true; } catch { return false; } };
    const exampleRefused = slugs.filter((x) => defs.get(x).discovery?.input && !accepts(x, defs.get(x).discovery.input));
    ok(exampleRefused.length === 0, `every tool's own example is accepted (${exampleRefused.join(", ") || "all"})`);
    const ex = (slug) => defs.get(slug).discovery.input;
    for (const [slug, change] of [
      ["coin-price-by-contract", { contracts: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"] }], ["settlement-calendar", { rail: "sepa" }], ["settlement-calendar", { rail: ["ach"] }],
      ["dns-lookup", { type: ["MX"] }], ["us-macro-series", { seriesId: ["GDPC1"] }], ["bestsellers", { sort: "buyers" }], ["token-balances", { network: ["ethereum"] }],
    ]) ok(accepts(slug, { ...ex(slug), ...change }), `${slug}: ${JSON.stringify(change)}, which a direct call serves, is accepted`);
    // Any form the batch refuses is one the direct call refuses too (4xx), with no source read.
    const realFetch = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = async () => { reads++; throw Object.assign(new Error("offline"), { statusCode: 502 }); };
    const wrong = [];
    let refusedForms = 0;
    try {
      for (const slug of slugs) {
        const d = defs.get(slug), base = d.discovery?.input;
        if (!base || typeof d.validateInput !== "function") continue;
        for (const [k, v] of Object.entries(base)) for (const form of [[v], String(v), `${v}s`, ` ${v} `, "!!", { a: 1 }, Array.isArray(v) ? v.join(",") : 7]) {
          const input = { ...base, [k]: form };
          try { d.validateInput(structuredClone(input)); continue; } catch (e) { if (!(e.statusCode >= 400 && e.statusCode < 500)) continue; }
          refusedForms++;
          reads = 0;
          const e = await rejects((async () => d.handler(input, { headers: {}, query: {}, ip: "127.0.0.1" }))());
          if (!(e?.statusCode >= 400 && e.statusCode < 500) || reads) wrong.push(`${slug}.${k}=${JSON.stringify(form).slice(0, 40)} (direct ${e ? e.statusCode : 200}, ${reads} reads)`);
        }
      }
    } finally { globalThis.fetch = realFetch; }
    ok(refusedForms > 400 && wrong.length === 0, `each of ${refusedForms} forms the check refuses is refused by the direct call before it reads anything (${wrong.slice(0, 6).join("; ") || "all"})`);
    // A long list or name costs its length, never its square (110 to 230 ms each here).
    const many = Array.from({ length: 9000 }, (_, i) => `a${i}`);
    for (const [slug, change] of [["token-balances", { contracts: many }], ["asset-transfers", { category: many }], ["wallet-transfers-multichain", { networks: many }], ["official-site", { candidates: many }], ["ens-resolve", { name: "a.b.".repeat(22_000) }]]) {
      const read = () => { const u = process.threadCpuUsage(); let e = null; try { defs.get(slug).validateInput({ ...ex(slug), ...change }); } catch (x) { e = x; } const x = process.threadCpuUsage(u); return { e, ms: (x.user + x.system) / 1000 }; };
      read();
      const { e, ms } = read();
      ok(e?.statusCode === 400 && ms < 50, `${slug}: ${JSON.stringify(Object.keys(change))} of ${JSON.stringify(change).length} characters is refused in ${ms.toFixed(1)} ms of CPU`);
    }
    // The bad input last: nothing runs.
    for (const [slug, badOne] of [["hunter-email-verify", { email: "not-an-email" }], ["crypto-history", { coin: "!!" }], ["lei-lookup", { lei: "!!" }], ["weather-history", { lat: 1, lon: 2, start: "x", end: "y" }], ["edgar-filings", { cik: "x" }], ["pdf-info", { url: "nope" }], ["vin-decode", { vin: "!!" }],
      ["search", { q: "cats", count: { toString: 1 } }], ["earthquakes", { minMag: { toString: 1 } }], ["place-lookup", { q: "Paris", country: "USA" }], ["sol-token-search", { q: "WIF", limit: "x" }], ["b20-memos", { token: `0xb200${"0".repeat(36)}`, tx: "x" }],
      ["block-info", { block: "x" }], ["calldata-decode", { data: "0xa9059cbb", signature: "!!" }], ["site-crawl", { url: "https://example.com", limit: "x" }], ["exchanges", { limit: -5 }], ["crypto-indicators", { coin: "!!" }], ["perp-klines", { coin: "!!" }], ["perp-orderbook", { coin: "!!" }],
      ["country-business-days", { country: "US", date: "x" }], ["page-change", { url: "https://example.com", selector: 5 }], ["x-user-tweets", { id: "x" }], ["stock-history", { symbol: "AAPL", indicators: "x" }], ["weather-market-board", { cities: [{ place: "Paris", country: "FRA" }] }],
      ["dns", { name: "!!" }], ["http-headers", { url: "nope" }], ["tech-stack", { url: "nope" }], ["x402-audit", { url: "nope" }], ["transfer-authorization", { from: "x", to: "y", amount: 1 }], ["rwa-issuer", { id: "" }], ["tls-cert", { host: "localname" }]]) {
      runs = 0;
      const t = { ...defs.get(slug), handler: async () => { runs++; return {}; } };
      kit.configureBatch({ catalog: { t } });
      const e = await rejects(hc({ slug, inputs: [...Array.from({ length: 19 }, () => t.discovery.input), badOne] }, {}));
      ok(e?.statusCode === 400 && e.failedInputs?.join() === "19" && runs === 0, `${slug}: 19 good inputs and ${JSON.stringify(badOne)} last is refused before any input runs (${e?.statusCode}, ${runs} ran)`);
    }
  }
  kit.configureBatch({ catalog: { checked, onramp, faucet, contracted, a: paid } });
  // F1b: a failure when an input runs stops further inputs, and the request is marked as having spent.
  runs = 0;
  const r2 = {};
  const late = await rejects(hc({ slug: "checked-tool", inputs: [{ q: "runtime-bad" }, ...Array.from({ length: 9 }, (_, i) => ({ q: `x${i}` }))] }, r2));
  ok(late?.statusCode === 422 && runs <= kit.BATCH_CONCURRENCY && spentBeforeAnswer(r2), `F1: a failure when an input runs starts no further input, and marks the run as spent for the guard (${runs} of 10 ran)`);
  // F5: the paid answer contract per input.
  const on = kit.makeBatchHandler({ enabled: () => true, contractEnabled: () => true });
  const unmet = await rejects(on({ slug: "weather-current", inputs: [{ full: true }, {}] }, {}));
  ok(unmet?.statusCode === 502 && /current/.test(unmet.message), "F5: with the contract on, an input whose answer misses its contract fails the batch 502, uncharged");
  ok((await on({ slug: "weather-current", inputs: [{ full: true }, { full: true }] }, {})).complete === true, "F5 control: answers that meet the contract are served");
  const off = kit.makeBatchHandler({ enabled: () => true, contractEnabled: () => false });
  ok((await off({ slug: "weather-current", inputs: [{}] }, {})).complete === true, "F5 control: with the contract off, nothing changes");
  kit.configureBatch({ catalog });
}

// ---- 4. booted ----
const BASE_NET = "eip155:8453";
const facilitator = createServer((rq, rs) => {
  rq.on("data", () => {}); rq.on("end", () => {
    rs.writeHead(rq.url === "/supported" ? 200 : 500, { "Content-Type": "application/json" });
    rs.end(JSON.stringify(rq.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }], extensions: [], signers: {} } : { error: "nothing is paid in this suite" }));
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const PAID_ENV = {
  FREE_MODE: "", NODE_ENV: "test", STATE_DATABASE_URL: "", REDIS_URL: "",
  WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
  FACILITATOR_URL: FAC, PAYAI_FACILITATOR_URL: FAC, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "",
  OPENROUTER_API_KEY: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
  FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
  SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true", FIRST_CALL_ALLOWANCE: "",
};
const post = (base, path, b) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(b) });
const amountOf = (r) => {
  let pr = null; try { pr = JSON.parse(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8")); } catch { pr = null; }
  const a = (pr?.accepts || []).find((x) => x.scheme === "exact" && x.network === BASE_NET);
  return a ? Number(a.amount) / 1e6 : null;
};
let srv = null;
try {
  srv = await bootServer({ env: { ...PAID_ENV, BATCH_JOBS: "" }, stores: "batch-off" });
  const off = await post(srv.url, "/api/batch", { slug: "archive-snapshot", inputs: [{ url: "https://example.com" }] });
  const offBody = await off.json().catch(() => ({}));
  ok(off.status === 503 && offBody.error === "not-offered" && !off.headers.get("payment-required"), `off: the route is a free 503 not-offered with no payment challenge (${off.status})`);
  const ctl = await post(srv.url, "/api/archive-snapshot", { url: "https://example.com" });
  ok(ctl.status === 402 && amountOf(ctl) === 0.003, `control: a listed route still answers its 402 (${ctl.status})`);
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).text();
  ok(!pricing.includes("/api/batch"), "off: /api/pricing does not list it");
  await srv.stop(); srv = null;

  srv = await bootServer({ env: { ...PAID_ENV, BATCH_JOBS: "on" }, stores: "batch-on" });
  const three = await post(srv.url, "/api/batch", { slug: "archive-snapshot", inputs: [{ url: "https://example.com" }, { url: "https://example.org" }, { url: "https://example.net" }] });
  ok(three.status === 402 && amountOf(three) === 0.009, `on: the 402 asks the tool's price times the inputs before anything runs (${amountOf(three)})`);
  const one = await post(srv.url, "/api/batch", { slug: "archive-snapshot", inputs: [{ url: "https://example.com" }] });
  ok(amountOf(one) === 0.003, `control: one input is quoted the tool's own price (${amountOf(one)})`);
  const pricingOn = await (await fetch(`${srv.url}/api/pricing`)).json();
  const row = JSON.stringify(pricingOn).includes("/api/batch");
  ok(row, "on: /api/pricing lists it");
  const twelve = { slug: "archive-snapshot", inputs: Array.from({ length: 12 }, (_, i) => ({ url: `https://example.com/${i}` })) };
  const a1 = amountOf(await post(srv.url, "/api/batch", twelve)), a2 = amountOf(await post(srv.url, "/api/batch", twelve));
  ok(a1 === 0.033 && a2 === 0.033, `on: twelve inputs are quoted 10% off, rounded up to the tenth of a cent, the same on every read (${a1}, ${a2})`);
  const nine = amountOf(await post(srv.url, "/api/batch", { slug: "archive-snapshot", inputs: twelve.inputs.slice(0, 9) }));
  ok(nine === 0.027, `control: nine inputs are quoted the list price (${nine})`);
  await srv.stop(); srv = null;

  srv = await bootServer({ env: { ...PAID_ENV, BATCH_JOBS: "on", REFERRAL_SLUGS: "archive-snapshot", NETWORK_PRICE_FLOORS: "eip155:8453=0.025" }, stores: "batch-ref" });
  const refd = amountOf(await post(srv.url, "/api/batch", twelve));
  ok(refd === 0.036, `a referral slug's twelve inputs are quoted the list price (${refd})`);
  const un = (k) => ({ slug: "unshorten-url", inputs: Array.from({ length: k }, (_, i) => ({ url: `https://example.com/${i}` })) });
  const floored = amountOf(await post(srv.url, "/api/batch", un(12)));
  ok(floored === 0.025, `a discounted total under the network's floor is quoted the floor (${floored})`);
  const above = amountOf(await post(srv.url, "/api/batch", un(15)));
  ok(above === 0.027, `control: a discounted total above the floor keeps its discount (${above})`);
  await srv.stop(); srv = null;

  srv = await bootServer({ env: { FREE_MODE: "true", BATCH_JOBS: "on" }, stores: "batch-free" });
  const ex = kit.BATCH_TOOLS_ALL[0].discovery.example;
  const free = await post(srv.url, "/api/batch", ex);
  const fb = await free.json().catch(() => ({}));
  ok(free.status === 200 && fb.complete === true && fb.results?.length === ex.inputs.length && fb.results.every((r) => r.answer?.snapshot?.url), `the published example is answered whole (${free.status})`);
  const pow = await post(srv.url, "/api/batch", { slug: "hash", inputs: [{ text: "a" }] });
  ok(pow.status === 400 && /proof of work/.test((await pow.json()).error || ""), "a proof-of-work tool is refused, naming why");
} finally {
  await srv?.stop().catch(() => {});
  facilitator.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
