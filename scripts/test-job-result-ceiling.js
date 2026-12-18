#!/usr/bin/env node
// A paid job's answer is never dropped for its size (src/job-result-ceiling.js).
//
// 2026-12-15: a v1-videos job settled a 200 whose answer was 9.87 MB (the clip
// in base64), and the job record, capped at 8 MiB, refused it: the buyer was
// charged and got nothing. Pinned here:
//  1. every route that runs as a job (the `async` block /api/pricing carries)
//     and answers media inline (bytes, or base64 in its JSON) has a worst-case
//     answer in JOB_ANSWER_MAX_BYTES, and the record the task store makes for
//     it holds that answer plus the record's envelope; every other job route's
//     published example sits far under the default record size;
//  2. the store keeps a 9.87 MB v1-videos result (the production case) and a
//     worst-case one, on both the record size it reads and its own default;
//  3. an answer over even its route's ceiling ends failed with what was made,
//     charged: true, refundOwed: true, the transaction and the refund lookup
//     (the settle-first failure body's fields), on the job's public view too,
//     and the debt is booked once; the lookup then shows our refund
//     transaction once it is paid;
//  4. the memory those answers take is reserved from one budget: a run that
//     finds it spent is refused before its job is made, and a release gives
//     the room back once;
//  5. every media job route at its DOCUMENTED maximum (its published input
//     schema: a clip's longest `seconds`, an image tier's largest `upscale`)
//     is kept: a 10 s clip with sound (about 25 MB measured) on each video
//     route, and a real png upscale at the largest factor of an
//     incompressible source (the worst case `upscale` can make) on each image
//     tier that takes it, each reserved by what its input asks for.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { maxOf } from "./lib/spread-safe.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";

