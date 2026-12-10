// Budget image tiers + bounded video tier (src/tools/llm-images-fast-kit.js)
// - offline, stub fetch. Pins: request shape on OpenRouter's dedicated media
// APIs (model, n locked, provider pin, locked params), cost stripped from the
// response, imageless -> 502, no key -> 503, chain walk on 502/503/504 only,
// live-listing repricing guard, margin bound (worst case <= MARGIN x price)
// for every link, and the video submit -> poll -> download loop (failed ->
// 502, filtered -> 422 content_filtered, timeout -> 504, off-host polling URL never followed), and parking:
// keyed on the EVM payer, claimed once, released on every terminal error.
//
// Two halves. The rate checks (every link has a bound in the private table,
// each bound within the margin share of its tier price, the video worst case)
// read real rates and need the private table: without it they fail under CI
// and are the only part skipped locally. Every other check needs A bound, not
// the real one: without the table they run on stand-in bounds derived from
// each tier's own listed price, so the 422 content_filtered answers, the
// outage answers and the price constants are checked on every run.
//
//   node scripts/test-images-fast-kit.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.POSTHOG_TEST_CAPTURE = "1";
process.env.VIDEOS_POLL_MS = "5";
process.env.VIDEOS_MAX_WAIT_MS = "1000";
const {
  IMAGES_FAST_TOOLS, IMAGE_TIERS, tierLinks, IMAGES_FAST_PATH, IMAGES_PRO_PATH, IMAGES_EDIT_PATH, VIDEOS_PATH,
  IMAGE_EDIT_MAX_REFS, IMAGE_EDIT_MAX_REF_BYTES, editInputFromMultipart,
  OPENROUTER_IMAGES_URL, OPENROUTER_VIDEOS_URL,
  validateImageTierRequest, validateVideosRequest, linkRepriced, mediaMarginTable, withinMargin,
  VIDEOS_MODEL, VIDEOS_PRICE, VIDEOS_DURATION_SECONDS, videosWorstCaseUsd, linkBounds, _resetListingCacheForTest,
} = await import("../src/tools/llm-images-fast-kit.js");
const { MARGIN, IMAGES_MODEL, LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
const { _testEventsForTest } = await import("../src/posthog.js");
const { costsOrStandInFromCatalog } = await import("./lib/stand-in-costs.js");
// Bounds come from the private table; mocked upstream bills are derived from
// them so no real rate is typed here. Without the table the bounds are the
// stand-ins of scripts/lib/stand-in-costs.js: a share of the cheapest tier
// price each model is sold at, under the margin and different for every
// model, so a check that tells two links apart by their bill still does.
const COSTS = await costsOrStandInFromCatalog("test-images-fast-kit");
const KLEIN3 = "black-forest-labs/flux-3-image-klein";
const RECRAFT = "recraft/recraft-v4.1-flash", MAI = "microsoft/mai-image-2.6-flash";
const linkOf = (tier, model) => IMAGE_TIERS[tier].chain.find((l) => l.model === model);
const KB = linkBounds(IMAGE_TIERS["v1-images-fast"].chain[0]), MB = linkBounds(linkOf("v1-images-fast", RECRAFT));
const PB = linkBounds(IMAGE_TIERS["v1-images-pro"].chain[0]), QB = linkBounds(linkOf("v1-images-pro", KLEIN3));
const VW = videosWorstCaseUsd();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const bySlug = (slug) => IMAGES_FAST_TOOLS.find((t) => t.slug === slug);
// Handlers are called as the route binder calls them, so a refusal carries its charge sentence (src/not-charged.js).
const { runAsRouteCall, runAsStep } = await import("../src/not-charged.js");
const throws = async (fn, frag, m) => { let e = null; try { await runAsRouteCall(fn); } catch (x) { e = x; } ok(e && String(e.message).includes(frag), `${m} (${e ? e.statusCode + " " + String(e.message).slice(0, 80) : "no throw"})`); return e; };
const lastGatewayEvent = () => _testEventsForTest().filter((e) => e.event === "gateway_usage").pop();

// ---- registration / pricing ----
ok(IMAGES_FAST_TOOLS.length === 8, "eight tools exported");
ok(bySlug("v1-images-edit")?.route === `POST ${IMAGES_EDIT_PATH}` && bySlug("v1-images-edit").price === "$0.020" && IMAGES_EDIT_PATH === "/v1/images/edits", "edit route at POST /v1/images/edits (OpenAI's path), $0.020");
ok(bySlug("v1-images-fast")?.route === `POST ${IMAGES_FAST_PATH}` && bySlug("v1-images-fast").price === "$0.020", "fast tier at POST /v1/images/fast, $0.020");
ok(bySlug("v1-images-pro")?.route === `POST ${IMAGES_PRO_PATH}` && bySlug("v1-images-pro").price === "$0.050", "pro tier at POST /v1/images/pro, $0.050");
ok(bySlug("v1-videos")?.route === `POST ${VIDEOS_PATH}` && bySlug("v1-videos").price === "$0.250", "video tier at POST /v1/videos/generations, $0.250");
ok(IMAGES_FAST_TOOLS.every((t) => t.discovery?.bodyType === "json" && t.discovery.input?.prompt && t.discovery.inputSchema?.required?.includes("prompt") && typeof t.handler === "function" && t.category === "llm"), "every tool carries a json discovery example with a prompt and a handler");
ok(IMAGES_FAST_TOOLS.every((t) => !/\u2014/.test(t.description + t.name)), "no em dashes in tool copy");
for (const [tier, t] of Object.entries(IMAGE_TIERS)) {
  ok(t.chain.length >= 1 && t.chain.every((l) => l.model && l.provider && linkBounds(l) && l.listed?.unit), `${tier}: every link has a provider pin, a bound and a listed-price check`);
  // The same bound read from the private table: a link with no row there cannot be sold.
  COSTS.rate(`${tier}: every link has its row in the private table`, () => ok(t.chain.every((l) => linkBounds(l)), `${tier}: every link has its row in the private table`));
  // Compare NUMBERS, not trimmed strings: a chain of trailing-zero replaces is
  // both fragile ("$10" would become "$1") and reads as a sanitizer.
  // v1-images is the flagship /v1/images/generations route, whose tool lives in the gateway kit.
  const tool = bySlug(tier) || LLM_GATEWAY_TOOLS.find((x) => x.slug === tier);
  ok(Math.abs(Number(t.price) - Number(String(tool.price).replace(/^\$/, ""))) < 1e-9, `${tier}: tool price matches the tier price`);
  // Every image answer carries servedBy and failover at the top, so the
  // published example of each tier this kit lists declares both (the first
  // link, no failover). The flagship /v1/images/generations listing (the
  // gateway kit) has no room left in its 402 for them without cutting its
  // description and input bounds (scripts/test-bazaar-listing-parity.js);
  // its answers carry them all the same (the handler test below).
  if (!bySlug(tier)) continue;
  const ex = tool.discovery?.output?.example;
  ok(ex?.servedBy === t.chain[0].model && ex?.failover === false && ex?.model === t.chain[0].model, `${tier}: the output example declares servedBy (the first link) and failover false`);
  // A tier with a failover chain says in its description that the answer names the serving model and marks a failover.
  if (tierLinks(t).length > 1) ok(/names the model that served it in servedBy and sets failover to true when a failover link drew it/.test(tool.description), `${tier}: the description says the answer names the serving model and marks a failover`);
}
ok(IMAGE_TIERS["v1-images"].chain[0].model === IMAGES_MODEL && IMAGE_TIERS["v1-images"].path === "/v1/images/generations", "the /v1/images/generations links: first link is the model /v1/models advertises");
ok(IMAGE_TIERS["v1-images"].chain.every((l) => l.model !== "google/gemini-2.5-flash-image" && (l.params.output_format === "png" || l.model === MAI)), "the route keeps its documented PNG output on every link (MAI-Image-2.6 Flash answers PNG natively)");
ok(JSON.stringify(IMAGE_TIERS["v1-images-fast"].chain.map((l) => l.model)) === JSON.stringify(["black-forest-labs/flux.2-klein-4b", KLEIN3, RECRAFT]), "fast chain: Klein 4B, then FLUX 3 Image Klein, then Recraft V4.1 Flash");
ok(JSON.stringify(IMAGE_TIERS["v1-images"].chain.map((l) => l.model)) === JSON.stringify(["black-forest-labs/flux.2-pro", MAI]) && linkOf("v1-images", MAI).provider === "azure" && linkOf("v1-images", MAI).params.aspect_ratio === "1:1" && linkOf("v1-images", MAI).listed.unit === "token", "generations chain: FLUX.2 Pro, then MAI-Image-2.6 Flash square on its provider, checked against the listed token line");
ok(linkOf("v1-images-fast", RECRAFT).provider === "recraft" && linkOf("v1-images-fast", RECRAFT).params.aspect_ratio === "1:1" && linkOf("v1-images-fast", RECRAFT).listed.unit === "image" && !linkOf("v1-images-fast", RECRAFT).listed.variant, "Recraft link pinned square on its provider, checked against its one listed per-image line");
ok(Object.values(IMAGE_TIERS).every((t) => t.chain.every((l) => l.model !== "openai/gpt-5-image-mini")), "no tier fails over to gpt-5-image-mini (expires upstream 2026-12-01)");
ok(JSON.stringify(IMAGE_TIERS["v1-images-pro"].chain.map((l) => l.model)) === JSON.stringify(["black-forest-labs/flux.2-pro", KLEIN3]), "pro chain: FLUX.2 Pro, then FLUX 3 Image Klein");
ok(IMAGE_TIERS["v1-images-edit"].edit === true && IMAGE_TIERS["v1-images-edit"].chain.length === 1 && IMAGE_TIERS["v1-images-edit"].chain[0].model === KLEIN3, "edit tier: FLUX 3 Image Klein");
for (const tier of ["v1-images-fast", "v1-images-pro"]) {
  const l = linkOf(tier, KLEIN3);
  ok(l.params.resolution === "1K" && l.params.aspect_ratio === "1:1" && l.listed.unit === "image" && l.listed.variant === "1k", `${tier}: Klein link pinned to 1K square, checked against the listed 1k line`);
}
ok(IMAGE_TIERS["v1-images-edit"].chain[0].params.resolution === "1K" && IMAGE_TIERS["v1-images-edit"].chain[0].params.aspect_ratio === undefined, "edit link pinned to 1K, aspect left to the reference");
const table = mediaMarginTable();
// Ten rows, the pro tier's failover at the price it serves at, plus each
// row-gated link the table in use holds a row for (tierLinks).
ok(table.length === 12 + Object.values(IMAGE_TIERS).flatMap((t) => t.rowGated || []).filter((l) => linkBounds(l)).length, `the margin table lists every link and both video tiers (${table.map((r) => `${r.model}@$${r.price}`).join(", ")})`);
// Rate check: the table's own bounds against the prices. Stand-in bounds are within the margin by construction and prove nothing here.
COSTS.rate("every link's bound within the margin share of its tier price", () => ok(table.every((r) => withinMargin(r.price, r.worst)), "margin: every link's bound is within the margin share of its tier price"));
ok(!withinMargin(1, MARGIN + 0.000001) && withinMargin(1, MARGIN), "withinMargin compares in micro-dollars (an exact boundary is equal, not a float near-miss)");
COSTS.rate("the video worst case within its bound", () => ok(VW > 0 && VW <= VIDEOS_PRICE * MARGIN + 1e-9, "video worst case is fixed by the locked 4 s duration and stays within bound"));

// ---- image validation ----
ok(validateImageTierRequest({ prompt: " a fox " }, "v1-images-fast").prompt === "a fox", "prompt trims and validates");
ok(validateImageTierRequest({ prompt: "a fox", model: IMAGE_TIERS["v1-images-fast"].chain[0].model }, "v1-images-fast").prompt === "a fox", "the served model id is accepted");
ok(validateImageTierRequest({ prompt: "a fox", model: "openai/gpt-5-image-mini" }, "v1-images-fast").prompt === "a fox", "the former failover id is still accepted on the fast tier (the response names the model served)");
ok(validateImageTierRequest({ prompt: "a fox", size: "1024x1024", quality: "hd", aspect_ratio: "16:9", style: "vivid" }, "v1-images-pro").prompt === "a fox", "cost-neutral OpenAI params (size/quality/aspect/style) are ignored, not rejected");
await throws(() => validateImageTierRequest({}, "v1-images-fast"), '"prompt" is required', "missing prompt -> 400");
await throws(() => validateImageTierRequest({ prompt: "x".repeat(4001) }, "v1-images-fast"), "Prompt too long", "prompt cap -> 400");
await throws(() => validateImageTierRequest({ prompt: "a fox", model: "dall-e-3" }, "v1-images-fast"), "fixed on this endpoint", "other model ids -> 400 naming the served model");
{
  const one = await throws(() => validateImageTierRequest({ prompt: "a fox", model: "dall-e-3", image: "x" }, "v1-images-edit"), "fixed on this endpoint", "edit tier: another model id -> 400");
  ok(one && !/;\s+is the failover/.test(one.message) && one.message.includes(`${KLEIN3} (the one model served here)`), `a one-link tier names no empty failover (${one?.message})`);
  const two = await throws(() => validateImageTierRequest({ prompt: "a fox", model: "dall-e-3" }, "v1-images-pro"), "is the failover", "control: a two-link tier still names its failover");
}
await throws(() => validateImageTierRequest({ prompt: "a fox", n: 2 }, "v1-images-pro"), "locked to 1", "n>1 -> 400 (price is per image)");
await throws(() => validateImageTierRequest({ prompt: "a fox", response_format: "url" }, "v1-images-fast"), "b64_json", "url response_format -> 400");
await throws(() => validateImageTierRequest({ prompt: "a fox", input_references: ["data:..."] }, "v1-images-fast"), "Reference images", "image-to-image refs -> 400 (billed extra upstream)");
await throws(() => validateImageTierRequest("nope", "v1-images-fast"), "JSON object", "non-object body -> 400");

// ---- repricing guard (pure) ----
{
  const klein = IMAGE_TIERS["v1-images-fast"].chain[0];
  const listing = (cost, tag = "black-forest-labs") => [{ provider_tag: tag, pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: cost }] }];
  ok(!linkRepriced(klein, listing(KB.listedMaxUsd)) && !linkRepriced(klein, listing(KB.listedMaxUsd * 0.7)), "listed price at or under the bound is not repriced");
  ok(linkRepriced(klein, listing(KB.listedMaxUsd * 1.07)), "listed price above the bound is repriced");
  ok(!linkRepriced(klein, null) && !linkRepriced(klein, []) && !linkRepriced(klein, listing(0.5, "someone-else")), "unreadable listing / provider gone -> fail-open (not repriced)");
  const k3 = linkOf("v1-images-pro", KLEIN3);
  ok(!linkRepriced(k3, [{ provider_tag: "black-forest-labs", pricing: [{ billable: "output_image", unit: "image", variant: "1k", cost_usd: QB.listedMaxUsd }, { billable: "output_image", unit: "image", variant: "4k", cost_usd: QB.listedMaxUsd * 30 }] }]), "variant-priced link checks ONLY its pinned variant (a 4K reprice does not trip the 1K pin)");
  ok(linkRepriced(k3, [{ provider_tag: "black-forest-labs", pricing: [{ billable: "output_image", unit: "image", variant: "1k", cost_usd: QB.listedMaxUsd * 1.03 }] }]), "pinned-variant reprice trips");
}

