// The lower-priced text-to-video clip (`v1-videos-clip-lite`,
// src/tools/llm-images-fast-kit.js): offline, stub fetch. Pins:
//   - one model at 480p, 4 silent seconds, and no other model ever tried: a
//     refused submit, a failed job and a missing cost row each end the call;
//   - a named model, another length, sound, resolution or size is a 400
//     before any upstream call;
//   - a job that timed out is collected by the same request again;
//   - every per-slug table in src/ that holds its sibling holds it too, read
//     from the source, so a table added later is covered without an edit here.
// The margin check reads the real table; without it, it is counted, not run.
//
//   node scripts/test-clip-lite.js
import "./lib/offline-stores.js";
import { readdirSync, readFileSync } from "node:fs";
process.env.VIDEOS_POLL_MS = "5";
process.env.VIDEOS_MAX_WAIT_MS = "1000";
process.env.OPENROUTER_API_KEY = "test-key";
const K = await import("../src/tools/llm-images-fast-kit.js");
const { setUpstreamCostsForTest } = await import("../src/upstream-costs.js");
const { costsOrStandIn, standInCosts } = await import("./lib/stand-in-costs.js");
const { runAsRouteCall } = await import("../src/not-charged.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const SLUG = "v1-videos-clip-lite", SIBLING = "v1-videos-clip";
const def = K.IMAGES_FAST_TOOLS.find((t) => t.slug === SLUG), sibling = K.IMAGES_FAST_TOOLS.find((t) => t.slug === SIBLING);
const LINK = K.VIDEOS_CLIP_LITE_LINK, KEY = K.VIDEOS_CLIP_LITE_COST_KEY, PRICE = K.VIDEOS_CLIP_LITE_PRICE;

// ---- price ----
const COSTS = costsOrStandIn("test-clip-lite");
COSTS.rate("the clip's worst case within the margin share of its price", () => {
  const worst = K.videoLinkWorstUsd(LINK);
  ok(worst != null && K.withinMargin(PRICE, worst), "the clip's worst case is inside the margin share of its price");
  ok(K.VIDEO_LINKS.every((l) => !K.withinMargin(PRICE, K.videoLinkWorstUsd(l))), "no link of the 720p routes fits this price, so none may stand behind it");
});
ok(def?.price === `$${PRICE.toFixed(3)}` && PRICE <= 0.15 && typeof def.quote !== "function", "a fixed price with no quote, at or under $0.15");
ok(K.IMAGES_FAST_TOOLS.filter((t) => /video/.test(t.slug)).every((t) => t === def || Number(t.price.slice(1)) > PRICE), "the copy's lowest text-to-video price holds");
ok(sibling.price === "$0.250" && K.VIDEO_LINKS.every((l) => l !== LINK && !l.resolution) && KEY !== K.videoRateKey(LINK.model, false), "the 720p routes keep their price, links and rows");

// ---- upstream stub ----
const rows = (drop) => { const t = standInCosts({ media: [[K.VIDEOS_MODEL, K.VIDEOS_PRICE]] }); t.media[KEY] = { perSecondUsd: PRICE / 10 }; if (drop) delete t.media[KEY]; setUpstreamCostsForTest(t); };
rows();
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
let seen;
function upstream({ submit = () => json({ id: "job1", status: "pending" }, 202), poll = () => json({ id: "job1", status: "completed" }) } = {}) {
  seen = { submits: [], polls: 0 };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === K.OPENROUTER_VIDEOS_URL && init.method === "POST") { seen.submits.push(JSON.parse(init.body)); return submit(); }
    if (String(url).includes("/content")) return new Response(Buffer.from("clip"), { status: 200, headers: { "content-type": "video/mp4" } });
    if (String(url).startsWith(`${K.OPENROUTER_VIDEOS_URL}/`)) { seen.polls++; return poll(); }
    throw new Error(`unexpected fetch ${url}`);
  };
}
const call = (input, req) => runAsRouteCall(() => def.handler(input, req));
const err = async (input, req) => { try { await call(input, req); return null; } catch (e) { return e; } };

