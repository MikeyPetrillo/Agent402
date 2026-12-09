// The three GPT Image tiers (src/tools/image-gen-kit.js), offline with a stub
// fetch. Pins what each tier actually sends upstream, so a tier cannot quietly
// become a relabelled copy of another (image-gen-premium sent the hd tier's
// exact request, at three times the price, until 2026-09-29), the premium
// orientation input, the per-tier upstream timeout, and that the published
// examples say what the handler returns.
//
//   node scripts/test-image-gen-kit.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.OPENAI_API_KEY = "sk-test-not-a-real-key";
const { IMAGE_GEN_TOOLS, TIERS, imageModerationStats, isModerationParamError, _resetImageModerationMemoForTest, MODERATION_RECHECK_MS, DEFAULT_MODERATION } = await import("../src/tools/image-gen-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const bySlug = (s) => IMAGE_GEN_TOOLS.find((t) => t.slug === s);
const priceOf = (s) => Number(bySlug(s).price.replace("$", ""));

let sent = [];
let usage = { input_tokens: 20, input_tokens_details: { text_tokens: 20, image_tokens: 0 }, output_tokens: 100 };
const realFetch = globalThis.fetch;
// A queue of upstream answers for the next requests ({ status, body }); empty
// = a served image. Each request takes one, so a test sees every retry.
let upstream = [];
const openAIError = (status, error) => ({ status, body: { error } });
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  sent.push({ url: String(url), body, timeoutSignal: init.signal });
  const next = upstream.shift();
  if (next) return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgo" }], usage }), { status: 200, headers: { "content-type": "application/json" } });
};
const call = async (slug, input) => { sent = []; const out = await bySlug(slug).handler(input); return { out, req: sent[0]?.body }; };
const { runAsRouteCall } = await import("../src/not-charged.js");
const thrown = async (slug, input) => { sent = []; try { await runAsRouteCall(() => bySlug(slug).handler(input)); return null; } catch (e) { return e; } };
const rejects = async (fn, frag, m) => { let e = null; try { await fn(); } catch (x) { e = x; } ok(e && e.statusCode === 400 && String(e.message).includes(frag), `${m} (${e ? e.statusCode + " " + e.message.slice(0, 90) : "no throw"})`); };