// ---- image handler (stubbed fetch) ----
const realFetch = globalThis.fetch;
const JPEG_B64 = Buffer.from("fake-jpeg-bytes".repeat(4)).toString("base64");
let calls = [];
let listingReply = null; // null -> listing unreadable (fail-open)
let perModel = {};       // model -> (body) => { status, json } | throws
function installFetch() {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/images/models/") && u.endsWith("/endpoints")) {
      if (!listingReply) return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
      return { ok: true, status: 200, json: async () => listingReply(u), text: async () => JSON.stringify(listingReply(u)) };
    }
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, method: init.method || "GET", body, headers: init.headers || {} });
    const cost = body?.model === RECRAFT ? MB.worstCaseUsd : body?.model === KLEIN3 ? QB.worstCaseUsd : KB.worstCaseUsd;
    const r = perModel[body?.model] ? perModel[body.model](body) : { status: 200, json: { created: 1, data: [{ b64_json: JPEG_B64, media_type: "image/jpeg" }], usage: { prompt_tokens: 11, completion_tokens: 4096, total_tokens: 4107, cost, is_byok: false, cost_details: { upstream_inference_cost: cost } } } };
    return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.json), json: async () => r.json, headers: { get: () => "application/json" } };
  };
}
installFetch();

// no key -> 503 before any upstream call
delete process.env.OPENROUTER_API_KEY;
{
  const e = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "not configured", "no OPENROUTER_API_KEY -> 503");
  ok(e?.statusCode === 503 && calls.length === 0, "503 carries statusCode and nothing was fetched");
}
process.env.OPENROUTER_API_KEY = "test-key";

// happy path: fast tier, primary link
{
  calls = []; perModel = {};
  const out = await bySlug("v1-images-fast").handler({ prompt: "a fox", n: 1, size: "1024x1024" });
  const c = calls[0];
  ok(c.url === OPENROUTER_IMAGES_URL && c.method === "POST", "upstream call hits OpenRouter's dedicated Image API");
  ok(c.body.model === "black-forest-labs/flux.2-klein-4b" && c.body.n === 1 && c.body.prompt === "a fox", "request: primary model, n locked to 1, prompt");
  ok(Array.isArray(c.body.provider?.only) && c.body.provider.only[0] === "black-forest-labs", "request pins the provider the bound was priced on (provider.only)");
  ok(c.body.size === undefined && c.body.quality === undefined && c.body.input_references === undefined, "buyer size/quality never ride upstream (output locked at the measured default)");
  ok(String(c.headers.Authorization || "").startsWith("Bearer test-key"), "bearer key on the request");
  ok(out.data.length === 1 && out.data[0].b64_json === JPEG_B64 && out.data[0].media_type === "image/jpeg" && typeof out.created === "number" && out.model === "black-forest-labs/flux.2-klein-4b", "OpenAI images response shape: created/model/data[b64_json, media_type]");
  ok(out.usage && out.usage.cost === undefined && out.usage.cost_details === undefined && out.usage.is_byok === undefined && out.usage.total_tokens === 4107, "usage passes with cost/cost_details/is_byok stripped");
  ok(!JSON.stringify(out).includes(String(KB.worstCaseUsd)), "the upstream bill appears nowhere in the response");
  const ev = lastGatewayEvent();
  ok(ev?.properties.tier === "v1-images-fast" && ev?.properties.upstreamUsd === KB.worstCaseUsd && ev?.properties.priceUsd === 0.02 && ev?.properties.model === "black-forest-labs/flux.2-klein-4b", "gateway_usage telemetry: tier/price/upstream/model");
  ok(calls.length === 1, "exactly one upstream call on the happy path");
  ok(out.servedBy === "black-forest-labs/flux.2-klein-4b" && out.failover === false && out.model === out.servedBy, "the answer names the serving model in servedBy and failover is false on the first link");
}

// pro tier happy path: pro primary + locked params
{
  calls = []; perModel = { "black-forest-labs/flux.2-pro": () => ({ status: 200, json: { data: [{ b64_json: JPEG_B64, media_type: "image/jpeg" }], usage: { cost: PB.worstCaseUsd } } }) };
  const out = await bySlug("v1-images-pro").handler({ prompt: "a desk" });
  ok(calls[0].body.model === "black-forest-labs/flux.2-pro" && calls[0].body.provider.only[0] === "black-forest-labs" && out.model === "black-forest-labs/flux.2-pro" && out.usage.cost === undefined, "pro tier serves flux.2-pro first, cost stripped");
  ok(out.servedBy === "black-forest-labs/flux.2-pro" && out.failover === false, "pro tier: servedBy names the first link, failover false");
}

// noText: the instruction reaches the upstream prompt only when set, on every tier.
{
  const { NO_TEXT_INSTRUCTION } = await import("../src/tools/no-text-option.js");
  const { examplePngBase64 } = await import("../src/tools/image-size.js");
  for (const slug of ["v1-images-fast", "v1-images-pro", "v1-images-edit", "v1-images-edit-pro"]) {
    const base = slug.includes("edit") ? { prompt: "a shop front", image: `data:image/png;base64,${examplePngBase64()}` } : { prompt: "a shop front" };
    const run = async (extra) => { calls = []; perModel = {}; await runAsRouteCall(() => bySlug(slug).handler({ ...base, ...extra })); return calls.find((c) => c.method === "POST")?.body?.prompt; };
    const on = await run({ noText: true });
    ok(typeof on === "string" && on.startsWith("a shop front") && on.endsWith(NO_TEXT_INSTRUCTION), `${slug}: noText true appends the no-text instruction to the upstream prompt`);
    ok((await run({})) === "a shop front" && (await run({ noText: false })) === "a shop front", `${slug}: control: unset or false sends the prompt unchanged`);
    ok(bySlug(slug).discovery.inputSchema.properties.noText?.type === "boolean" && bySlug(slug).discovery.listingOmitsInputs.includes("noText"), `${slug}: noText is in the schema, left out of the 402 listing only`);
  }
  await throws(() => bySlug("v1-images-fast").handler({ prompt: "a", noText: 1 }), '"noText"', "a noText that is not a boolean is refused");
  // /v1/images/generations takes it too, at the same price.
  const gen = LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-images");
  const runGen = async (extra) => { calls = []; perModel = {}; await runAsRouteCall(() => gen.handler({ prompt: "a shop front", ...extra })); return calls.find((c) => c.method === "POST")?.body?.prompt; };
  const genOn = await runGen({ noText: true });
  ok(typeof genOn === "string" && genOn.startsWith("a shop front") && genOn.endsWith(NO_TEXT_INSTRUCTION), `v1-images: noText true appends the no-text instruction to the upstream prompt (${String(genOn).slice(0, 40)})`);
  ok((await runGen({})) === "a shop front" && (await runGen({ noText: false })) === "a shop front", "v1-images: control: unset or false sends the prompt unchanged");
  ok(gen.discovery.inputSchema.properties.noText?.type === "boolean" && gen.discovery.listingOmitsInputs.includes("noText") && gen.price === "$0.080", "v1-images: noText is in the schema, left out of the 402 listing only, and the price is unchanged");
  await throws(() => gen.handler({ prompt: "a", noText: "yes" }), '"noText"', "v1-images: a noText that is not a boolean is refused");
}

