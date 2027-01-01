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
  ok(kit.batchDiscountText({}) === "10% off the total when a call holds 10 or more inputs, rounded up to the next $0.001" && kit.batchDiscountText({ BATCH_DISCOUNT_BPS: "1250", BATCH_DISCOUNT_MIN_ITEMS: "5" }) === "12.5% off the total when a call holds 5 or more inputs, rounded up to the next $0.001", "the discount in words is read from the settings");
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
{
  const m = (x) => kit.unpaidBatchMetered({ slug: "batch", status: 422, spent: true, ...x });
  ok(m({}) && m({ status: 502 }) && !m({ status: 200 }) && !m({ status: 402 }) && !m({ slug: "research" }) && !m({ spent: false }), "a failed batch that ran inputs is metered; a paid one, a refused settlement (counted elsewhere), another route and one that ran nothing are not");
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

// ---- 3b. the payment outlives the batch, and answers past the bound are not held ----
{
  let runs = 0, live = 0, peak = 0;
  const quick = { slug: "quick-tool", price: "$0.001", handler: async () => { runs++; return { n: runs }; } };
  const slow = { slug: "slow-tool", price: "$0.001", handler: async () => { runs++; await new Promise((r) => setTimeout(r, 120)); return { n: 1 }; } };
  const big = { slug: "big-tool", price: "$0.001", handler: async () => { runs++; live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return { blob: "x".repeat(6000) }; } };
  kit.configureBatch({ catalog: { quick, slow, big } });
  const run = kit.makeBatchHandler({ enabled: () => true });
  const inputs = (n) => Array.from({ length: n }, () => ({}));
  const paidBy = (seconds) => ({ get(name) { return this.headers[String(name).toLowerCase()]; }, header(name) { return this.get(name); }, headers: { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453", maxTimeoutSeconds: 300 }, payload: { authorization: { from: "0x1", validBefore: String(Math.floor(Date.now() / 1000) + seconds) } } })).toString("base64") } });
  const { presentRunWindow } = await import("../src/evm-validity.js");
  const { paymentRefusalMarkOf } = await import("../src/refusal-mark.js");
  const { spentBeforeAnswer } = await import("../src/composite-spend-guard.js");
  const prior = { mode: process.env.EVM_VALIDITY_FLOOR, free: process.env.FREE_MODE };
  delete process.env.EVM_VALIDITY_FLOOR; delete process.env.FREE_MODE;
  const { presentPaymentEnd } = await import("../src/evm-validity.js");
  const quiet = console.warn; console.warn = () => {};
  for (const n of [2, 3, 20]) {
    runs = 0;
    const r = paidBy(20), e = await rejects(run({ slug: "quick-tool", inputs: inputs(n) }, r));
    ok(e?.statusCode === 422 && e.error === "payment_expires_before_run" && runs === 0 && !spentBeforeAnswer(r) && !!paymentRefusalMarkOf(r), `${n} inputs on a payment with 20 s left are refused before any runs (${e?.statusCode}, ${runs} ran)`);
    ok((await run({ slug: "quick-tool", inputs: inputs(n) }, paidBy(28))).complete === true, `control: ${n} inputs on an authorization signed for 30 s run`);
  }
  ok((await run({ slug: "quick-tool", inputs: inputs(1) }, paidBy(14))).complete === true, "control: one input on a 14 s payment runs, as the tool's own route does");
  ok((await run({ slug: "quick-tool", inputs: inputs(20) }, paidBy(300))).complete === true && (await run({ slug: "quick-tool", inputs: inputs(20) }, {})).complete === true, "control: a stock client's 300 s, and a request with no expiry, run twenty inputs");
  for (const mode of ["off", "log"]) {
    process.env.EVM_VALIDITY_FLOOR = mode;
    ok((await run({ slug: "quick-tool", inputs: inputs(20) }, paidBy(20))).complete === true, `control: with the floor ${mode} a short payment is not refused`);
  }
  delete process.env.EVM_VALIDITY_FLOOR;
  process.env.FREE_MODE = "true";
  ok((await run({ slug: "slow-tool", inputs: inputs(6) }, paidBy(-5)).catch((e) => e)).complete === true, "control: a free server, which settles nothing, reads no expiry");
  delete process.env.FREE_MODE;
  // A fresh payment of every rail runs twenty quick inputs, whatever window
  // its rail or its caller presents: the window shortens the run, never refuses it.
  const { markFinalBeforeHandler } = await import("../src/settle-first.js");
  const windowed = (ms, r = { headers: {} }, how = {}) => { presentRunWindow(r, Date.now() + ms, how); return r; };
  for (const [name, r] of [
    ["the connector's 25 s wait on a 300 s payment", windowed(25_000, paidBy(300), { caller: true })],
    ["the connector's wait on credits", windowed(23_000, { headers: {} }, { caller: true })],
    ["Algorand's default 28 s", windowed(22_000)],
    ["a Tempo pull's 25 s", windowed(20_000)],
    ["a sponsored Tempo pull", windowed(9_000)],
    ["a Solana payment near its end", (() => { const x = windowed(9_000); presentPaymentEnd(x, Date.now() + 5_000); return x; })()],
  ]) ok((await run({ slug: "quick-tool", inputs: inputs(20) }, r).catch((e) => e)).complete === true, `control: ${name} runs twenty inputs`);
  const taken = paidBy(5); markFinalBeforeHandler(null, taken);
  ok((await run({ slug: "quick-tool", inputs: inputs(20) }, taken)).complete === true, "control: a payment already taken has no expiry to keep");
  // Stellar: the earliest ledger its signed entries name, against the ledger now.
  {
    const sdk = await import("@stellar/stellar-sdk");
    const V = await import("../src/stellar-validity.js");
    const me = sdk.Keypair.random().publicKey(), usdc = new sdk.Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN").contractId(sdk.Networks.PUBLIC);
    const stellarPaid = (ledgers) => {
      const args = [new sdk.Address(me).toScVal(), new sdk.Address(me).toScVal(), sdk.nativeToScVal(1000n, { type: "i128" })];
      const call = new sdk.xdr.InvokeContractArgs({ contractAddress: new sdk.Address(usdc).toScAddress(), functionName: "transfer", args });
      const auth = ledgers.map((l, i) => new sdk.xdr.SorobanAuthorizationEntry({
        credentials: sdk.xdr.SorobanCredentials.sorobanCredentialsAddress(new sdk.xdr.SorobanAddressCredentials({ address: new sdk.Address(me).toScAddress(), nonce: sdk.xdr.Int64.fromString(String(i + 1)), signatureExpirationLedger: l, signature: sdk.xdr.ScVal.scvBytes(Buffer.alloc(64, 7)) })),
        rootInvocation: new sdk.xdr.SorobanAuthorizedInvocation({ function: sdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }),
      }));
      const b = new sdk.TransactionBuilder(new sdk.Account(me, "1"), { fee: "100", networkPassphrase: sdk.Networks.PUBLIC });
      const transaction = b.addOperation(sdk.Operation.invokeContractFunction({ contract: usdc, function: "transfer", args, auth })).setTimeout(300).build().toXDR();
      const r = paidBy(0);
      r.headers["payment-signature"] = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "stellar:pubnet" }, payload: { transaction } })).toString("base64");
      return r;
    };
    V._resetLedgerAnchor();
    let reads = 0;
    const ledgerNow = () => V.currentLedgerEstimate({ read: async () => { reads++; return { ok: true, json: { _embedded: { records: [{ sequence: 5000 }] } } }; } });
    const st = kit.makeBatchHandler({ enabled: () => true, stellarExpiresAt: (p) => V.stellarPaymentExpiresAt(p, { ledgerNow }) });
    runs = 0;
    const soon = await rejects(st({ slug: "quick-tool", inputs: inputs(20) }, stellarPaid([5004])));
    const mixed = await rejects(st({ slug: "quick-tool", inputs: inputs(20) }, stellarPaid([5060, 5004])));
    ok(soon?.statusCode === 422 && mixed?.statusCode === 422 && runs === 0, `a Stellar payment about to expire, by its earliest entry, is refused before any input runs (${soon?.statusCode}, ${mixed?.statusCode}, ${runs} ran)`);
    ok((await st({ slug: "quick-tool", inputs: inputs(20) }, stellarPaid([5060]))).complete === true && reads === 1, `control: a fresh one (60 ledgers) runs, on one clock read (${reads})`);
    V._resetLedgerAnchor();
    let downReads = 0;
    const blind = kit.makeBatchHandler({ enabled: () => true, stellarExpiresAt: (p) => V.stellarPaymentExpiresAt(p, { ledgerNow: () => V.currentLedgerEstimate({ read: async () => { downReads++; throw new Error("down"); } }) }) });
    const two = [await blind({ slug: "quick-tool", inputs: inputs(20) }, stellarPaid([5060])), await blind({ slug: "quick-tool", inputs: inputs(20) }, stellarPaid([5060]))];
    ok(two.every((x) => x.complete === true) && downReads === 1, `control: a fresh payment is served while the clock cannot be read, and the read is not repeated at once (${downReads})`);
    // A reading too old to trust is dropped; between reads the clock moves on.
    V._resetLedgerAnchor();
    await ledgerNow();
    const realNow = Date.now, t0 = realNow();
    try {
      Date.now = () => t0 + 50_000;
      const on = await ledgerNow();
      ok(on >= 5009 && on <= 5010, `fifty seconds after a reading the ledger is estimated ten later (${on})`);
      Date.now = () => realNow() + 11 * 60_000;
      ok((await V.currentLedgerEstimate({ read: async () => ({ ok: false }) })) === null, "a ledger reading eleven minutes old is not used");
    } finally { Date.now = realNow; }
    V._resetLedgerAnchor();
  }
  console.warn = quiet;
  // One input has no floor, so its run is where the window's end is seen alone; twenty slow ones stop at the batch's ceiling.
  runs = 0;
  const timed = kit.makeBatchHandler({ enabled: () => true, ceilingMs: 200 });
  const late = await rejects(timed({ slug: "slow-tool", inputs: inputs(20) }, {}));
  ok(late?.statusCode === 422 && late.error === "batch_out_of_time" && late.hint === "batch-out-of-time" && runs <= 6 && /Send fewer inputs/.test(late.message), `past its time a batch starts no further input (${late?.statusCode}, ${runs} of 20 ran)`);
  // Inputs the clock cut off while they ran are the batch's own time, not the source's failure.
  kit.configureBatch({ catalog: { slow: { ...slow, handler: async () => { await new Promise((r) => setTimeout(r, 260)); throw Object.assign(new Error("cut"), { statusCode: 504 }); } } } });
  const cut = await rejects(timed({ slug: "slow-tool", inputs: inputs(1) }, {}));
  ok(cut?.statusCode === 422 && cut.error === "batch_out_of_time" && /Call slow-tool directly/.test(cut.message), `an input cut off by the batch's clock says so (${cut?.statusCode})`);
  kit.configureBatch({ catalog: { slow: { ...slow, handler: async () => { throw Object.assign(new Error("down"), { statusCode: 504 }); } } } });
  ok((await rejects(timed({ slug: "slow-tool", inputs: inputs(1) }, {})))?.statusCode === 504, "control: a source that fails inside the time is the source's failure");
  let capped = null;
  const { runCeilingLeftMs } = await import("../src/run-ceiling.js").then((m) => ({ runCeilingLeftMs: m.ceilingLeftMs }));
  kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { capped = runCeilingLeftMs(); return {}; } }, big } });
  await run({ slug: "quick-tool", inputs: inputs(1) }, paidBy(20));
  ok(capped > 5_000 && capped <= 10_000, `a run ends by the moment its payment can last settle (${Math.round(capped)} ms left of 20 s)`);
  await run({ slug: "quick-tool", inputs: inputs(1) }, windowed(20_000, paidBy(300), { caller: true }));
  ok(capped > 5_000 && capped <= 16_000, `a caller's deadline shortens the run of a long-lived payment (${Math.round(capped)} ms)`);
  await run({ slug: "quick-tool", inputs: inputs(1) }, paidBy(300));
  ok(capped > 40_000 && capped <= 45_000, `a long-lived payment leaves the batch its own ceiling (${Math.round(capped)} ms of 300 s)`);
  await run({ slug: "quick-tool", inputs: inputs(1) }, {});
  ok(capped > 40_000 && capped <= 45_000, `control: with no expiry it has the batch's ceiling (${Math.round(capped)} ms)`);
  const viaStellar = kit.makeBatchHandler({ enabled: () => true, stellarExpiresAt: async () => Date.now() + 30_000 });
  const stellarReq = paidBy(0);
  stellarReq.headers["payment-signature"] = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "stellar:pubnet" }, payload: { transaction: "AAAA" } })).toString("base64");
  await viaStellar({ slug: "quick-tool", inputs: inputs(2) }, stellarReq);
  ok(capped > 10_000 && capped <= 20_000, `a Stellar payment's expiry shortens the run as an EVM one does (${Math.round(capped)} ms of 30 s)`);
  // Settled after its first input: the payment's expiry no longer bounds the run, and the time settling took is off the caller's.
  {
    const { armSettleFirst, markSettledFirst } = await import("../src/settle-first.js");
    const arm = (r, run) => { armSettleFirst(r, { run: async () => { await run(); markSettledFirst(r, { result: {}, at: Date.now() }); } }); return r; };
    const slowSettle = arm(windowed(20_000, paidBy(300), { caller: true }), () => new Promise((d) => setTimeout(d, 1500)));
    const wait0 = Date.now() + 20_000;
    await run({ slug: "quick-tool", inputs: inputs(2) }, slowSettle);
    const plain = capped;
    await run({ slug: "quick-tool", inputs: inputs(2) }, windowed(20_000, paidBy(300), { caller: true }));
    ok(capped - plain > 1_000 && wait0 > Date.now(), `the time a settlement takes comes off the caller's wait (${Math.round(plain)} ms left, ${Math.round(capped)} without it)`);
    await run({ slug: "quick-tool", inputs: inputs(20) }, arm(paidBy(8), async () => {}));
    ok(capped > 40_000, `a payment settled after its first input is not refused or cut for its expiry (${Math.round(capped)} ms)`);
    // A refusal of ours met by the first input charges nobody; met later, it is waited out.
    let calls = 0, settled = 0; const order = [];
    const busyAt = (at, times = 1) => { calls = 0; settled = 0; order.length = 0; kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { calls++; order.push("run"); if (calls >= at && calls < at + times) throw Object.assign(new Error("busy"), { statusCode: 429, retryAfter: 1 }); return {}; } }, big } }); };
    const charged = () => arm(paidBy(300), async () => { settled++; order.push("settle"); });
    const runBusy = (n, r) => kit.makeBatchHandler({ enabled: () => true, busyWaitMs: 5 })({ slug: "quick-tool", inputs: inputs(n) }, r);
    busyAt(1); const early = await rejects(runBusy(3, charged()));
    ok(early?.statusCode === 503 && settled === 0 && calls === 1, `busy at the first input: refused before any charge (${early?.statusCode}, ${settled} settled)`);
    busyAt(3, 2); const late = await runBusy(6, charged());
    ok(late.complete === true && late.results.length === 6 && late.results.every((x, i) => x.index === i) && settled === 1 && order.slice(0, 2).join() === "run,settle", `busy after the charge: waited out and answered whole, in order (${order.join()})`);
    busyAt(3, 2); const unpaidBusy = await rejects(runBusy(6, paidBy(300)));
    ok(unpaidBusy?.statusCode === 503, `control: an uncharged batch is refused as before (${unpaidBusy?.statusCode})`);
    busyAt(99); const closing = await runBusy(3, arm(windowed(8_000, paidBy(300), { caller: true }), async () => { settled++; })).catch((e) => e);
    ok(closing.complete === true && settled === 0, `too little of the caller's wait left to charge it first: it runs, and is charged after its run (${closing.complete ? "served" : closing.message}, ${settled} settled first)`);
    // The whole run stays under one ceiling, its first input included.
    let nth = 0, left2 = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { if (nth++ === 0) await new Promise((d) => setTimeout(d, 700)); else left2 = runCeilingLeftMs(); return {}; } }, big } });
    await kit.makeBatchHandler({ enabled: () => true, ceilingMs: 9_000 })({ slug: "quick-tool", inputs: inputs(2) }, arm(paidBy(300), async () => {}));
    ok(left2 > 0 && left2 < 8_400, `the first input's time comes off the batch's ceiling (${Math.round(left2)} of 9000 ms left)`);
    // Too slow for the rest to fit after the first input: refused uncharged, not charged and cut off.
    let slowPaid = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { await new Promise((d) => setTimeout(d, 1_250)); return {}; } }, big } });
    const slowE = await rejects(kit.makeBatchHandler({ enabled: () => true, ceilingMs: 7_000 })({ slug: "quick-tool", inputs: inputs(20) }, arm(paidBy(300), async () => { slowPaid++; })));
    const slowOk = await kit.makeBatchHandler({ enabled: () => true, ceilingMs: 7_000 })({ slug: "quick-tool", inputs: inputs(5) }, arm(paidBy(300), async () => { slowPaid++; }));
    ok(slowE?.error === "batch_out_of_time" && slowPaid === 0 && slowOk.complete, `a batch whose inputs are all slow is not charged first; one that ends in its time is served (${slowE?.error}, ${slowPaid} charged)`);
    const slowReq = arm(paidBy(300), async () => { slowPaid++; });
    const slowSaid = await rejects(kit.makeBatchHandler({ enabled: () => true, ceilingMs: 7_000 })({ slug: "quick-tool", inputs: inputs(20) }, slowReq));
    ok(/ran out of time/.test(slowSaid?.message) && /Send fewer inputs/.test(slowSaid.message) && kit.batchInputsFailed(slowReq) && !kit.batchRefusedByUs(slowReq) && slowPaid === 0, `one too slow for its time is run as any batch, uncharged, and counts as one its inputs failed (${slowSaid?.message?.slice(0, 60)})`);
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { await new Promise((d) => setTimeout(d, 60)); return {}; } }, big } });
    const short = await kit.makeBatchHandler({ enabled: () => true, ceilingMs: 5_030 })({ slug: "quick-tool", inputs: inputs(2) }, arm(paidBy(300), async () => { slowPaid++; })).catch((e) => e);
    ok(short.complete === true && slowPaid === 0, `and when only the time to settle first is short, it is served and charged after (${short.complete ? "served" : short.message})`);
    // One slow input does not stand for the rest: others join it, and the batch is charged once the quick ones show that it fits.
    const mixedRun = async (n, ceilingMs, ms) => { let k = 0, at = 0, paidAt = null; const req = arm(paidBy(300), async () => { slowPaid++; paidAt = at; }); kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { at++; await new Promise((d) => setTimeout(d, ms(k++))); return {}; } }, big } }); const x = await kit.makeBatchHandler({ enabled: () => true, ceilingMs })({ slug: "quick-tool", inputs: inputs(n) }, req).catch((e) => e); return { x, paidAt, ran: at }; };
    const slowFirst = await mixedRun(20, 9_000, (k) => (k === 0 ? 1_400 : 20));
    ok(slowFirst.x.complete === true && slowPaid === 1 && slowFirst.paidAt < 20 && slowFirst.ran === 20, `a slow first input beside quick ones: served whole and charged once, before the rest (${slowFirst.x.complete ? "served" : slowFirst.x.message}; charged after ${slowFirst.paidAt} of ${slowFirst.ran})`);
    // All slow, yet a batch not charged first ends in its time: so does this one.
    const allSlow = await mixedRun(16, 7_500, () => 1_100);
    ok(allSlow.x.complete === true && slowPaid === 1, `sixteen slow inputs that fit are served, as a batch charged after its run is (${allSlow.x.complete ? "served" : allSlow.x.message})`);
    // An input that fails while the first is still out is heard before any charge.
    const lateBad = await mixedRun(20, 9_000, (k) => { if (k === 1) throw Object.assign(new Error("no"), { statusCode: 400 }); return k === 0 ? 1_400 : 20; });
    ok(lateBad.x.statusCode === 422 && slowPaid === 1 && lateBad.ran < 5, `a bad input beside a slow first one ends the batch uncharged (${lateBad.x.statusCode}, ${lateBad.ran} ran)`);
    // One quick answer among slow ones does not stand for the rest: not charged, then cut off.
    slowPaid = 0;
    const oneQuick = await mixedRun(20, 7_500, (k) => (k === 1 ? 20 : 1_300));
    ok(oneQuick.x.error === "batch_out_of_time" && slowPaid === 0, `one quick input among slow ones does not get the batch charged (${oneQuick.x.error}, ${slowPaid} charged)`);
    const quickFirst = await mixedRun(20, 7_500, (k) => (k === 0 ? 20 : 1_300));
    ok(quickFirst.x.error === "batch_out_of_time" && slowPaid === 0, `nor does a quick first input before slow ones (${quickFirst.x.error}, ${slowPaid} charged)`);
    // Waiting for an input that has just started would cost a batch that fits its whole time: it runs on instead.
    const slowFrom = Date.now(), quickThenSlow = await mixedRun(12, 16_400, (k) => (k === 0 ? 20 : 3_400));
    const slowTook = Date.now() - slowFrom;
    ok(quickThenSlow.x.complete === true && slowPaid <= 1 && slowTook < 15_500, `a quick first input before eleven slow ones that fit is served with no round lost (${slowTook} ms, ${quickThenSlow.x.complete ? "served" : quickThenSlow.x.message}, ${slowPaid} charged)`);
    // A slow first input is joined after about a second, whatever the time limit.
    const joinFrom = Date.now(), startedAt = [];
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { startedAt.push(Date.now() - joinFrom); await new Promise((d) => setTimeout(d, startedAt.length === 1 ? 2_800 : 10)); return {}; } }, big } });
    await kit.makeBatchHandler({ enabled: () => true, ceilingMs: 45_000 })({ slug: "quick-tool", inputs: inputs(9) }, arm(paidBy(300), async () => {}));
    ok(startedAt[1] >= 900 && startedAt[1] < 2_300, `a slow first input is joined after about a second (${startedAt[1]} ms)`);
    // Nor does the first input run alone for long when the batch needs nearly all its time.
    const nearly = await mixedRun(9, 18_000, () => 5_400);
    ok(nearly.x.complete === true, `nine inputs that need nine tenths of the time are served (${nearly.x.complete ? "served" : nearly.x.message})`);
    // A payment that expires while slow inputs run is taken just before, when the batch is on course, and refused uncharged when it is not.
    const expiring = async (n, ms, windowMs, ceilingMs = 5_000) => {
      let settledAt = null, ran = 0; const t0 = Date.now();
      const r = arm(windowed(windowMs, paidBy(300)), async () => { if (Date.now() > t0 + windowMs) throw Object.assign(new Error("expired"), { statusCode: 402 }); settledAt = ran; });
      kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { ran++; const wait = typeof ms === "function" ? ms(ran) : ms; await new Promise((d) => setTimeout(d, wait)); return {}; } }, big } });
      const x = await kit.makeBatchHandler({ enabled: () => true, ceilingMs })({ slug: "quick-tool", inputs: inputs(n) }, r).catch((e) => e);
      return { x, settledAt, ran, r };
    };
    const onCourse = await expiring(12, 700, 5_500), offCourse = await expiring(12, 1_400, 5_500), lastOut = await expiring(3, 1_800, 5_500), noAnswer = await expiring(3, 900, 4_200), longLife = await expiring(5, 700, 60_000);
    ok(onCourse.x.complete === true && onCourse.settledAt > 1 && onCourse.settledAt < 12, `a slow batch whose payment is about to expire is charged before it does and served whole (${onCourse.x.complete ? "served" : onCourse.x.message}; charged after ${onCourse.settledAt} started)`);
    ok(offCourse.x.error === "batch_out_of_time" && /payment expires/.test(offCourse.x.message) && offCourse.settledAt === null && offCourse.ran < 12 && kit.batchInputsFailed(offCourse.r), `one that would not end in its time stops there, uncharged (${offCourse.x.error}, ${offCourse.ran} ran)`);
    ok(lastOut.x.complete === true && lastOut.settledAt === 3 && noAnswer.x.complete === true && noAnswer.settledAt !== null, `with its last inputs still out, or its first not answered yet, it is charged in time too (${lastOut.x.complete ? "served" : lastOut.x.message}, ${noAnswer.x.complete ? "served" : noAnswer.x.message})`);
    // Several do: the payment is not taken for a batch that cannot end in its time.
    const turnsSlow = await expiring(12, (k) => (k <= 3 ? 30 : 3_000), 7_500, 9_000);
    ok(turnsSlow.settledAt === null && turnsSlow.x.complete !== true, `quick inputs, then slow ones that cannot end in time: not charged (charged after ${turnsSlow.settledAt}, ${turnsSlow.x.complete ? "served" : turnsSlow.x.message})`);
    // Nor do the free lanes sit idle while a slow input after quick ones is waited out.
    const idleFrom = Date.now(), laneIdle = await expiring(20, (k) => (k <= 4 ? 20 : k === 5 ? 3_000 : 1_000), 60_000, 8_000), idleTook = Date.now() - idleFrom;
    ok(laneIdle.x.complete === true && idleTook < 7_600, `quick inputs, then one slow among the rest: the free lanes keep running while it is waited out (${laneIdle.x.complete ? "served" : laneIdle.x.message} in ${idleTook} ms, charged after ${laneIdle.settledAt})`);
    const stillOut = await expiring(20, (k) => (k === 1 ? 30 : 4_000), 7_000, 14_000);
    ok(stillOut.settledAt === null && stillOut.x.complete !== true, `one quick input, then slow ones still out that cannot end in time: not charged (charged after ${stillOut.settledAt}, ${stillOut.x.complete ? "served" : stillOut.x.message})`);
    // One slow input among quick ones does not stand for those not started yet.
    const oneSlow = await expiring(20, (k) => (k === 3 ? 3_500 : 250), 6_000, 8_500);
    ok(oneSlow.x.complete === true && oneSlow.settledAt !== null, `one slow input does not get a batch refused as its payment is about to expire (${oneSlow.x.complete ? "served" : oneSlow.x.message}, charged after ${oneSlow.settledAt})`);
    ok(longLife.x.complete === true && longLife.settledAt === null, "control: a payment with time to spare is charged after the run");
    // Only the first inputs take two queries at a slow pace: the rest are counted at the one each must send.
    for (const heavy of [1, 4, 8]) { const { currentRequestScope: sc } = await import("../src/request-timing.js"); let k = 0, paid = 0;
      kit.configureBatch({ catalog: { quick: { ...quick, slug: "first-two", handler: async () => { const n = k++ < heavy ? 2 : 1; sc().queryPaceMs = 100; sc().querySends = (sc().querySends || 0) + n; await new Promise((d) => setTimeout(d, 100)); return {}; } }, big } });
      const { requestTimingMiddleware: mw } = await import("../src/request-timing.js"), { EventEmitter: E } = await import("node:events");
      const x = await new Promise((yes) => mw(() => "k")({ headers: {} }, new E(), () => { kit.makeBatchHandler({ enabled: () => true, ceilingMs: 3_400 })({ slug: "first-two", inputs: inputs(20) }, arm(paidBy(300), async () => { paid++; })).then(yes, yes); }));
      ok(x.complete === true && paid === 0, `${heavy} first input(s) of two queries do not get the batch refused for the rest (${x.complete ? "served" : x.message})`); }
    // One input is never charged first, so its payment's expiry still bounds the run.
    const { paymentExpiryBinds } = await import("../src/settle-first.js");
    let oneSettled = 0, boundInRun = null, cutAt = Infinity;
    const oneReq = arm(paidBy(300), async () => { oneSettled++; });
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { boundInRun = paymentExpiryBinds(oneReq); await new Promise((d) => setTimeout(d, 60)); if (Date.now() > cutAt) throw new Error("cut off"); return {}; } }, big } });
    const oneRun = await kit.makeBatchHandler({ enabled: () => true })({ slug: "quick-tool", inputs: inputs(1) }, oneReq);
    cutAt = 0;
    const shortOne = await rejects(kit.makeBatchHandler({ enabled: () => true })({ slug: "quick-tool", inputs: inputs(1) }, arm(paidBy(5), async () => {})).then((x) => { if (x.complete) throw Object.assign(new Error("served"), { served: true }); }));
    ok(oneRun.complete && boundInRun === true && oneSettled === 0 && shortOne?.error === "batch_out_of_time", `a batch of one input due to be charged first is charged after it, inside its payment's life (${boundInRun}, ${shortOne?.statusCode})`);
    // Time this server made the first input wait is not the input's: short of time for it, the batch is told we were busy.
    const { runInScope: scoped } = await (async () => { const t = await import("../src/request-timing.js"), { EventEmitter: E } = await import("node:events"); return { runInScope: (fn) => new Promise((yes, no) => t.requestTimingMiddleware(() => "k")({ headers: {} }, new E(), () => { fn(t).then(yes, no); })) }; })();
    const waitedFirst = (waitMs, ceilingMs) => { let first = true, paid = 0; kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { const { currentRequestScope: sc } = await import("../src/request-timing.js"); if (first) { first = false; await new Promise((d) => setTimeout(d, waitMs)); } else waitMs = 0; sc().queryWaitMs = (sc().queryWaitMs || 0) + waitMs; await new Promise((d) => setTimeout(d, 20)); return {}; } }, big } }); const r = arm(paidBy(300), async () => { paid++; }); return scoped(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs })({ slug: "quick-tool", inputs: inputs(20) }, r)).then((x) => ({ x, paid, r }), (e) => ({ e, paid, r })); };
    const servedLate = await waitedFirst(1_200, 7_500), toldBusy = await waitedFirst(1_200, 6_000);
    ok(servedLate.x?.complete && servedLate.paid === 1 && toldBusy.x?.complete && toldBusy.paid === 0, `our own wait before the first input costs it nothing: with too little time left to charge first it is charged after (${servedLate.x ? "served" : servedLate.e?.message}; ${toldBusy.e?.statusCode})`);
    // Only the last try is timed, and a wait before an earlier try is not subtracted from it.
    let triesN = 0, retriedPaid = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { const { currentRequestScope: sc } = await import("../src/request-timing.js"); triesN++; sc().queryPaceMs = 5; if (triesN <= 2) { await new Promise((d) => setTimeout(d, 600)); sc().queryWaitMs = (sc().queryWaitMs || 0) + 600; if (triesN === 2) throw Object.assign(new Error("busy"), { statusCode: 429, hint: "busy", shed: true }); } else await new Promise((d) => setTimeout(d, triesN === 3 ? 1_000 : 20)); return {}; } }, big } });
    const tries = (n, ceilingMs) => scoped(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs, busyWaitMs: 5 })({ slug: "paced-tool", inputs: inputs(n) }, arm(paidBy(300), async () => { retriedPaid++; })));
    await tries(1, 9_000); // the pace is known from here, so the next holds the lane and tries again
    const thirdTry = await tries(20, 8_300).catch((e) => e);
    ok(triesN > 20 && retriedPaid <= 1 && thirdTry.complete === true, `a batch whose first input is tried again and slow is still served (${thirdTry?.statusCode}, ${thirdTry?.message?.slice(0, 40)})`);
    // Nor are the queries of an earlier try counted as what each input takes.
    let sendTries = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { const { currentRequestScope: sc } = await import("../src/request-timing.js"); sc().queryPaceMs = 5; sc().querySends = (sc().querySends || 0) + (++sendTries === 1 ? 500 : 1); if (sendTries === 1) throw Object.assign(new Error("busy"), { statusCode: 429, hint: "busy", shed: true }); return {}; } }, big } });
    const paidBefore = retriedPaid, sentTwice = await tries(20, 12_000).catch((e) => e);
    ok(sentTwice.complete === true && retriedPaid === paidBefore + 1, `an input tried again is counted by its last try's queries (${sentTwice.complete ? "served" : sentTwice.message})`);
    {
    // Short of time for two queries an input only because another batch held the turn: we were busy.
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "two-tool", handler: async () => { const { currentRequestScope: sc } = await import("../src/request-timing.js"); sc().queryPaceMs = 200; sc().querySends = (sc().querySends || 0) + 2; await new Promise((d) => setTimeout(d, 20)); return {}; } }, big } });
    let twoPaid = 0;
    const goTwo = (n, settleMs) => scoped(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000 })({ slug: "two-tool", inputs: inputs(n) }, arm(paidBy(300), async () => { twoPaid++; await new Promise((d) => setTimeout(d, settleMs)); })));
    const byItself = await goTwo(20, 0).catch((e) => e), holder = goTwo(2, 3_800);
    await new Promise((d) => setTimeout(d, 100));
    const behind = await goTwo(20, 0).catch((e) => e);
    await holder;
    ok(byItself.complete === true && twoPaid >= 2 && behind.complete === true, `a batch that waited for another and still ends in its time is served (${byItself.complete ? "served" : byItself.message}; ${behind?.statusCode} ${behind?.message?.slice(0, 40)})`);
    // Its pace not yet known, a batch asks for the turn with both queries of each input counted.
    const coldTwo = kit.configureBatch({ catalog: { quick: { ...quick, slug: "two-tool", handler: async () => { const { currentRequestScope: sc } = await import("../src/request-timing.js"); sc().queryPaceMs = 200; sc().querySends = (sc().querySends || 0) + 2; await new Promise((d) => setTimeout(d, 20)); return {}; } }, cold: { ...quick, slug: "cold-two", handler: async () => { const { currentRequestScope: sc } = await import("../src/request-timing.js"); sc().queryPaceMs = 200; sc().querySends = (sc().querySends || 0) + 2; return {}; } }, big } });
    const holder2 = goTwo(2, 3_000), paidThen = twoPaid;
    await new Promise((d) => setTimeout(d, 100));
    const coldRun = await rejects(scoped(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000 })({ slug: "cold-two", inputs: inputs(20) }, arm(paidBy(300), async () => { twoPaid += 10; }))));
    await holder2;
    ok(coldTwo > 0 && coldRun?.statusCode === 503 && /^Other batches/.test(coldRun.message) && twoPaid === paidThen + 1, `and one whose pace was not known asks for the turn at two queries an input, uncharged (${coldRun?.statusCode} ${coldRun?.message?.slice(0, 40)}, ${twoPaid - paidThen} charged)`);
    }
    // An input our limit refused beside one the clock cut off: ours, not the source's.
    let mixN = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { const n = ++mixN; if (n === 1) { await new Promise((d) => setTimeout(d, 30)); return {}; } if (n === 2) { await new Promise((d) => setTimeout(d, 60)); throw Object.assign(new Error("busy"), { statusCode: 429, hint: "busy", shed: true }); } await new Promise((d) => setTimeout(d, 700)); throw new Error("cut off"); } }, big } });
    const mixReq = paidBy(300), mix = await rejects(kit.makeBatchHandler({ enabled: () => true, ceilingMs: 500 })({ slug: "quick-tool", inputs: inputs(3) }, mixReq));
    ok(mix?.statusCode === 503 && mix.attribution === "ours" && /this server is busy/.test(mix.message) && kit.batchCutShortByUs(mixReq), `our limit beside the batch's clock is said to be ours (${mix?.statusCode} ${mix?.attribution})`);
    // A tool sent at a pace of ours: charged batches run one at a time, and one that cannot fit is refused uncharged.
    const { requestTimingMiddleware, currentRequestScope } = await import("../src/request-timing.js");
    const { EventEmitter } = await import("node:events");
    const runInScope = (fn) => new Promise((yes, no) => requestTimingMiddleware(() => "k")({ headers: {} }, new EventEmitter(), () => { fn().then(yes, no); }));
    let atOnce = 0, most = 0, paidN = 0, sends = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { sends++; currentRequestScope().queryPaceMs = 400; await new Promise((d) => setTimeout(d, 60)); return {}; } }, big } });
    const paced = (n, ceilingMs, over = {}) => runInScope(() => { const r = arm(paidBy(300), async () => { paidN++; atOnce++; most = Math.max(most, atOnce); }); return kit.makeBatchHandler({ enabled: () => true, ceilingMs, ...over })({ slug: "paced-tool", inputs: inputs(n) }, r).finally(() => { atOnce--; }); });
    await paced(2, 45_000);
    most = 0; atOnce = 0; paidN = 0;
    const trio = await Promise.all([1, 2, 3].map(() => paced(6, 45_000)));
    ok(trio.every((x) => x.complete) && paidN === 3 && most <= 1, `batches charged first on a paced tool run one at a time, all served (${paidN} charged, ${most} at once)`);
    sends = 0; paidN = 0;
    const tight = await Promise.allSettled([1, 2].map(() => paced(20, 9_000, { chargeSpareMs: 0 })));
    const refusedBusy = tight.filter((x) => x.status === "rejected").map((x) => x.reason);
    ok(refusedBusy.length === 1 && refusedBusy[0].statusCode === 503 && refusedBusy[0].hint === "busy" && refusedBusy[0].retryAfter > 0 && paidN === 1 && sends === 20, `one with no time left for its inputs at that pace is refused before any runs or is charged (${refusedBusy[0]?.statusCode}, ${paidN} charged, ${sends} sends)`);
    // A pace not known yet (the first batch after a start): learned from the first input, before any charge.
    let coldPaid = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "cold-tool", handler: async () => { currentRequestScope().queryPaceMs = 400; await new Promise((d) => setTimeout(d, 60)); return {}; } }, big } });
    const cold = await Promise.allSettled([1, 2].map(() => runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 8_600, chargeSpareMs: 0 })({ slug: "cold-tool", inputs: inputs(20) }, arm(paidBy(300), async () => { coldPaid++; })))));
    const coldServed = cold.filter((x) => x.status === "fulfilled" && x.value.complete).length;
    ok(coldServed >= 1 && coldPaid <= coldServed && cold.every((x) => x.status === "fulfilled" || x.reason.hint === "busy"), `two at once before the pace is known: each is served, or refused as busy and not charged (${coldServed} served, ${coldPaid} charged)`);
    // A source's own refusals after the charge are tried twice more, no further.
    let theirCalls = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { if (++theirCalls === 1) return {}; throw Object.assign(new Error("later"), { statusCode: 503, attribution: "upstream" }); } }, big } });
    await rejects(runBusy(2, arm(paidBy(300), async () => {})));
    ok(theirCalls === 4, `a source that keeps refusing is asked three times in all for an input (${theirCalls - 1})`);
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { currentRequestScope().queryPaceMs = 400; await new Promise((d) => setTimeout(d, 60)); return {}; } }, big } });
    // Answers too large together, and inputs too slow with no limit of ours met, are the batch's own doing; a wait on ours is not.
    const marksOf = async (handler, over) => {
      kit.configureBatch({ catalog: { quick: { ...quick, handler }, big } });
      const r = arm(paidBy(300), async () => {}), e = await rejects(kit.makeBatchHandler({ enabled: () => true, busyWaitMs: 5, ...over })({ slug: "quick-tool", inputs: inputs(4) }, r));
      return [e?.error, kit.batchInputsFailed(r), kit.batchRefusedByUs(r)].join(" ");
    };
    let nthSlow = 0;
    const fatMark = await marksOf(async () => ({ t: "x".repeat(400) }), { maxAnswerBytes: 900 });
    const slowMark = await marksOf(async () => { if (++nthSlow > 1) await new Promise((_, no) => setTimeout(no, 6_000, new Error("cut off"))); return {}; }, { ceilingMs: 5_400 });
    let nthBusy = 0;
    const oursSlow = await marksOf(async () => { nthBusy++; if (nthBusy === 2) throw Object.assign(new Error("busy"), { statusCode: 429, hint: "busy", shed: true }); if (nthBusy > 2) await new Promise((_, no) => setTimeout(no, 6_000, new Error("cut off"))); return {}; }, { ceilingMs: 5_400 });
    ok(fatMark === "batch_answer_too_large true false" && slowMark === "batch_out_of_time true false" && oursSlow === "batch_out_of_time false true", `what a charged batch ended on is told apart (${fatMark}; ${slowMark}; ${oursSlow})`);
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { currentRequestScope().queryPaceMs = 400; await new Promise((d) => setTimeout(d, 60)); return {}; } }, big } });
    // Paid and waiting on a slow settlement, a batch keeps its turn; one whose input hangs gives it up.
    const lanes = (over) => (n, r) => runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000, laneStallMs: 150, ...over })({ slug: "paced-tool", inputs: inputs(n) }, r));
    const t1 = Date.now(), slowRun = lanes({})(3, arm(paidBy(300), () => new Promise((d) => setTimeout(d, 2_000)))), next = await lanes({})(3, arm(paidBy(300), async () => {})), nextMs = Date.now() - t1;
    ok(next.complete && nextMs >= 2_000 && (await slowRun).complete, `a batch whose settlement is slow keeps its turn, and both are served (${nextMs} ms)`);
    // After a slow settlement the turn is held for the rest of the inputs, and given up when they hang.
    const afterSettle = async (hang) => {
      const began = [];
      kit.configureBatch({ catalog: { quick: { ...quick, slug: "settle-tool", handler: async (x) => { began.push([x.who, Date.now()]); const n = began.filter(([w]) => w === x.who).length; currentRequestScope().queryPaceMs = 100; await new Promise((d) => setTimeout(d, hang && x.who === "a" && n > 1 ? 2_500 : 120)); return {}; } }, big } });
      const go = (who, n, settleMs) => runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000, laneStallMs: 300 })({ slug: "settle-tool", inputs: inputs(n).map((x) => ({ ...x, who })) }, arm(paidBy(300), () => new Promise((d) => setTimeout(d, settleMs)))));
      await go("warm", 2, 0); // the pace is known from here
      const t = Date.now(), a = go("a", hang ? 3 : 10, hang ? 700 : 3_000);
      await new Promise((d) => setTimeout(d, 20));
      const b = go("b", 2, 0);
      await Promise.all([a, b]);
      return { b: began.find(([w]) => w === "b")[1] - t, lastA: began.findLast(([w]) => w === "a")[1] - t };
    };
    const held = await afterSettle(false), hung = await afterSettle(true);
    ok(held.b >= held.lastA && hung.b < 2_000, `after a slow settlement a batch keeps its turn for its other inputs, and gives it up when they hang (${held.b} after ${held.lastA}; ${hung.b} ms)`);
    // Its turn is held for both queries of each input after it is charged.
    {
      const began = [];
      kit.configureBatch({ catalog: { quick: { ...quick, slug: "pair-tool", handler: async (x) => { began.push([x.who, Date.now()]); const c = currentRequestScope(); c.queryPaceMs = 100; c.querySends = (c.querySends || 0) + 2; await new Promise((d) => setTimeout(d, x.who === "a" ? 800 : 20)); return {}; } }, big } });
      const go = (who, n) => runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000, laneStallMs: 1_000 })({ slug: "pair-tool", inputs: inputs(n).map((x) => ({ ...x, who })) }, arm(paidBy(300), async () => {})));
      await go("warm", 2);
      const a = go("a", 10);
      await new Promise((d) => setTimeout(d, 20));
      await Promise.all([a, go("b", 2)]);
      const b1 = began.find(([w]) => w === "b")[1], aN = began.findLast(([w]) => w === "a")[1];
      ok(b1 >= aN + 700, `a charged batch of two queries an input keeps its turn to the end (${b1 - aN} ms after its last input began)`);
    }
    // The note of buyers whose next batches are charged first.
    const note = await import("../src/batch-charge-first.js");
    note._batchChargeFirstResetForTest();
    const at = 1_000_000;
    note.noteBatchChargeFirst("0xa", at); note.noteBatchChargeFirst("", at);
    const during = await note.batchChargeFirstDue("0xa", at + note.CHARGE_FIRST_MS - 1), past2 = await note.batchChargeFirstDue("0xa", at + note.CHARGE_FIRST_MS), other2 = await note.batchChargeFirstDue("0xb", at), none = await note.batchChargeFirstDue("", at);
    for (let i = 0; i < 5_000; i++) note.noteBatchChargeFirst(`k${i}`, at);
    ok(during && !past2 && !other2 && !none && !(await note.batchChargeFirstDue("0xa", at)) && await note.batchChargeFirstDue("k4999", at) && await note.batchChargeFirstDue("k0", at), "the note holds one buyer for 30 minutes, nobody else, and its oldest goes when it is full");
    note._batchChargeFirstResetForTest();
    let hungN = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { currentRequestScope().queryPaceMs = 400; await new Promise((d) => setTimeout(d, ++hungN === 1 ? 2_000 : 60)); return {}; } }, big } });
    const t2 = Date.now(), hungRun = lanes({})(3, arm(paidBy(300), async () => {}));
    await new Promise((d) => setTimeout(d, 20));
    const past = await lanes({})(3, arm(paidBy(300), async () => {})), pastMs = Date.now() - t2;
    ok(past.complete && pastMs < 1_800 && (await hungRun).complete, `a batch whose input hangs gives its turn up, and is served after (${pastMs} ms)`);
    // Inputs that keep ending, but slower than the pace, do not keep the turn past twice what the pace needs.
    const starts = [];
    const steady = (who) => runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000, laneStallMs: 400 })({ slug: "steady-tool", inputs: inputs(18).map((x) => ({ ...x, who })) }, paidBy(300)));
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "steady-tool", handler: async (x) => { starts.push([x.who, Date.now()]); currentRequestScope().queryPaceMs = 5; await new Promise((d) => setTimeout(d, 150)); return {}; } }, big } });
    await steady("warm");
    const t3 = Date.now(), pairRun = await Promise.all([steady("a"), steady("b")]);
    const bFrom = starts.find(([w]) => w === "b")[1] - t3;
    ok(pairRun.every((x) => x.complete) && bFrom >= 350 && bFrom < 750, `a batch slower than the pace gives its turn up in time (${bFrom} ms of about 900)`);
    // A batch charged after its run waits its turn too: refused for it, it has run nothing; a busy input is tried again.
    let postSends = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { postSends++; currentRequestScope().queryPaceMs = 400; await new Promise((d) => setTimeout(d, 60)); return {}; } }, big } });
    const post = (r) => runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 9_000 })({ slug: "paced-tool", inputs: inputs(20) }, r));
    const reqs = [paidBy(300), paidBy(300)], two = await Promise.allSettled(reqs.map(post));
    ok(two.filter((x) => x.status === "fulfilled").length === 1 && postSends === 20 && two.findIndex((x) => x.status === "rejected") === 1 && kit.batchRefusedByUs(reqs[1]), `batches charged after their run take turns, and one refused has run nothing (${postSends} sends)`);
    let busyN = 0;
    const busyFrom = (from, to) => { busyN = 0; kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { busyN++; if (busyN >= from && busyN < to) throw Object.assign(new Error("busy"), { statusCode: 429, hint: "busy", shed: true }); return {}; } }, big } }); };
    const small = (r) => runInScope(() => kit.makeBatchHandler({ enabled: () => true, busyWaitMs: 5 })({ slug: "paced-tool", inputs: inputs(4) }, r));
    busyFrom(3, 5); const waited = await small(paidBy(300));
    const spentOne = paidBy(300); busyFrom(2, 99); const ranSome = await rejects(small(spentOne));
    const spentNone = paidBy(300); busyFrom(1, 99); await rejects(small(spentNone));
    ok(waited.complete && ranSome?.attribution === "ours" && !kit.batchRefusedByUs(spentOne) && kit.batchRefusedByUs(spentNone), "one that met our limit after inputs had run unpaid is counted, one that ran nothing is not");
    let inRerun = 0, mostRerun = 0;
    const { markSettledFirstResend } = await import("../src/settle-first.js");
    const rerun = () => { const r = paidBy(300); markSettledFirstResend(r, { at: Date.now() }); return r; };
    kit.configureBatch({ catalog: { quick: { ...quick, slug: "paced-tool", handler: async () => { currentRequestScope().queryPaceMs = 400; mostRerun = Math.max(mostRerun, ++inRerun); await new Promise((d) => setTimeout(d, 60)); inRerun--; return {}; } }, big } });
    const paced2 = kit.makeBatchHandler({ enabled: () => true, ceilingMs: 12_000 });
    const both = await Promise.all([1, 2, 3].map(() => runInScope(() => paced2({ slug: "paced-tool", inputs: inputs(4) }, rerun()))));
    const big2 = rerun(), bigE = await rejects(runInScope(() => kit.makeBatchHandler({ enabled: () => true, ceilingMs: 5_000 })({ slug: "paced-tool", inputs: inputs(20) }, big2)));
    const { resendRanNothing } = await import("../src/settle-first.js");
    ok(bigE?.statusCode === 422 && resendRanNothing(big2) && /with a new payment/.test(bigE.message), "a free rerun refused before anything ran is marked so, and told that fewer inputs need a new payment");
    ok(both.every((x) => x.complete) && mostRerun <= 3, `free reruns sent together take turns (${mostRerun} inputs at once)`);
    ok(/Other batches/.test(refusedBusy[0].message), "and is told other batches hold the rate");
    // With no other batch, only what the pace itself needs is asked; past that, waiting never helps.
    const alone = await paced(20, 13_000), paidAlone = paidN, justFits = await paced(20, 10_500).catch((e) => e);
    ok(justFits.complete === true && paidN - paidAlone <= 1, `a batch that fits only just runs, charged once it clearly fits or after its run (${justFits?.statusCode}, ${paidN - paidAlone} charged)`);
    const tooBig = await rejects(paced(20, 8_500));
    ok(alone.complete && tooBig?.error === "batch_out_of_time" && /Send fewer inputs/.test(tooBig.message) && !/Other batches|Retry in/.test(tooBig.message) && tooBig.retryAfter === undefined, `alone, a batch that fits its pace runs, and one too large for its time is told to send fewer inputs (${tooBig?.statusCode})`);
    const mark = {};
    busyAt(1); await rejects(runBusy(3, mark)); const busyCounted = !kit.batchRefusedByUs(mark);
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { throw Object.assign(new Error("busy"), { statusCode: 503, hint: "source-busy", attribution: "upstream" }); } }, big } });
    const theirs = {}, theirsE = await rejects(runBusy(1, theirs));
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { throw Object.assign(new Error("busy"), { statusCode: 503, hint: "source-busy", attribution: "ours" }); } }, big } });
    const oursM = {}, oursE = await rejects(runBusy(1, oursM));
    ok(busyCounted && theirsE.attribution === "upstream" && !kit.batchRefusedByUs(theirs) && oursE.attribution === "ours" && /this server is busy/.test(oursE.message) && kit.batchRefusedByUs(oursM), "a limit of ours is said to be ours and marked so the guard does not count it; a source's own is not");
    ok(kit.paceNeedMs(19, 625, 45_000) === 23_750 && kit.paceNeedMs(19, 1250, 45_000) === 38_250, "the time asked for leaves room for other buyers, and a full batch still fits at two replicas");
    let ran = 0;
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { ran++; return {}; } }, big } });
    const refused = await rejects(run({ slug: "quick-tool", inputs: inputs(3) }, arm(paidBy(300), async () => { throw Object.assign(new Error("did not settle"), { statusCode: 402 }); })));
    const invalid = []; const badReq = arm(paidBy(300), async () => { invalid.push(1); });
    await rejects(run({ slug: "no-such-tool", inputs: inputs(3) }, badReq));
    ok(refused?.statusCode === 402 && ran === 1 && invalid.length === 0, `a payment that does not settle runs only the first input, and a body the batch refuses is never charged (${refused?.statusCode}, ${ran} ran)`);
    kit.configureBatch({ catalog: { quick: { ...quick, handler: async () => { capped = runCeilingLeftMs(); return {}; } }, big } });
  }
  // The answer bound: three of 6,000 bytes pass 14,000; no later input starts.
  runs = 0;
  const bounded = kit.makeBatchHandler({ enabled: () => true, maxAnswerBytes: 14_000 });
  const fat = await rejects(bounded({ slug: "big-tool", inputs: inputs(20) }, {}));
  ok(fat?.statusCode === 422 && fat.error === "batch_answer_too_large" && fat.hint === "batch-answer-too-large" && runs <= 2 * kit.BATCH_CONCURRENCY, `answers past the bound stop the batch (${fat?.statusCode}, ${runs} of 20 ran)`);
  // The count is the answer's own size: one byte less than it is refused, its size is served.
  const whole = await run({ slug: "big-tool", inputs: inputs(5) }, {});
  const size = Buffer.byteLength(JSON.stringify(whole), "utf8");
  ok((await kit.makeBatchHandler({ enabled: () => true, maxAnswerBytes: size })({ slug: "big-tool", inputs: inputs(5) }, {})).complete === true
    && (await rejects(kit.makeBatchHandler({ enabled: () => true, maxAnswerBytes: size - 1 })({ slug: "big-tool", inputs: inputs(5) }, {})))?.error === "batch_answer_too_large", `the bound is the size of the answer sent, to the byte (${size})`);
  if (prior.mode !== undefined) process.env.EVM_VALIDITY_FLOOR = prior.mode;
  if (prior.free !== undefined) process.env.FREE_MODE = prior.free;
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
  const keepAlive = kit.BATCH_TOOLS_ALL[0].fromInput;
  ok(kit.BATCH_TOOLS_ALL[0].price === "$0.001" && amountOf(await post(srv.url, "/api/batch", keepAlive)) === 0.001, "the keep-alive's input is quoted at the list price, which is all that pass pays");
  const twoOf = { ...keepAlive, inputs: [...keepAlive.inputs, ...keepAlive.inputs] };
  ok(amountOf(await post(srv.url, "/api/batch", twoOf)) === 0.002, "the keep-alive's input names a tool the batch reads (two of it are quoted twice the price, where an unreadable body quotes the list price)");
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
