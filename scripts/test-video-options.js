// Video length, sound and the second model (src/tools/llm-images-fast-kit.js):
// offline, stub fetch. Pins each rule of the options change:
//   - the default request (no seconds, no audio) is the clip it was: the
//     first model, 4 s, silent, quoted at the list price;
//   - `seconds` and `audio` are read and refused as documented, and the quote
//     is per second at the silent or the sound rate, read from the body;
//   - a model serves only the lengths and shapes it makes and only with its
//     rows in the private table; no model left is a 503 before any upstream
//     call;
//   - the second model is tried only when the first billed nothing (a submit
//     4xx other than key, balance or limit), never after a 5xx, a network
//     error or a failed job;
//   - a job parked on the second model is resumed on it;
//   - the private table keeps a per-second row.
// The rate checks (every option row present, each within the margin share of
// its clip's price) read the real table; without it they are counted, not run.
//
//   node scripts/test-video-options.js
import "./lib/offline-stores.js";
process.env.VIDEOS_POLL_MS = "5";
process.env.VIDEOS_MAX_WAIT_MS = "1000";
process.env.OPENROUTER_API_KEY = "test-key";
const K = await import("../src/tools/llm-images-fast-kit.js");
const {
  IMAGES_FAST_TOOLS, OPENROUTER_VIDEOS_URL, VIDEOS_MODEL, VIDEOS_FAILOVER_MODEL, VIDEOS_PRICE, VIDEO_LINKS,
  VIDEOS_MIN_SECONDS, VIDEOS_MAX_SECONDS, VIDEOS_SILENT_PER_SECOND_USD, VIDEOS_AUDIO_PER_SECOND_USD,
  videoPriceUsd, videoQuoteUsd, validateVideoOptions, videoLinksFor, videoLinkWorstUsd, videoRateKey, videoImageKey,
  videoOptionMarginTable, videoOptionCostKeys, withinMargin, ANIMATE_COST_KEY,
} = K;
const { MARGIN } = await import("../src/tools/llm-gateway-kit.js");
const { setUpstreamCostsForTest, upstreamCosts } = await import("../src/upstream-costs.js");
const { costsOrStandIn, standInCosts, standInUsd } = await import("./lib/stand-in-costs.js");
const { runAsRouteCall } = await import("../src/not-charged.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const throws = async (fn, frag, m) => { let e = null; try { await runAsRouteCall(fn); } catch (x) { e = x; } ok(e && String(e.message).includes(frag), `${m} (${e ? e.statusCode + " " + String(e.message).slice(0, 90) : "no throw"})`); return e; };
const bySlug = (slug) => IMAGES_FAST_TOOLS.find((t) => t.slug === slug);
const GROK = VIDEOS_FAILOVER_MODEL;

// ---- rate checks: the real table (counted, not run, without it) ----
const COSTS = costsOrStandIn("test-video-options");
COSTS.rate("every video option row is in the private table", () => {
  const missing = videoOptionCostKeys().filter((k) => !upstreamCosts().media?.[k]);
  ok(missing.length === 0, `every video option row is in the private table (${missing.length} missing)`);
});
COSTS.rate("every video option within the margin share of its price", () => {
  const over = videoOptionMarginTable().filter((r) => r.worst == null || !withinMargin(r.price, r.worst));
  ok(over.length === 0, `every route, length, sound and model a clip can be asked for is inside the margin share of its price (${over.length} outside or unpriced)`);
});

// ---- the table: the stand-in placeholder plus derived video rows ----
// No real rate is typed: each figure is a share of a public price
// (scripts/lib/stand-in-costs.js), so every link sits inside its bound.
const VEO = VIDEOS_MODEL;
function videoTable({ drop = [], over = {} } = {}) {
  const t = standInCosts({ media: [[VEO, VIDEOS_PRICE], [ANIMATE_COST_KEY, VIDEOS_PRICE]] });
  let i = 2;
  for (const link of VIDEO_LINKS) {
    t.media[videoRateKey(link.model, false)] = { perSecondUsd: standInUsd(VIDEOS_SILENT_PER_SECOND_USD, i++) * 0.8 };
    t.media[videoRateKey(link.model, true)] = { perSecondUsd: standInUsd(VIDEOS_AUDIO_PER_SECOND_USD, i++) * 0.8 };
    if (link.imageInputBilled) t.media[videoImageKey(link.model)] = { perImageUsd: standInUsd(0.01, i++) };
  }
  for (const k of drop) delete t.media[k];
  Object.assign(t.media, over);
  setUpstreamCostsForTest(t);
  return t;
}
videoTable();

// ---- the cost table keeps per-second and per-picture rows ----
ok(upstreamCosts().media[videoRateKey(GROK, true)]?.perSecondUsd > 0 && upstreamCosts().media[videoImageKey(GROK)]?.perImageUsd > 0, "the private table keeps a video model's per-second row and its per-picture row");
ok(upstreamCosts().media[VEO]?.worstCaseUsd > 0, "…and the default clip's own row as before");

// ---- prices and quotes ----
ok(videoPriceUsd() === VIDEOS_PRICE && videoPriceUsd(4, false) === VIDEOS_PRICE, "the default clip (4 s, silent) is the list price");
ok(Math.abs(videoPriceUsd(10, true) - 10 * VIDEOS_AUDIO_PER_SECOND_USD) < 1e-9 && Math.abs(videoPriceUsd(6, false) - 6 * VIDEOS_SILENT_PER_SECOND_USD) < 1e-9, "a clip is priced per second at the silent or the sound rate");
ok(VIDEOS_AUDIO_PER_SECOND_USD > VIDEOS_SILENT_PER_SECOND_USD, "sound costs more per second than silence");
for (const slug of ["v1-videos", "image-animate"]) {
  const d = bySlug(slug);
  ok(d.price === "$0.250" && typeof d.quote === "function", `${slug}: list price unchanged, quoted per request`);
  ok(d.quote({ prompt: "x" }) === VIDEOS_PRICE, `${slug}: a body naming no length or sound quotes the list price`);
  ok(d.quote({ prompt: "x", seconds: 8, audio: true }) === videoPriceUsd(8, true) && d.quote({ prompt: "x", duration: "6", generate_audio: false }) === videoPriceUsd(6, false), `${slug}: the quote reads seconds (or duration) and audio (or generate_audio)`);
  ok(d.quote({ prompt: "x", seconds: 99 }) === VIDEOS_PRICE, `${slug}: a body the handler refuses quotes the list price (the 400 is not charged)`);
  ok(d.quoteMaxUsd === videoPriceUsd(VIDEOS_MAX_SECONDS, true), `${slug}: the quote's ceiling is the longest clip with sound`);
  ok(JSON.stringify(d.quoteBasis({ seconds: 7, audio: "true" })) === JSON.stringify({ seconds: 7, audio: true }), `${slug}: the quote basis names the length and the sound only`);
  ok(d.discovery.inputSchema.properties.seconds?.minimum === VIDEOS_MIN_SECONDS && d.discovery.inputSchema.properties.seconds?.maximum === VIDEOS_MAX_SECONDS && d.discovery.inputSchema.properties.audio?.type === "boolean", `${slug}: the schema lists seconds and audio`);
  ok(d.discovery.input.seconds === undefined && d.discovery.input.audio === undefined && d.quote(d.discovery.input) === VIDEOS_PRICE, `${slug}: the published example is the default clip at the list price`);
}
ok(videoQuoteUsd(null) === VIDEOS_PRICE, "a missing body quotes the list price");

// ---- validation ----
ok(JSON.stringify(validateVideoOptions({})) === JSON.stringify({ seconds: 4, audio: false }), "unset: 4 seconds, silent");
ok(validateVideoOptions({ seconds: "10" }).seconds === 10 && validateVideoOptions({ duration: 5 }).seconds === 5 && validateVideoOptions({ seconds: "6s" }).seconds === 6, "seconds as a number, a numeric string or with an s");
ok(validateVideoOptions({ audio: true }).audio === true && validateVideoOptions({ generate_audio: "true" }).audio === true && validateVideoOptions({ audio: "false" }).audio === false, "audio as a boolean or its string");
for (const [input, frag, m] of [
  [{ seconds: 3 }, "from 4 to 10", "under the shortest"], [{ seconds: 11 }, "from 4 to 10", "over the longest"],
  [{ seconds: 6.5 }, "whole number", "a fraction"], [{ seconds: "six" }, "whole number", "a word"],
  [{ seconds: 6, duration: 8 }, "different lengths", "seconds and duration that disagree"],
  [{ audio: "loud" }, '"audio" must be', "an audio value that is not true or false"],
  [{ audio: true, generate_audio: false }, "disagree", "audio and generate_audio that disagree"],
]) await throws(() => validateVideoOptions(input), frag, `refused: ${m}`);

// ---- which models may make a clip ----
const models = (o) => videoLinksFor(o).map((l) => l.model);
ok(JSON.stringify(models({})) === JSON.stringify([VEO, GROK]), "the default clip: the first model, then the second");
ok(JSON.stringify(models({ seconds: 5 })) === JSON.stringify([GROK]) && JSON.stringify(models({ seconds: 10, audio: true })) === JSON.stringify([GROK]), "a length the first model does not make: the second alone");
ok(JSON.stringify(models({ seconds: 8, audio: true })) === JSON.stringify([VEO, GROK]), "a length both make: both, in order");
ok(JSON.stringify(models({ model: VEO })) === JSON.stringify([VEO, GROK]), "naming the first model keeps the order");
// The second model is a backup only: a request naming it is the caller's 400 (never charged), on every video route.
for (const slug of ["v1-videos", "image-animate"]) {
  const input = { ...bySlug(slug).discovery.input, model: GROK };
  const e = await throws(() => bySlug(slug).handler(input), "cannot be named", `${slug}: a request naming the backup model is refused`);
  ok(e?.statusCode === 400, `${slug}: the refusal is the caller's 400 (${e?.statusCode})`);
}
videoTable({ drop: [videoRateKey(GROK, false), videoRateKey(GROK, true), videoImageKey(GROK), videoRateKey(VEO, false), videoRateKey(VEO, true)] });
ok(JSON.stringify(models({})) === JSON.stringify([VEO]) && models({ seconds: 6 }).length === 0 && models({ audio: true }).length === 0, "without the option rows: the default clip on the first model as before, and no other option");
videoTable({ drop: [videoImageKey(GROK)] });
ok(JSON.stringify(models({ firstFrame: true })) === JSON.stringify([VEO]) && JSON.stringify(models({})) === JSON.stringify([VEO, GROK]), "without its picture row the second model makes no clip from a picture");
ok(videoLinkWorstUsd(VIDEO_LINKS[0], { seconds: 5 }) === null, "a length the model does not make has no bound");
videoTable();

// ---- the handler, stubbed fetch ----
const MP4 = Buffer.from("\0\0\0 ftypisom-fake-mp4-bytes");
const realFetch = globalThis.fetch;
/** `by[model]`: { submit: status | "throw", statuses, id }. */
function videoApi(by = {}) {
  const seen = { submits: [], polls: [] };
  const jobs = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      seen.submits.push(body);
      const cfg = by[body.model] || {};
      if (cfg.submit === "throw") throw new TypeError("fetch failed");
      const status = cfg.submit ?? 202;
      const id = cfg.id ?? `job-${body.model.split("/")[0]}`;
      jobs.set(id, { cfg, n: 0, model: body.model });
      return { ok: status < 400, status, text: async () => JSON.stringify(status < 400 ? { id, polling_url: `${OPENROUTER_VIDEOS_URL}/${id}`, status: "pending" } : { error: cfg.error ?? { message: "Unsupported parameter for this model" } }) };
    }
    const id = decodeURIComponent(u.slice(OPENROUTER_VIDEOS_URL.length + 1).split(/[/?]/)[0]);
    if (u.includes("/content")) return { ok: true, status: 200, headers: { get: (h) => (h === "content-type" ? "video/mp4" : null) }, arrayBuffer: async () => MP4.buffer.slice(MP4.byteOffset, MP4.byteOffset + MP4.byteLength), text: async () => "" };
    seen.polls.push(id);
    const j = jobs.get(id) || { cfg: by[seen.resumeModel] || {}, n: 0 };
    jobs.set(id, j);
    const statuses = j.cfg.statuses || ["pending", "completed"];
    const s = statuses[Math.min(j.n++, statuses.length - 1)];
    return { ok: true, status: 200, text: async () => JSON.stringify({ id, status: s, ...(s === "failed" ? { error: "generation failed" } : {}), ...(s === "completed" ? { usage: { cost: 0.0001 } } : {}) }) };
  };
  return seen;
}
const video = (input, req) => runAsRouteCall(() => bySlug("v1-videos").handler(input, req));