// The pro tier's failover is charged its own model's price where the rail
// settles after the answer (prepaid credits); a fixed amount signed before the
// handler (x402 exact) is unchanged and the answer says so. x402 upto is never
// offered on the route: it is long-running, and the real 402 (acceptsForItem)
// keeps upto only on a route that charges its actual spend.
{
  const { applyActualCharge } = await import("../src/actual-charge.js");
  const { servedLinkPriceUsd } = await import("../src/tools/llm-images-fast-kit.js");
  const { acceptsForItem } = await import("../src/payments.js");
  const { isLongRunningSlug } = await import("../src/composite-spend-guard.js");
  const PRO = IMAGE_TIERS["v1-images-pro"], FAST_PRICE = IMAGE_TIERS["v1-images-fast"].price;
  ok(servedLinkPriceUsd(PRO, linkOf("v1-images-pro", KLEIN3)) === FAST_PRICE && FAST_PRICE < PRO.price, "the pro tier's failover serves at the fast tier's price, below the pro list price");
  ok(servedLinkPriceUsd(PRO, PRO.chain[0]) === null && Object.entries(IMAGE_TIERS).filter(([k]) => k !== "v1-images-pro").every(([, t]) => tierLinks(t).every((l) => servedLinkPriceUsd(t, l) === null)), "control: every other link serves at its tier's list price");
  ok(table.some((r) => r.model === KLEIN3 && r.price === FAST_PRICE && r.tier.startsWith("v1-images-pro")), "the margin table holds the failover's bound to the price it serves at");
  // The route's own 402, with upto live on Base, as server.js serves the definition.
  const rails402 = { evmCaip2: ["eip155:8453"], svmCaip2: [], stellarCaip2: [], avmCaip2: [], uptoCaip2: ["eip155:8453"], walletAddress: "0x" + "ab".repeat(20), solanaWallet: "", stellarWallet: "", algorandWallet: "" };
  const servedDef = (d) => ({ ...d, ...(isLongRunningSlug(d.slug) ? { longRunning: true } : {}) });
  const proAccepts = acceptsForItem(servedDef(bySlug("v1-images-pro")), rails402);
  ok(proAccepts.length > 0 && proAccepts.every((a) => a.scheme === "exact") && !proAccepts.some((a) => a.scheme === "upto"), `v1-images-pro's 402 offers x402 exact only, never upto (${proAccepts.map((a) => `${a.scheme}@${a.network}`).join(", ")})`);
  // upto is offered only where the settled amount can be lower than the
  // signed one (src/payments.js offersUpto), so the control names that too.
  const control = servedDef({ ...bySlug("v1-images-pro"), slug: "plain-fixed-route", uptoSettles: true });
  ok(!control.longRunning && acceptsForItem(control, rails402).some((a) => a.scheme === "upto"), "control: the same definition on a route that is not long-running and can settle under its price is offered upto on the same rails");
  const proDescription = bySlug("v1-images-pro").description;
  ok(!/\bupto\b/.test(proDescription) && /prepaid credits pay/.test(proDescription), "the route's description promises the lower price to prepaid credits only, never to x402 upto");
  const paid = (scheme) => ({ headers: scheme ? { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme }, payload: {} })).toString("base64") } : {}, get(n) { return this.headers[String(n).toLowerCase()]; }, header(n) { return this.get(n); } });
  const settle = (r, out) => { const set = [], h = {}; applyActualCharge({ result: out, req: r, res: { setHeader: (k, v) => { h[k] = v; } }, setOverrides: (_res, o) => set.push(o.amount) }); return { set, h }; };
  const down = { "black-forest-labs/flux.2-pro": () => ({ status: 502, json: {} }) };
  const call = async (r, body = { prompt: "a desk" }) => { let out; await runAsRouteCall(async () => { out = await bySlug("v1-images-pro").handler(body, r); return out; }); return out; };
  calls = []; perModel = down;
  const credits = Object.assign(paid(null), { creditsSettled: true, creditsPriceUsd: PRO.price }), outC = await call(credits), c = settle(credits, outC);
  ok(outC.charge?.basis === "served-model-price" && outC.charge.chargedUsd === FAST_PRICE && /prepaid credits call is charged/.test(outC.charge.note), "credits: the answer says the failover's price was charged");
  ok(!JSON.stringify(outC).includes("__actualCharge"), "the charge figure never serializes into the answer");
  ok(c.h["X-Charged-Usd"] === FAST_PRICE.toFixed(6) && c.set.length === 0, `credits: the debit reads the failover's price, and no x402 override is set (${JSON.stringify(c.h)}, ${c.set})`);
  const { meteredUsdOf } = await import("../src/gateway-meter.js");
  ok(meteredUsdOf(credits, { getHeader: (k) => c.h[k] }) === FAST_PRICE, "credits: the gate's final-200 debit amount (meteredUsdOf) is the failover's price, once");
  calls = []; perModel = down;
  const exact = paid("exact"), outX = await call(exact), x = settle(exact, outX);
  ok(outX.charge?.basis === "list-price" && outX.charge.chargedUsd === undefined && outX.charge.servedPriceUsd === FAST_PRICE && /signed before the model is chosen/.test(outX.charge.note) && /failover:false/.test(outX.charge.note) && !/\bupto\b/.test(outX.charge.note), `exact: the answer says the signed list price stands and how to avoid the failover (${outX.charge?.note})`);
  ok(x.set.length === 0 && !x.h["X-Charged-Usd"], "exact: the signed amount is not changed (no override, no debit figure)");
  calls = []; perModel = { "black-forest-labs/flux.2-pro": () => ({ status: 200, json: { data: [{ b64_json: JPEG_B64, media_type: "image/jpeg" }], usage: { cost: PB.worstCaseUsd } } }) };
  const credits2 = Object.assign(paid(null), { creditsSettled: true, creditsPriceUsd: PRO.price }), outP = await call(credits2), p = settle(credits2, outP);
  ok(outP.servedBy === PRO.chain[0].model && outP.charge === undefined && !p.h["X-Charged-Usd"] && p.set.length === 0, "control: the first link serves at the list price on credits, with no charge field and no lower debit");
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 502, json: {} }) };
  const credits3 = Object.assign(paid(null), { creditsSettled: true, creditsPriceUsd: IMAGE_TIERS["v1-images-fast"].price });
  let outF; await runAsRouteCall(async () => { outF = await bySlug("v1-images-fast").handler({ prompt: "a fox" }, credits3); return outF; });
  const f = settle(credits3, outF);
  ok(outF.servedBy === KLEIN3 && outF.charge === undefined && !f.h["X-Charged-Usd"], "control: the fast tier's failover is sold at the same price, so nothing is lowered");
  calls = []; perModel = down;
  const outS = await runAsStep(() => bySlug("v1-images-pro").handler({ prompt: "a desk" }));
  ok(outS.charge?.basis === "list-price" && outS.__actualChargeUsd === undefined, "a step of another answer (no paying request) names no lower charge");
}

// failover: primary 502 -> failover link with its locked params; 400 does NOT walk
{
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 502, json: { error: { message: "provider down" } } }) };
  const out = await bySlug("v1-images-fast").handler({ prompt: "a fox" });
  ok(calls.length === 2 && calls[1].body.model === KLEIN3 && calls[1].body.resolution === "1K" && calls[1].body.aspect_ratio === "1:1" && calls[1].body.provider.only[0] === "black-forest-labs" && calls[1].body.input_references === undefined && out.model === KLEIN3, "primary 502 walks to FLUX 3 Image Klein at 1K square on its provider");
  ok(out.servedBy === KLEIN3 && out.failover === true && out.model === KLEIN3, "a failover link's answer names it in servedBy and sets failover true");
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 502, json: {} }), [KLEIN3]: () => ({ status: 502, json: {} }) };
  const outMini = await bySlug("v1-images-fast").handler({ prompt: "a fox" });
  ok(calls.length === 3 && calls[2].body.model === RECRAFT && calls[2].body.aspect_ratio === "1:1" && calls[2].body.quality === undefined && calls[2].body.provider.only[0] === "recraft" && outMini.model === RECRAFT, "both Klein links down -> Recraft V4.1 Flash, square, provider-pinned");
  ok(outMini.servedBy === RECRAFT && outMini.failover === true, "the third link is a failover too");
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 429, json: { error: { message: "slow down" } } }) };
  const out2 = await bySlug("v1-images-fast").handler({ prompt: "a fox" });
  ok(calls.length === 2 && out2.model === KLEIN3, "upstream 429 (-> 503) walks the chain too");
  // An upstream 4xx (e.g. a provider safety refusal) is a 502 on our side, so
  // the chain walks to the failover; refused end to end -> 502, not charged.
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 400, json: { error: { message: "prompt rejected by safety" } } }), [RECRAFT]: () => ({ status: 400, json: { error: { message: "prompt rejected by safety" } } }), [KLEIN3]: () => ({ status: 400, json: { error: { message: "prompt rejected by safety" } } }) };
  const e = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "Upstream error: prompt rejected", "upstream 4xx on every link -> 502 carrying the upstream message");
  ok(e?.statusCode === 502 && calls.length === 3, "…every link tried, 502 (settlement cancelled)");
  // The provider's content filter stopped the prompt on every link (its code
  // on the error object, or wording that says the content was refused by the
  // filter): a 422 with reason content_filtered, the rule the video route uses.
  {
    const { toolErrorFields } = await import("../src/tool-error-fields.js");
    const { refusalReason } = await import("../src/refusal-reason.js");
    const allLinks = (err, status = 400) => ({ "black-forest-labs/flux.2-pro": () => ({ status, json: { error: err } }), "black-forest-labs/flux.2-klein-4b": () => ({ status, json: { error: err } }), [KLEIN3]: () => ({ status, json: { error: err } }), [RECRAFT]: () => ({ status, json: { error: err } }) });
    for (const [err, label] of [[{ message: "Request rejected", code: "moderation_blocked" }, "a moderation code"],
      [{ message: "Your request was rejected by the safety system.", code: 400 }, "safety-system refusal wording"],
      [{ message: "x", type: "content_policy_violation" }, "a content-policy type"],
      // No moderation code: only the "rejected as a result of our safety system" wording decides.
      [{ message: "Your request was rejected as a result of our safety system." }, "only the as-a-result-of wording, no code"],
      [{ message: "Content was filtered. Rephrase the prompt and try again." }, "a filter message that says try again"]]) {
      calls = []; perModel = allLinks(err);
      const f = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "content filter stopped this prompt", `image filtered (${label}) on every link -> 422`);
      ok(f?.statusCode === 422 && f.contentFiltered === true && calls.length === 3, `…${label}: 422 marked contentFiltered, every link tried`);
      ok(toolErrorFields(f).reason === "content_filtered" && refusalReason(f.message, 422, f) === "content_filtered", `…${label}: reason and telemetry class content_filtered`);
      ok(String(f.message).includes(" Nothing was charged. Rephrase the prompt"), `…${label}: the shared not-charged sentence, then what to change`);
    }
    // A 200 body that carries the filter's error and no image is the same verdict.
    calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 200, json: { error: { message: "blocked", code: "content_filter" } } }), [KLEIN3]: () => ({ status: 502, json: {} }), [RECRAFT]: () => ({ status: 502, json: {} }) };
    const f2 = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "content filter stopped", "a 200 error body naming the filter, then outages -> 422");
    ok(f2?.statusCode === 422, "…422");
    // One link filtered, another drew it: served, no refusal.
    calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 400, json: { error: { message: "no", code: "moderation_blocked" } } }) };
    const served = await bySlug("v1-images-fast").handler({ prompt: "a fox" });
    ok(served?.model === KLEIN3 && calls.length === 2, "a link's filter refusal still walks the chain, and the next link's image is served");
    calls = []; perModel = allLinks({ message: "blocked", code: "moderation_blocked" });
    const fp = await throws(() => bySlug("v1-images-pro").handler({ prompt: "a desk" }), "content filter stopped", "pro tier: filtered on every link -> 422");
    ok(fp?.statusCode === 422 && fp.contentFiltered === true, "…pro 422 contentFiltered");
    // The image tiers settle first for some payers (SETTLE_FIRST_SLUGS): the
    // same 422 then goes out through the settled-first body, charged with the
    // same-payment retry and the refund status, its reason kept.
    {
      const { settledFirstFailureBody } = await import("../src/settle-first-body.js");
      const body = JSON.parse(settledFirstFailureBody(JSON.stringify({ error: fp.message, ...toolErrorFields(fp) }), { transaction: "0x" + "ab".repeat(32), origin: "https://agent402.tools" }));
      ok(body.reason === "content_filtered" && body.charged === true && body.refundOwed === true && body.retry === "same-payment" && typeof body.refundStatusUrl === "string" && !/Nothing was charged/.test(body.error), "settled first: the 422 keeps content_filtered and reads charged, same-payment retry, refund status");
    }
    // Outage wording that names the filter service is not a filtered prompt:
    // it keeps today's 502, so a working prompt is never sent back to be rephrased.
    for (const [err, status] of [[{ message: "Content moderation service is temporarily unavailable" }, 400], [{ message: "Safety system timed out, please retry" }, 400],
      [{ message: "upstream content-filter returned 500", code: "content_filter" }, 400], [{ message: "Safety system overloaded" }, 400], [{ message: "prompt rejected by safety" }, 400],
      // An outage worded as a rejection, with and without a moderation code: an outage marker wins.
      [{ message: "Request rejected by the moderation system: service overloaded" }, 400], [{ message: "Request rejected by the moderation system: service overloaded", code: "moderation_blocked" }, 400],
      [{ message: "Rejected by our safety system: at capacity, try again later" }, 400], [{ message: "Blocked by the moderation system: rate limit exceeded" }, 400],
      [{ message: "blocked", code: "moderation_blocked" }, 503], [{ message: "blocked", code: "moderation_blocked" }, 429]]) {
      calls = []; perModel = allLinks(err, status);
      let x = null; try { await bySlug("v1-images-fast").handler({ prompt: "a fox" }); } catch (y) { x = y; }
      ok(x && x.statusCode !== 422 && !x.contentFiltered && toolErrorFields(x).reason === undefined && [502, 503].includes(x.statusCode), `not a filter verdict keeps its status (${status} ${JSON.stringify(err).slice(0, 50)} -> ${x?.statusCode})`);
    }
  }
  calls = []; perModel = { "black-forest-labs/flux.2-pro": () => ({ status: 503, json: {} }) };
  const out3 = await bySlug("v1-images-pro").handler({ prompt: "a desk" });
  ok(calls.length === 2 && calls[1].body.model === KLEIN3 && calls[1].body.resolution === "1K" && calls[1].body.aspect_ratio === "1:1" && calls[1].body.provider.only[0] === "black-forest-labs" && out3.model === KLEIN3, "pro failover pins FLUX 3 Image Klein at 1K square on its provider");
  ok(out3.servedBy === KLEIN3 && out3.failover === true, "pro failover: servedBy names FLUX 3 Image Klein, failover true");
}