const dir = mkdtempSync(join(tmpdir(), "job-ceiling-"));
process.env.REFUND_DB_DIR = dir;
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
process.env.JOB_LARGE_RESULT_BUDGET_MB = "1024";
const { createTaskStore, TASK_MAX_RESULT_DEFAULT_BYTES, taskRetentionPublic } = await import("../src/mcp-tasks.js");
const { publicJob } = await import("../src/async-jobs.js");
const C = await import("../src/job-result-ceiling.js");
const { recordRefundOwed, listRefunds, claimRefundForSend, markRefundPaid } = await import("../src/refund-ledger.js");
const { refundLookup } = await import("../src/refund-lookup.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL: ${m}`); } };

ok(C.JOB_RESULT_DEFAULT_BYTES === TASK_MAX_RESULT_DEFAULT_BYTES, "the ceiling module's default is the task store's own");

// ---- 1. every job route fits its largest answer -----------------------------------
const documented = [];
const MEDIA_IN_JSON = /b64_json|"b64":|"encoding":"base64"|data:(image|video|audio)\//;
let srv = null;
try {
  srv = await bootServer({ stores: "job-ceiling", env: { FREE_MODE: "true", OPENROUTER_API_KEY: "test-not-called", OPENROUTER_TTS_ENABLED: "true" } });
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const endpoints = Array.isArray(pricing.endpoints) ? pricing.endpoints : [];
  const jobRoutes = endpoints.filter((e) => e && e.async && typeof e.slug === "string");
  ok(jobRoutes.length >= 10, `the catalog lists its job routes (${jobRoutes.length})`);
  const media = [], plain = [];
  for (const e of jobRoutes) {
    const example = JSON.stringify(e.example ?? e.output?.example ?? e.discovery?.output?.example ?? null);
    const bytesAnswer = typeof e.mimeType === "string" && !/json/i.test(e.mimeType);
    (bytesAnswer || MEDIA_IN_JSON.test(example) || /\bbase64\b/i.test(String(e.description || "")) ? media : plain).push({ e, exampleBytes: Buffer.byteLength(example) });
  }
  // Control: the production case is among the media routes the guard reads.
  ok(media.some(({ e }) => e.slug === "v1-videos"), `v1-videos is read as a media job route (media: ${media.map(({ e }) => e.slug).join(", ")})`);
  for (const { e } of media) {
    const worst = C.JOB_ANSWER_MAX_BYTES[e.slug];
    ok(Number.isFinite(worst) && worst > 0, `${e.slug}: answers media as a job and states its worst-case answer`);
    if (Number.isFinite(worst)) ok(C.jobResultCeilingBytes(e.slug) >= worst + C.JOB_RECORD_ENVELOPE_BYTES, `${e.slug}: the record holds its worst-case answer (${worst} bytes) plus the envelope (ceiling ${C.jobResultCeilingBytes(e.slug)})`);
  }
  const tooBig = plain.filter(({ exampleBytes }) => exampleBytes > TASK_MAX_RESULT_DEFAULT_BYTES / 16);
  ok(!tooBig.length, `every other job route's published example is far under the default record size (${tooBig.map(({ e, exampleBytes }) => `${e.slug}:${exampleBytes}`).join(", ") || "all"})`);
  const { EXPENSIVE_COMPOSITE_SLUGS } = await import("../src/composite-spend-guard.js");
  // A connector task takes any slug of that list, media routes with no HTTP job among them.
  const taskMedia = [...EXPENSIVE_COMPOSITE_SLUGS].filter((s) => /^(?:v1-)?(?:images?|videos?)-|^v1-videos$/.test(s));
  ok(taskMedia.includes("v1-images-edit") && taskMedia.every((s) => C.jobResultReserveBytes(s, { upscale: 4 }) > 0), `every media route that runs as a task reserves its answer (${taskMedia.join(", ")})`);
  ok(Object.keys(C.JOB_ANSWER_MAX_BYTES).every((s) => jobRoutes.some((e) => e.slug === s) || EXPENSIVE_COMPOSITE_SLUGS.has(s)), "every slug the ceiling table names is a listed job route (no stale row)");
  // The documented maxima: each media route's published input schema.
  const openapi = await (await fetch(`${srv.url}/openapi.json`)).json();
  const propsOf = (e) => {
    const op = openapi.paths?.[e.path]?.[String(e.method || "post").toLowerCase()] || {};
    const body = op.requestBody?.content?.["application/json"]?.schema?.properties || {};
    const query = Object.fromEntries((op.parameters || []).map((p) => [p.name, p.schema || {}]));
    return { ...query, ...body };
  };
  for (const { e } of media) {
    const props = propsOf(e);
    if (Object.keys(props).length === 0) { ok(false, `${e.slug}: its input schema is read from /openapi.json`); continue; }
    if (props.seconds) documented.push({ slug: e.slug, kind: "video", seconds: Number(props.seconds.maximum) });
    else if (/video/.test(String(e.mimeType || "")) || /video/i.test(e.slug) || /animate/.test(e.slug)) documented.push({ slug: e.slug, kind: "video", seconds: null });
    else documented.push({ slug: e.slug, kind: "image", upscale: Array.isArray(props.upscale?.enum) ? maxOf(props.upscale.enum) : null });
  }
} finally { srv?.child?.kill?.(); }

ok(C.JOB_ANSWER_MAX_BYTES["v1-videos"] >= C.base64Bytes(C.VIDEO_CLIP_MAX_BYTES), "a video job's ceiling is the clip bound in base64, the size the download refuses past");
ok(C.JOB_ANSWER_MAX_BYTES["v1-images-pro"] >= C.base64Bytes(C.JOB_IMAGE_MAX_SIDE ** 2 * 4), "an image job's ceiling covers an uncompressed RGBA bitmap at the largest side");
const pub = taskRetentionPublic();
ok(pub.maxSize === "8 MB" && pub.mediaMaxBytes >= C.jobResultCeilingBytes("v1-videos") && /MB$/.test(pub.mediaMaxSize), `/privacy states both sizes the store keeps (${pub.maxSize}, ${pub.mediaMaxSize})`);

// The article answers five JPEGs in its JSON: the ceiling holds each at the
// kit's own bound, and such an answer is kept as a job (it was over 8 MiB,
// charged and dropped).
{
  const { LINKEDIN_SIZES, LINKEDIN_LIMITS } = await import("../src/tools/linkedin-article-kit.js");
  const files = LINKEDIN_SIZES.cover.length + LINKEDIN_SIZES.inline.length;
  ok(C.JOB_ARTICLE_IMAGES === files && C.JOB_ARTICLE_IMAGE_MAX_BYTES === LINKEDIN_LIMITS.imageMaxBytes, `the article's ceiling counts the kit's own pictures and bound (${files} of ${LINKEDIN_LIMITS.imageMaxBytes} bytes)`);
  const st = createTaskStore({ dir: join(dir, "article"), log: () => {} });
  const a = await st.create({ slug: "linkedin-article" });
  const b64 = "A".repeat(4 * Math.ceil(LINKEDIN_LIMITS.imageMaxBytes / 3));
  await st.complete(a.taskId, { httpStatus: 200, headers: {}, body: { report: "r".repeat(60_000), images: [{ files: Array.from({ length: files }, () => ({ b64 })) }] } });
  ok((await st.get(a.taskId)).status === "completed", "an article with every picture at its bound is kept");
}

// ---- 2 and 3. the store, on the production case and past the ceiling ---------------
const TX = "0x3a3d7640a5b6a40138e77aea914943ba6b7d3b7b69466ab67c3a790247039907";
const PAYER = "0x486a000000000000000000000000000000000001";
const ORIGIN = "https://agent402.example";
const booked = [];
const store = createTaskStore({
  dir: join(dir, "async-jobs"), label: "async-jobs", origin: ORIGIN, log: () => {},
  onChargedFailure: async ({ slug, receipt, priceUsd }) => { booked.push(slug); recordRefundOwed({ slug, network: receipt.network, payer: receipt.payer, priceUsd, tx: receipt.transaction, httpStatus: 500 }); return true; },
});
const receipt = { success: true, transaction: TX, network: "eip155:8453", payer: PAYER };
const clip = (rawBytes) => ({ httpStatus: 200, headers: {}, body: { created: 1, model: "m", data: [{ b64_json: "A".repeat(C.base64Bytes(rawBytes)), media_type: "video/mp4" }] } });

const prod = await store.create({ slug: "v1-videos", runKey: null });
await store.complete(prod.taskId, clip(7_400_000), { receipt, priceUsd: 0.25 });
const prodRec = await store.get(prod.taskId);
ok(prodRec.status === "completed" && prodRec.result?.body?.data?.[0]?.b64_json?.length === C.base64Bytes(7_400_000) && !booked.length, `the production case (a 9.87 MB answer) is kept and delivered, nothing owed (${prodRec.status})`);
// 2026-12-15: two image-animate-clip jobs settled a 200 whose answer was just
// over the 8 MiB default (8,392,995 and 8,402,327 bytes of JSON, a 4 s clip in
// base64); each was charged and dropped. A clip answer of that exact size is kept.
const clipOfJsonBytes = (jsonBytes) => {
  const empty = Buffer.byteLength(JSON.stringify(clip(0).body));
  return { httpStatus: 200, headers: {}, body: { ...clip(0).body, data: [{ b64_json: "A".repeat(jsonBytes - empty), media_type: "video/mp4" }] } };
};
for (const size of [8_392_995, 8_402_327]) {
  const answer = clipOfJsonBytes(size);
  const measured = Buffer.byteLength(JSON.stringify(answer.body));
  const animate = await store.create({ slug: "image-animate-clip", runKey: null });
  await store.complete(animate.taskId, answer, { receipt, priceUsd: 0.25 });
  const rec = await store.get(animate.taskId);
  ok(measured === size && measured > TASK_MAX_RESULT_DEFAULT_BYTES, `the image-animate-clip production answer is ${size} bytes, over the default record size (${measured})`);
  ok(rec.status === "completed" && rec.result?.body?.data?.[0]?.b64_json?.length === answer.body.data[0].b64_json.length && !booked.length, `image-animate-clip: a ${size}-byte answer is kept and delivered, nothing owed (${rec.status}, booked ${booked.length})`);
}
const worst = await store.create({ slug: "v1-videos-clip", runKey: null });
await store.complete(worst.taskId, clip(C.VIDEO_CLIP_MAX_BYTES), { receipt, priceUsd: 0.25 });
ok((await store.get(worst.taskId)).status === "completed", "a clip at the download bound is kept too");

// Control: a JSON route keeps the default, so the same answer is too large there.
const json = await store.create({ slug: "research-pro", runKey: null });
await store.complete(json.taskId, clip(7_400_000), { receipt, priceUsd: 0.25 });
const lost = await store.get(json.taskId);
ok(lost.status === "failed" && booked.length === 1, `control: a route at the default size still refuses a larger answer, and books its debt once (${lost.status}, ${booked.length})`);
const refundStatusUrl = `${ORIGIN}/api/refunds?tx=${TX}`;
ok(lost.payment?.charged === true && lost.payment?.refundOwed === true && lost.payment?.transaction === TX && lost.payment?.refundStatusUrl === refundStatusUrl, "the record says charged, refund owed, the transaction and its refund lookup");
ok(/The result was produced and the payment settled/.test(lost.statusMessage) && lost.statusMessage.includes(refundStatusUrl) && !/report/.test(lost.statusMessage), `the buyer's status names what was produced and where the refund is followed (${lost.statusMessage})`);
ok(lost.error?.data?.refundStatusUrl === refundStatusUrl, "the task's error carries the same fields for an MCP client");
const view = publicJob(lost);
ok(view.status === "failed" && view.charged === true && view.refundOwed === true && view.refundStatusUrl === refundStatusUrl && view.transaction === TX, "GET /api/jobs/:id carries charged, refundOwed, transaction and refundStatusUrl");

// A video past even its own ceiling names the video.
const tiny = createTaskStore({ dir: join(dir, "tiny"), label: "async-jobs", origin: ORIGIN, log: () => {}, limits: { maxResultBytes: 1024 }, resultCeilingOf: () => 1024, onChargedFailure: async () => true });
const v = await tiny.create({ slug: "v1-videos", runKey: null });
await tiny.complete(v.taskId, clip(4096), { receipt, priceUsd: 0.25 });
ok(/^The video was produced/.test((await tiny.get(v.taskId)).statusMessage), "a video's status says the video was produced");
// No proof of charge: no charge claimed, nothing owed said.
const u = await tiny.create({ slug: "v1-videos", runKey: null });
await tiny.complete(u.taskId, clip(4096), { receipt: null, priceUsd: 0.25 });
const uRec = await tiny.get(u.taskId);
ok(uRec.status === "failed" && !uRec.payment && !/refund/i.test(uRec.statusMessage) && publicJob(uRec).charged === undefined, "with no receipt proving the charge, nothing claims a charge or a refund");

// The lookup the status names shows our refund transaction once it is paid.
const row = listRefunds({ status: "all" }).find((r) => r.evidence === TX);
ok(!!row && refundLookup(TX).status === "owed", `the debt is on the books and the lookup reads owed (${refundLookup(TX).status})`);
const RF = "0x" + "e7".repeat(32);
ok(claimRefundForSend(row.id) && markRefundPaid(row.id, RF), "fixture: the refund is sent");
const paid = refundLookup(TX);
ok(paid.status === "paid" && paid.refundTx === RF && /basescan\.org\/tx\//.test(paid.refundTxUrl || ""), `the lookup then shows the refund transaction (${paid.status}, ${paid.refundTx})`);

// ---- 4. the memory budget ---------------------------------------------------------
// A run reserves three copies of its record: a finished record is held more
// than once while it is stored (measured: a 91 MB record, 364 MB of heap).
ok(C.JOB_RESULT_HEAP_MULTIPLE === 3 && C.JOB_LARGE_RESULT_BUDGET_DEFAULT_MB === 1024, `a run reserves ${C.JOB_RESULT_HEAP_MULTIPLE}x its record from a ${C.JOB_LARGE_RESULT_BUDGET_DEFAULT_MB} MB budget`);
for (const [slug, input] of [["v1-videos", {}], ["v1-images-fast", {}], ["v1-images-fast", { upscale: 4 }], ["image-gen-premium", {}]]) {
  const r = C.reserveJobResult(slug, input);
  ok(C.jobResultReserved() === 3 * C.jobResultReserveBytes(slug, input) && C.jobResultHeapBytes(slug, input) === C.jobResultReserved(), `${slug}${input.upscale ? " x" + input.upscale : ""}: the reservation is three times the record (${(C.jobResultReserved() / 1048576).toFixed(1)} MB)`);
  r();
}
// The reservation reads the input the handler is served: an envelope is unwrapped
// as the dispatcher unwraps it, and `false` asks for no upscale.
{
  const { handlerInputOf } = await import("../src/handler-input.js");
  const { imageOutputOptions } = await import("../src/tools/image-output-options.js");
  const plain = C.jobResultReserveBytes("v1-images-fast", {}), up = C.jobResultReserveBytes("v1-images-fast", { upscale: 4 });
  ok(up > plain, "fixture: an upscaled image reserves more");
  for (const body of [{ upscale: 4 }, { input: { upscale: 4 } }, { params: { upscale: 2 } }, { args: { upscale: "3" } }, { params: { input: { upscale: 4 } } }, { params: { args: { upscale: 4 } } }, { input: { args: { upscale: 4 } } }, { upscale: 1, input: { upscale: 4 } }, { upscale: null, input: { upscale: 4 } }, { upscale: false }, { input: { upscale: false } }, { input: [{ upscale: 4 }] }, { args: { input: { upscale: 4 } } }]) {
    const served = imageOutputOptions(handlerInputOf({ body: structuredClone(body) }, null)).upscale;
    ok(C.jobResultReserveBytes("v1-images-fast", body) === (served ? up : plain), `${JSON.stringify(body)}: reserves what the handler is served (${served ? "x" + served : "no upscale"})`);
  }
}
{ // a long run of spaces in `upscale` is refused without a slow read
  const { imageOutputOptions } = await import("../src/tools/image-output-options.js");
  const t = process.cpuUsage().user; let e = null;
  try { imageOutputOptions({ upscale: "4" + " ".repeat(90_000) + "!" }); } catch (x) { e = x; }
  const ms = (process.cpuUsage().user - t) / 1000;
  ok(e?.statusCode === 400 && ms < 200 && imageOutputOptions({ upscale: " 4x " }).upscale === 4, `a 90,000-character upscale is refused in ${ms.toFixed(1)} ms (control: " 4x " reads 4)`);
}
// The heap these bounds allow, against the old-space ceiling the service runs
// under (Dockerfile NODE_OPTIONS --max-old-space-size=6144). Steady heap
// measured 3.36 GB; a record peaks at 4 copies (one more than reserved); the
// replay store's large bytes in flight are held about three times (file
// text, parsed answer, response string).
{
  const { IDEM_LARGE_MEMORY_DEFAULT_MB } = await import("../src/idempotency-large.js");
  const OLD_SPACE_MB = 6144, STEADY_MB = 3.36 * 1024, PEAK_COPIES = 4, REPLAY_COPIES = 3;
  const largestRun = Math.max(...["v1-videos", "v1-images-fast", "image-gen-premium"].map((s) => C.jobResultHeapBytes(s, { upscale: 4 }))) / 1048576;
  const jobsMb = Math.max(C.JOB_LARGE_RESULT_BUDGET_DEFAULT_MB, largestRun) * PEAK_COPIES / C.JOB_RESULT_HEAP_MULTIPLE;
  // Reads of finished results: one copy each up to the read budget's hard
  // bound, and the text of the one record being parsed.
  const { createReadBudget: budgetOf, provisionalBytesOf } = await import("../src/job-read-budget.js");
  const readsMb = (budgetOf({ maxBytes: 512 * 1048576 }).view().hardBytes + provisionalBytesOf()) / 1048576;
  const total = STEADY_MB + jobsMb + IDEM_LARGE_MEMORY_DEFAULT_MB * REPLAY_COPIES + readsMb;
  ok(IDEM_LARGE_MEMORY_DEFAULT_MB === 96, `the replay store's large bytes in flight default to ${IDEM_LARGE_MEMORY_DEFAULT_MB} MB`);
  ok(total < OLD_SPACE_MB, `steady ${STEADY_MB.toFixed(0)} + job results ${jobsMb.toFixed(0)} + replay ${IDEM_LARGE_MEMORY_DEFAULT_MB * REPLAY_COPIES} + result reads ${readsMb.toFixed(0)} = ${total.toFixed(0)} MB, under the ${OLD_SPACE_MB} MB old space`);
  const before = STEADY_MB + C.JOB_LARGE_RESULT_BUDGET_DEFAULT_MB * PEAK_COPIES + 256 * REPLAY_COPIES;
  ok(before > OLD_SPACE_MB, `control: the earlier bounds (one copy reserved, 256 MB replay) allowed ${before.toFixed(0)} MB, past it`);
}
const per = C.jobResultHeapBytes("v1-videos");
const held = [];
for (let i = 0; i < 10; i++) { const r = C.reserveJobResult("v1-videos"); if (!r) break; held.push(r); }
ok(held.length === Math.max(1, Math.floor(1024 * 1048576 / per)) && C.reserveJobResult("v1-videos") === null, `the budget admits ${held.length} large answers at once and refuses the next`);
ok(typeof C.reserveJobResult("research-pro") === "function", "a route at the default size reserves nothing and is never refused");
held[0](); held[0]();
const again = C.reserveJobResult("v1-videos");
ok(typeof again === "function" && C.reserveJobResult("v1-videos") === null, "a release gives back exactly one place, however often it is called");
// An image run reserves what its own input can make: one that asks for no
// upscale fits where an upscaled one does not.
ok(C.reserveJobResult("v1-images-fast", { upscale: 4 }) === null || C.jobResultReserved() <= 1024 * 1048576, "the budget is never passed");
for (const r of [again, ...held.slice(1)]) r();
ok(C.jobResultReserved() === 0, "every place is given back once its runs end");
const imgs = [];
for (let i = 0; i < 20; i++) { const r = C.reserveJobResult("v1-images-fast", {}); if (!r) break; imgs.push(r); }
const ups = [];
for (let i = 0; i < 20; i++) { const r = C.reserveJobResult("v1-images-fast", { upscale: 4 }); if (!r) break; ups.push(r); }
ok(imgs.length === Math.floor(1024 * 1048576 / C.jobResultHeapBytes("v1-images-fast", {})) && imgs.length > 2, `image runs without upscale are admitted by their own size (${imgs.length} at once)`);
for (const r of imgs) r();
for (let i = 0; i < 20; i++) { const r = C.reserveJobResult("v1-images-fast", { upscale: 4 }); if (!r) break; ups.push(r); }
ok(ups.length === Math.max(1, Math.floor(1024 * 1048576 / C.jobResultHeapBytes("v1-images-fast", { upscale: 4 }))), `upscaled runs are admitted by the upscaled size (${ups.length} at once)`);
for (const r of ups) r();

// ---- 5. every media route at its documented maximum ------------------------------
{
  const { VIDEOS_MAX_SECONDS } = await import("../src/tools/llm-images-fast-kit.js");
  const { UPSCALE_MAX_FACTOR, MAX_DIM, runImageOp } = await import("../src/tools/image-ops.js");
  const { Jimp } = await import("jimp");
  const videos = documented.filter((d) => d.kind === "video"), images = documented.filter((d) => d.kind === "image");
  ok(videos.length === 5 && images.length >= 2, `every media job route is read with its documented maximum (videos: ${videos.map((d) => `${d.slug}:${d.seconds ?? "fixed"}`).join(", ")}; images: ${images.map((d) => `${d.slug}:${d.upscale ? `x${d.upscale}` : "none"}`).join(", ")})`);
  ok(videos.every((d) => d.seconds === null || d.seconds <= VIDEOS_MAX_SECONDS), `no video route documents a clip longer than ${VIDEOS_MAX_SECONDS} s, the length the clip bound is sized for`);
  // A 10 s clip with sound measured about 24.7 MB (scaled from the 4 s
  // production clip of 7.4 MB); the bound leaves room for a busier scene.
  const TEN_SECONDS_WITH_SOUND = 24_700_000;
  ok(C.VIDEO_CLIP_MAX_BYTES >= 1.5 * TEN_SECONDS_WITH_SOUND, `the clip bound (${C.VIDEO_CLIP_MAX_BYTES} bytes) holds a 10 s clip with sound with half again to spare`);
  const vstore = createTaskStore({ dir: join(dir, "videos"), label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => { booked.push("video"); return true; } });
  const before = booked.length;
  for (const d of videos) {
    for (const raw of [TEN_SECONDS_WITH_SOUND, C.VIDEO_CLIP_MAX_BYTES]) {
      const t = await vstore.create({ slug: d.slug, runKey: null });
      await vstore.complete(t.taskId, clip(raw), { receipt, priceUsd: 0.75 });
      const r = await vstore.get(t.taskId);
      ok(r.status === "completed" && r.result?.body?.data?.[0]?.b64_json?.length === C.base64Bytes(raw), `${d.slug}: a ${Math.round(raw / 1e6)} MB clip (${Math.round(C.base64Bytes(raw) / 1e6)} MB answer) is kept whole`);
      const release = C.reserveJobResult(d.slug, { seconds: VIDEOS_MAX_SECONDS });
      ok(typeof release === "function" && C.jobResultReserveBytes(d.slug, { seconds: VIDEOS_MAX_SECONDS }) >= Buffer.byteLength(JSON.stringify(r)), `${d.slug}: the run reserves at least the record it makes`);
      release?.();
    }
  }
  ok(booked.length === before, "no clip at or under the bound is lost or owed");

  // The worst case `upscale` makes: an incompressible source, png, the largest factor.
  const W = 1024;
  const src = new Jimp({ width: W, height: W, color: 0x000000ff });
  let seed = 7;
  const px = src.bitmap.data;
  for (let i = 0; i < px.length; i++) px[i] = (i & 3) === 3 ? 255 : ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16) & 255;
  const upscalers = images.filter((d) => d.upscale);
  ok(upscalers.every((d) => d.upscale === UPSCALE_MAX_FACTOR) && upscalers.every((d) => C.jobResultCeilingBytes(d.slug) > C.jobResultCeilingBytes("image-gen-premium")), `each image tier that documents upscale goes to x${UPSCALE_MAX_FACTOR} and has the upscaled ceiling (${upscalers.map((d) => d.slug).join(", ")})`);
  ok(images.filter((d) => !d.upscale).every((d) => C.jobResultReserveBytes(d.slug, { upscale: 4 }) === C.jobResultReserveBytes(d.slug, {})), "a tier that documents no upscale reserves the same whatever its input says");
  const out = await runImageOp({ op: "upscale", buffer: await src.getBuffer("image/png"), maxPixels: 40_000_000, params: { factor: UPSCALE_MAX_FACTOR, format: "png" } });
  const png = out.__binary;
  ok(out.width === MAX_DIM && out.height === MAX_DIM && png.length > 30 * 1024 * 1024, `fixture: a noise source upscaled x${UPSCALE_MAX_FACTOR} is ${out.width} px and ${Math.round(png.length / 1e6)} MB of png (past the 29.3 MB a photo measured)`);
  const istore = createTaskStore({ dir: join(dir, "images"), label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => { booked.push("image"); return true; } });
  const b64 = png.toString("base64");
  for (const d of upscalers) {
    const t = await istore.create({ slug: d.slug, runKey: null });
    await istore.complete(t.taskId, { httpStatus: 200, headers: {}, body: { created: 1, data: [{ b64_json: b64 }], output_format: "png", upscaled: { factor: UPSCALE_MAX_FACTOR } } }, { receipt, priceUsd: 0.05 });
    const r = await istore.get(t.taskId);
    ok(r.status === "completed" && r.result?.body?.data?.[0]?.b64_json?.length === b64.length, `${d.slug}: the worst-case upscale (${Math.round(b64.length / 1e6)} MB answer) is kept whole`);
    ok(C.jobResultReserveBytes(d.slug, { upscale: d.upscale }) >= Buffer.byteLength(JSON.stringify(r)), `${d.slug}: a run asking for upscale x${d.upscale} reserves at least the record it makes`);
    ok(C.jobResultReserveBytes(d.slug, {}) < C.jobResultReserveBytes(d.slug, { upscale: d.upscale }), `${d.slug}: a run that asks for no upscale reserves less (room for more runs at once)`);
  }
  ok(!booked.includes("image"), "no worst-case image answer is lost or owed");
  // The buyer's own client reads the whole answer it paid for: its default
  // response ceiling is above the largest answer any media route makes.
  const { DEFAULT_MAX_RESPONSE_BYTES } = await import("../client/index.js");
  const largest = maxOf(Object.values(C.JOB_ANSWER_MAX_BYTES));
  ok(DEFAULT_MAX_RESPONSE_BYTES >= largest && DEFAULT_MAX_RESPONSE_BYTES > b64.length, `agent402-client's default response ceiling (${DEFAULT_MAX_RESPONSE_BYTES} bytes) holds the largest answer a media route makes (${largest} bytes)`);
}

// ---- 6. the connector's task shape: the answer is kept once ----------------------
// A connector task (src/mcp-http.js, an MPP-paid run past the gate window)
// keeps the CallToolResult the blocking call answers. Its text block is the
// pretty JSON of its structuredContent, so stored as written it was the answer
// twice, and a clip over half the ceiling (26 MB and up) was refunded instead
// of delivered. It is now kept once (storedTaskJsonResult) and the text is
// made from it when tasks/get reads the record.
{
  const { storedTaskJsonResult } = await import("../src/mcp-http.js");
  const { detailedTask, STORED_TEXT_OF } = await import("../src/mcp-tasks.js");
  const ceiling = C.jobResultCeilingBytes("v1-videos");
  const answerOfLen = (b64Len) => ({ created: 1, model: "m", data: [{ b64_json: "A".repeat(b64Len), media_type: "video/mp4" }] });
  const mid = answerOfLen(Math.floor(ceiling * 0.75));
  const oneCopy = Buffer.byteLength(JSON.stringify(mid));
  ok(oneCopy > ceiling / 2 && oneCopy < ceiling, `fixture: the answer is between half the ceiling and the ceiling (${oneCopy} of ${ceiling} bytes)`);
  // The booking books on a receipt that proves the charge, as the refund
  // ledger's own booking does (src/mcp-http.js, receiptProvesCharge).
  const cstore = createTaskStore({ dir: join(dir, "connector"), label: "mcp-tasks", origin: ORIGIN, log: () => {}, onChargedFailure: async ({ receipt: rc }) => { if (rc?.success === true) booked.push("connector"); return true; } });
  const before = booked.length;
  for (const named of [false, true]) {
    const t = await cstore.create({ slug: "v1-videos", runKey: null });
    const stored = storedTaskJsonResult("v1-videos", mid, named, { "org.paymentauth/receipt": { status: "success" } });
    await cstore.complete(t.taskId, stored, { receipt, priceUsd: 0.75 });
    const rec = await cstore.get(t.taskId);
    ok(rec.status === "completed" && !rec.payment, `${named ? "listed name" : "catalog.call"}: a result between half the ceiling and the ceiling is kept, charged and delivered (${rec.status})`);
    ok(Buffer.byteLength(JSON.stringify(rec.result)) < oneCopy + 4096 && rec.result.content[0][STORED_TEXT_OF] !== undefined && rec.result.content[0].text === "", "the record keeps the answer once: its text block names where the text is made from, beside an empty text");
    const wire = JSON.parse(JSON.stringify(detailedTask(rec)));
    const sc = wire.result.structuredContent;
    const value = named ? sc : sc.result;
    ok(wire.result.content[0].type === "text" && wire.result.content[0].text === JSON.stringify(mid, null, 2) && !(STORED_TEXT_OF in wire.result.content[0]), "tasks/get answers the text the blocking call gives: the pretty JSON of the answer, and no stored marker");
    ok(value?.data?.[0]?.b64_json?.length === mid.data[0].b64_json.length && (named || sc.slug === "v1-videos") && wire.result._meta?.["org.paymentauth/receipt"]?.status === "success", "structuredContent and the receipt _meta are delivered whole");
  }
  ok(booked.length === before, "nothing is owed for a result that was delivered");
  // Before: the same answer with its text written out is twice its size, past the ceiling.
  const twice = { content: [{ type: "text", text: JSON.stringify(mid, null, 2) }], structuredContent: { slug: "v1-videos", result: mid } };
  ok(Buffer.byteLength(JSON.stringify(twice)) > ceiling, "control: the answer written twice (the earlier record) is past the ceiling");
  // Control: an answer whose one copy is past the ceiling is refused. Such a
  // clip is refused by its download bound before any settlement
  // (VIDEO_CLIP_MAX_BYTES), so it reaches the store with no proof of charge:
  // failed, nothing claimed and nothing owed.
  const over = answerOfLen(ceiling + 1024);
  const t = await cstore.create({ slug: "v1-videos", runKey: null });
  await cstore.complete(t.taskId, storedTaskJsonResult("v1-videos", over, false), { receipt: null, priceUsd: 0.75 });
  const overRec = await cstore.get(t.taskId);
  ok(overRec.status === "failed" && !overRec.payment && !/refund|settled/i.test(overRec.statusMessage) && booked.length === before, `control: an answer past the ceiling is refused uncharged (${overRec.status})`);
  ok(C.base64Bytes(C.VIDEO_CLIP_MAX_BYTES) + C.ANSWER_FIELDS_BYTES + 4096 <= ceiling, "a clip at the download bound fits the connector's record once kept once");
}

// ---- 7. reading a large result: a read budget, and an answer in slices -----------
// GET /api/jobs/:id built a large result's answer whole on every poll (the
// record, its JSON text, the bytes sent), with nothing bounding how many polls
// did it at once. Each read of a large result now reserves its size from one
// budget (src/job-read-budget.js): a read that finds it spent answers 503 with
// Retry-After before it reads anything, and an admitted read is written in
// slices from the record.
{
  const express = (await import("express")).default;
  const { createAsyncJobs } = await import("../src/async-jobs.js");
  const { createReadBudget, JOB_READ_BUSY_RETRY_SECONDS } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  const jstore = createTaskStore({ dir: join(dir, "poll"), label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true });
  let reads = 0;
  const counted = { ...jstore, get: async (id) => { reads++; return jstore.get(id); } };
  const budget = createReadBudget({ maxBytes: 128 * MB });
  const jobs = createAsyncJobs({ port: 1, asyncRouteOf: () => null, store: counted, readBudget: budget, log: () => {} });
  const app = express();
  app.get("/api/jobs/:id", jobs.statusHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const b64Len = 60 * MB;
    const t = await jstore.create({ slug: "v1-videos", runKey: null });
    await jstore.complete(t.taskId, { httpStatus: 200, headers: {}, body: { created: 1, data: [{ b64_json: "B".repeat(b64Len), media_type: "video/mp4" }] } }, { receipt, priceUsd: 0.75 });
    ok((await jstore.get(t.taskId)).status === "completed", "fixture: a job holds a 60 MB result");
    const N = 12;
    // Every poll is sent at once, and no body is read until all have answered
    // their status: the polls of one job share one hold and one read of its
    // record, so all are answered and the budget holds one copy.
    reads = 0;
    const answers = await Promise.all(Array.from({ length: N }, () => fetch(`${base}/api/jobs/${t.taskId}`)));
    const statuses = answers.map((r) => r.status);
    ok(statuses.every((x) => x === 200), `${N} polls of one job at once are all answered (${statuses.join(",")})`);
    ok(reads === 1, `they share one read of the record (${reads} reads for ${N} polls)`);
    const peak1 = budget.view().peakBytes;
    ok(peak1 >= b64Len && peak1 < 2 * b64Len, `and one hold: the budget held one copy (peak ${Math.round(peak1 / MB)} MB)`);
    const docs = [];
    for (const r of answers) {
      ok(!r.headers.get("content-length") && /chunked/i.test(r.headers.get("transfer-encoding") || ""), "an admitted read is written in slices, never built whole");
      docs.push(await r.json());
    }
    ok(docs.every((d) => d.status === "completed" && d.result?.body?.data?.[0]?.b64_json?.length === b64Len), "every poll delivers the whole result");
    const v = budget.view();
    ok(v.heldBytes === 0 && v.jobs === 0, `the budget is free once the answers are written (held ${v.heldBytes})`);
    // A read the budget cannot hold answers busy before it reads anything.
    const hogged = budget.take(10_000 * MB);
    const other = await jstore.create({ slug: "v1-videos", runKey: null });
    await jstore.complete(other.taskId, { httpStatus: 200, headers: {}, body: { created: 1, data: [{ b64_json: "C".repeat(2 * MB), media_type: "video/mp4" }] } }, { receipt, priceUsd: 0.75 });
    reads = 0;
    const busyR = await fetch(`${base}/api/jobs/${other.taskId}`);
    ok(busyR.status === 503 && busyR.headers.get("retry-after") === String(JOB_READ_BUSY_RETRY_SECONDS) && /no-store/.test(busyR.headers.get("cache-control") || ""), "a read the budget cannot hold answers 503 with Retry-After and no-store");
    const busyBody = await busyR.json();
    ok(busyBody.error === "job_read_busy" && busyBody.retryAfterSeconds === JOB_READ_BUSY_RETRY_SECONDS && /kept/.test(busyBody.hint), "the busy answer says to retry and that the result is kept");
    ok(reads === 0, "a refused poll reads nothing from the store");
    hogged();
    const again = await fetch(`${base}/api/jobs/${t.taskId}`);
    const doc = await again.json();
    ok(again.status === 200 && doc.result?.body?.data?.[0]?.b64_json?.length === b64Len, "the result stays for the next poll");
    // A caller that leaves mid-answer gives its place back.
    const ac = new AbortController();
    const cut = await fetch(`${base}/api/jobs/${t.taskId}`, { signal: ac.signal });
    const reader = cut.body.getReader();
    await reader.read();
    ac.abort();
    await waitUntil(() => budget.view().heldBytes === 0, { deadlineMs: 10_000, stepMs: 10 });
    ok(budget.view().heldBytes === 0, "a caller that leaves mid-answer gives its place back");
    // Control: a small result is read as before (one JSON body), whatever the budget holds.
    const small = await jstore.create({ slug: "research-pro", runKey: null });
    await jstore.complete(small.taskId, { httpStatus: 200, headers: {}, body: { ok: true } }, { receipt, priceUsd: 0.25 });
    const hog = budget.take(10_000 * MB);
    const sr = await fetch(`${base}/api/jobs/${small.taskId}`);
    const sdoc = await sr.json();
    ok(sr.status === 200 && sdoc.result?.body?.ok === true && sr.headers.get("content-length"), "control: a small result is answered whole even while the budget is spent");
    hog?.();
    const unknown = await fetch(`${base}/api/jobs/${"0".repeat(48)}`);
    ok(unknown.status === 404, "control: an unknown job is still a 404");
  } finally { server.close(); }
}

// ---- 7b. one caller's share of the read budget ----------------------------------
// One caller's reads of its own results never spend the whole budget: past a
// quarter of it, its next result is refused (its own excess) while another
// caller is still admitted, past the budget up to half as much again; reads of one job
// share one hold; a lone caller still reads a result larger than its share,
// or than the budget. The share is counted under an address's networks too
// (an IPv6 /64's /56 and /48, an IPv4 address's /24), and every request that
// names no caller is one caller (the anonymous key). Before: one party
// reading from 23 /64s of one /48 held 1015 MB of a 512 MB budget (each /64
// its own caller), and anonymous requests were never held to a share.
// Controls: a caller on another network is admitted; a credits caller is
// counted under its address too (a key it proves adds a share, never a way
// past its address's); a released hold gives back its bytes.
{
  const { createReadBudget, readHold } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  const b = createReadBudget({ maxBytes: 64 * MB });
  const v = () => b.view();
  ok(v().shareBytes === 16 * MB && v().hardBytes === 96 * MB, "the share is a quarter of the budget, the hard bound half as much again as it");
  const lone = readHold(b, { id: "job:huge", who: ["ip:10.0.0.9"] });
  ok(lone.grow(100 * MB), "control: a lone caller reads a result larger than the whole budget");
  lone.release();
  const a1 = readHold(b, { id: "job:a1", who: ["ip:10.0.0.1"] });
  ok(a1.grow(12 * MB), "a caller's first result is admitted");
  const a1again = readHold(b, { id: "job:a1", who: ["ip:10.0.0.1"] });
  ok(a1again.grow(12 * MB) && v().heldBytes === 12 * MB && v().jobs === 1, "a second read of the same job joins its hold and takes nothing more");
  const a2 = readHold(b, { id: "job:a2", who: ["ip:10.0.0.1"] });
  ok(!a2.grow(12 * MB) && v().busyShare === 1, "its next result past its share is refused (its own excess)");
  const a3 = readHold(b, { id: "job:a3", who: ["ip:10.0.0.1"] });
  ok(a3.grow(2 * MB), "control: a smaller one within its share is admitted");
  const others = [];
  for (let i = 0; i < 4; i++) { const h = readHold(b, { id: `job:o${i}`, who: [`ip:10.1.${i}.1`] }); ok(h.grow(15 * MB), `another caller (${i + 1}) is admitted while the first holds its share (held ${Math.round(v().heldBytes / MB)} MB)`); others.push(h); }
  ok(v().heldBytes > 64 * MB, "a caller holding nothing is admitted past the budget");
  const past = readHold(b, { id: "job:o0b", who: ["ip:10.1.0.1"] });
  ok(!past.grow(1 * MB), "past the budget a caller already holding a result is refused");
  const fresh = readHold(b, { id: "job:n1", who: ["ip:10.2.0.1"] });
  ok(fresh.grow(20 * MB) && v().heldBytes <= 96 * MB, "a newcomer is admitted up to the hard bound");
  const over = readHold(b, { id: "job:n2", who: ["ip:10.3.0.1"] });
  ok(!over.grow(40 * MB) && v().heldBytes <= 96 * MB, "and refused past it");
  for (const h of [a1, a1again, a2, a3, ...others, past, fresh, over]) h.release();
  ok(v().heldBytes === 0 && v().jobs === 0, "every hold gives back its bytes once released");

  // One network, many addresses: one party.
  const nb = createReadBudget({ maxBytes: 512 * MB });
  const nv = () => nb.view();
  const sixes = [];
  let refusedAt = -1;
  for (let i = 1; i <= 23; i++) {
    const h = readHold(nb, { id: `job:v6-${i}`, who: [`ip:2001:db8:77:${i.toString(16)}::/64`] });
    if (h.grow(29 * MB)) sixes.push(h); else { refusedAt = i; h.release(); break; }
  }
  ok(refusedAt === 5 && nv().heldBytes === 4 * 29 * MB, `one /48 read from a /64 at a time holds at most its share (${sixes.length} results, ${Math.round(nv().heldBytes / MB)} MB of ${nv().shareBytes / MB} MB; the ${refusedAt}th /64 refused)`);
  const sameNet = readHold(nb, { id: "job:v6-56", who: ["ip:2001:db8:77:ff00::/64"] });
  ok(!sameNet.grow(29 * MB), "another /64 of that /48 (another /56) is refused the same");
  const otherNet = readHold(nb, { id: "job:v6-other", who: ["ip:2001:db8:78:1::/64"] });
  ok(otherNet.grow(29 * MB), "control: a caller on another /48 is admitted");
  const signedBehind = readHold(nb, { id: "job:v6-signed", who: ["credits:k1", "ip:2001:db8:77:1::/64"] });
  ok(!signedBehind.grow(29 * MB), "a credits caller behind an address of that /48 is counted under its address too, and refused the same");
  const signedElsewhere = readHold(nb, { id: "job:v6-signed2", who: ["credits:k1", "ip:2001:db8:79:1::/64"] });
  ok(signedElsewhere.grow(29 * MB), "control: the same credits caller on another network is admitted");
  const v4 = [];
  for (let i = 1; i <= 5; i++) { const h = readHold(nb, { id: `job:v4-${i}`, who: [`ip:203.0.113.${i}`] }); if (h.grow(29 * MB)) v4.push(h); else h.release(); }
  ok(v4.length === 4, `the addresses of one IPv4 /24 hold one share (${v4.length} of 5 results)`);
  const anonA = readHold(nb, { id: "job:anon-a", who: ["anonymous"] });
  const anonB = readHold(nb, { id: "job:anon-b", who: null });
  ok(anonA.grow(100 * MB) && !anonB.grow(100 * MB), "requests that name no caller are one caller: a second anonymous result past the share is refused");
  ok(anonB.grow(20 * MB), "control: within the share it is admitted");
  for (const h of [...sixes, sameNet, otherNet, signedBehind, signedElsewhere, ...v4, anonA, anonB]) h.release();
  ok(nv().heldBytes === 0 && nv().keys === 0, "every network hold gives back its bytes once released");
}

// ---- 7b2. a reader is held to a pace -----------------------------------------------
// Before: a write waited at most 30 s for each drain, and the timer started
// again at every drain, so a reader taking a little every 20 s held its
// result for as long as it liked. Now, past the grace, a reader must have
// taken what it was handed at the least average pace since the answer began.
// Numbers: 30 s grace, then 64 KiB/s (about 0.5 Mbit/s): a 100 MB answer may
// take 30 s + 1,600 s, so a phone link at 1 Mbit/s (about 14 minutes) is never
// cut off. Control: a steady reader at the pace takes the whole answer.
{
  const { EventEmitter } = await import("node:events");
  const { sendJson, JOB_READ_GRACE_MS, JOB_READ_MIN_BYTES_PER_SECOND } = await import("../src/job-read-budget.js");
  const HUNDRED_MB = 100 * 1024 * 1024;
  const allowedS = JOB_READ_GRACE_MS / 1000 + HUNDRED_MB / JOB_READ_MIN_BYTES_PER_SECOND;
  const phoneS = (HUNDRED_MB * 8) / 1_000_000;
  ok(JOB_READ_GRACE_MS === 30_000 && JOB_READ_MIN_BYTES_PER_SECOND === 64 * 1024 && allowedS > phoneS, `a 100 MB answer may take ${Math.round(allowedS)} s; a 1 Mbit/s phone link takes ${Math.round(phoneS)} s`);
  // A response whose socket takes a slice only when the test says so.
  const fakeRes = (drainAfterMs) => {
    const r = new EventEmitter();
    Object.assign(r, { got: 0, writes: 0, destroyed: false, ended: false, hdr: {} });
    r.getHeader = (k) => r.hdr[k.toLowerCase()];
    r.setHeader = (k, val) => { r.hdr[k.toLowerCase()] = val; };
    r.write = (c) => { r.got += c.length; r.writes++; setTimeout(() => r.emit("drain"), drainAfterMs); return false; };
    r.end = () => { r.ended = true; };
    r.destroy = () => { if (r.destroyed) return; r.destroyed = true; r.emit("close"); };
    return r;
  };
  const value = { data: "A".repeat(4 * 1024 * 1024) };
  const pace = { graceMs: 400, minBytesPerSecond: 1024 * 1024 }; // a 256 KiB slice is due 250 ms after the one before
  const steady = fakeRes(100);
  await sendJson(steady, value, pace);
  ok(steady.ended && !steady.destroyed && steady.got >= value.data.length, `control: a reader at the pace takes the whole answer (${steady.writes} slices)`);
  const trickle = fakeRes(350); // a slice every 350 ms: each drain inside the 400 ms grace a per-drain timer would restart
  const t0 = Date.now();
  await sendJson(trickle, value, pace);
  ok(trickle.destroyed && trickle.writes >= 2 && trickle.got < value.data.length && Date.now() - t0 < 3000, `a reader taking a slice now and then, under the pace, is cut off (${trickle.writes} slices, after ${Date.now() - t0} ms)`);
  const stalled = fakeRes(60_000);
  const t1 = Date.now();
  await sendJson(stalled, value, pace);
  ok(stalled.destroyed && stalled.writes === 1 && Date.now() - t1 < 1000, `a reader that takes nothing is cut off at its grace (${Date.now() - t1} ms)`);
}

// ---- 7b3. a reader cut for its pace is marked slow ---------------------------------
// Before: every poll had a fresh 30 s grace and the same share, so a party
// that polled, stalled and polled again every 30 s held its place for good,
// and from 24 /48s (one stalled result each past the budget) held the hard
// bound: a newcomer's poll answered 503 at 35, 65 and 95 s. Now a reader cut
// for its pace marks its keys (its own and its networks), and a poll closed
// before its answer its own keys, slow for 10 minutes: no grace, its holds count double
// toward its share, and it is not admitted past the budget. Controls: a
// client cut once still reads its answer whole at the pace; a media range a
// player closes marks nothing; a mark ends after 10 minutes.
{
  const { EventEmitter } = await import("node:events");
  const { createReadBudget, readHold, sendJson, JOB_READ_SLOW_MARK_MS } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  let clock = 1_000_000;
  const b = createReadBudget({ maxBytes: 512 * MB, now: () => clock });
  const fakeRes = (drainAfterMs) => {
    const r = new EventEmitter();
    Object.assign(r, { got: 0, writes: 0, destroyed: false, ended: false, hdr: {} });
    r.getHeader = (k) => r.hdr[k.toLowerCase()];
    r.setHeader = (k, val) => { r.hdr[k.toLowerCase()] = val; };
    r.write = (c) => { r.got += c.length; r.writes++; if (drainAfterMs != null) setTimeout(() => r.emit("drain"), drainAfterMs); return false; };
    r.end = () => { r.ended = true; };
    r.destroy = () => { if (r.destroyed) return; r.destroyed = true; r.emit("close"); };
    return r;
  };
  const value = { data: "A".repeat(2 * MB) };
  const base = { graceMs: 300, minBytesPerSecond: MB };
  const who = (i) => [`ip:2001:db8:77:${i.toString(16)}::/64`];
  ok(JOB_READ_SLOW_MARK_MS === 600_000, "a slow mark lasts 10 minutes");
  // A read that completes marks nothing.
  const fine = readHold(b, { id: "job:fine", who: who(1) });
  fine.grow(29 * MB);
  await sendJson(fakeRes(50), value, fine.pace(base));
  fine.release();
  ok(b.view().slowKeys === 0, "control: a read that takes its answer marks nothing");
  // A stalled read is cut for its pace and marks its /64, /56 and /48.
  const stall = readHold(b, { id: "job:stall", who: who(1) });
  stall.grow(29 * MB);
  const stalled = fakeRes(null);
  await sendJson(stalled, value, stall.pace(base));
  stall.release();
  ok(stalled.destroyed && b.view().slowKeys === 3 && b.isSlow(["net:2001:db8:77::/48"]), `a reader cut for its pace marks its address and networks slow (${b.view().slowKeys} keys)`);
  // While marked: no grace, and double weight toward the share.
  const next = readHold(b, { id: "job:n1", who: who(2) });
  ok(next.pace(base).graceMs === 0 && readHold(b, { id: "job:x", who: ["ip:203.0.113.7"] }).pace(base).graceMs === 300, "a new poll from that /48 has no grace (control: another network keeps it)");
  const marked = [];
  for (let i = 2; i <= 6; i++) { const h = readHold(b, { id: `job:m${i}`, who: who(i) }); if (h.grow(31 * MB)) marked.push(h); else h.release(); }
  ok(marked.length === 2, `a marked /48 holds half a share (${marked.length} results of 31 MB; unmarked it holds 4)`);
  for (const h of marked) h.release();
  // Past the budget a marked party holding nothing is refused; an unmarked newcomer is admitted.
  const others = [];
  for (let i = 0; i < 20 && b.view().heldBytes <= 512 * MB; i++) { const h = readHold(b, { id: `job:o${i}`, who: [`ip:198.51.${i}.1`] }); if (h.grow(31 * MB)) others.push(h); }
  const markedNew = readHold(b, { id: "job:mnew", who: ["ip:2001:db8:77:99::/64"] });
  const fresh = readHold(b, { id: "job:fresh", who: ["ip:192.0.2.1"] });
  ok(b.view().heldBytes > 512 * MB && !markedNew.grow(31 * MB) && fresh.grow(40 * MB), `past the budget a marked party holding nothing is refused, and a newcomer that takes its answers is admitted (${Math.round(b.view().heldBytes / MB)} MB)`);
  for (const h of [...others, markedNew, fresh]) h.release();
  // A client cut once still reads its answer whole, at the pace from its first byte.
  const again = readHold(b, { id: "job:again", who: who(1) });
  again.grow(29 * MB);
  const good = fakeRes(100);
  await sendJson(good, value, again.pace(base));
  again.release();
  ok(good.ended && !good.destroyed && good.got >= value.data.length, `control: a client cut once reads its answer whole on a good link (${good.writes} slices)`);
  // A poll closed before its answer marks; a media range a player closes does not.
  const nb = createReadBudget({ maxBytes: 512 * MB, now: () => clock });
  const closeOne = async (opts) => {
    const h = readHold(nb, { id: `job:c${Math.random()}`, who: ["ip:10.20.30.40"] });
    h.grow(29 * MB);
    const r = fakeRes(null);
    setTimeout(() => r.destroy(), 50);
    await sendJson(r, value, h.pace({ graceMs: 60_000, minBytesPerSecond: MB }, opts));
    h.release();
  };
  await closeOne({ markOnClose: false });
  ok(nb.view().slowKeys === 0, "control: a media range closed by its player marks nothing");
  await closeOne();
  ok(nb.view().slowKeys === 1 && nb.isSlow(["ip:10.20.30.40"]) && !nb.isSlow(["net:10.20.30.0/24"]), "a poll closed before its answer marks its own address, never its neighbors' /24");
  ok(readHold(nb, { id: "job:neighbor", who: ["ip:10.20.30.41"] }).pace(base).graceMs === 300, "a neighbor in that /24 keeps its grace");
  clock += JOB_READ_SLOW_MARK_MS + 1;
  ok(!nb.isSlow(["ip:10.20.30.40"]) && readHold(nb, { id: "job:later", who: ["ip:10.20.30.40"] }).pace(base).graceMs === 300, "the mark ends after 10 minutes and the grace comes back");
}

// ---- 7b4. a read's hold is counted under what its request proves -----------------
// Before: a hold was counted under the caller's first key (admissionCallerOf),
// and on a job read no paywall runs, so the payer an unverified
// Payment-Signature named was read as the caller: one address naming a new
// made-up payer on every poll had a share per poll, held 33 reads (1023 MB)
// past the 512 MB budget, and another network's poll of its own result
// answered 503 job_read_busy at 35, 65 and 95 s. Now a read's keys are the
// client address and its networks, and a credits key only when the request
// verified it (provenCallerKeysOf); a key of any other kind counts nothing.
// Controls: the same header still names its payer to the paywall's admission
// keys; a verified credits key is counted, beside the address.
{
  const { provenCallerKeysOf, admissionCallerOf } = await import("../src/dispatch-caller.js");
  const { createReadBudget, readHold, holdKeysOf } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  const saved = process.env.FREE_MODE;
  delete process.env.FREE_MODE; // a paid build, where the header names a payer to admission
  try {
    const header = (from) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { authorization: { from } } })).toString("base64");
    const req = (from, extra = {}) => { const headers = { "payment-signature": header(from) }; return { ip: "203.0.113.7", headers, header: (n) => headers[String(n).toLowerCase()], ...extra }; };
    const payer = `0x${"11".repeat(20)}`;
    ok(admissionCallerOf(req(payer))[0] === `payer:${payer}`, "control: on a paid build the header names its payer to the admission keys a paywall's route reads");
    ok(JSON.stringify(provenCallerKeysOf(req(payer))) === JSON.stringify(["ip:203.0.113.7"]), "a read's keys leave the unverified payer out: its address only");
    ok(JSON.stringify(provenCallerKeysOf(req(payer, { mppTempoSender: "0xabc" }))) === JSON.stringify(["ip:203.0.113.7"]), "and a sender a header names");
    ok(JSON.stringify(provenCallerKeysOf(req(payer), { creditsKeyId: "k-123" })) === JSON.stringify(["credits:k-123", "ip:203.0.113.7"]), "control: a credits key the request verified is counted, beside its address");
    ok(JSON.stringify(provenCallerKeysOf(req(payer, { cdnUnproven: true }))) === JSON.stringify(["anonymous"]), "an edge request with no proof of its client is the one anonymous caller");
    ok(JSON.stringify(provenCallerKeysOf(req(payer, { cdnUnproven: true }), { creditsKeyId: "k-123" })) === JSON.stringify(["credits:k-123"]), "a verified credits key behind such an edge is counted alone");
    ok(holdKeysOf([`payer:${payer}`, "tempo:0xabc", "ip:203.0.113.7"]).join() === "ip:203.0.113.7,net:203.0.113.0/24", "a hold leaves out keys no paywall verified (payer, sender), whoever passes them");
    ok(holdKeysOf([`payer:${payer}`]).join() === "anonymous", "a hold named by a payer alone is the anonymous caller");
    // The exploit's shape: one address, a new made-up payer on every poll.
    const b = createReadBudget({ maxBytes: 512 * MB });
    const mine = [];
    for (let i = 0; i < 40; i++) {
      const h = readHold(b, { id: `job:forged-${i}`, who: provenCallerKeysOf(req(`0x${i.toString(16).padStart(40, "0")}`)) });
      if (h.grow(31 * MB)) mine.push(h); else h.release();
    }
    ok(mine.length === 4 && b.view().heldBytes <= b.view().shareBytes, `one address naming a new made-up payer on every poll holds one share (${mine.length} of 40 results, ${Math.round(b.view().heldBytes / MB)} MB of ${b.view().shareBytes / MB} MB)`);
    const newcomer = readHold(b, { id: "job:newcomer", who: provenCallerKeysOf({ ip: "198.51.100.4", headers: {} }) });
    ok(newcomer.grow(40 * MB), "control: another network's poll of its own result is answered");
    // One credits key read from two networks is one party under its key.
    const c1 = readHold(b, { id: "job:c1", who: provenCallerKeysOf({ ip: "192.0.2.10", headers: {} }, { creditsKeyId: "k-9" }) });
    const c2 = readHold(b, { id: "job:c2", who: provenCallerKeysOf({ ip: "100.64.5.10", headers: {} }, { creditsKeyId: "k-9" }) });
    ok(c1.grow(100 * MB) && !c2.grow(100 * MB), "a verified credits key's reads from two networks share its one share");
    for (const h of [...mine, newcomer, c1, c2]) h.release();
    ok(b.view().heldBytes === 0, "every hold gives back its bytes");
  } finally { if (saved === undefined) delete process.env.FREE_MODE; else process.env.FREE_MODE = saved; }
  const { readFileSync } = await import("node:fs");
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const readers = { "async-jobs.js": src("async-jobs.js"), "credits-jobs.js": src("credits-jobs.js"), "mcp-http.js": src("mcp-http.js") };
  for (const [f, text] of Object.entries(readers)) {
    const holds = text.match(/readHold\([^\n]*\)/g) || [];
    ok(holds.length === 1 && /who: provenCallerKeysOf\(req/.test(holds[0]) && !/admissionCallerOf/.test(text), `${f}: its read hold is counted under provenCallerKeysOf, never admissionCallerOf`);
  }
  ok(/creditsLoopback && typeof req\.mcpCreditsGrant\?\.keyId === "string" \? req\.mcpCreditsGrant\.keyId : null/.test(readers["mcp-http.js"]), "mcp-http.js: a task read names a credits key only from the sign-in the request carried");
}