{
  const seen = videoApi();
  const out = await video({ prompt: "a boat" });
  const b = seen.submits[0];
  ok(seen.submits.length === 1 && b.model === VEO && b.duration === 4 && b.generate_audio === false && b.resolution === "720p", "default request: one submit to the first model, 4 s, silent, 720p, as before");
  ok(out.model === VEO && out.data[0].duration_seconds === 4 && out.data[0].audio === false, "…and the answer names that model and that clip");
}
{
  const seen = videoApi();
  const out = await video({ prompt: "a boat", seconds: 8, audio: true });
  ok(seen.submits[0].model === VEO && seen.submits[0].duration === 8 && seen.submits[0].generate_audio === true && out.data[0].duration_seconds === 8 && out.data[0].audio === true, "8 s with sound: sent to the first model with duration and generate_audio");
}
{
  const seen = videoApi();
  const out = await video({ prompt: "a boat", seconds: 5 });
  ok(seen.submits.length === 1 && seen.submits[0].model === GROK && seen.submits[0].duration === 5 && out.model === GROK, "5 s: made by the second model (the first does not make it)");
}
// Failover only where the first billed nothing.
for (const status of [400, 404, 422, 429]) {
  const seen = videoApi({ [VEO]: { submit: status } });
  const out = await video({ prompt: "a boat" });
  ok(seen.submits.map((s) => s.model).join() === `${VEO},${GROK}` && out.model === GROK && out.data[0].duration_seconds === 4, `a submit the first model refuses with ${status} (never billed): the second model makes the clip`);
}
for (const [cfg, frag, m] of [
  [{ submit: 500 }, "Upstream error", "a 5xx from submit (a job may exist and bill)"],
  [{ submit: "throw" }, "Upstream request failed", "a network error on submit (a job may exist and bill)"],
  [{ submit: 401 }, "", "our key refused"],
  [{ submit: 402 }, "balance", "our balance exhausted"],
  [{ submit: 403 }, "", "a spend limit"],
  [{ statuses: ["pending", "failed"] }, "failed upstream", "a job that failed (it may have been billed)"],
]) {
  const seen = videoApi({ [VEO]: cfg });
  await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), frag, `${m}: the call ends`);
  ok(seen.submits.length === 1 && seen.submits[0].model === VEO, `…and the second model is never tried after ${m}`);
}
{
  const filtered = { message: "Your prompt violates our safety policy", code: "content_policy_violation" };
  let seen = videoApi({ [VEO]: { submit: 400, error: filtered }, [GROK]: { submit: 400, error: filtered } });
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat" }), "content filter stopped this request", "every model's filter refused the submit: 422");
  ok(e?.statusCode === 422 && e?.contentFiltered === true && seen.submits.length === 2, "…reason content_filtered, after both were asked (neither billed)");
  seen = videoApi({ [VEO]: { submit: 400, error: filtered } });
  const out = await video({ prompt: "a boat" });
  ok(out.model === GROK && seen.submits.length === 2, "the first model's filter refused and the second drew it: served");
}
{
  videoTable({ drop: [videoRateKey(GROK, false), videoRateKey(GROK, true), videoRateKey(VEO, false), videoRateKey(VEO, true)] });
  const seen = videoApi();
  const e = await throws(() => bySlug("v1-videos").handler({ prompt: "a boat", seconds: 6 }), "temporarily unavailable for a 6-second clip", "no model can make the clip: 503");
  ok(e?.statusCode === 503 && seen.submits.length === 0 && /Nothing was charged/.test(e.message), "…before any upstream call, and not charged");
  const out = await video({ prompt: "a boat" });
  ok(out.model === VEO && seen.submits.length === 1, "…while the default clip is served as before");
  videoTable();
}
// A job parked on the second model is resumed on it.
{
  const h = Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x00", authorization: { from: `0x${"b".repeat(40)}` } } })).toString("base64");
  const req = { header: (n) => (String(n).toLowerCase() === "payment-signature" ? h : undefined), ip: "203.0.113.9" };
  let seen = videoApi({ [GROK]: { statuses: ["pending"], id: "grokjob" } });
  await throws(() => bySlug("v1-videos").handler({ prompt: "a parked boat", seconds: 7 }, req), "did not finish", "a 7 s clip that times out on the second model: 504");
  seen = videoApi({ [GROK]: { statuses: ["completed"] } });
  seen.resumeModel = GROK;
  const out = await video({ prompt: "a parked boat", seconds: 7 }, req);
  ok(seen.submits.length === 0 && seen.polls[0] === "grokjob" && out.model === GROK && out.data[0].duration_seconds === 7, "the same request again resumes the parked job and names the second model");
}
// Image to video: the picture rides to whichever model makes the clip.
{
  const { examplePngBase64 } = await import("../src/tools/image-size.js");
  const seen = videoApi({ [VEO]: { submit: 404 } });
  const out = await runAsRouteCall(() => bySlug("image-animate").handler({ prompt: "it spins", image: examplePngBase64(), seconds: 6, audio: true, aspect_ratio: "16:9" }));
  const g = seen.submits[1];
  ok(seen.submits.length === 2 && g?.model === GROK && g.frame_images?.[0]?.frame_type === "first_frame" && String(g.frame_images[0].image_url.url).startsWith("data:image/png;base64,") && g.duration === 6 && g.generate_audio === true, "image to video: the first model refused, the second gets the picture as its first frame");
  ok(out.model === GROK && out.data[0].audio === true, "…and serves the clip");
}