// A product that resizes the picture in Jimp walks only the links Jimp decodes.
// The fast tier's Recraft link answers WebP, which Jimp's default build cannot
// read: linkedin-article used to buy it and then fail every size (502).
{
  const { JIMP_DECODABLE_OUTPUTS, imageTierHandler } = await import("../src/tools/llm-images-fast-kit.js");
  const { linkedinImage, renderSizes, LINKEDIN_SIZES } = await import("../src/tools/linkedin-article-kit.js");
  const { runImageOp } = await import("../src/tools/image-ops.js");
  const { Jimp } = await import("jimp");
  for (const [tier, t] of Object.entries(IMAGE_TIERS)) ok(t.chain.every((l) => typeof l.output === "string" && l.output), `${tier}: every link declares the container it answers with`);
  ok(linkOf("v1-images-fast", RECRAFT).output === "webp" && !JIMP_DECODABLE_OUTPUTS.has("webp"), "the fast tier's Recraft link is the WebP one, and WebP is not on Jimp's list");
  ok(IMAGE_TIERS["v1-images"].chain.every((l) => JIMP_DECODABLE_OUTPUTS.has(l.output)), "every /v1/images/generations link answers a format Jimp decodes (its documented PNG)");
  // The copy a buyer reads names every container the fast tier can answer with,
  // read off the links: the tool description and its Bazaar listing.
  {
    const { readFileSync } = await import("node:fs");
    const SHOWN = { jpeg: "JPEG", png: "PNG", webp: "WebP" };
    const outs = [...new Set(IMAGE_TIERS["v1-images-fast"].chain.map((l) => l.output))];
    const desc = bySlug("v1-images-fast").description;
    const bazaar = (readFileSync(new URL("../src/payments.js", import.meta.url), "utf8").split("\n").find((l) => l.trim().startsWith('"v1-images-fast":')) || "");
    ok(outs.includes("webp") && outs.every((o) => SHOWN[o] && desc.includes(SHOWN[o])), `the v1-images-fast description names every output its links answer (${outs.map((o) => SHOWN[o]).join(", ")})`);
    ok(outs.every((o) => bazaar.includes(SHOWN[o])), "the fast tier's Bazaar description names the same outputs, WebP among them");
  }
  const realJpeg = (await new Jimp({ width: 1024, height: 1024, color: 0x3366ffff }).getBuffer("image/jpeg", { quality: 85 })).toString("base64");
  // A 1x1 lossless WebP: the container Recraft answers with.
  const WEBP_B64 = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
  const webpReply = () => ({ status: 200, json: { data: [{ b64_json: WEBP_B64, media_type: "image/webp" }], usage: { cost: MB.worstCaseUsd } } });
  const resize = (buffer, params) => runImageOp({ op: "cover", buffer, params });
  // Primary down, Klein 3 answers a real JPEG, Recraft would answer WebP: the
  // article's picture comes from Klein 3 and every LinkedIn size renders.
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 502, json: {} }), [KLEIN3]: () => ({ status: 200, json: { data: [{ b64_json: realJpeg, media_type: "image/jpeg" }], usage: { cost: QB.worstCaseUsd } } }), [RECRAFT]: webpReply };
  const g = await linkedinImage({ prompt: "coins on network lines" });
  const files = await renderSizes(Buffer.from(g.data[0].b64_json, "base64"), "cover", { resize });
  ok(g.model === KLEIN3 && files.length === LINKEDIN_SIZES.cover.length && files.every((f) => f.media_type === "image/jpeg" && f.bytes > 0), `linkedin-article's picture renders at every cover size (${files.map((f) => `${f.width}x${f.height}`).join(", ")})`);
  // Both decodable links down: the WebP link is never bought for the article
  // (it could only be billed and fail the resize); the call ends in a 5xx, not charged.
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 502, json: {} }), [KLEIN3]: () => ({ status: 502, json: {} }), [RECRAFT]: webpReply };
  const e = await throws(() => linkedinImage({ prompt: "coins on network lines" }), "", "both decodable links down: linkedin-article's image call fails");
  ok(e?.statusCode >= 500 && calls.length === 2 && !calls.some((c) => c.body?.model === RECRAFT), `...without buying the WebP link (${calls.map((c) => c.body?.model).join(", ")})`);
  // The same outage on the tier itself still serves WebP to a buyer.
  calls = [];
  const fast = await imageTierHandler("v1-images-fast", { prompt: "coins on network lines" });
  ok(fast.model === RECRAFT && fast.data[0].media_type === "image/webp", "the fast tier keeps serving its WebP link to buyers");
  // Why: the resizer cannot read the WebP the tier would have answered.
  const why = await renderSizes(Buffer.from(WEBP_B64, "base64"), "cover", { resize }).then(() => null, (x) => x);
  ok(why && /webp/i.test(String(why.message)), `Jimp refuses WebP, so the filter is what keeps the article whole (${String(why?.message).slice(0, 80)})`);
}

// imageless -> 502 (walks, then 502 end to end); malformed -> 502
{
  calls = []; perModel = {
    "black-forest-labs/flux.2-klein-4b": () => ({ status: 200, json: { data: [], usage: { cost: 0 } } }),
    [RECRAFT]: () => ({ status: 200, json: { data: [{ b64_json: "" }] } }),
    [KLEIN3]: () => ({ status: 200, json: { data: [] } }),
  };
  const e = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "no image", "imageless upstream on every link -> 502");
  ok(e?.statusCode === 502 && calls.length === 3, "…every link tried, 502 (not charged)");
  calls = []; perModel = { "black-forest-labs/flux.2-klein-4b": () => ({ status: 200, json: { data: [{ b64_json: JPEG_B64 }] } }) };
  const out = await bySlug("v1-images-fast").handler({ prompt: "a fox" });
  ok(out.data[0].b64_json === JPEG_B64 && out.data[0].media_type === undefined && out.usage === undefined, "no usage / no media_type upstream -> still a valid image response, fields omitted");
  calls = []; globalThis.fetch = async (url, init) => ({ ok: true, status: 200, text: async () => "<html>", json: async () => ({}) });
  const e2 = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "non-JSON", "non-JSON upstream -> 502");
  ok(e2?.statusCode === 502, "…502");
  installFetch();
}

// live-listing repricing guard in the handler
{
  _resetListingCacheForTest();
  calls = []; perModel = {};
  listingReply = (u) => new URL(u).pathname.split("/").includes("flux.2-klein-4b")
    ? { data: { id: "black-forest-labs/flux.2-klein-4b", endpoints: [{ provider_tag: "black-forest-labs", pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: KB.listedMaxUsd * 1.4 }] }] } }
    : { data: { endpoints: [{ provider_tag: "recraft", pricing: [{ billable: "output_image", unit: "image", cost_usd: MB.listedMaxUsd }] }] } };
  const out = await bySlug("v1-images-fast").handler({ prompt: "a fox" });
  ok(calls.length === 1 && calls[0].body.model === KLEIN3 && out.model === KLEIN3, "a primary repriced ABOVE its bound on the live listing is skipped before any spend; the failover serves");
  ok(out.failover === true && out.servedBy === KLEIN3, "a primary skipped before any call still marks the answer a failover");
  listingReply = () => ({ data: { endpoints: [{ provider_tag: "black-forest-labs", pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: KB.listedMaxUsd * 1.4 }, { billable: "output_image", unit: "image", variant: "1k", cost_usd: QB.listedMaxUsd * 1.25 }] }, { provider_tag: "recraft", pricing: [{ billable: "output_image", unit: "image", cost_usd: MB.listedMaxUsd * 1.25 }] }] } });
  _resetListingCacheForTest(); calls = [];
  const e = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox" }), "repriced", "chain repriced end to end -> 503, nothing spent");
  ok(e?.statusCode === 503 && calls.length === 0, "…503 and zero upstream generation calls");
  _resetListingCacheForTest(); listingReply = null;
}