// ---- 7b5. a record is loaded once, and never uncounted -----------------------------
// Before: the copy of a record was shared only once a hold existed, and a hold
// opened before the read only when the store's per-process size hint knew the
// result; after a restart none did, so 24 polls of one 40 MB result loaded 24
// copies (967 MB of heap against 40 MB counted) and 48 aborted the process, and
// 40 distinct such results polled at once held 2168 MB against 1000 MB counted.
// Now reads of one job share its load while it is in flight, hold or no hold;
// a read whose size the store does not know holds the largest record's size
// before it loads, set to the record's own size once read; and the store keeps
// each result's size beside it, so a restart still knows it.
// Controls: distinct jobs load each; a known size holds that size and no more;
// a small record holds nothing once read.
{
  const { createReadBudget, readHold, jsonBytesOf, storeHintOf, provisionalBytesOf } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const b = createReadBudget({ maxBytes: 512 * MB });
  let loads = 0;
  const rec = { status: "completed", result: { v: "x".repeat(2 * MB) } };
  const loader = async () => { loads++; await sleep(50); return rec; };
  const polls = Array.from({ length: 12 }, (_, i) => readHold(b, { id: "job:one", who: [`ip:10.9.${i}.1`] }));
  const got = await Promise.all(polls.map((h) => h.load(loader)));
  ok(loads === 1 && got.every((r) => r === rec), `twelve reads of one job with no hold yet load its record once (${loads} load, one copy)`);
  ok(b.view().loading === 0, "the load is dropped once it settles");
  await polls[0].load(loader);
  ok(loads === 2, "control: a read after it settled, with no hold, loads afresh");
  let distinct = 0;
  await Promise.all(["job:d1", "job:d2", "job:d3"].map((id) => readHold(b, { id, who: ["ip:10.9.0.1"] }).load(async () => { distinct++; await sleep(20); return null; })));
  ok(distinct === 3, "control: reads of distinct jobs load each");
  for (const h of polls) h.release();

  const big = { status: "completed", result: { v: "x".repeat(40 * MB) } };
  const P = provisionalBytesOf();
  ok(P >= maxOf(Object.values(C.JOB_ANSWER_MAX_BYTES)) + C.JOB_RECORD_ENVELOPE_BYTES, `the provisional size is the largest record a job route keeps (${Math.round(P / MB)} MB)`);
  const pb = createReadBudget({ maxBytes: 512 * MB });
  const p1 = readHold(pb, { id: "job:p1", who: ["ip:10.8.0.1"] });
  ok(p1.reserve(null, P) && pb.view().heldBytes === P, "a read whose size the store does not know holds the largest record's size before it loads");
  const r1 = await p1.load(async () => big);
  ok(p1.fit(jsonBytesOf(r1.result), r1) && pb.view().heldBytes === jsonBytesOf(big.result), `once read, its hold is the record's own size (${Math.round(pb.view().heldBytes / MB)} MB)`);
  const p1b = readHold(pb, { id: "job:p1", who: ["ip:10.8.9.1"] });
  ok(p1b.reserve(null, P) && pb.view().heldBytes === jsonBytesOf(big.result) && (await p1b.load(async () => { throw new Error("loaded twice"); })) === big, "another read of it joins that hold and its copy: no second provisional hold, no second load");
  const p2 = readHold(pb, { id: "job:p2", who: ["ip:10.8.1.1"] });
  const held1 = pb.view().heldBytes;
  ok(p2.reserve(null, P) && pb.view().heldBytes === held1 + P, "a second unknown record holds its provisional size too");
  await p2.load(async () => ({ status: "working" }));
  ok(p2.fit(0) && pb.view().heldBytes === held1, "control: once read, a small record holds nothing");
  const p3 = readHold(pb, { id: "job:p3", who: ["ip:10.8.2.1"] });
  ok(p3.reserve(5 * MB, P) && pb.view().heldBytes === held1 + 5 * MB, "control: a read whose size the store knows holds that size, never the provisional one");
  const p4 = readHold(pb, { id: "job:p4", who: ["ip:10.8.3.1"] });
  ok(p4.reserve(0, P) && pb.view().heldBytes === held1 + 5 * MB, "control: a record the store knows is small holds nothing");
  for (const h of [p1, p1b, p2, p3, p4]) h.release();
  ok(pb.view().heldBytes === 0 && pb.view().jobs === 0, "every hold gives back its bytes");
  // Distinct unknown records from distinct networks: past the hard bound a read is refused before it loads.
  const qb = createReadBudget({ maxBytes: 512 * MB });
  const qs = [];
  for (let i = 0; i < 40; i++) { const h = readHold(qb, { id: `job:q${i}`, who: [`ip:10.7.${i}.1`] }); if (h.reserve(null, P)) qs.push(h); else h.release(); }
  ok(qs.length === Math.floor(qb.view().hardBytes / P) && qb.view().heldBytes <= qb.view().hardBytes, `40 unknown records polled at once: ${qs.length} are held before they load, the rest refused before any load (${Math.round(qb.view().heldBytes / MB)} MB of ${Math.round(qb.view().hardBytes / MB)} MB)`);
  for (const h of qs) h.release();
  ok(storeHintOf({ resultBytesHint: () => null }, "x") === null && storeHintOf({}, "x") === null && storeHintOf({ resultBytesHint: () => { throw new Error("x"); } }, "x") === null && storeHintOf({ resultBytesHint: () => 0 }, "x") === 0 && storeHintOf({ resultBytesHint: () => 7 }, "x") === 7, "a store's hint is a size it knows, else null (unknown)");

  // The store: a size it made or read survives a restart, kept beside the result.
  const sdir = join(dir, "hints");
  const s1 = createTaskStore({ dir: sdir, label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true });
  const t = s1.create({ slug: "v1-videos" });
  ok(s1.resultBytesHint(t.taskId) === 0, "a record the store made, with no result yet, is known small");
  s1.complete(t.taskId, { video: { base64: "A".repeat(3 * MB) } });
  const size = s1.resultBytesHint(t.taskId);
  ok(size >= 3 * MB && s1.get(t.taskId).resultBytes === size, `its result's size is known and kept beside it (${size} bytes)`);
  const s2 = createTaskStore({ dir: sdir, label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true });
  ok(s2.resultBytesHint(t.taskId) === size, "after a restart the store still knows it");
  ok(s2.resultBytesHint("f".repeat(48)) === null, "an id it never saw is unknown, so its read holds the provisional size");
  ok(s2.largestResultBytes >= P - C.JOB_RECORD_ENVELOPE_BYTES && provisionalBytesOf(s2) >= s2.largestResultBytes, "the store names the largest record it keeps");
  // An async job poll after the restart holds the size before it reads.
  const express = (await import("express")).default;
  const { createAsyncJobs } = await import("../src/async-jobs.js");
  const jb = createReadBudget({ maxBytes: 512 * MB });
  let seenAtLoad = -1;
  const wrapped = { ...s2, get: (id) => { seenAtLoad = jb.view().heldBytes; return s2.get(id); }, resultBytesHint: s2.resultBytesHint, largestResultBytes: s2.largestResultBytes };
  const jobs = createAsyncJobs({ port: 1, store: wrapped, asyncRouteOf: () => null, readBudget: jb, log: () => {} });
  const app = express();
  app.get("/api/jobs/:id", jobs.statusHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${t.taskId}`);
    const j = await r.json();
    ok(r.status === 200 && j.result?.video?.base64?.length === 3 * MB && seenAtLoad === size, `a poll after the restart held the result's size before it read the record (${seenAtLoad} bytes)`);
    seenAtLoad = -1;
    const u = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${"e".repeat(48)}`);
    ok(u.status === 404 && seenAtLoad === -1, "a poll of an id the store has no record of reads no whole record, and is a 404");
    // Text past ASCII is held at what it takes on the wire, not its character count.
    const cjk = s2.create({ slug: "research" });
    s2.complete(cjk.taskId, { body: { text: "\u6f22".repeat(2 * MB) } });
    const openWas = jb.open; let opened = 0;
    jb.open = (hid, who, n) => { opened = n; return openWas(hid, who, n); };
    wrapped.resultBytesHint = () => null; wrapped.resultSizeOf = () => null;
    const fitWas = jb.fit; jb.fit = (e, n) => { opened = n; return fitWas(e, n); };
    await (await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${cjk.taskId}`)).arrayBuffer();
    jb.open = openWas; jb.fit = fitWas;
    ok(opened >= 6 * MB, `a result of 2 M three-byte characters is held at its wire size (${opened} bytes)`);
    // A job that finished between its size read (working: 0) and its record's
    // read holds its result's size before that read.
    wrapped.resultBytesHint = () => 0;
    const raced = await (await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${t.taskId}`)).json();
    ok(raced.status === "completed" && raced.result?.video?.base64?.length === 3 * MB && seenAtLoad === size, `a poll of a job that finished after its size was read holds the result's size before it reads the record (${seenAtLoad} bytes)`);
    const w = await s2.create({ slug: "v1-videos" });
    seenAtLoad = -1;
    const working = await (await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${w.taskId}`)).json();
    ok(working.status === "working" && seenAtLoad === -1, "control: a working job is answered from its state, its record never read whole");
    await waitUntil(() => jb.view().heldBytes === 0, { deadlineMs: 3_000, stepMs: 20 });
    ok(jb.view().heldBytes === 0, "and both give their holds back");
  } finally { server.close(); }
}

// ---- 7b6. a size the store cannot tell is never a neighbor's refusal --------------
// Before: a poll whose size the store did not know held the largest record's
// size (about 87 MB) against its caller's share, so one stalled 45 MB read in
// a /24 made a neighbor's status poll of its own tiny working job answer 503
// job_read_busy. Now the store reads the size without the result first
// (resultSizeOf: a working or small record holds nothing), and a hold the
// size of which is still unknown (that read failed) counts in the budget but
// meets the share only once the record's own size is known. A load that
// never returns is given up at a deadline: its reads answer busy and hold
// nothing. Controls: an unknown-size large result is still counted at its
// size; a known size holds exactly that; a lone caller reads a result larger
// than the budget; the share still refuses a neighbor's large result.
{
  const { createReadBudget, readHold, storeSizeOf, provisionalBytesOf } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  const P = provisionalBytesOf();
  const b = createReadBudget({ maxBytes: 512 * MB });
  const v = () => b.view();
  const attacker = readHold(b, { id: "job:big45", who: ["ip:203.0.113.7"] });
  ok(attacker.reserve(45 * MB, P), "a stalled reader in a /24 holds its own 45 MB result");
  const victim = readHold(b, { id: "job:tiny", who: ["ip:203.0.113.99"] });
  ok(victim.reserve(null, P) && v().heldBytes === 45 * MB + P && v().busyShare === 0, `a neighbor's poll whose size is unknown is held provisionally in the budget, never refused for its share (${Math.round(v().heldBytes / MB)} MB held)`);
  const more = readHold(b, { id: "job:big45b", who: ["ip:203.0.113.8"] });
  ok(more.reserve(45 * MB, P) && more.release() === undefined, "a provisional hold is not counted under the caller's networks: another 45 MB read in that /24 stays inside its share");
  ok(victim.fit(0) && v().heldBytes === 45 * MB, "once read, the neighbor's working job holds nothing");
  victim.release();
  const unknownBig = readHold(b, { id: "job:unknownbig", who: ["ip:198.51.100.3"] });
  ok(unknownBig.reserve(null, P) && unknownBig.fit(40 * MB) && v().heldBytes === 85 * MB, "control: an unknown-size large result is still counted at its own size once read");
  const nearShare = readHold(b, { id: "job:near", who: ["ip:203.0.113.50"] });
  ok(nearShare.reserve(null, P) && !nearShare.fit(100 * MB) && v().heldBytes === 85 * MB, "control: the share meets a provisional hold at its record's own size (a neighbor's 100 MB result past it is refused, holding nothing)");
  nearShare.release();
  const known = readHold(b, { id: "job:known", who: ["ip:192.0.2.77"] });
  ok(known.reserve(5 * MB, P) && v().heldBytes === 90 * MB, "control: a known size holds exactly that size");
  for (const h of [attacker, unknownBig, known]) h.release();
  ok(v().heldBytes === 0 && v().keys === 0 && v().jobs === 0, "every hold gives back its bytes");
  const lone = readHold(b, { id: "job:huge", who: ["ip:10.0.0.9"] });
  ok(lone.reserve(null, P) && lone.fit(700 * MB) && v().heldBytes === 700 * MB, "control: a lone caller reads a result larger than the whole budget");
  lone.release();
  // The size read: the store's hint, else its read without the result, else unknown.
  const calls = [];
  ok(await storeSizeOf({ resultBytesHint: () => 7, resultSizeOf: () => { calls.push(1); return 9; } }, "x") === 7 && calls.length === 0, "a size the store knows is used without a read");
  ok(await storeSizeOf({ resultBytesHint: () => null, resultSizeOf: async () => 9 }, "x") === 9, "else the store's read of it without the result");
  ok(await storeSizeOf({ resultBytesHint: () => null, resultSizeOf: async () => { throw new Error("down"); } }, "x") === null && await storeSizeOf({ resultBytesHint: () => null }, "x") === null, "a failed or missing size read is unknown");
  // The file store reads a record's size without loading it.
  const fdir = join(dir, "sizes");
  const fs1 = createTaskStore({ dir: fdir, label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true });
  const fs2 = createTaskStore({ dir: fdir, label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true }); // another process, booted first
  const t = fs1.create({ slug: "v1-videos" });
  fs1.complete(t.taskId, { video: { base64: "B".repeat(2 * MB) } });
  ok(fs2.resultBytesHint(t.taskId) === null && fs2.resultSizeOf(t.taskId) >= 2 * MB, `a store that did not see the record reads its size from the file (${fs2.resultSizeOf(t.taskId)} bytes)`);
  ok(fs2.resultSizeOf("d".repeat(48)) === 0, "and an id with no record is 0");
  const meta = fs2.getMeta(t.taskId);
  ok(meta?.status === "completed" && !("result" in meta) && fs2.get(t.taskId)?.result?.video?.base64?.length === 2 * MB, "getMeta answers the record's state without its result");
  // The file store keeps a record's state apart from its result (`<id>.meta`):
  // a state read parses that small file, never the result. Before: getMeta
  // was get() with the result dropped after, so tasks/cancel, tasks/update
  // and a credits replay's link each parsed the whole record (a 60 MB record:
  // 40 ms of the loop per read).
  {
    const { readdirSync, unlinkSync, writeFileSync, readFileSync, utimesSync } = await import("node:fs");
    const mdir = join(dir, "state-files");
    const m1 = createTaskStore({ dir: mdir, label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true });
    const big = m1.create({ slug: "v1-videos" });
    m1.complete(big.taskId, { video: { base64: "S".repeat(8 * MB) } });
    const work = m1.create({ slug: "v1-videos" });
    const gone = m1.create({ slug: "v1-videos" });
    m1.complete(gone.taskId, { video: { base64: "G".repeat(2 * MB) } });
    ok(readdirSync(mdir).filter((f) => f.endsWith(".meta")).length === 3, "each record has its state file beside it");
    const m2 = createTaskStore({ dir: mdir, label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true }); // after a restart: nothing cached
    const parse0 = JSON.parse;
    let longest = 0;
    const spy = (fn) => { longest = 0; JSON.parse = function (text, ...rest) { longest = Math.max(longest, String(text).length); return parse0.call(JSON, text, ...rest); }; try { return fn(); } finally { JSON.parse = parse0; } };
    const st0 = m2.metaStats();
    const gm = spy(() => m2.getMeta(big.taskId));
    ok(gm?.status === "completed" && !("result" in gm) && gm.resultBytes >= 8 * MB && longest < 64 * 1024, `getMeta of a finished 8 MB record reads its state file, never the record (largest parse ${longest} characters)`);
    ok(spy(() => m2.cancel(big.taskId)) === true && longest < 64 * 1024 && m2.get(big.taskId)?.status === "completed", `tasks/cancel of it acks from its state, never parsing its result (largest parse ${longest})`);
    ok(spy(() => m2.update(big.taskId, { stage: "x" })) === false && longest < 64 * 1024, `tasks/update of it is refused from its state, never parsing its result (largest parse ${longest})`);
    ok(spy(() => m2.settle(big.taskId, { status: "failed" })) === false && longest < 64 * 1024, `a late settle of it is refused from its state (largest parse ${longest})`);
    ok(spy(() => m2.activeCount()) === 1 && longest < 64 * 1024, `the live count reads states only (largest parse ${longest})`);
    ok(spy(() => m2.sweep()) && longest < 64 * 1024, `a sweep reads states only (largest parse ${longest})`);
    ok(spy(() => m2.remove(gone.taskId)) === "removed" && longest < 64 * 1024 && m2.get(gone.taskId) === "expired", `an early removal reads the state only, and the record then reads expired (largest parse ${longest})`);
    const st1 = m2.metaStats();
    ok(st1.reads > st0.reads && st1.rebuilds === st0.rebuilds, `every one of those came from a state file (${st1.reads - st0.reads} state reads, ${st1.rebuilds - st0.rebuilds} record reads)`);
    ok(spy(() => m2.update(work.taskId, { stage: "rendering" })) === true && m2.getMeta(work.taskId)?.stage === "rendering", "control: a working record takes progress, and its state says so");
    ok(m2.cancel(work.taskId) === true && m2.getMeta(work.taskId)?.status === "cancelled" && m2.get(work.taskId)?.status === "cancelled", "control: a working record is canceled, in its record and its state");
    // A record from before state files: read once, then its state is kept.
    unlinkSync(join(mdir, `${big.taskId}.meta`));
    const legacy = spy(() => m2.getMeta(big.taskId));
    const firstParse = longest;
    const again = spy(() => m2.getMeta(big.taskId));
    ok(legacy?.status === "completed" && firstParse >= 8 * MB && again?.status === "completed" && longest < 64 * 1024 && readdirSync(mdir).includes(`${big.taskId}.meta`), `a record with no state file is read whole once (${firstParse} characters), and gains one: the next read parses ${longest}`);
    // A state file older than its record (a write cut between the two), even
    // one that names the record's size: not read.
    const recFile = join(mdir, `${big.taskId}.json`);
    const text = readFileSync(recFile, "utf8");
    const same = text.replace('"slug":"v1-videos"', '"slug":"v1-videox"'); // the same size
    writeFileSync(recFile, same, { mode: 0o600 });
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(mdir, `${big.taskId}.meta`), past, past);
    const rb0 = m2.metaStats().rebuilds;
    ok(same.length === text.length && m2.getMeta(big.taskId)?.slug === "v1-videox" && m2.metaStats().rebuilds === rb0 + 1, "a state file older than its record is not read, even at the record's size: the record is, and its state rewritten");
    // A state file that names another size of record: not read.
    const metaFile = join(mdir, `${big.taskId}.meta`);
    const mf = JSON.parse(readFileSync(metaFile, "utf8"));
    writeFileSync(metaFile, JSON.stringify({ ...mf, recordBytes: mf.recordBytes + 1, meta: { ...mf.meta, status: "working" } }), { mode: 0o600 });
    ok(m2.getMeta(big.taskId)?.status === "completed", "a state file that names another record size is not read");
    // A state file whose record is gone is swept.
    unlinkSync(recFile);
    m2.sweep();
    ok(!readdirSync(mdir).includes(`${big.taskId}.meta`) && m2.getMeta(big.taskId) === null, "a state file whose record is gone is removed by the sweep");
  }
  // A load that never returns.
  const db = createReadBudget({ maxBytes: 512 * MB, loadDeadlineMs: 150 });
  const stuck = readHold(db, { id: "job:stuck", who: ["ip:10.6.0.1"] });
  ok(stuck.reserve(null, P) && db.view().heldBytes === P, "a read of a record whose store hangs holds its provisional size");
  let finish, stuckLoads = 0;
  const hang = () => { stuckLoads++; return new Promise((r) => { finish = r; }); };
  const e = await stuck.load(hang).then(() => null, (x) => x);
  ok(e?.loadTimedOut === true && db.view().loadsTimedOut === 1, "its read is answered busy at the deadline");
  stuck.release();
  ok(db.view().loading === 1 && db.view().heldBytes === P && db.view().loadsPinned === 1, `the store read itself is still running, so the load stays in flight and the job's hold stays held (${Math.round(db.view().heldBytes / MB)} MB, ${db.view().loading} load)`);
  const again = readHold(db, { id: "job:stuck", who: ["ip:10.6.9.1"] });
  ok(again.reserve(null, P) && db.view().heldBytes === P, "a new read of that job joins its hold: nothing more is held");
  // At once: settled before half the deadline has passed.
  const joined = await Promise.race([again.load(hang).then(() => "loaded", (x) => (x?.loadTimedOut ? "busy" : "error")), new Promise((r) => setTimeout(() => r("waited"), 75))]);
  again.release();
  ok(joined === "busy" && stuckLoads === 1, `and joins the running read, answered busy at once: no second read starts (${joined}, ${stuckLoads} store read)`);
  finish({ status: "completed", result: { v: "x".repeat(2 * MB) } });
  await waitUntil(() => db.view().loading === 0 && db.view().heldBytes === 0, { deadlineMs: 3_000, stepMs: 10 });
  ok(db.view().loading === 0 && db.view().heldBytes === 0 && db.view().jobs === 0, "once the store read settles, its late answer is dropped and the hold given back");
  const later = readHold(db, { id: "job:stuck", who: ["ip:10.6.0.1"] });
  ok(later.reserve(0, P) && (await later.load(() => { stuckLoads++; return "fresh"; })) === "fresh" && stuckLoads === 2, "control: a read after it settled loads the record afresh");
  later.release();
  const express = (await import("express")).default;
  const { createAsyncJobs } = await import("../src/async-jobs.js");
  let finishHttp, httpLoads = 0;
  const jobs = createAsyncJobs({ port: 1, store: { get: () => { httpLoads++; return new Promise((r) => { finishHttp = r; }); }, resultBytesHint: () => null }, asyncRouteOf: () => null, readBudget: db, log: () => {} });
  const app = express();
  app.get("/api/jobs/:id", jobs.statusHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/jobs/${"c".repeat(48)}`;
    const r = await fetch(url);
    const body = await r.json();
    ok(r.status === 503 && body.error === "job_read_busy" && r.headers.get("retry-after") === "5", `a poll whose store read never returns answers 503 with Retry-After at the deadline (${r.status} ${body.error})`);
    const r2 = await fetch(url);
    ok(r2.status === 503 && httpLoads === 1 && db.view().heldBytes === P, `a second poll joins the running read and answers busy: one store read, one hold (${httpLoads} reads, ${Math.round(db.view().heldBytes / MB)} MB)`);
    finishHttp(null);
    await waitUntil(() => db.view().heldBytes === 0 && db.view().loading === 0, { deadlineMs: 3_000, stepMs: 20 });
    ok(db.view().heldBytes === 0 && db.view().loading === 0, "and holds nothing once the read settles");
  } finally { server.close(); }
}

// ---- 7b7. a job that finishes between its size read and its load -----------------
// The size read says a job is still working (no result, nothing to hold), and
// the job finishes before its record is loaded: the load reads a finished
// large result with no hold. Its size is held as soon as it is read, against
// the budget and the caller's share, before anything is kept or sent: a poll
// the budget or the share cannot hold answers 503 with Retry-After and keeps
// nothing. Control: with room, the poll is answered, holding the result's size.
{
  const { createReadBudget } = await import("../src/job-read-budget.js");
  const express = (await import("express")).default;
  const { createAsyncJobs } = await import("../src/async-jobs.js");
  const MB = 1024 * 1024;
  const at = Date.now();
  const id = "e".repeat(48);
  const done = { taskId: id, status: "completed", slug: "v1-videos", createdAt: new Date(at).toISOString(), lastUpdatedAt: new Date(at).toISOString(), createdAtMs: at, ttlMs: 3600e3, result: { video: { base64: "R".repeat(20 * MB) } } };
  const budget = createReadBudget({ maxBytes: 64 * MB }); // a share of 16 MB
  const opened = [];
  const open0 = budget.open;
  budget.open = (hid, who, n) => { const e = open0(hid, who, n); opened.push({ n, keys: e?.keys || null, ok: Boolean(e) }); return e; };
  let loads = 0, heldAtLoad = -1;
  // Its size read: working (0). Its load: finished.
  const store = { resultBytesHint: () => null, resultSizeOf: async () => 0, get: async () => { loads++; heldAtLoad = budget.view().heldBytes; return done; } };
  const jobs = createAsyncJobs({ port: 1, store, asyncRouteOf: () => null, readBudget: budget, log: () => {} });
  const app = express();
  app.get("/api/jobs/:id", jobs.statusHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/jobs/${id}`;
    const ctl = await fetch(url);
    const cj = await ctl.json();
    const first = opened.at(-1);
    ok(ctl.status === 200 && cj.result?.video?.base64?.length === 20 * MB && heldAtLoad === 0 && first?.ok && first.n >= 20 * MB, `control: a poll whose size read said working loads with no hold, then holds the finished result's size before it answers (${Math.round((first?.n || 0) / MB)} MB, held at load ${heldAtLoad})`);
    const keys = first?.keys || [];
    await waitUntil(() => budget.view().heldBytes === 0, { deadlineMs: 3_000, stepMs: 20 });
    // The budget: spent by others.
    const hog = budget.take(10_000 * MB);
    const busy1 = await fetch(url);
    const b1 = await busy1.json();
    hog();
    ok(busy1.status === 503 && busy1.headers.get("retry-after") === "5" && b1.error === "job_read_busy" && !("result" in b1), `with the budget spent, that poll is refused once its record is read: 503 with Retry-After, no result sent (${busy1.status})`);
    // The share: the same caller already holds most of it.
    const mine = budget.open("job:mine", keys, 15 * MB);
    const busy2 = await fetch(url);
    const b2 = await busy2.json();
    ok(mine && busy2.status === 503 && busy2.headers.get("retry-after") === "5" && b2.error === "job_read_busy" && budget.view().busyShare >= 1, `with its caller's share held (${keys.join(" ")}: 15 of 16 MB), that poll is refused for its share: 503 with Retry-After, no result sent`);
    budget.leave(mine);
    ok(budget.view().heldBytes === 0 && budget.view().jobs === 0, "and neither refused poll keeps its record or a hold");
  } finally { server.close(); }
}