// ---- served ----
upstream();
const out = await call({ prompt: "a boat", seconds: 4, audio: false, resolution: "480p" });
const sent = seen.submits[0];
ok(seen.submits.length === 1 && sent.model === LINK.model && sent.resolution === "480p" && sent.duration === 4 && sent.generate_audio === false && sent.aspect_ratio === "16:9", "one submit: 480p, 4 seconds, silent, 16:9 by default");
ok(out.model === LINK.model && out.data[0].resolution === "480p" && out.data[0].duration_seconds === 4 && out.data[0].audio === false && out.data[0].b64_json, "the answer names the model that made it and 480p");
ok(JSON.stringify(Object.keys(out).sort()) === JSON.stringify(Object.keys(def.discovery.output.example).sort()) && JSON.stringify(Object.keys(out.data[0]).sort()) === JSON.stringify(Object.keys(sibling.discovery.output.example.data[0]).sort()), "the answer has the published example's fields, the sibling's wire");
for (const [input, aspect] of [...K.VIDEOS_ASPECT_RATIOS.map((a) => [{ aspect_ratio: a }, a]), [{ size: "480x848" }, "9:16"], [{ size: "480x480" }, "1:1"]]) {
  upstream(); await call({ prompt: "a boat", ...input });
  ok(seen.submits[0]?.aspect_ratio === aspect, `${JSON.stringify(input)} is made as ${aspect}`);
}
upstream(); await call({ prompt: "a shop front", noText: true });
ok(seen.submits[0].prompt.startsWith("a shop front") && seen.submits[0].prompt.length > 20, "noText adds its instruction to the prompt");

// ---- refused before any upstream call ----
for (const [label, input, frag] of [
  ["no prompt", {}, "prompt"], ["another length", { prompt: "x", seconds: 8 }, K.VIDEOS_PATH], ["sound", { prompt: "x", audio: true }, K.VIDEOS_PATH],
  ["720p", { prompt: "x", resolution: "720p" }, K.VIDEOS_CLIP_PATH], ["a 720p size", { prompt: "x", size: "1280x720" }, K.VIDEOS_CLIP_PATH],
  ["its own model named", { prompt: "x", model: LINK.model }, "not accepted"], ["the 720p model named", { prompt: "x", model: K.VIDEOS_MODEL }, "not accepted"],
  ["a reference picture", { prompt: "x", frame_images: [] }, "not accepted"], ["an unknown shape", { prompt: "x", aspect_ratio: "5:2" }, "aspect_ratio"], ["two clips", { prompt: "x", n: 2 }, "locked to 1"],
]) {
  upstream(); const e = await err(input);
  ok(e?.statusCode === 400 && e.message.includes(frag) && !seen.submits.length, `${label}: 400 before any upstream call`);
}
rows(true); upstream();
let e = await err({ prompt: "x" });
ok(e?.statusCode === 503 && !seen.submits.length, "no 480p row in the private table: 503 before any upstream call");
rows();

// ---- a failure never reaches another model ----
for (const [label, opts, status] of [
  ["a refused submit", { submit: () => json({ error: { message: "no" } }, 400) }, null],
  ["an overloaded submit", { submit: () => json({ error: { message: "busy" } }, 429) }, null],
  ["a submit 5xx", { submit: () => json({ error: { message: "down" } }, 500) }, null],
  ["a failed job", { poll: () => json({ id: "job1", status: "failed", error: "broke" }) }, 502],
  ["a filtered job", { poll: () => json({ id: "job1", status: "failed", error: "Video generation completed with no output (content may have been filtered)" }) }, 422],
]) {
  upstream(opts); e = await err({ prompt: "x" });
  ok(e && e.statusCode >= 400 && (status === null || e.statusCode === status) && seen.submits.length === 1 && seen.submits[0].model === LINK.model, `${label}: an error (${e?.statusCode}), one submit, no other model`);
}
ok(/no failover/.test(def.description) && /not charged on x402/.test(def.description) && /model-backed/.test(def.description) && /silent/.test(def.description) && /480p/.test(def.description), "the description says silent, 480p, model-backed, no failover and that a failure is not charged on x402");