// ---- failover:false and format (src/tools/image-output-options.js) ----
// A buyer making a series pins the tier's first model (no style change
// mid-series); a print buyer asks for PNG. Both are read before anything is
// bought; neither changes the size or the link bodies a default call sends.
{
  const { imageTierHandler, imageLinksFor } = await import("../src/tools/llm-images-fast-kit.js");
  const { imageOutputOptions, imageOutputOptionProperties } = await import("../src/tools/image-output-options.js");
  const { validateImagesRequest } = await import("../src/tools/llm-gateway-kit.js");
  const { sniffFormat, declaredDimensions } = await import("../src/tools/image-ops.js");
  const { Jimp } = await import("jimp");
  const PRO = "black-forest-labs/flux.2-pro", K4B = "black-forest-labs/flux.2-klein-4b";
  // validation: every refusal is a 400 before any call
  ok(JSON.stringify(imageOutputOptions({ prompt: "x" })) === JSON.stringify({ failover: true, format: null, upscale: null }), "no option: failover on, format and upscale unset (the default answer)");
  ok(imageOutputOptions({ failover: false }).failover === false && imageOutputOptions({ failover: "false" }).failover === false && imageOutputOptions({ failover: "true" }).failover === true, "failover false (or the multipart string) pins the first model");
  ok(imageOutputOptions({ format: "JPG" }).format === "jpeg" && imageOutputOptions({ format: "png" }).format === "png" && imageOutputOptions({ output_format: "png" }).format === "png", "format png/jpeg (jpg alias, OpenAI's output_format read the same)");
  ok(imageOutputOptions({ output_format: "webp" }).format === null, "control: an output_format value outside png/jpeg is ignored as before, not refused");
  calls = [];
  await throws(() => validateImageTierRequest({ prompt: "a fox", failover: "no" }, "v1-images-pro"), '"failover" must be', "failover not a boolean -> 400");
  await throws(() => validateImageTierRequest({ prompt: "a fox", format: "webp" }, "v1-images-fast"), '"format" must be "png" or "jpeg"', "format webp -> 400");
  await throws(() => validateImageTierRequest({ prompt: "a fox", format: 7 }, "v1-images-fast"), '"format" must be', "format not a string -> 400");
  await throws(() => validateImageTierRequest({ prompt: "a fox", format: "png", output_format: "jpeg" }, "v1-images-fast"), "different formats", "format and output_format disagree -> 400");
  await throws(() => validateImagesRequest({ prompt: "a fox", failover: 0 }), '"failover" must be', "/v1/images/generations: failover not a boolean -> 400");
  const e400 = await throws(() => bySlug("v1-images-pro").handler({ prompt: "a fox", format: "gif" }), '"format"', "handler: a bad format is refused");
  ok(e400?.statusCode === 400 && calls.length === 0, "…400 with nothing fetched (refused before the settle point, never charged)");
  const g = validateImagesRequest({ prompt: "a fox", failover: false, format: "jpeg" });
  ok(g.failover === false && g.format === "jpeg" && validateImagesRequest({ prompt: "a fox" }).failover === undefined && validateImagesRequest({ prompt: "a fox" }).format === undefined, "/v1/images/generations reads both, and a plain body carries neither");
  // every tier's listing documents both
  for (const t of [...IMAGES_FAST_TOOLS.filter((x) => x.slug.startsWith("v1-images")), LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-images")]) {
    const p = t.discovery.inputSchema.properties;
    ok(p.failover?.type === "boolean" && JSON.stringify(p.format?.enum) === JSON.stringify(["png", "jpeg"]) && !t.discovery.input.failover && !t.discovery.input.format, `${t.slug}: inputSchema lists failover and format; the published example is unchanged`);
    ok(/failover:false/.test(t.description) || t.slug === "v1-images-edit" || t.slug === "v1-images-edit-pro", `${t.slug}: the description names failover:false`);
    ok(/format (png|jpeg)/.test(t.description), `${t.slug}: the description names format`);
  }
  ok(Object.keys(imageOutputOptionProperties()).join() === "failover,format,upscale", "one schema copy for the three fields");
  // The 402 has no room for the two options beside the prompt's own bounds
  // (scripts/test-bazaar-listing-parity.js): the listing leaves them out and
  // every other surface reads the full schema.
  {
    const { withoutListingOmittedInputs } = await import("../src/payments.js");
    for (const t of [...IMAGES_FAST_TOOLS.filter((x) => x.slug.startsWith("v1-images")), LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-images")]) {
      const d = withoutListingOmittedInputs(t.discovery, t.discovery.listingOmitsInputs);
      ok(!d.inputSchema.properties.failover && !d.inputSchema.properties.format && !d.inputSchema.properties.upscale && d.inputSchema.properties.prompt?.maxLength === 4000 && t.discovery.inputSchema.properties.format && t.discovery.inputSchema.properties.upscale, `${t.slug}: the 402 listing leaves out failover, format and upscale, the tool's own schema keeps them`);
    }
    const req = { inputSchema: { properties: { a: { type: "string" }, b: { type: "string" } }, required: ["a"] } };
    ok(withoutListingOmittedInputs(req, ["a", "zz"]) === req && withoutListingOmittedInputs(req, undefined) === req, "a required input, or a name the schema lacks, is never left out");
    ok(JSON.stringify(Object.keys(withoutListingOmittedInputs(req, ["b"]).inputSchema.properties)) === '["a"]' && Object.keys(req.inputSchema.properties).length === 2, "an optional one is left out of a copy, the definition untouched");
  }
  // the links a call walks
  ok(imageLinksFor(IMAGE_TIERS["v1-images-fast"], { failover: false }).map((l) => l.model).join() === K4B, "failover false: the fast tier walks its first link only");
  ok(imageLinksFor(IMAGE_TIERS["v1-images-fast"], { format: "png" }).map((l) => l.model).join() === [K4B, KLEIN3].join(), "format png: the WebP link (unconvertible) is left out of the walk");
  ok(imageLinksFor(IMAGE_TIERS["v1-images-fast"], {}).length === 3, "control: the default walk keeps every link");

  const realJpeg = (await new Jimp({ width: 1024, height: 1024, color: 0x3366ffff }).getBuffer("image/jpeg", { quality: 85 })).toString("base64");
  const realPng = (await new Jimp({ width: 1024, height: 1024, color: 0x22aa44ff }).getBuffer("image/png")).toString("base64");
  const reply = (b64, mt) => () => ({ status: 200, json: { data: [{ b64_json: b64, media_type: mt }], usage: { cost: PB.worstCaseUsd } } });

  // failover false: the first model down is the call's failure; nothing else is bought
  calls = []; perModel = { [PRO]: () => ({ status: 502, json: { error: { message: "provider down" } } }) };
  const ef = await throws(() => bySlug("v1-images-pro").handler({ prompt: "page 7", failover: false }), "failover to false", "failover false, first model down -> the call fails, saying why");
  ok(ef?.statusCode === 502 && calls.length === 1 && calls[0].body.model === PRO, `…502 after one call to the first model, the failover never bought (${calls.map((c) => c.body.model).join(", ")})`);
  calls = []; perModel = {};
  const pinned = await bySlug("v1-images-pro").handler({ prompt: "page 8", failover: false });
  ok(pinned.servedBy === PRO && pinned.failover === false && calls.length === 1, "failover false, first model up: served by it, failover false");
  ok(JSON.stringify(Object.keys(calls[0].body).sort()) === JSON.stringify(["model", "n", "prompt", "provider", "response_format"]), "the pinned call's upstream body is the default body (failover never rides upstream)");
  // the first model repriced above its bound: skipped before any spend; with failover false that is a 503
  _resetListingCacheForTest();
  listingReply = () => ({ data: { endpoints: [{ provider_tag: "black-forest-labs", pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: PB.listedMaxUsd * 1.4 }] }] } });
  calls = [];
  const er = await throws(() => bySlug("v1-images-pro").handler({ prompt: "page 9", failover: false }), "repriced", "failover false, first model repriced -> refused");
  ok(er?.statusCode === 503 && calls.length === 0, "…503 with no generation call (nothing ran, so nothing is settled)");
  _resetListingCacheForTest(); listingReply = null;

  // format png on the pro tier: FLUX.2 Pro is asked for PNG itself
  calls = []; perModel = { [PRO]: reply(realPng, "image/png") };
  const pp = await bySlug("v1-images-pro").handler({ prompt: "a desk", format: "png" });
  ok(calls[0].body.output_format === "png" && pp.data[0].media_type === "image/png" && pp.data[0].converted_from === undefined && pp.data[0].b64_json === realPng, "pro + format png: the model makes PNG (output_format png upstream), served as it came");
  // the pro failover's JPEG is converted at the same size
  calls = []; perModel = { [PRO]: () => ({ status: 503, json: {} }), [KLEIN3]: reply(realJpeg, "image/jpeg") };
  const pc = await bySlug("v1-images-pro").handler({ prompt: "a desk", format: "png" });
  const pcBuf = Buffer.from(pc.data[0].b64_json, "base64");
  ok(pc.servedBy === KLEIN3 && calls[1].body.output_format === undefined && sniffFormat(pcBuf) === "png" && pc.data[0].media_type === "image/png" && pc.data[0].converted_from === "jpeg", "pro failover + format png: the JPEG is converted to PNG on our side and says so");
  ok(pc.reencoded === true && pp.reencoded === undefined, `a picture re-encoded on our side says reencoded true (its upstream's content credentials are not carried over); one served as it came says nothing (${pc.reencoded}, ${pp.reencoded})`);
  const dim = declaredDimensions(pcBuf);
  ok(dim?.width === 1024 && dim?.height === 1024, `…at the same size (${dim?.width}x${dim?.height})`);
  // fast tier + png: both Klein links down, the WebP link is never bought
  calls = []; perModel = { [K4B]: () => ({ status: 502, json: {} }), [KLEIN3]: () => ({ status: 502, json: {} }) };
  const ew = await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox", format: "png" }), "", "fast + format png, both Klein links down -> fails");
  ok(ew?.statusCode >= 500 && calls.length === 2 && !calls.some((c) => c.body.model === RECRAFT), "…without buying the WebP link");
  ok(pc.formatApplied === true && pp.formatApplied === true && pc.formatNote === undefined, "a format applied reads formatApplied true, no note");
  // a picture the converter cannot read: the model's own picture is served
  // (the buyer paid for it), marked not applied, and no second link is bought
  calls = []; perModel = {};
  const ec = await bySlug("v1-images-fast").handler({ prompt: "a fox", format: "png" });
  ok(ec.formatApplied === false && ec.data[0].b64_json === JPEG_B64 && ec.data[0].media_type === "image/jpeg" && /PNG was not applied/.test(ec.formatNote) && calls.length === 1, `an answer the converter cannot read -> 200 with the model's picture, formatApplied false, one upstream call (${ec.formatNote})`);
  ok(pinned.formatApplied === undefined && pinned.formatNote === undefined, "control: a call with no format carries neither field");
  // a format already matching: no conversion
  calls = []; perModel = { [K4B]: reply(realJpeg, "image/jpeg") };
  const fj = await bySlug("v1-images-fast").handler({ prompt: "a fox", format: "jpeg" });
  ok(fj.data[0].b64_json === realJpeg && fj.data[0].media_type === "image/jpeg" && !fj.data[0].converted_from, "fast + format jpeg on a JPEG answer: served unchanged");

  // /v1/images/generations: the default body is unchanged; format jpeg asks FLUX.2 Pro for its JPEG body
  const gen = LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-images");
  calls = []; perModel = { [PRO]: reply(realPng, "image/png") };
  await gen.handler({ prompt: "a fox" });
  ok(calls[0].body.output_format === "png", "control: /v1/images/generations still sends output_format png by default");
  calls = []; perModel = { [PRO]: reply(realJpeg, "image/jpeg") };
  const gj = await gen.handler({ prompt: "a fox", format: "jpeg" });
  ok(calls[0].body.output_format === undefined && gj.data[0].media_type === "image/jpeg" && !gj.data[0].converted_from, "/v1/images/generations + format jpeg: FLUX.2 Pro's own JPEG body, no conversion");
  calls = []; perModel = { [PRO]: () => ({ status: 502, json: {} }), [MAI]: reply(realPng, "image/png") };
  const gm = await gen.handler({ prompt: "a fox", format: "jpeg" });
  ok(gm.servedBy === MAI && sniffFormat(Buffer.from(gm.data[0].b64_json, "base64")) === "jpeg" && gm.data[0].converted_from === "png", "…its failover's PNG is converted to JPEG");
  // A run settled first (src/settle-first.js) whose conversion meets a full
  // image pool: the payment settled before the upstream call, so the answer
  // must be served, never a charged failure of our own capacity. The pool is
  // filled by one caller's jobs on a worker that holds each for a while.
  {
    const pool = await import("../src/tools/image-pool.js");
    const sf = await import("../src/settle-first.js");
    pool.__setImageWorkerForTest(new URL("data:text/javascript," + encodeURIComponent('import { parentPort } from "node:worker_threads"; parentPort.on("message", (m) => { parentPort.postMessage({ id: m.id, started: true }); setTimeout(() => parentPort.postMessage({ id: m.id, error: "held", statusCode: 503 }), 400); });')));
    const fillers = Array.from({ length: 40 }, () => pool.runImageOffThread({ op: "convert", buffer: Buffer.from(realJpeg, "base64"), params: { format: "png" } }).catch(() => null));
    const st = pool.imagePoolState();
    ok(st.busy === 2 && st.waiting >= 30, `the pool is full (${st.busy} busy, ${st.waiting} waiting)`);
    let refusedBusy = null;
    try { await pool.runImageOffThread({ op: "convert", buffer: Buffer.from(realJpeg, "base64"), params: { format: "png" } }); } catch (e) { refusedBusy = e; }
    ok(refusedBusy?.statusCode === 503, `control: a conversion asked now is refused busy (${refusedBusy?.message})`);
    const req = { headers: {} };
    let settledAt = null;
    const order = [];
    sf.setSettleFirstAmbient(() => req);
    sf.armSettleFirst(req, { run: async () => { settledAt = order.length; order.push("settle"); } });
    calls = []; perModel = { [K4B]: (b) => { order.push("upstream"); return reply(realJpeg, "image/jpeg")(b); } };
    let res = null, err = null;
    try { res = await bySlug("v1-images-fast").handler({ prompt: "page 12", format: "png", failover: false }, req); } catch (e) { err = e; }
    ok(sf.settleFirstSucceeded(req) && order.join() === "settle,upstream", `settle-first run: settled before the upstream call (${order.join(" then ")})`);
    ok(!err && res?.formatApplied === false && res.data[0].b64_json === realJpeg && res.data[0].media_type === "image/jpeg" && /busy/.test(res.formatNote), `…and the full pool is no charged failure: 200 with the model's JPEG, formatApplied false (${err ? err.statusCode + " " + err.message : res?.formatNote})`);
    sf.disarmSettleFirst(req);
    sf.setSettleFirstAmbient(null);
    pool.__setImageWorkerForTest(null);
    await Promise.all(fillers);
    calls = []; perModel = { [K4B]: reply(realJpeg, "image/jpeg") };
    const after = await bySlug("v1-images-fast").handler({ prompt: "page 13", format: "png" });
    ok(after.formatApplied === true && sniffFormat(Buffer.from(after.data[0].b64_json, "base64")) === "png", "control: with places free again the same call converts");
  }
  // upscale: the served picture resampled on our side, read before anything is bought
  {
    const { runImageOp } = await import("../src/tools/image-ops.js");
    ok(imageOutputOptions({ upscale: 3 }).upscale === 3 && imageOutputOptions({ upscale: "2x" }).upscale === 2 && imageOutputOptions({ upscale: 1 }).upscale === null, "upscale 2, 3 or 4 (a \"2x\" string too); 1 is no upscale");
    calls = [];
    for (const v of [5, 1.5, "big", -2, 0]) await throws(() => bySlug("v1-images-fast").handler({ prompt: "a fox", upscale: v }), '"upscale" must be', `upscale ${JSON.stringify(v)} -> 400`);
    ok(calls.length === 0, "…each refused with nothing fetched (never charged)");
    await throws(() => validateImagesRequest({ prompt: "a fox", upscale: 9 }), '"upscale" must be', "/v1/images/generations: a bad upscale -> 400");
    for (const t of [...IMAGES_FAST_TOOLS.filter((x) => x.slug.startsWith("v1-images")), LLM_GATEWAY_TOOLS.find((x) => x.slug === "v1-images")]) {
      ok(JSON.stringify(t.discovery.inputSchema.properties.upscale?.enum) === "[2,3,4]" && /Send upscale 2, 3 or 4[^.]*resampled on our side[^.]*adds pixels, not detail/.test(t.description), `${t.slug}: the schema and the description name upscale as resampling`);
    }
    ok(imageLinksFor(IMAGE_TIERS["v1-images-fast"], { jimpDecodable: true }).every((l) => l.model !== RECRAFT), "an upscale walks only links whose picture the resampler decodes (no WebP link)");
    calls = []; perModel = { [K4B]: reply(realJpeg, "image/jpeg") };
    const u2 = await bySlug("v1-images-fast").handler({ prompt: "page 1", upscale: 2 });
    const u2b = Buffer.from(u2.data[0].b64_json, "base64"), u2d = declaredDimensions(u2b);
    ok(u2.upscale?.applied === true && u2.upscale.width === 2048 && u2.upscale.height === 2048 && u2d?.width === 2048 && u2d?.height === 2048 && sniffFormat(u2b) === "jpeg" && u2.data[0].media_type === "image/jpeg" && /bicubic resampling/.test(u2.upscale.method) && calls.length === 1, `upscale 2: a 2048x2048 JPEG, said in the answer, one upstream call (${JSON.stringify(u2.upscale)})`);
    ok(u2.reencoded === true, "an upscaled picture says reencoded true");
    {
      const { readFileSync: rf } = await import("node:fs");
      const md = rf(new URL("../CHANGELOG.md", import.meta.url), "utf8");
      const line = rf(new URL("../src/changelog.js", import.meta.url), "utf8").split("\n").find((l) => /take `upscale` 2, 3 or 4/.test(l)) || "";
      ok(/`reencoded: true`/.test(line) && /`reencoded: true`/.test(md.replace(/\n\s+/g, " ")), "the changelog's upscale item names the reencoded field the answer carries");
    }
    calls = []; perModel = { [PRO]: () => ({ status: 503, json: {} }), [KLEIN3]: reply(realJpeg, "image/jpeg") };
    const u4 = await bySlug("v1-images-pro").handler({ prompt: "page 2", upscale: 4, format: "png" });
    const u4b = Buffer.from(u4.data[0].b64_json, "base64"), u4d = declaredDimensions(u4b);
    ok(u4.upscale?.applied === true && u4d?.width === 4096 && sniffFormat(u4b) === "png" && u4.data[0].media_type === "image/png", `upscale 4 with format png: a 4096 px PNG (${u4d?.width}x${u4d?.height})`);
    // The main thread's share of an upscale 4 answer: the resampled PNG's
    // base64, the AI mark pass over it (src/ai-media-mark.js) and the JSON
    // body. The resample itself runs in the image pool, and the kit marks the
    // re-encoded bytes before its one encode, so the answer's mark pass reads
    // the text's head and leaves it (never a second decode and encode). A model's picture with photo-like
    // texture (a flat stub would make a small PNG and prove nothing): its
    // 4096 px PNG is measured on this thread's clock, best of three.
    {
      const { Jimp } = await import("jimp");
      const { markMediaBase64, DIGITAL_SOURCE_TYPE } = await import("../src/ai-media-mark.js");
      const { oursMs, bound } = await import("./lib/ours-clock.js");
      const HOLD = bound(50, 4);
      const tex = new Jimp({ width: 1024, height: 1024, color: 0xffffffff });
      const px = tex.bitmap.data;
      let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) % 24);
      for (let y = 0; y < 1024; y++) for (let x = 0; x < 1024; x++) { const i = (y * 1024 + x) * 4, n = rnd(); px[i] = (x / 4 + n) & 255; px[i + 1] = (y / 4 + n) & 255; px[i + 2] = ((x + y) / 8 + n) & 255; px[i + 3] = 255; }
      const photo = (await tex.getBuffer("image/png")).toString("base64");
      calls = []; perModel = { [PRO]: () => ({ status: 503, json: {} }), [KLEIN3]: reply(photo, "image/png") };
      const big = await bySlug("v1-images-pro").handler({ prompt: "page 2", upscale: 4, format: "png" });
      const bigBytes = Buffer.from(big.data[0].b64_json, "base64");
      ok(bigBytes.includes(Buffer.from(DIGITAL_SOURCE_TYPE, "latin1")) && markMediaBase64(big.data[0].b64_json) === big.data[0].b64_json, "upscale 4: the kit's answer already carries the AI mark, so the answer's mark pass leaves its text as it is");
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const t = oursMs();
        const b64 = bigBytes.toString("base64");
        const marked = markMediaBase64(b64);
        JSON.stringify({ ...big, data: [{ ...big.data[0], b64_json: marked }] });
        best = Math.min(best, oursMs() - t);
      }
      ok(big.upscale?.applied === true && declaredDimensions(bigBytes)?.width === 4096 && best < HOLD.ms, `upscale 4: the main thread's encode, mark and JSON of a ${(bigBytes.length / 1048576).toFixed(1)} MB 4096 px PNG take ${best.toFixed(1)} ms (${HOLD.note})`);
    }
    calls = []; perModel = {};
    const uw = await bySlug("v1-images-fast").handler({ prompt: "page 3", upscale: 2 });
    ok(uw.upscale?.applied === false && uw.data[0].b64_json === JPEG_B64 && /not applied/.test(uw.upscale.note) && uw.reencoded === undefined && calls.length === 1, `a picture the resampler cannot read: 200 with the model's own picture, applied false (${uw.upscale?.note})`);
    ok(fj.upscale === undefined && pinned.upscale === undefined, "control: a call with no upscale carries no upscale field and its picture as the model sent it");
    // the op itself: the long side stops at 4096; a picture already there is a 422
    const tall = await new Jimp({ width: 1500, height: 3000, color: 0x101010ff }).getBuffer("image/png");
    const capped = await runImageOp({ op: "upscale", buffer: tall, maxPixels: 40_000_000, params: { factor: 4, format: "jpeg" } });
    ok(capped.width === 2048 && capped.height === 4096, `the long side stops at 4096 (${capped.width}x${capped.height})`);
    let atCap = null; try { await runImageOp({ op: "upscale", buffer: await new Jimp({ width: 4096, height: 8, color: 0x101010ff }).getBuffer("image/png"), maxPixels: 40_000_000, params: { factor: 2 } }); } catch (e) { atCap = e; }
    ok(atCap?.statusCode === 422 && /already 4096x8/.test(atCap.message), `a picture already at the cap: 422 (${atCap?.message})`);
    calls = []; perModel = { [PRO]: reply(realJpeg, "image/jpeg") };
    const gu = await gen.handler({ prompt: "a fox", upscale: 2, format: "jpeg" });
    ok(gu.upscale?.applied === true && declaredDimensions(Buffer.from(gu.data[0].b64_json, "base64"))?.width === 2048, "/v1/images/generations passes upscale to the tier handler");
  }
  calls = []; perModel = { [PRO]: () => ({ status: 502, json: {} }) };
  const gf = await throws(() => gen.handler({ prompt: "a fox", failover: false }), "failover to false", "/v1/images/generations + failover false: first model down -> fails");
  ok(gf?.statusCode === 502 && calls.length === 1 && calls[0].body.model === PRO, "…with the failover never bought");
  perModel = {};
}