// ---- 7c. a poll that stops reading -----------------------------------------------
// Before: a poll whose reader stopped taking the answer held its place in the
// budget for as long as it stayed open, so one owner's unread polls of its own
// results (40 MB and 30 MB, 14 polls) held the whole 512 MB budget and another
// caller's poll of its own 4 MB result answered 503 job_read_busy until they
// closed. Now its polls share one hold per job, the other caller is answered
// at once, and a poll that takes nothing within the drain deadline is cut off
// and gives its hold back. Control: a lone caller then reads its largest result whole.
{
  const net = await import("node:net");
  const express = (await import("express")).default;
  const { createAsyncJobs } = await import("../src/async-jobs.js");
  const { createReadBudget } = await import("../src/job-read-budget.js");
  const MB = 1024 * 1024;
  const at = Date.now();
  const recOf = (id, mb) => ({ taskId: id, status: "completed", slug: "v1-videos", createdAt: new Date(at).toISOString(), lastUpdatedAt: new Date(at).toISOString(), createdAtMs: at, ttlMs: 3600e3, result: { video: { base64: "A".repeat(mb * MB) } } });
  const A = "a".repeat(48), Cj = "c".repeat(48), B = "b".repeat(48);
  const recs = { [A]: recOf(A, 40), [Cj]: recOf(Cj, 30), [B]: recOf(B, 4) };
  const budget = createReadBudget();
  const jstub = { get: async (id) => recs[id] || null, resultBytesHint: (id) => (recs[id] ? recs[id].result.video.base64.length : 0) };
  const jobs = createAsyncJobs({ port: 1, store: jstub, asyncRouteOf: () => null, readBudget: budget, readPace: { graceMs: 1500, minBytesPerSecond: 64 * 1024 * 1024 }, log: () => {} });
  const app = express();
  app.get("/api/jobs/:id", jobs.statusHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port;
  const stalled = [];
  try {
    for (let i = 0; i < 14; i++) {
      const sock = net.connect(port, "127.0.0.1");
      sock.on("error", () => {});
      const J = i === 13 ? Cj : A;
      sock.on("connect", () => { sock.write(`GET /api/jobs/${J} HTTP/1.1\r\nHost: x\r\n\r\n`); sock.pause(); });
      stalled.push(sock);
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 300));
    const held = budget.view();
    ok(held.jobs === 2 && held.heldBytes < 80 * MB, `14 unread polls of two jobs hold one copy of each (${held.jobs} holds, ${Math.round(held.heldBytes / MB)} MB)`);
    const t0 = Date.now();
    const rb = await fetch(`http://127.0.0.1:${port}/api/jobs/${B}`);
    const jb = await rb.json();
    ok(rb.status === 200 && jb.result?.video?.base64?.length === 4 * MB && Date.now() - t0 < 1500, `another caller's poll of its own result is answered at once (${rb.status})`);
    await waitUntil(() => budget.view().heldBytes === 0, { deadlineMs: 6_000, stepMs: 100 });
    ok(budget.view().heldBytes === 0 && budget.view().jobs === 0, `polls that take nothing within the drain deadline are cut off and give their hold back (held ${budget.view().heldBytes})`);
    const ra = await fetch(`http://127.0.0.1:${port}/api/jobs/${A}`);
    const ja = await ra.json();
    ok(ra.status === 200 && ja.result?.video?.base64?.length === 40 * MB, "control: a lone caller then reads its largest result whole");
  } finally { for (const x of stalled) x.destroy(); server.close(); }
}