// The clip's shape follows the picture: kept where a model makes it, else the nearest, said in aspect_note.
{
  const { animateAspectFor } = K;
  const shape = (w, h) => { const f = animateAspectFor(w, h, { firstFrame: true }); return `${f.aspect_ratio} ${f.links.map((l) => l.model).join("+")}${f.note ? " noted" : ""}`; };
  ok(shape(1920, 1080) === `16:9 ${VEO}+${GROK}` && shape(1080, 1920) === `9:16 ${VEO}+${GROK}`, "a 16:9 or 9:16 picture keeps its shape on both models, the first first");
  ok(shape(1024, 1024) === `1:1 ${GROK}` && shape(3024, 4032) === `3:4 ${GROK}` && shape(4032, 3024) === `4:3 ${GROK}` && shape(1500, 1000) === `3:2 ${GROK}`, "a square or photo-shaped picture keeps its shape on the model that makes it");
  ok(shape(2000, 1000) === `16:9 ${VEO}+${GROK} noted` && shape(1000, 1250).endsWith(`${GROK} noted`), "a shape no model makes takes the nearest, and the answer says so");
  videoTable({ drop: [videoImageKey(GROK)] });
  const sq = animateAspectFor(1024, 1024, { firstFrame: true });
  ok(sq.aspect_ratio === "16:9" && sq.links.every((l) => l.model === VEO) && /nearest/.test(sq.note || "") && /cannot be made/.test(sq.note || ""), "with the square model unavailable, a square picture gets the nearest shape that can be made, and the note says why");
  videoTable();
  let seen = videoApi();
  const { examplePngBase64 } = await import("../src/tools/image-size.js");
  let out = await runAsRouteCall(() => bySlug("image-animate").handler({ prompt: "it spins", image: examplePngBase64() }));
  ok(seen.submits.length === 1 && seen.submits[0].model === GROK && seen.submits[0].aspect_ratio === "1:1" && out.data[0].aspect_ratio === "1:1" && out.aspect_note === undefined, "a square picture is animated as a square clip, with no note");
  seen = videoApi();
  out = await video({ prompt: "x", aspect_ratio: "1:1", model: VEO });
  ok(seen.submits.length === 1 && seen.submits[0].model === GROK && out.data[0].aspect_ratio === "1:1", "a square text clip is sent only to the model that makes squares, even when the other is named");
}