// ---- video validation ----
ok(validateVideosRequest({ prompt: "a boat" }).aspect_ratio === "16:9", "video: aspect defaults to 16:9");
ok(validateVideosRequest({ prompt: "a boat", aspect_ratio: "9:16" }).aspect_ratio === "9:16" && validateVideosRequest({ prompt: "a boat", size: "720x1280" }).aspect_ratio === "9:16", "video: 9:16 by aspect_ratio or OpenAI-style size");
ok(validateVideosRequest({ prompt: "a boat", duration: 4, resolution: "720p", model: VIDEOS_MODEL, generate_audio: false, n: 1 }).prompt === "a boat", "video: the locked values are accepted when sent explicitly");
await throws(() => validateVideosRequest({ prompt: "a boat", duration: 11 }), "from 4 to 10", "video: a length past the longest clip -> 400");
await throws(() => validateVideosRequest({ prompt: "a boat", seconds: 3 }), "from 4 to 10", "video: OpenAI-style seconds under the shortest clip -> 400 too");
await throws(() => validateVideosRequest({ prompt: "a boat", resolution: "1080p" }), "locked to 720p", "video: other resolutions -> 400");
await throws(() => validateVideosRequest({ prompt: "a boat", generate_audio: "yes please" }), '"audio" must be true', "video: an audio value that is not true or false -> 400");
await throws(() => validateVideosRequest({ prompt: "a boat", aspect_ratio: "5:4" }), "aspect_ratio", "video: unsupported aspect -> 400");
await throws(() => validateVideosRequest({ prompt: "a boat", frame_images: [{}] }), "Reference / frame", "video: image-to-video inputs -> 400");
await throws(() => validateVideosRequest({ prompt: "a boat", model: "openai/sora-2-pro" }), '"model" may only be', "video: other models -> 400");
await throws(() => validateVideosRequest({ prompt: "x".repeat(2001) }), "Prompt too long", "video: prompt cap");