// ---- a timed-out job is collected by the same request ----
{
  const h = Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x00", authorization: { from: `0x${"b".repeat(40)}` } } })).toString("base64");
  const req = { header: (n) => (String(n).toLowerCase() === "payment-signature" ? h : undefined), ip: "203.0.113.9" };
  upstream({ poll: () => json({ id: "job1", status: "pending" }) });
  e = await err({ prompt: "slow boat" }, req);
  ok(e?.statusCode === 504 && e.videoParked === true, `a job past the wait is a 504 that keeps the clip (${e?.statusCode})`);
  // Its cost is judged against the 480p bound, not the 720p link's.
  const t = standInCosts({ media: [[K.VIDEOS_MODEL, K.VIDEOS_PRICE]] });
  t.media[KEY] = { perSecondUsd: PRICE / 10 }; t.media[K.videoRateKey(LINK.model, false)] = { perSecondUsd: PRICE };
  setUpstreamCostsForTest(t);
  const warned = [], realWarn = console.warn;
  console.warn = (...a) => warned.push(a.join(" "));
  upstream({ poll: () => json({ id: "job1", status: "completed", usage: { cost: PRICE } }) });
  const again = await call({ prompt: "slow boat" }, req);
  console.warn = realWarn;
  ok(warned.some((w) => /billed above its bound on v1-videos-clip-lite/.test(w)), "…and a cost over the 480p bound is reported");
  ok(!seen.submits.length && again.model === LINK.model && again.data[0].resolution === "480p", "the same request again collects it with no second submit");
}

// ---- every per-slug table that holds the sibling ----
{
  /** The innermost {...} or [...] around `at`. */
  const enclosing = (s, at) => {
    let depth = 0, from = at;
    while (from >= 0) { const c = s[from]; if (c === "]" || c === "}") depth++; else if (c === "[" || c === "{") { if (!depth) break; depth--; } from--; }
    let to = at; depth = 0;
    while (to < s.length) { const c = s[to]; if (c === "[" || c === "{") depth++; else if (c === "]" || c === "}") { if (!depth) break; depth--; } to++; }
    return s.slice(Math.max(0, from), to + 1);
  };
  const tablesIn = (text) => [...text.matchAll(new RegExp(`"${SIBLING}"`, "g"))]
    // The sibling's own definition and handler call name one route, not a table.
    .filter((m) => !/(?:slug|tier): $/.test(text.slice(Math.max(0, m.index - 6), m.index)))
    .map((m) => ({ line: text.slice(0, m.index).split("\n").length, has: enclosing(text, m.index).includes(`"${SLUG}"`) }));
  const files = readdirSync(new URL("../src/", import.meta.url), { recursive: true }).map(String).filter((f) => f.endsWith(".js") && !f.startsWith("generated"));
  const found = files.flatMap((f) => tablesIn(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")).map((t) => ({ ...t, at: `${f}:${t.line}` })));
  for (const t of found) ok(t.has, `${t.at}: the table that holds ${SIBLING} holds ${SLUG}`);
  const want = ["avm-validity.js", "cheaper-retry.js", "composite-spend-guard.js", "evm-validity.js", "focus-products.js", "job-result-ceiling.js", "metered-slugs.js", "nc-sales-tax.js", "payments.js", "pow.js", "slow-routes.js", "tool-lines.js", "tools/llm-images-fast-kit.js"];
  const missed = want.filter((f) => !found.some((t) => t.at.startsWith(`${f}:`)));
  ok(found.length >= 18 && !missed.length, `control: the scan reads the known tables (${found.length}; unread: ${missed.join(", ") || "none"})`);
  const probe = tablesIn(`const A = new Set(["x", "${SIBLING}"]); const B = { "${SIBLING}": 1, "${SLUG}": 1 }; ({ slug: "${SIBLING}" })`);
  ok(probe.length === 2 && !probe[0].has && probe[1].has, "control: a table without the new slug is caught, one with it passes");
  const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
  const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");
  const { asyncProfileOf } = await import("../src/slow-routes.js");
  const a = asyncProfileOf(def), b = asyncProfileOf(sibling);
  ok(!settleFirstSlugs([]).has(SLUG) && !FREE_TIER_SLUGS.has(SLUG) && a.slow === b.slow && a.maxSeconds === b.maxSeconds, "never settled first, not on the free tier, and slow with a job link like its sibling");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