// noText: the instruction reaches the submitted prompt only when set, on every
// video route; the price and the quote never read it.
{
  const { NO_TEXT_INSTRUCTION } = await import("../src/tools/no-text-option.js");
  const { examplePngBase64 } = await import("../src/tools/image-size.js");
  for (const slug of ["v1-videos", "image-animate", "v1-videos-clip", "image-animate-clip"]) {
    const base = slug.startsWith("image-animate") ? { prompt: "a shop front", image: examplePngBase64(), aspect_ratio: "16:9" } : { prompt: "a shop front" };
    const run = async (extra) => { const seen = videoApi(); await runAsRouteCall(() => bySlug(slug).handler({ ...base, ...extra })); return seen.submits[0]?.prompt; };
    const on = await run({ noText: true });
    ok(typeof on === "string" && on.startsWith("a shop front") && on.endsWith(NO_TEXT_INSTRUCTION), `${slug}: noText true appends the no-text instruction to the submitted prompt`);
    ok((await run({})) === "a shop front" && (await run({ noText: false })) === "a shop front", `${slug}: control: unset or false submits the prompt unchanged`);
    const d = bySlug(slug);
    ok(d.discovery.inputSchema.properties.noText?.type === "boolean" && d.discovery.listingOmitsInputs?.includes("noText"), `${slug}: noText is in the schema, left out of the 402 listing only`);
    if (typeof d.quote === "function") ok(d.quote({ ...base, noText: true }) === d.quote(base), `${slug}: noText never changes the quote`);
  }
  const seen = videoApi();
  await throws(() => bySlug("v1-videos").handler({ prompt: "a", noText: "maybe" }), '"noText"', "a noText that is not a boolean is refused");
  ok(seen.submits.length === 0, "…before any submit");
}