// ---- video handler (stubbed fetch): submit -> poll -> download ----
const MP4 = Buffer.from("\0\0\0 ftypisom-fake-mp4-bytes");
function installVideoFetch({ statuses = ["pending", "in_progress", "completed"], contentStatus = 200, contentStatuses, pollHttp = [], pollingUrl, submitStatus = 202, submitError = { message: "bad" }, failError, submitId = "job1" } = {}) {
  let contentCalls = 0, pollCalls = 0;
  let polls = 0; const seen = { submit: null, submits: 0, polls: [], content: null };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST") {
      seen.submit = { url: u, body: JSON.parse(init.body), auth: init.headers?.Authorization };
      seen.submits++;
      const j = { id: submitId, polling_url: pollingUrl ?? `${OPENROUTER_VIDEOS_URL}/${submitId}`, status: "pending" };
      return { ok: submitStatus < 400, status: submitStatus, text: async () => JSON.stringify(submitStatus < 400 ? j : { error: submitError }) };
    }
    if (u.includes("/content")) {
      seen.content = { url: u, auth: init.headers?.Authorization };
      seen.contentCalls = ++contentCalls;
      const cs = contentStatuses ? contentStatuses[Math.min(contentCalls - 1, contentStatuses.length - 1)] : contentStatus;
      if (cs === "throw") throw new TypeError("fetch failed");
      if (cs !== contentStatus) return { ok: cs < 400, status: cs, headers: { get: (h) => (h === "content-type" ? "video/mp4" : null) }, arrayBuffer: async () => MP4.buffer.slice(MP4.byteOffset, MP4.byteOffset + MP4.byteLength), text: async () => "" };
      return { ok: contentStatus < 400, status: contentStatus, headers: { get: (h) => (h === "content-type" ? "video/mp4" : null) }, arrayBuffer: async () => MP4.buffer.slice(MP4.byteOffset, MP4.byteOffset + MP4.byteLength), text: async () => "" };
    }
    seen.polls.push({ url: u, auth: init.headers?.Authorization });
    const h = pollHttp[pollCalls++];
    if (h === "throw") throw new TypeError("fetch failed");
    if (h === "garbled") return { ok: true, status: 200, text: async () => "<html>" };
    if (typeof h === "number") return { ok: false, status: h, text: async () => JSON.stringify({ error: { message: "upstream hiccup" } }) };
    const s = statuses[Math.min(polls++, statuses.length - 1)];
    const j = { id: "job1", status: s, ...(s === "completed" ? { unsigned_urls: [`${OPENROUTER_VIDEOS_URL}/job1/content?index=0`], usage: { cost: VW, is_byok: false } } : {}), ...(s === "failed" ? { error: failError ?? "content policy" } : {}) };
    return { ok: true, status: 200, text: async () => JSON.stringify(j) };
  };
  return seen;
}
{
  const seen = installVideoFetch();
  const out = await bySlug("v1-videos").handler({ prompt: "a boat", aspect_ratio: "9:16" });
  ok(seen.submit.url === OPENROUTER_VIDEOS_URL && seen.submit.body.model === VIDEOS_MODEL && seen.submit.body.duration === 4 && seen.submit.body.resolution === "720p" && seen.submit.body.generate_audio === false && seen.submit.body.aspect_ratio === "9:16", "video submit: locked model/duration/resolution/no-audio + chosen aspect on the Video API");
  ok(seen.polls.length === 3 && seen.polls.every((p) => p.url === `${OPENROUTER_VIDEOS_URL}/job1` && String(p.auth).startsWith("Bearer ")), "polls the job with our key until completed");
  ok(seen.content && seen.content.url === `${OPENROUTER_VIDEOS_URL}/job1/content?index=0` && String(seen.content.auth).startsWith("Bearer "), "downloads the clip with our key (unsigned URLs 401 without it)");
  ok(out.data[0].b64_json === MP4.toString("base64") && out.data[0].media_type === "video/mp4" && out.data[0].duration_seconds === 4 && out.data[0].resolution === "720p" && out.data[0].aspect_ratio === "9:16" && out.model === VIDEOS_MODEL, "video response: inline mp4 base64 + the locked facts");
  ok(out.usage && out.usage.cost === undefined && !JSON.stringify(out).includes(String(VW)) && !JSON.stringify(out).includes("job1"), "upstream cost and job id appear nowhere in the response");
  const ev = lastGatewayEvent();
  ok(ev?.properties.tier === "v1-videos" && ev?.properties.upstreamUsd === VW && ev?.properties.priceUsd === VIDEOS_PRICE, "video telemetry: tier/price/upstream");
}
{
  installVideoFetch({ statuses: ["failed"], failError: { message: "blocked by policy" } });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "failed upstream", "job failed -> 502 (not charged)");
  ok(e?.statusCode === 502 && String(e.message).includes("blocked by policy"), "…502 carries the short upstream reason");
}
// The provider's content filter stopped the clip: the prompt is what has to
// change, so the answer is a 422 with reason content_filtered (never counted as
// a tool failure), not a 502. A failure that does not name the filter stays 502.
{
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  const { refusalReason, REFUSAL_REASONS } = await import("../src/refusal-reason.js");
  const { toolClassOf, createToolFailureMonitor } = await import("../src/tool-failure-monitor.js");
  const { noteVerifiedPaidOutcome } = await import("../src/top-buyer-failures.js");
  const filtered = [
    ["Video generation completed with no output (content may have been filtered)", "the production reason text"],
    [{ message: "Request rejected", code: "moderation_blocked" }, "a moderation code on the error object"],
    [{ message: "Your prompt was flagged by the safety filter", code: "invalid_request" }, "a safety-filter message"],
    [{ message: "x", type: "content_policy_violation" }, "a content-policy type"],
    [{ message: "Your request was rejected as a result of our safety system." }, "only the as-a-result-of wording, no code"],
  ];
  for (const [failError, label] of filtered) {
    installVideoFetch({ statuses: ["failed"], failError });
    const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "says its content filter may have stopped it", `filtered (${label}) -> 422`);
    ok(e?.statusCode === 422 && e.contentFiltered === true, `…${label}: 422 marked contentFiltered`);
    ok(String(e?.message).includes(" Nothing was charged. Rephrase the prompt"), `…${label}: the shared not-charged sentence, then what to change`);
    const f = toolErrorFields(e);
    ok(f.reason === "content_filtered" && f.charged === undefined, `…${label}: the answer carries reason content_filtered`);
    ok(refusalReason(e.message, 422, e) === "content_filtered" && REFUSAL_REASONS.includes("content_filtered"), `…${label}: telemetry class content_filtered`);
  }
  ok(toolClassOf(422) === "buyer" && toolClassOf(502) === "fail", "a 422 is a buyer refusal to the tool-failure monitor, a 502 a failure");
  const word = async (status) => { const m = createToolFailureMonitor(); for (let i = 0; i < 30; i++) m.noteTool("v1-videos", status); return (await m.status()).toolFailures.status; };
  ok(await word(422) === "ok" && await word(502) !== "ok", "thirty filtered 422s leave toolFailures ok; thirty 502s do not");
  ok(noteVerifiedPaidOutcome({ payer: "0x" + "ab".repeat(20), slug: "v1-videos", status: 422 }) === false, "a filtered 422 is not kept as a paying buyer's failed answer");
  // Outage wording that names the filter service is not a filtered output:
  // it stays a 502, so the buyer is never told to rephrase a working prompt.
  for (const failError of [{ message: "blocked by policy" }, "Internal error while rendering", { message: "quota", code: "server_error" },
    "Content moderation service is temporarily unavailable", "Safety system timed out, please retry", { message: "Internal error in content filter" }, { message: "upstream content-filter returned 500", code: "content_filter" },
    "Content moderation service degraded", "Safety system overloaded",
    // An outage worded as a rejection: an outage marker wins over the rejection wording, code or no code.
    "Request rejected by the moderation system: service overloaded", { message: "Request rejected by the moderation system: service overloaded", code: "moderation_blocked" },
    "Rejected by our safety system: at capacity, try again later", "Request rejected by the moderation system: timeout"]) {
    installVideoFetch({ statuses: ["failed"], failError });
    const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "failed upstream", `a failure that names no filter stays 502 (${JSON.stringify(failError).slice(0, 40)})`);
    ok(e?.statusCode === 502 && !e.contentFiltered && toolErrorFields(e).reason === undefined, "…502, no content_filtered reason");
  }
  ok(!toolErrorFields(Object.assign(new Error("x"), { statusCode: 502, contentFiltered: true })).reason, "content_filtered rides only on a 422");
  // A submit the filter refuses: text-to-video takes no picture, so the answer
  // names only the prompt (image-animate's wording is in test-image-animate.js).
  installVideoFetch({ submitStatus: 400, submitError: { message: "Your prompt violates our safety policy", code: "content_policy_violation" } });
  const sub = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "content filter stopped this request", "a submit the filter refuses -> 422");
  ok(sub?.statusCode === 422 && sub.contentFiltered === true && toolErrorFields(sub).reason === "content_filtered", "…422 content_filtered");
  ok(/Nothing was charged\. Rephrase the prompt and try again\.$/.test(String(sub?.message)) && !/picture|image/i.test(String(sub?.message)), `…v1-videos names the prompt and no picture (${sub?.message})`);
}
// Parking is keyed on the signed EVM payer (payerFromRequest): a request with
// no such identity never parks or resumes, so two buyers sending the same
// prompt cannot share a clip.
const payReq = (payload) => {
  const h = Buffer.from(JSON.stringify(payload)).toString("base64");
  return { header: (n) => (String(n).toLowerCase() === "payment-signature" ? h : undefined), ip: "203.0.113.9" };
};
const evmReq = (n = 1) => payReq({ x402Version: 2, payload: { signature: "0x00", authorization: { from: `0x${String(n).padStart(40, "a")}` } } });
const svmReq = () => payReq({ x402Version: 2, accepted: { scheme: "exact", network: "solana:mainnet" }, payload: { transaction: "AQAB" } });
{
  installVideoFetch({ statuses: ["pending"] });
  const t0 = Date.now();
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }, evmReq(1)), "did not finish", "job never completes -> 504 after the wait budget");
  ok(e?.statusCode === 504 && Date.now() - t0 >= 900, "…504 after VIDEOS_MAX_WAIT_MS");
  ok(/Nothing was charged\. Send the same request again/.test(e?.message || "") && !/job1/.test(e?.message || ""), "…504 tells an EVM payer to resend to collect the clip, scoped to x402, without naming the job");
  // The retry the 504 asks for resumes the SAME upstream job instead of paying for a new one.
  const seen = installVideoFetch();
  const out = await bySlug("v1-videos").handler({ prompt: "a boat" }, evmReq(1));
  ok(!seen.submit && seen.polls.length > 0 && seen.polls.every((p) => p.url === `${OPENROUTER_VIDEOS_URL}/job1`) && out.data[0].b64_json === MP4.toString("base64"), "an identical retry from the same EVM payer polls the parked job and submits nothing new");
  const again = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "a boat" }, evmReq(1));
  ok(!!again.submit, "once collected the parked job is released; the next identical request submits a fresh job");
}
{
  installVideoFetch({ statuses: ["pending"] });
  await throws(() => bySlug("v1-videos").handler({ prompt: "a different boat" }, evmReq(1)), "did not finish", "a second timed-out request parks its own job");
  const seen = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "another prompt entirely" }, evmReq(1));
  ok(!!seen.submit, "a different request never picks up someone else's parked job");
  const other = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "a different boat" }, evmReq(2));
  ok(!!other.submit, "another EVM payer sending the same prompt never picks up the parked job");
  const resume = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "a different boat" }, evmReq(1));
  ok(!resume.submit, "and the parked one is still collected by its own payer's retry");
}
for (const [label, mk] of [["no payment header", () => undefined], ["a non-EVM payer", svmReq]]) {
  installVideoFetch({ statuses: ["pending"] });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "an unkeyed boat" }, mk()), "did not finish", `${label}: timeout -> 504`);
  ok(e?.statusCode === 504 && !/collect/.test(e?.message || "") && /Nothing was charged\. Send the request again/.test(e?.message || ""), `${label}: the 504 promises no collection and scopes the charge to x402`);
  const seen = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "an unkeyed boat" }, mk());
  ok(seen.submits === 1, `${label}: an identical retry submits its own job (nothing was parked)`);
}
{
  // Two concurrent identical retries: one claims the parked clip, the other
  // submits its own job, so one clip is never collected twice.
  installVideoFetch({ statuses: ["pending"] });
  await throws(() => bySlug("v1-videos").handler({ prompt: "a contested boat" }, evmReq(3)), "did not finish", "concurrent: a timed-out request parks its job");
  const seen = installVideoFetch({ submitId: "job2" });
  process.env.VIDEOS_MAX_WAIT_MS = "30000"; // these two are served: room for a busy machine
  const [a, b] = await Promise.all([bySlug("v1-videos").handler({ prompt: "a contested boat" }, evmReq(3)), bySlug("v1-videos").handler({ prompt: "a contested boat" }, evmReq(3))]);
  process.env.VIDEOS_MAX_WAIT_MS = "1000";
  const polled = new Set(seen.polls.map((p) => p.url));
  ok(!!a?.data && !!b?.data && seen.submits === 1 && polled.has(`${OPENROUTER_VIDEOS_URL}/job1`) && polled.has(`${OPENROUTER_VIDEOS_URL}/job2`), "concurrent: exactly one retry resumes the parked job and the other submits a new one");
}
for (const [label, opts] of [["a non-transient poll status", { pollHttp: [401] }], ["the poll-failure limit", { pollHttp: [502, 502, 502, 502, 502, 502] }], ["a non-transient content status", { contentStatuses: [404] }]]) {
  // A resumed job that ends in a terminal error is released: the next retry
  // submits fresh instead of resuming a dead job.
  installVideoFetch({ statuses: ["pending"] });
  await throws(() => bySlug("v1-videos").handler({ prompt: `a doomed boat ${label}` }, evmReq(4)), "did not finish", `${label}: a timed-out request parks its job`);
  installVideoFetch(opts);
  // A 401 is our own key refused (src/upstream-deadline.js ourKeyRefusedError); the others name the upstream.
  await throws(() => bySlug("v1-videos").handler({ prompt: `a doomed boat ${label}` }, evmReq(4)), opts.pollHttp?.[0] === 401 ? "refused this server's key" : "pstream", `${label}: the resumed job ends in a terminal error`);
  const seen = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: `a doomed boat ${label}` }, evmReq(4));
  ok(seen.submits === 1, `${label}: the dead job is no longer parked; the next retry submits fresh`);
}
{
  const seen = installVideoFetch({ pollingUrl: "https://evil.example/steal?job=1" });
  await bySlug("v1-videos").handler({ prompt: "a boat" });
  ok(seen.polls.every((p) => p.url.startsWith(OPENROUTER_VIDEOS_URL)), "an off-host polling_url is never followed with our key (job id polled on our upstream instead)");
}
{
  installVideoFetch({ contentStatus: 500 });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "Upstream error", "content download failure -> 502");
  ok(e?.statusCode === 502, "…502");
}
{
  // Transient poll failures keep polling; the clip is still delivered.
  const seen = installVideoFetch({ pollHttp: [500, "throw", 429, "garbled"] });
  const out = await bySlug("v1-videos").handler({ prompt: "a boat" });
  ok(out?.data?.[0]?.b64_json === MP4.toString("base64") && seen.polls.length === 7, "transient poll failures (5xx, network, 429, garbled) keep polling to completion");
}
{
  const seen = installVideoFetch({ pollHttp: [502, 502, 502, 502, 502, 502, 502] });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "Upstream error", "five consecutive poll failures end the request");
  ok(e?.statusCode === 502 && seen.polls.length === 5, "…502 after exactly five failed polls");
}
{
  const seen = installVideoFetch({ pollHttp: [401] });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "refused this server's key", "a non-transient poll status (401) still ends the request at once, naming our own key");
  ok(e?.statusCode === 502 && e.attribution === "ours" && e.hint === "our-key" && seen.polls.length === 1, "…on the first poll, attributed to our side");
}
{
  const seen = installVideoFetch({ contentStatuses: [503, "throw", 200] });
  const out = await bySlug("v1-videos").handler({ prompt: "a boat" });
  ok(out?.data?.[0]?.b64_json === MP4.toString("base64") && seen.contentCalls === 3, "the content download is retried twice on transient failures");
}
{
  const seen = installVideoFetch({ contentStatuses: [500, 500, 500, 200] });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "Upstream error", "content download retries are capped at two extra");
  ok(e?.statusCode === 502 && seen.contentCalls === 3, "…three content requests in all");
}
{
  const seen = installVideoFetch({ contentStatuses: [404, 200] });
  await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "Upstream error", "a non-transient content status is not retried");
  ok(seen.contentCalls === 1, "…one content request");
}
{
  installVideoFetch({ submitStatus: 402 });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "balance", "upstream 402 on submit -> 502 (operator problem, buyer not charged)");
  ok(e?.statusCode === 502, "…502");
}
{
  delete process.env.OPENROUTER_API_KEY;
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "not configured", "video: no key -> 503");
  ok(e?.statusCode === 503, "…503");
  process.env.OPENROUTER_API_KEY = "test-key";
}

// ---- per-buyer `user` rides every media call (2026-09-18) ----
// These three routes sent no `user`, which the OpenRouter log showed as an
// empty Client User ID on every FLUX / Veo row while every chat row carried
// one. It is what scopes an upstream provider policy block to ONE buyer, so
// without it an abusive caller here is unattributed and the blast radius is
// the whole account. A request we cannot key sends none rather than a
// placeholder - a shared constant would be worse than absent, since it would
// pool every buyer under one id upstream.
{
  const { upstreamUserId } = await import("../src/tools/llm-gateway-kit.js");
  // upstreamUserId reads the payment header, else the authorization header,
  // else the client address, through Express's own req.header().
  const req = { ip: "203.0.113.7", headers: {}, header: (n) => (String(n).toLowerCase() === "x-forwarded-for" ? "203.0.113.7" : null) };
  const expected = upstreamUserId(req);
  ok(typeof expected === "string" && expected.startsWith("a402:"), `upstreamUserId keys a request (${expected})`);

  installFetch(); calls = []; listingReply = null; perModel = {};
  await bySlug("v1-images-fast").handler({ prompt: "a fox" }, req);
  ok(calls.length === 1 && calls[0].body.user === expected, "images/fast sends the per-buyer user id");

  calls = [];
  await bySlug("v1-images-pro").handler({ prompt: "a fox" }, req);
  ok(calls.length === 1 && calls[0].body.user === expected, "images/pro sends it too");

  calls = [];
  await bySlug("v1-images-fast").handler({ prompt: "a fox" }, null);
  ok(calls.length === 1 && !("user" in calls[0].body), "a request we cannot key sends NO user, never a shared placeholder");

  const seen = installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "a boat" }, req);
  ok(seen.submit.body.user === expected, "videos sends it on the submit call");
}

