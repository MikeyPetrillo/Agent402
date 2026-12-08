// The /v1/images/generations link that joins the walk only with its own cost
// row (IMAGE_TIERS["v1-images"].rowGated, tierLinks), and the explicit
// response_format every image call carries. Offline, stub fetch. Bounds are
// stand-ins derived from public list prices (scripts/lib/stand-in-costs.js);
// no rate is typed here.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
delete process.env.UPSTREAM_COSTS_JSON;
delete process.env.UPSTREAM_COSTS_FILE;
process.env.OPENROUTER_API_KEY = "test-key-not-real";
const { IMAGE_TIERS, tierLinks, imageTierHandler, linkBounds, mediaMarginTable, withinMargin, OPENROUTER_IMAGES_URL, _resetListingCacheForTest } = await import("../src/tools/llm-images-fast-kit.js");
const { setUpstreamCostsForTest, upstreamCostsGaps } = await import("../src/upstream-costs.js");
const { standInCosts } = await import("./lib/stand-in-costs.js");
const { examplePngBase64 } = await import("../src/tools/image-size.js");

console.warn = () => {}; // the kit logs each skipped link and unread listing
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const TIER = IMAGE_TIERS["v1-images"];
const [PRIMARY, FAILOVER] = TIER.chain.map((l) => l.model);
const GATED = TIER.rowGated[0];
ok(TIER.rowGated.length === 1 && GATED.model === "microsoft/mai-image-2.7-flash" && GATED.provider === "azure" && GATED.listed.unit === "token" && GATED.params.aspect_ratio === "1:1",
  "the row-gated link is declared with its provider pin, billing unit and square output");
ok(!TIER.chain.some((l) => l.model === GATED.model), "it is not a link of the documented chain");

// Every image model at the cheapest tier price it is sold at; the gated row is added per case.
const rows = (withGated) => {
  const by = new Map();
  for (const t of Object.values(IMAGE_TIERS)) for (const l of [...t.chain, ...(withGated ? t.rowGated || [] : [])]) by.set(l.model, Math.min(by.get(l.model) ?? Infinity, t.price));
  return standInCosts({ media: [...by] });
};
const strip = (table, model) => { const t = structuredClone(table); delete t.media[model]; return t; };

let calls = [], perModel = {}, listing = null;
const PNG = examplePngBase64();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes("/images/models/") && u.endsWith("/endpoints")) {
    if (!listing) return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
    return { ok: true, status: 200, json: async () => listing(u), text: async () => JSON.stringify(listing(u)) };
  }
  const body = JSON.parse(init.body);
  calls.push({ url: u, body });
  const r = perModel[body.model] ? perModel[body.model](body) : { status: 200, json: { created: 1, data: [{ b64_json: PNG, media_type: "image/png" }] } };
  return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.json), json: async () => r.json, headers: { get: () => "application/json" } };
};
const DOWN = () => ({ status: 502, json: { error: { message: "down" } } });
const run = async (tier = "v1-images", input = { prompt: "a fox" }) => { calls = []; _resetListingCacheForTest(); try { return { out: await imageTierHandler(tier, input) }; } catch (e) { return { err: e }; } };
const sent = () => calls.map((c) => c.body.model).join(",");

// ---- without the row: the route is its chain and nothing else ----
setUpstreamCostsForTest(strip(rows(false), GATED.model));
ok(linkBounds(GATED) === null && tierLinks(TIER).length === TIER.chain.length, "no row: the walk is the chain");
ok(!upstreamCostsGaps().some((g) => g.includes(GATED.model)), "a table without the row is not incomplete for it: the row is the switch, not a required key");
ok(!mediaMarginTable().some((r) => r.model === GATED.model), "no row: the margin table does not list the link");
{
  perModel = { [PRIMARY]: DOWN, [FAILOVER]: DOWN };
  const { err } = await run();
  ok(err?.statusCode === 502 && sent() === `${PRIMARY},${FAILOVER}`, `no row: both links down ends the call with the last link's own error, the gated model never sent (${sent()}; ${err?.statusCode})`);
}