try {
  // ---- each tier sends its own request ----
  const gen = await call("image-gen", { prompt: "apple" });
  const hd = await call("image-gen-hd", { prompt: "apple" });
  const prem = await call("image-gen-premium", { prompt: "apple" });
  ok(gen.req.model === "gpt-image-2.6-flare" && gen.req.quality === "low" && gen.req.size === "1024x1024" && gen.req.n === 1, "image-gen: gpt-image-2.6-flare, low, 1024x1024, n=1");
  ok(hd.req.model === "gpt-image-2.6-flare" && prem.req.model === "gpt-image-2.6-sunburst", "hd renders on flare, premium on sunburst (gpt-image-2's named replacements)");
  ok([gen, hd, prem].every((x) => x.req.complexity === "low" && x.req.moderation === "auto"), 'every tier sends complexity "low" (upstream default "high" plans longer) and moderation "auto", the provider default');
  ok([gen, hd, prem].every((x) => x.out.model === x.req.model), "the answer names the model that rendered");
  ok(hd.req.quality === "medium" && hd.req.size === "1024x1024", "image-gen-hd: medium, 1024x1024");
  ok(prem.req.quality === "medium" && prem.req.size === "1536x1024", "image-gen-premium defaults to landscape 1536x1024");
  ok(JSON.stringify({ ...prem.req, prompt: 0 }) !== JSON.stringify({ ...hd.req, prompt: 0 }), "premium's upstream request differs from hd's (a premium that is hd under another name fails here)");
  const px = (s) => s.split("x").reduce((a, b) => a * Number(b), 1);
  ok(px(prem.req.size) > px(hd.req.size), "premium's default image carries more pixels than hd's");

  // ---- premium orientation ----
  ok((await call("image-gen-premium", { prompt: "a", orientation: "portrait" })).req.size === "1024x1536", "orientation portrait -> 1024x1536");
  ok((await call("image-gen-premium", { prompt: "a", orientation: "Square" })).req.size === "1024x1024", "orientation square (case-insensitive) -> 1024x1024");
  ok((await call("image-gen-premium", { prompt: "a", orientation: "landscape" })).out.size === "1536x1024", "the answer reports the size actually rendered");
  await rejects(() => call("image-gen-premium", { prompt: "a", orientation: "1792x1024" }), '"orientation" must be one of landscape, portrait, square', "an unknown orientation is a self-explaining 400");
  await rejects(() => call("image-gen-premium", { prompt: "a", orientation: "__proto__" }), '"orientation"', "a prototype key is not an orientation");
  await rejects(() => call("image-gen-hd", { prompt: "a", orientation: "landscape" }), "orientation", "hd offers no landscape: 400 rather than a silent square");
  ok((await call("image-gen-hd", { prompt: "a", orientation: "square" })).req.size === "1024x1024", "control: hd accepts its one size by name");
  ok(sent.length === 1, "control: a valid request reaches upstream exactly once");
  sent = [];
  try { await bySlug("image-gen-premium").handler({ prompt: "a", orientation: "wide" }); } catch {}
  ok(sent.length === 0, "a refused orientation never reaches upstream");

  // ---- one buyer, one anonymous id ----
  {
    const as = async (ip) => { sent = []; await bySlug("image-gen").handler({ prompt: "apple" }, { headers: {}, header: () => undefined, ip }); return sent[0].body.safety_identifier; };
    const [x, y, z] = [await as("198.51.100.7"), await as("198.51.100.7"), await as("198.51.100.8")];
    ok(typeof x === "string" && x.length >= 16 && x.length <= 128 && x === y && x !== z && !x.includes("198.51") && !("safety_identifier" in gen.req), `each buyer's image calls carry one keyed id, with nothing readable in it (${x.length} characters)`);
  }

  // ---- noText: the instruction reaches upstream only when set ----
  {
    const { NO_TEXT_INSTRUCTION } = await import("../src/tools/no-text-option.js");
    for (const slug of ["image-gen", "image-gen-hd", "image-gen-premium"]) {
      const on = await call(slug, { prompt: "a shop front", noText: true });
      ok(on.req.prompt.startsWith("a shop front") && on.req.prompt.endsWith(NO_TEXT_INSTRUCTION), `${slug}: noText true appends the no-text instruction to the upstream prompt`);
      ok((await call(slug, { prompt: "a shop front" })).req.prompt === "a shop front" && (await call(slug, { prompt: "a shop front", noText: false })).req.prompt === "a shop front", `${slug}: control: unset or false sends the prompt unchanged`);
      ok(bySlug(slug).discovery.inputSchema.properties.noText?.type === "boolean" && bySlug(slug).discovery.listingOmitsInputs?.includes("noText"), `${slug}: noText is in the schema, left out of the 402 listing only`);
    }
    await rejects(() => call("image-gen", { prompt: "a", noText: "yes" }), '"noText"', "a noText that is not a boolean is a 400");
  }

  // ---- prompt caps, unchanged ----
  await rejects(() => call("image-gen-premium", { prompt: "x".repeat(4001) }), "Prompt too long", "premium prompt cap 4000");
  ok((await call("image-gen-premium", { prompt: "x".repeat(4000) })).req.prompt.length === 4000, "control: a 4000-char prompt is served");

  // ---- timeouts: premium's larger render gets a longer upstream bound ----
  ok(TIERS["image-gen-premium"].timeoutMs > TIERS["image-gen-hd"].timeoutMs && TIERS["image-gen"].timeoutMs >= 60_000, "premium's upstream timeout exceeds hd's; none under 60 s");

  // ---- a call billed over its token bound is logged, and still served ----
  const warns = []; const cw = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  usage = { ...usage, output_tokens: TIERS["image-gen-premium"].outputTokenBound + 1 };
  const over = await call("image-gen-premium", { prompt: "a" });
  usage = { ...usage, output_tokens: 10 };
  await call("image-gen-premium", { prompt: "a" });
  console.warn = cw;
  ok(over.out.image && warns.length === 1 && /image-gen-premium .* billed above its bound/.test(warns[0]), "over-bound usage is logged once and the image is still returned");

  // ---- moderation: "auto" (the provider default) by default, "low" on request ----
  ok(DEFAULT_MODERATION === "auto", 'the default moderation level is "auto", the provider default');
  for (const t of IMAGE_GEN_TOOLS) ok((await call(t.slug, { prompt: "a" })).req.moderation === "auto", `${t.slug}: sends moderation "auto" by default`);
  ok((await call("image-gen", { prompt: "a", moderation: "low" })).req.moderation === "low", 'a caller\'s moderation "low" is sent as "low"');
  ok((await call("image-gen-hd", { prompt: "a", moderation: " AUTO " })).req.moderation === "auto", "moderation is read trimmed and case-insensitive");
  ok((await call("image-gen", { prompt: "a", moderation: null })).req.moderation === "auto" && (await call("image-gen", { prompt: "a", moderation: "" })).req.moderation === "auto", "a null or empty moderation is the default");
  for (const v of ["high", "none", 1, { toString: 5 }, ["auto"]]) {
    const e = await thrown("image-gen", { prompt: "a", moderation: v });
    ok(e?.statusCode === 400 && e.message.includes('"moderation" must be one of auto, low') && sent.length === 0, `moderation ${JSON.stringify(v)} is a 400 naming the field and values, never sent upstream (${e?.statusCode} ${e?.message?.slice(0, 60)})`);
  }

  // ---- a model that does not take the parameter: one retry without it ----
  {
    const before = imageModerationStats().sinceBoot;
    const warns = []; const cw = console.warn; console.warn = (...a) => warns.push(a.join(" "));
    upstream = [openAIError(400, { message: "Unknown parameter: 'moderation'.", type: "invalid_request_error", param: "moderation", code: "unknown_parameter" })];
    _resetImageModerationMemoForTest();
    const r = await call("image-gen", { prompt: "a" });
    ok(r.out.image && sent.length === 2 && sent[0].body.moderation === "auto" && !("moderation" in sent[1].body) && sent[1].body.prompt === "a" && sent[1].body.quality === "low",
      `an unknown-parameter 400 sends the same request once more without moderation and serves it (${sent.length} requests)`);
    // The model is remembered: its next request goes once, without the parameter.
    const r2 = await call("image-gen-hd", { prompt: "b" });
    ok(r2.out.image && sent.length === 1 && !("moderation" in sent[0].body) && imageModerationStats().sinceBoot.modelsWithoutParam === 1,
      `after one refusal the same model's next request is sent once, without the parameter (${sent.length} request)`);
    _resetImageModerationMemoForTest();
    upstream = [openAIError(400, { message: "Invalid value: 'low'. Supported values are: 'auto'.", type: "invalid_request_error", param: null, code: "invalid_value" })];
    upstream[0].body.error.message = "Invalid value for 'moderation': 'low'. Supported values are: 'auto'.";
    ok((await call("image-gen-hd", { prompt: "a" })).out.image && sent.length === 2 && !("moderation" in sent[1].body), "an invalid-value 400 quoting 'moderation' (no param field) also falls back once");
    _resetImageModerationMemoForTest();
    // Both answers refuse the parameter: never a loop, the second answer is final.
    upstream = [openAIError(400, { message: "Unknown parameter: 'moderation'.", param: "moderation", code: "unknown_parameter" }), openAIError(400, { message: "Unknown parameter: 'moderation'.", param: "moderation", code: "unknown_parameter" })];
    const e = await thrown("image-gen", { prompt: "a" });
    ok(e?.statusCode === 400 && sent.length === 2, `a second refusal of the parameter is final: two requests, a 400 (${sent.length}, ${e?.statusCode})`);
    _resetImageModerationMemoForTest();
    upstream = [];
    console.warn = cw;
    const after = imageModerationStats().sinceBoot;
    ok(after.unknownParamFallbacks - before.unknownParamFallbacks === 3, `each fallback is counted (${after.unknownParamFallbacks - before.unknownParamFallbacks})`);
    ok(warns.filter((w) => /refused the moderation parameter/.test(w)).length === 3, `one console line per remembered refusal (the memo was reset between cases) (${warns.length})`);
    ok(after.calls.auto - before.calls.auto === 3, "a render served without the parameter counts under the provider default, auto");
    // Past the recheck period the parameter is sent again.
    {
      const realNow = Date.now;
      upstream = [openAIError(400, { message: "Unknown parameter: 'moderation'.", param: "moderation", code: "unknown_parameter" })];
      await call("image-gen", { prompt: "a" });
      const t0 = realNow();
      Date.now = () => t0 + MODERATION_RECHECK_MS + 1;
      try {
        upstream = [];
        const r3 = await call("image-gen", { prompt: "c" });
        ok(r3.out.image && sent.length === 1 && sent[0].body.moderation === "auto", `after the recheck period the parameter is sent again (${JSON.stringify(sent[0]?.body?.moderation)})`);
      } finally { Date.now = realNow; _resetImageModerationMemoForTest(); }
    }
    // Another 400 that names some other field is not a moderation fallback.
    upstream = [openAIError(400, { message: "Invalid value: 'x'.", param: "size", code: "invalid_value" })];
    const e2 = await thrown("image-gen", { prompt: "a" });
    ok(e2?.statusCode === 400 && sent.length === 1 && /OpenAI rejected the request/.test(e2.message), "a 400 about another field is not retried");
    upstream = [];
    ok(!isModerationParamError(400, { code: "moderation_blocked", param: "moderation", message: "x" }) && !isModerationParamError(500, { param: "moderation" }) && isModerationParamError(400, { param: "moderation" }), "the fallback test reads 400 + the parameter, and never a content refusal");
  }

  // ---- a model that does not take complexity: one retry without it ----
  {
    upstream = [openAIError(400, { message: "Unknown parameter: 'complexity'.", type: "invalid_request_error", param: "complexity", code: "unknown_parameter" })];
    const r = await call("image-gen-premium", { prompt: "a" });
    ok(r.out.image && sent.length === 2 && sent[0].body.complexity === "low" && !("complexity" in sent[1].body) && sent[1].body.moderation === "auto" && sent[1].body.model === "gpt-image-2.6-sunburst",
      `a 400 naming complexity sends the same request once more without it and serves it (${sent.length} requests)`);
    upstream = [openAIError(400, { message: "Unknown parameter: 'complexity'.", param: "complexity", code: "unknown_parameter" }), openAIError(400, { message: "Unknown parameter: 'complexity'.", param: "complexity", code: "unknown_parameter" })];
    const e = await thrown("image-gen", { prompt: "a" });
    ok(e?.statusCode === 400 && sent.length === 2, `a second refusal is final: two requests, a 400 (${sent.length}, ${e?.statusCode})`);
    upstream = [openAIError(400, { message: "Your request was rejected by the safety system.", param: "complexity", code: "moderation_blocked" })];
    const e2 = await thrown("image-gen", { prompt: "a" });
    ok(e2?.statusCode === 422 && e2.contentFiltered === true && sent.length === 1 && /content check refused/.test(e2.message), "a content refusal is never retried as a complexity fallback");
    upstream = [];
    const { RETIRED_IMAGE_MODELS } = await import("../src/tools/image-gen-kit.js");
    ok(Object.values(TIERS).every((t) => !Object.hasOwn(RETIRED_IMAGE_MODELS, t.model)) && RETIRED_IMAGE_MODELS["gpt-image-2"]?.until === "2027-02-10" && Object.values(TIERS).some((t) => t.model === RETIRED_IMAGE_MODELS["gpt-image-2"].use), "no tier sends a retiring image model; gpt-image-2's mapping names a model a tier sends");
    // The seconds a slow tool needs are sized by the model its tier sends:
    // a note there naming a retired image model describes a call nobody makes.
    const { readFileSync } = await import("node:fs");
    const validity = readFileSync(new URL("../src/avm-validity.js", import.meta.url), "utf8");
    const named = Object.keys(RETIRED_IMAGE_MODELS).filter((id) => new RegExp(`${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![.\\w-])`).test(validity));
    ok(named.length === 0, `src/avm-validity.js names no retired image model (${named.join(", ") || "none"})`);
  }

  // ---- a content-check refusal: 422 content_filtered, plain message, no retry, counted ----
  {
    const before = imageModerationStats().sinceBoot;
    const secret = "sk-proj-" + "A".repeat(40);
    upstream = [openAIError(400, { message: `Your request was rejected by the safety system. If you believe this is an error, contact us and include the request ID req_123. safety_violations=[violence]. ${secret}`, type: "image_generation_user_error", param: null, code: "moderation_blocked" })];
    const e = await thrown("image-gen-premium", { prompt: "a" });
    ok(e?.statusCode === 422 && e.contentFiltered === true && sent.length === 1, `a refusal is a 422 content_filtered and is not retried (${e?.statusCode}, ${sent.length} requests)`);
    ok(/^The model's content check refused this prompt\. Nothing was charged\. Rephrase the prompt and try again\./.test(e?.message || "") && /Flagged: violence\./.test(e.message) && !/"auto"/.test(e.message), `refusal message is plain and names what was flagged (${e?.message})`);
    ok(!e.message.includes(secret) && !e.message.includes("req_123"), "the upstream body is not echoed (no key, no request id)");
    {
      const { toolErrorFields } = await import("../src/tool-error-fields.js");
      ok(toolErrorFields(e).reason === "content_filtered", "the refusal carries reason content_filtered");
      // Wording that names the safety system in an outage is not a refusal of
      // the prompt (the narrowed rule the video route uses): no 422.
      for (const message of ["Safety system timed out, please retry", "Safety system overloaded", "Content moderation service is temporarily unavailable",
        // An outage worded as a rejection: an outage marker wins over the rejection wording.
        "Request rejected by the moderation system: service overloaded", "Rejected by our safety system: at capacity, try again later"]) {
        upstream = [openAIError(400, { message, type: "invalid_request_error", param: null, code: null })];
        const o = await thrown("image-gen", { prompt: "a" });
        ok(o?.statusCode === 400 && !o.contentFiltered && /OpenAI rejected the request/.test(o.message), `outage wording on a 400 is not a content refusal (${message} -> ${o?.statusCode})`);
      }
      // No moderation code: only the "rejected as a result of our safety system" wording decides.
      upstream = [openAIError(400, { message: "Your request was rejected as a result of our safety system.", type: "invalid_request_error", param: null, code: null })];
      const w = await thrown("image-gen", { prompt: "a" });
      ok(w?.statusCode === 422 && w.contentFiltered === true, `the as-a-result-of wording alone, with no code, is a 422 content_filtered (${w?.statusCode})`);
      upstream = [openAIError(503, { message: "Your request was rejected by the safety system.", code: "moderation_blocked" })];
      const o5 = await thrown("image-gen", { prompt: "a" });
      ok(o5?.statusCode === 502 && !o5.contentFiltered, `a 5xx stays a 502 whatever it says (${o5?.statusCode})`);
      upstream = [];
    }
    upstream = [openAIError(400, { message: "Your request was rejected as a result of our safety system.", type: "invalid_request_error", param: null, code: "content_policy_violation" })];
    const e2 = await thrown("image-gen", { prompt: "a", moderation: "low" });
    ok(e2?.statusCode === 422 && sent.length === 1 && sent[0].body.moderation === "low" && !/"auto"|"low"|filters less strictly|stricter/i.test(e2.message), `a "safety system" refusal on a low call: 422, no retry, with no advice to change the level (${e2?.message})`);
    // Never routed elsewhere: every request in the refusal went to the one images endpoint and model.
    ok(sent.every((x) => new URL(x.url).pathname === "/v1/images/generations" && [TIERS["image-gen-premium"].model, TIERS["image-gen"].model].includes(x.body.model)), "a refused prompt goes to no other model or endpoint");
    upstream = [];
    const after = imageModerationStats().sinceBoot;
    ok(after.refusals.auto - before.refusals.auto === 2 && after.refusals.low - before.refusals.low === 1, `refusals are counted by level (${JSON.stringify(after.refusals)})`);
    ok(JSON.stringify(imageModerationStats()).length < 200 && !/apple|violence/.test(JSON.stringify(imageModerationStats())), "the counters hold counts only, no prompt or category text");
  }

  // ---- published copy says what the handler does ----
  for (const t of IMAGE_GEN_TOOLS) {
    const p = t.discovery.inputSchema.properties.moderation;
    ok(p?.enum?.join() === "auto,low" && /usage policies/.test(p.description) && /"low"/.test(t.description) && /"auto"/.test(t.description) && /usage policies still apply/.test(t.description), `${t.slug}: schema and description name moderation, its default and the provider's usage policies`);
    ok(/default "auto" content filtering level is sent by default/.test(t.description) && /"auto" \(sent by default/.test(p.description) && !/"low" content filtering level is sent by default|"low" \(sent by default/.test(t.description + p.description) && /does not take the setting, the call runs at the provider's standard level/.test(t.description) && /does not take the setting, the call runs at the provider's standard level/.test(p.description), `${t.slug}: description and schema say auto is sent by default and a model without the setting runs at the provider's standard level`);
  }
  const pd = bySlug("image-gen-premium");
  ok(pd.discovery.output.example.size === "1536x1024" && pd.discovery.inputSchema.properties.orientation?.enum?.join() === "landscape,portrait,square", "premium example + schema match the handler (landscape default, three orientations)");
  ok(/1536x1024/.test(pd.description) && /1024x1536/.test(pd.description) && !/best detail|flagship/i.test(pd.description), "premium description names its sizes and makes no unscoped superlative");
  ok(priceOf("image-gen") < priceOf("image-gen-hd") && priceOf("image-gen-hd") < priceOf("image-gen-premium"), "the ladder rises with what each tier delivers");
  ok(IMAGE_GEN_TOOLS.every((t) => !/—/.test(t.description + t.name)), "no em dashes in tool copy");
  for (const t of IMAGE_GEN_TOOLS) {
    const ex = t.discovery.output.example;
    const { out } = await call(t.slug, t.discovery.input);
    ok(Object.keys(ex).every((k) => k in out) && out.size === ex.size && out.quality === ex.quality, `${t.slug}: its own example input returns the documented keys, size and quality`);
  }
} finally {
  globalThis.fetch = realFetch;
}

// ---- the shared reader (src/tools/content-filter.js): a moderation signal beside
// words a filter's own message or a quoted prompt holds is still a verdict; text
// that says the service is in trouble never is ----
{
  const { providerContentFiltered: filtered, providerBodyContentFiltered: bodyFiltered } = await import("../src/tools/content-filter.js");
  for (const [error, want] of [
    [{ code: "content_filter", message: "The response was filtered due to the prompt triggering the provider's content management policy. Please modify your prompt and retry." }, true],
    ["Content was filtered. Rephrase the prompt and retry.", true],
    [{ code: "moderation_blocked", message: "Prompt \"a busy street at rush hour\" was blocked by our content policy" }, true],
    [{ code: "content_policy_violation", message: "Your request was rejected as a result of our safety system. Request ID 7f3a-512-9b2c." }, true],
    ["Content was filtered. Rephrase the prompt and try again.", true],
    ["Your request was rejected as a result of our safety system.", true],
    ["content filtered", true],
    // The service's own trouble, with or without a moderation code.
    [{ message: "Request rejected by the moderation system: service overloaded", code: "moderation_blocked" }, false],
    [{ code: "content_policy_violation", message: "Image generation capacity exceeded" }, false],
    [{ message: "upstream content-filter returned 500", code: "content_filter" }, false],
    [{ message: "Moderation check failed with status 503", code: "moderation_blocked" }, false],
    ["Rejected by our safety system: at capacity, try again later", false],
    ["Safety system timed out, please retry", false], ["Safety system overloaded", false], ["Content moderation service is temporarily unavailable", false],
    ["Blocked by the moderation system: rate limit exceeded", false], ["Rejected by our content filter. Please try again in a few minutes", false],
    [{ message: "Internal error in content filter" }, false], ["prompt rejected by safety", false], ["", false], [null, false], [{ message: 5, code: 7 }, false],
  ]) ok(filtered(error) === want, `content filter reader: ${want ? "a verdict" : "not a verdict"} (${JSON.stringify(error).slice(0, 90)})`);
  ok(bodyFiltered(JSON.stringify({ error: { code: "content_filter", message: "Please modify your prompt and retry." } })) === true && bodyFiltered("{bad json content was filtered") === true && bodyFiltered(JSON.stringify({ error: { code: "content_filter", message: "service overloaded" } })) === false, "the body reader holds the same rule");
}

console.log(`\ntest-image-gen-kit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