// ---- image edit (/v1/images/edits) ----
{
  installFetch();
  const { examplePngBase64 } = await import("../src/tools/image-size.js");
  const PNG = Buffer.from(examplePngBase64(), "base64"); // 300x300
  // A JPEG whose SOF0 frame names its size (the reader stops there).
  const jpegOf = (w, h) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03]), Buffer.alloc(32, 1)]);
  const JPG = jpegOf(640, 480);
  const edit = bySlug("v1-images-edit");
  const v = (input) => validateImageTierRequest(input, "v1-images-edit");
  ok(v({ prompt: "green", image: PNG.toString("base64") }).refs[0].startsWith("data:image/png;base64,"), "raw base64 accepted; the type is read from the bytes");
  ok(v({ prompt: "green", image: `data:image/png;base64,${JPG.toString("base64")}` }).refs[0].startsWith("data:image/jpeg;base64,"), "a declared type is never trusted: JPEG bytes labeled PNG go up as JPEG");
  ok(v({ prompt: "green", image: [{ image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } }, JPG.toString("base64")] }).refs.length === 2, "image as an array of strings or {image_url} objects");
  ok(v({ prompt: "green", images: [PNG.toString("base64")] }).refs.length === 1, "\"images\" is read too");
  ok(v({ prompt: "green", image: JPG.toString("base64"), images: [PNG.toString("base64"), PNG.toString("base64")] }).refs.length === 1, "\"image\" wins when both are sent (\"images\" is then named in ignoredParams, src/input-aliases.js)");
  ok(v(edit.discovery.input).refs[0].startsWith("data:image/png;base64,"), "the published example carries a real image the route accepts");
  await throws(() => v({ prompt: "green" }), '"image" is required', "no reference -> 400");
  await throws(() => v({ prompt: "green", image: Array(IMAGE_EDIT_MAX_REFS + 1).fill(PNG.toString("base64")) }), `At most ${IMAGE_EDIT_MAX_REFS}`, "too many references -> 400");
  await throws(() => v({ prompt: "green", image: Buffer.from("not an image at all").toString("base64") }), "not a PNG or JPEG", "non-image bytes -> 400");
  await throws(() => v({ prompt: "green", image: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]).toString("base64") }), "not a PNG or JPEG", "WebP -> 400 (its size cannot be checked here)");
  await throws(() => v({ prompt: "green", image: jpegOf(255, 900).toString("base64") }), "at least 256 pixels", "a side under the provider's 256 px minimum -> 400 before any spend");
  ok(v({ prompt: "green", image: jpegOf(256, 256).toString("base64") }).refs.length === 1, "256x256 exactly is accepted");
  // An https URL is read by the handler (scripts/test-picture-input.js); validation keeps it as a URL, unread.
  ok(v({ prompt: "green", image: "https://example.com/a.png" }).refs[0].url === "https://example.com/a.png", "an https URL is kept for the handler to read, not read while validating");
  await throws(() => v({ prompt: "green", image: "http://example.com/a.png" }), "must be https", "an http URL is refused");
  await throws(() => v({ prompt: "green", image: "data:image/png,rawtext" }), "base64-encoded", "a non-base64 data: URL -> 400");
  await throws(() => v({ prompt: "green", image: "%%%" }), "not valid base64", "garbage -> 400");
  await throws(() => v({ prompt: "green", image: Buffer.concat([PNG, Buffer.alloc(IMAGE_EDIT_MAX_REF_BYTES)]).toString("base64") }), "over 6 MB", "an oversized reference -> 413");
  await throws(() => v({ prompt: "green", image: PNG.toString("base64"), mask: PNG.toString("base64") }), '"mask" is not accepted', "mask -> 400");
  await throws(() => v({ image: PNG.toString("base64") }), '"prompt" is required', "edit still needs a prompt");
  await throws(() => validateImageTierRequest({ prompt: "a fox", image: PNG.toString("base64") }, "v1-images-pro"), IMAGES_EDIT_PATH, "text-to-image tiers point reference images at the edit route");

  calls = []; perModel = {};
  const out = await edit.handler({ prompt: "make it green", image: [PNG.toString("base64"), JPG.toString("base64")], size: "512x512" }, null);
  const c = calls[0];
  ok(calls.length === 1 && c.body.model === KLEIN3 && c.body.n === 1 && c.body.resolution === "1K" && c.body.aspect_ratio === undefined && c.body.provider.only[0] === "black-forest-labs", "edit call: Klein at 1K, aspect left to the reference, provider pinned");
  ok(Array.isArray(c.body.input_references) && c.body.input_references.length === 2 && c.body.input_references.every((r) => r.type === "image_url" && r.image_url.url.startsWith("data:image/")) && c.body.image === undefined && c.body.size === undefined, "references ride as input_references data URLs; buyer fields do not ride upstream");
  ok(out.model === KLEIN3 && out.data[0].b64_json === JPEG_B64 && out.usage.cost === undefined, "edit answers the OpenAI images shape, cost stripped");
  ok(out.servedBy === KLEIN3 && out.failover === false, "edit: its one link is the first link, failover false");
  ok(lastGatewayEvent()?.properties.tier === "v1-images-edit" && lastGatewayEvent()?.properties.priceUsd === 0.02, "edit telemetry names its tier and price");

  calls = []; perModel = { [KLEIN3]: () => ({ status: 502, json: {} }) };
  const e = await throws(() => edit.handler({ prompt: "green", image: PNG.toString("base64") }, null), "Upstream", "edit link down -> 5xx (not charged)");
  ok([502, 503].includes(e?.statusCode) && calls.length === 1, "…one link, one call");

  // multipart: OpenAI's images.edit() wire.
  const boundary = "----a402test";
  const mp = (parts) => Buffer.concat(parts.flatMap((p) => [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"\r\nContent-Type: image/png` : ""}\r\n\r\n`), Buffer.isBuffer(p.value) ? p.value : Buffer.from(p.value), Buffer.from("\r\n")]).concat([Buffer.from(`--${boundary}--\r\n`)]));
  const req = (body) => ({ headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body });
  calls = []; perModel = {};
  const out2 = await edit.handler({}, req(mp([{ name: "image", filename: "a.png", value: PNG }, { name: "prompt", value: "make it green" }, { name: "model", value: KLEIN3 }])));
  ok(calls.length === 1 && calls[0].body.prompt === "make it green" && calls[0].body.input_references?.length === 1 && calls[0].body.input_references[0].image_url.url.startsWith("data:image/png;base64,") && out2.model === KLEIN3, "multipart image file + prompt field is served");
  calls = [];
  await throws(() => edit.handler({}, req(mp([{ name: "prompt", value: "green" }]))), 'no "image" file part', "multipart without a file -> 400");
  await throws(() => edit.handler({}, req(mp([{ name: "image", filename: "a.png", value: Buffer.from("text") }, { name: "prompt", value: "green" }]))), "not a PNG or JPEG", "multipart non-image -> 400");
  await throws(() => edit.handler({}, req(mp([{ name: "image", filename: "a.png", value: PNG }, { name: "prompt", value: "green" }, { name: "n", value: "2" }]))), "locked to 1", "multipart n=2 -> 400");
  ok(calls.length === 0, "…refused before any upstream call");
  ok(editInputFromMultipart({ headers: { "content-type": "application/json" }, body: {} }) === null, "a JSON request is not read as multipart");

  // The pro edit: FLUX 3.1 Image at high quality and its 2K setting, up to the
  // same four references, one link (no failover model mid-series).
  const { IMAGES_EDIT_PRO_PATH, EDIT_PRO_RESOLUTION } = await import("../src/tools/llm-images-fast-kit.js");
  const FLUX31 = "black-forest-labs/flux-3-1-image";
  const pro = bySlug("v1-images-edit-pro"), PT = IMAGE_TIERS["v1-images-edit-pro"];
  ok(pro?.route === `POST ${IMAGES_EDIT_PRO_PATH}` && IMAGES_EDIT_PRO_PATH === "/v1/pro/images/edits" && pro.price === "$0.060" && PT.price === 0.06 && PT.edit === true, "pro edit at POST /v1/pro/images/edits (base_url /v1/pro for an SDK), $0.060");
  ok(PT.chain.length === 1 && PT.chain[0].model === FLUX31 && PT.chain[0].params.resolution === EDIT_PRO_RESOLUTION && EDIT_PRO_RESOLUTION === "2K" && PT.chain[0].params.quality === "high" && PT.chain[0].listed.unit === "image" && PT.chain[0].listed.variant === "high_2k", "pro edit: one link, FLUX 3.1 Image at high quality and 2K, checked against its listed high_2k line");
  ok(/model-backed/.test(pro.description) && /no failover model/.test(pro.description) && /base_url https:\/\/agent402\.tools\/v1\/pro/.test(pro.description) && pro.description.includes("$0.06 per picture"), "pro edit description: model-backed, one model, its SDK base URL and its price");
  calls = []; perModel = {};
  const op = await pro.handler({ prompt: "the same fox, now reading under a tree", image: [PNG.toString("base64"), JPG.toString("base64"), PNG.toString("base64")] }, null);
  const pc0 = calls[0];
  ok(calls.length === 1 && pc0.body.model === FLUX31 && pc0.body.resolution === "2K" && pc0.body.quality === "high" && pc0.body.output_format === "jpeg" && pc0.body.provider.only[0] === "black-forest-labs" && pc0.body.input_references.length === 3, "pro edit call: FLUX 3.1 Image, 2K, high, JPEG asked by name, three references");
  ok(op.servedBy === FLUX31 && op.failover === false && op.charge === undefined, "pro edit answer: servedBy names it, no failover");
  ok(lastGatewayEvent()?.properties.tier === "v1-images-edit-pro" && lastGatewayEvent()?.properties.priceUsd === 0.06, "pro edit telemetry names its tier and price");
  calls = []; perModel = {};
  await pro.handler({ prompt: "green", image: PNG.toString("base64"), format: "png" }, null);
  ok(calls[0].body.output_format === "png", "pro edit + format png: the model is asked for PNG");
  // A JSON body's own key never stands in for the checked references the
  // multipart path hands over: _editRefs (the name the handover once used) is
  // an unread field on both edit routes, and the picture checks still run.
  for (const t of [edit, pro]) {
    calls = []; perModel = {};
    const forged = { prompt: "x", _editRefs: Array(12).fill("data:text/plain;base64,aGk=") };
    const fe = await throws(() => t.handler(forged, null), '"image" is required', `${t.slug}: a JSON _editRefs field is not read as references -> 400`);
    ok(fe?.statusCode === 400 && calls.length === 0, `${t.slug}: …answered 400 with nothing sent upstream`);
    calls = []; perModel = {};
    await runAsRouteCall(() => t.handler({ ...JSON.parse(JSON.stringify(forged)), image: PNG.toString("base64") }, null));
    ok(calls.length === 1 && calls[0].body.input_references?.length === 1 && calls[0].body.input_references[0].image_url.url.startsWith("data:image/png;base64,"), `${t.slug}: beside a real image, only the checked image is sent`);
  }
  calls = []; perModel = {};
  const mpPro = await pro.handler({}, req(mp([{ name: "image", filename: "a.png", value: PNG }, { name: "prompt", value: "make it green" }])));
  ok(calls.length === 1 && calls[0].body.input_references?.length === 1 && mpPro.servedBy === FLUX31, "control: the pro edit's multipart path still hands over its checked reference");
  calls = []; perModel = { [FLUX31]: () => ({ status: 502, json: {} }) };
  const pe = await throws(() => pro.handler({ prompt: "green", image: PNG.toString("base64") }, null), "Upstream", "pro edit link down -> 5xx (not charged)");
  ok([502, 503].includes(pe?.statusCode) && calls.length === 1, "…one link, one call, no other model bought");
  await throws(() => validateImageTierRequest({ prompt: "green", image: Array(IMAGE_EDIT_MAX_REFS + 1).fill(PNG.toString("base64")) }, "v1-images-edit-pro"), `At most ${IMAGE_EDIT_MAX_REFS}`, "pro edit: too many references -> 400");
  calls = []; perModel = {};
  const pm = await pro.handler({}, req(mp([{ name: "image", filename: "a.png", value: PNG }, { name: "prompt", value: "make it green" }])));
  ok(calls.length === 1 && calls[0].body.model === FLUX31 && pm.servedBy === FLUX31, "pro edit: OpenAI's multipart images.edit() wire is served");
  ok(table.some((r) => r.tier === "v1-images-edit-pro" && r.model === FLUX31 && r.price === 0.06), "the margin table holds the pro edit's bound to its price");
}

// ---- video job progress (src/job-progress.js) and the poll schedule ----
{
  const { videosPollWaitMs } = await import("../src/tools/llm-images-fast-kit.js");
  installVideoFetch();
  const patches = [];
  const req = { headers: {} };
  Object.defineProperty(req, "__a402JobProgress", { value: (p) => patches.push(p), enumerable: false });
  await bySlug("v1-videos").handler({ prompt: "a boat for stages" }, req);
  const seq = patches.map((p) => p.stage).filter((st, i, a) => st !== a[i - 1]);
  ok(JSON.stringify(seq) === JSON.stringify(["submitted", "generating", "downloading", "encoding"]), `video reports its stages to the job in order (${seq.join(" > ")})`);
  installVideoFetch();
  await bySlug("v1-videos").handler({ prompt: "a boat outside a job" }, { headers: {} });
  ok(true, "outside a job the stage reports are no-ops");
  const fixed = process.env.VIDEOS_POLL_MS;
  ok(videosPollWaitMs(0) === videosPollWaitMs(60_000) && videosPollWaitMs(0) < 2000, "VIDEOS_POLL_MS set keeps one fixed poll interval");
  delete process.env.VIDEOS_POLL_MS;
  ok(videosPollWaitMs(0) === 5000 && videosPollWaitMs(9_999) === 5000, "the first 10 s poll every 5 s (the clip is not due yet)");
  ok(videosPollWaitMs(10_000) === 2000 && videosPollWaitMs(150_000) === 2000, "after 10 s the poll is every 2 s (the second model's clip is due at about 20 s)");
  process.env.VIDEOS_POLL_MS = fixed;
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