// ---- with the row: it joins after the chain ----
setUpstreamCostsForTest(rows(true));
ok(linkBounds(GATED) && tierLinks(TIER).map((l) => l.model).join(",") === `${PRIMARY},${FAILOVER},${GATED.model}`, "with the row: the link is walked last");
{
  const row = mediaMarginTable().find((r) => r.model === GATED.model);
  ok(row && row.tier === "v1-images" && row.price === TIER.price && withinMargin(row.price, row.worst), "with the row: the margin table holds the link against the route's price");
}
{
  perModel = {};
  const { out } = await run();
  ok(out?.model === PRIMARY && sent() === PRIMARY, "with the row: a healthy primary still serves alone");
  ok(out?.servedBy === PRIMARY && out?.failover === false, "the flagship route's answer names its first link in servedBy, failover false");
  perModel = { [PRIMARY]: DOWN };
  const b = await run();
  ok(b.out?.model === FAILOVER && sent() === `${PRIMARY},${FAILOVER}`, "with the row: the documented failover still serves before it");
  perModel = { [PRIMARY]: DOWN, [FAILOVER]: DOWN };
  const c = await run();
  const last = calls.at(-1)?.body;
  ok(c.out?.model === GATED.model && sent() === `${PRIMARY},${FAILOVER},${GATED.model}`, `with the row: both chain links down, the gated link serves and the answer names it (${sent()})`);
  ok(b.out?.servedBy === FAILOVER && b.out?.failover === true && c.out?.servedBy === GATED.model && c.out?.failover === true, "the documented failover and a row-gated link both mark the answer a failover and name the model in servedBy");
  ok(last?.provider?.only?.[0] === "azure" && last?.aspect_ratio === "1:1" && last?.n === 1 && calls.at(-1).url === OPENROUTER_IMAGES_URL, "its request carries the provider pin and the square output");
  // The answer as the supervised call read it: PNG, token counts and the
  // upstream's billing fields, which never reach a buyer.
  const billing = { cost: 1, is_byok: false, cost_details: { upstream_inference_cost: 1 } };
  perModel[GATED.model] = () => ({ status: 200, json: { created: 1, data: [{ b64_json: PNG, media_type: "image/png" }], usage: { prompt_tokens: 54, completion_tokens: 1024, total_tokens: 1078, ...billing } } });
  const e = await run();
  ok(e.out?.model === GATED.model && e.out.data[0].b64_json === PNG && e.out.data[0].media_type === "image/png" && e.out.usage?.total_tokens === 1078, "with the row: the gated link's PNG and token counts reach the buyer");
  ok(Object.keys(billing).every((k) => !(k in (e.out?.usage || {}))), "with the row: the upstream's billing fields do not");
  calls = []; _resetListingCacheForTest();
  const j = await imageTierHandler("v1-images", { prompt: "a fox" }, undefined, { jimpDecodable: true });
  ok(j.model === GATED.model && sent().endsWith(GATED.model), "with the row: a product that post-processes the picture walks the PNG link too");
  // A listing above the row's ceiling skips it, like any link.
  listing = (u) => (!u.includes(GATED.model) ? { data: { endpoints: [] } } : { data: { endpoints: [{ provider_tag: "azure", pricing: [{ billable: "output_image", unit: "token", cost_usd: linkBounds(GATED).listedMaxUsd * 2 }] }] } });
  const d = await run();
  ok(d.err?.statusCode === 503 && !calls.some((x) => x.body.model === GATED.model), "with the row: a listing above its ceiling keeps the link unsent");
  listing = null;
}

// ---- every image call asks for inline base64 by name ----
for (const [tier, input] of [["v1-images", { prompt: "a fox" }], ["v1-images-fast", { prompt: "a fox" }], ["v1-images-pro", { prompt: "a fox" }]]) {
  perModel = {};
  await run(tier, input);
  ok(calls.length === 1 && calls[0].body.response_format === "b64_json", `${tier}: the upstream request names response_format b64_json`);
}
{
  perModel = { [PRIMARY]: DOWN, [FAILOVER]: DOWN };
  await run();
  ok(calls.length === 3 && calls.every((c) => c.body.response_format === "b64_json"), "every link of a walk carries it, the gated link included");
  // The reason it is sent: an answer in the other shape is not an image here.
  perModel = { [PRIMARY]: () => ({ status: 200, json: { data: [{ url: "https://example.com/i.png" }] } }), [FAILOVER]: DOWN, [GATED.model]: DOWN };
  const { err } = await run();
  ok(err?.statusCode >= 502 && err?.statusCode <= 504, "control: an answer that carries a URL in place of base64 is not served as an image");
}

globalThis.fetch = realFetch;
setUpstreamCostsForTest(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