// The fixed-price routes: the default clip at one list price, sold on every rail.
{
  const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
  const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
  const { isLongRunningSlug, EXPENSIVE_COMPOSITE_SLUGS } = await import("../src/composite-spend-guard.js");
  const { METERED_SLUGS } = await import("../src/metered-slugs.js");
  const { EVM_RUN_SECONDS } = await import("../src/evm-validity.js");
  const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");
  for (const [slug, twin, path] of [["v1-videos-clip", "v1-videos", K.VIDEOS_CLIP_PATH], ["image-animate-clip", "image-animate", K.ANIMATE_CLIP_PATH]]) {
    const d = bySlug(slug), t = bySlug(twin);
    ok(d && d.route === `POST ${path}` && typeof d.quote !== "function" && typeof d.tierQuote !== "function" && !d.quoteRange, `${slug}: a fixed route with no quote, so every fixed-price rail sells it`);
    ok(d.price === t.price && Number(d.price.slice(1)) === videoPriceUsd(), `${slug}: the list price is the default clip's price on ${twin}, so the same margin rows bound it`);
    ok(!("seconds" in d.discovery.inputSchema.properties) && !("audio" in d.discovery.inputSchema.properties) && d.discovery.input.seconds === undefined, `${slug}: the schema and example offer no length or sound`);
    ok(t.description.includes(path), `${twin}: its description points at ${path}`);
    ok(WALLET_ONLY_SLUGS.has(slug) && !FREE_TIER_SLUGS.has(slug) && !settleFirstSlugs([]).has(slug) && K.PARKED_VIDEO_SLUGS.has(slug) && isLongRunningSlug(slug) && EXPENSIVE_COMPOSITE_SLUGS.has(slug) && EVM_RUN_SECONDS[slug] === EVM_RUN_SECONDS[twin] && METERED_SLUGS.has(slug), `${slug}: wallet-only, never settled first, parked, long-running, under the media guard, out of the CI sweeps, with ${twin}'s run time`);
  }
  let seen = videoApi();
  const e = await throws(() => bySlug("v1-videos-clip").handler({ prompt: "x", seconds: 8 }), "/v1/videos/generations", "the fixed route refuses another length and points at the per-second route");
  ok(e?.statusCode === 400 && seen.submits.length === 0, "…400 before any upstream call");
  await throws(() => bySlug("image-animate-clip").handler({ prompt: "x", image: "x", audio: true }), "/api/image-animate", "the fixed animate route refuses sound the same way");
  seen = videoApi();
  const out = await video({ prompt: "a boat", seconds: 4, audio: false }, undefined);
  ok(out.model === VEO, "control: the per-request route serves the same body");
  seen = videoApi();
  const fixed = await runAsRouteCall(() => bySlug("v1-videos-clip").handler({ prompt: "a boat", seconds: 4, audio: false }));
  ok(seen.submits.length === 1 && seen.submits[0].model === VEO && seen.submits[0].duration === 4 && seen.submits[0].generate_audio === false && fixed.data[0].duration_seconds === 4, "the fixed route serves the default clip (the default values sent explicitly are accepted)");
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