// ---- 7d. a large result is reserved only once the paid route starts -----------
// Before: an async job reserved its result's memory (69 to 261 MB) when the
// request arrived, before its payment was read, so a payment-shaped header the
// gate then refused held that reservation for as long as the refusal took. Now
// the job only checks the budget then, and reserves once its paid route starts
// (the payment verified: the "running" progress). Control: a run that starts
// reserves its whole result, and gives it back when it ends.
// Then: runs made together (each checked while nothing was reserved) all
// reserved when they started, so ten v1-videos jobs held 1929 MB against the
// 1024 MB budget. Now the route asks the ticket before its handler
// (admitJobRunStart) and a run past the budget is refused 503 there, before
// its settle point, reserving nothing.
{
  const express = (await import("express")).default;
  const { createAsyncJobs } = await import("../src/async-jobs.js");
  const { progressMiddleware, reportHandlerStarted, admitJobRunStart, PROGRESS_HEADER } = await import("../src/job-progress.js");
  const tstore = createTaskStore({ dir: join(dir, "ticket"), label: "async-jobs", origin: ORIGIN, log: () => {}, onChargedFailure: async () => true });
  const input = { prompt: "a clip", seconds: 4 };
  const want = C.jobResultHeapBytes("v1-videos", input);
  const seen = [];
  const route = { ran: 0, refusedAtStart: 0, hold: null };
  const fetchImpl = async (_url, { headers, body }) => {
    const mine = { before: C.jobResultReserved() };
    seen.push(mine);
    await new Promise((r) => setTimeout(r, 150)); // the gate reading the payment
    if (JSON.parse(body).refuse) { mine.refused = C.jobResultReserved(); return new Response(JSON.stringify({ error: "payment_invalid" }), { status: 402, headers: { "content-type": "application/json" } }); }
    const fake = { headers: { [PROGRESS_HEADER]: headers[PROGRESS_HEADER] } };
    progressMiddleware()(fake, {}, () => {});
    // As src/server.js: the job's admission, then the handler (and its settle point).
    if (!admitJobRunStart(fake)) { route.refusedAtStart++; mine.refusedAtStart = C.jobResultReserved(); return new Response(JSON.stringify({ error: "busy" }), { status: 503, headers: { "content-type": "application/json", "retry-after": "30" } }); }
    reportHandlerStarted(fake);
    route.ran++;
    mine.started = C.jobResultReserved();
    if (route.hold) await route.hold;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const jobs = createAsyncJobs({ port: 1, store: tstore, asyncRouteOf: () => ({ slug: "v1-videos", price: "$0.75" }), fetchImpl, maxPerIp: 64, log: () => {} }); // one test address: the per-client cap is not what is read here
  const app = express();
  app.use(express.json());
  app.use(jobs.middleware);
  app.post("/v1/videos", (req, res) => res.status(500).json({ error: "not reached" }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const fakePayment = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {} })).toString("base64");
  const post = (b) => fetch(`http://127.0.0.1:${server.address().port}/v1/videos`, { method: "POST", headers: { "content-type": "application/json", prefer: "respond-async", "payment-signature": fakePayment }, body: JSON.stringify(b) });
  try {
    const r0 = C.jobResultReserved();
    const refused = await post({ ...input, refuse: true });
    ok(refused.status === 202, `a call with a payment-shaped header becomes a job (${refused.status})`);
    await waitUntil(() => seen[0] && "refused" in seen[0], { deadlineMs: 10_000, stepMs: 20 });
    ok(seen[0]?.before === r0 && seen[0]?.refused === r0, `a job whose payment the route refuses reserves nothing while it is read (${seen[0]?.refused - r0} bytes)`);
    const started = await post(input);
    ok(started.status === 202, "control: a paid job is made the same way");
    await waitUntil(() => seen[1] && "started" in seen[1], { deadlineMs: 10_000, stepMs: 20 });
    ok(seen[1]?.before === r0 && seen[1]?.started === r0 + want, `control: once its route starts it reserves its whole result (${Math.round((seen[1]?.started - r0) / 1048576)} MB)`);
    await waitUntil(() => C.jobResultReserved() === r0, { deadlineMs: 10_000, stepMs: 20 });
    ok(C.jobResultReserved() === r0, "and gives it back when the run ends");
    // Spent by started runs, a new call is still refused before anything runs.
    const hold = [];
    for (let i = 0; i < 20; i++) { const x = C.reserveJobResult("v1-videos", input); if (!x) break; hold.push(x); }
    const busy = await post(input);
    ok(busy.status === 503 && (await busy.json()).error === "async_busy" && seen.length === 2, "control: while started runs hold the budget a new call is refused before it runs");
    for (const x of hold) x();
    await waitUntil(() => C.jobResultReserved() === r0, { deadlineMs: 10_000, stepMs: 20 });

    // A burst made together: every job is checked while nothing is reserved.
    let open; route.hold = new Promise((r) => { open = r; });
    route.ran = 0; route.refusedAtStart = 0;
    const budget = C.JOB_LARGE_RESULT_BUDGET_DEFAULT_MB * 1048576;
    const fits = Math.floor(budget / want);
    const seen0 = seen.length;
    // Ten paid runs, and two whose payments the route refuses, made together.
    const bodies = [...Array(10).fill(input), { ...input, refuse: true }, { ...input, refuse: true }];
    const burst = await Promise.all(bodies.map((b) => post(b).then(async (r) => { await r.arrayBuffer(); return r.status; })));
    await waitUntil(() => route.ran + route.refusedAtStart === 10 && seen.slice(seen0).filter((x) => "refused" in x).length === 2, { deadlineMs: 10_000, stepMs: 20 });
    const peak = C.jobResultReserved() - r0;
    ok(burst.every((x) => x === 202), `twelve jobs made together are all made (${burst.join(",")})`);
    ok(route.ran === fits && route.refusedAtStart === 10 - fits && peak <= budget, `only the runs the budget holds start; the rest are refused before their handler (${route.ran} started, ${route.refusedAtStart} refused, ${Math.round(peak / 1048576)} MB of ${budget / 1048576} MB)`);
    ok(seen.slice(seen0).filter((x) => "refusedAtStart" in x).every((x) => x.refusedAtStart - r0 <= peak) && peak === route.ran * want, "a run refused at its start reserves nothing: what is held is the started runs' own");
    ok(seen.slice(seen0).filter((x) => "refused" in x).length === 2, "the two refused payments take no room: the budget's runs all start beside them");
    open();
    await waitUntil(() => C.jobResultReserved() === r0, { deadlineMs: 10_000, stepMs: 20 });
    ok(C.jobResultReserved() === r0, "control: the started runs give their reservations back when they end");
  } finally { server.close(); }
  // Both kinds of job hand their ticket to the route, and the route asks it
  // before its handler (the HTTP job end to end: scripts/test-async-jobs.js).
  const { readFileSync } = await import("node:fs");
  const srcOf = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  for (const f of ["async-jobs.js", "mcp-http.js"]) ok(/registerProgressSink\([^\n]*\{ admit: \(\) => resultTicket\.start\(\) \}\);/.test(srcOf(f)), `${f}: the job's ticket is the route's admission`);
  const srv = serverSource();
  const at = srv.indexOf("if (!admitJobRunStart(req)) throw"), started = srv.indexOf("reportHandlerStarted(req);"), handler = srv.indexOf("tool.handler(input, req)");
  ok(at > 0 && at < started && started < handler, "the route asks it before the handler starts (and so before its settle point)");
}

rmSync(dir, { recursive: true, force: true });
console.log(`\njob result ceiling: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
