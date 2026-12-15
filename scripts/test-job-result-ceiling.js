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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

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
const MEDIA_IN_JSON = /b64_json|"encoding":"base64"|data:(image|video|audio)\//;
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
  ok(Object.keys(C.JOB_ANSWER_MAX_BYTES).every((s) => jobRoutes.some((e) => e.slug === s)), "every slug the ceiling table names is a listed job route (no stale row)");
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
    else documented.push({ slug: e.slug, kind: "image", upscale: Array.isArray(props.upscale?.enum) ? Math.max(...props.upscale.enum) : null });
  }
} finally { srv?.child?.kill?.(); }

ok(C.JOB_ANSWER_MAX_BYTES["v1-videos"] >= C.base64Bytes(C.VIDEO_CLIP_MAX_BYTES), "a video job's ceiling is the clip bound in base64, the size the download refuses past");
ok(C.JOB_ANSWER_MAX_BYTES["v1-images-pro"] >= C.base64Bytes(C.JOB_IMAGE_MAX_SIDE ** 2 * 4), "an image job's ceiling covers an uncompressed RGBA bitmap at the largest side");
const pub = taskRetentionPublic();
ok(pub.maxSize === "8 MB" && pub.mediaMaxBytes >= C.jobResultCeilingBytes("v1-videos") && /MB$/.test(pub.mediaMaxSize), `/privacy states both sizes the store keeps (${pub.maxSize}, ${pub.mediaMaxSize})`);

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
  const total = STEADY_MB + jobsMb + IDEM_LARGE_MEMORY_DEFAULT_MB * REPLAY_COPIES;
  ok(IDEM_LARGE_MEMORY_DEFAULT_MB === 96, `the replay store's large bytes in flight default to ${IDEM_LARGE_MEMORY_DEFAULT_MB} MB`);
  ok(total < OLD_SPACE_MB, `steady ${STEADY_MB.toFixed(0)} + job results ${jobsMb.toFixed(0)} + replay ${IDEM_LARGE_MEMORY_DEFAULT_MB * REPLAY_COPIES} = ${total.toFixed(0)} MB, under the ${OLD_SPACE_MB} MB old space`);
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
  ok(videos.length === 4 && images.length >= 2, `every media job route is read with its documented maximum (videos: ${videos.map((d) => `${d.slug}:${d.seconds ?? "fixed"}`).join(", ")}; images: ${images.map((d) => `${d.slug}:${d.upscale ? `x${d.upscale}` : "none"}`).join(", ")})`);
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
  const largest = Math.max(...Object.values(C.JOB_ANSWER_MAX_BYTES));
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
    // their status: an admitted read holds its place while its answer waits on
    // the socket.
    reads = 0;
    const answers = await Promise.all(Array.from({ length: N }, () => fetch(`${base}/api/jobs/${t.taskId}`)));
    const statuses = answers.map((r) => r.status);
    const okCount = statuses.filter((s) => s === 200).length, busyCount = statuses.filter((s) => s === 503).length;
    ok(okCount >= 1 && busyCount >= 1 && okCount + busyCount === N, `${N} polls at once: ${okCount} read, ${busyCount} told to retry, none another status (${statuses.join(",")})`);
    ok(okCount <= Math.floor(128 / 60), `no more reads are admitted at once than the budget holds (${okCount})`);
    const busy = answers.filter((r) => r.status === 503);
    ok(busy.every((r) => r.headers.get("retry-after") === String(JOB_READ_BUSY_RETRY_SECONDS) && /no-store/.test(r.headers.get("cache-control") || "")), "each busy answer carries Retry-After and no-store");
    const busyBody = await busy[0].json();
    ok(busyBody.error === "job_read_busy" && busyBody.retryAfterSeconds === JOB_READ_BUSY_RETRY_SECONDS && /kept/.test(busyBody.hint), "the busy answer says to retry and that the result is kept");
    ok(reads === okCount, `a refused poll reads nothing from the store (${reads} reads for ${okCount} admitted)`);
    const docs = [];
    for (const r of answers.filter((x) => x.status === 200)) {
      ok(!r.headers.get("content-length") && /chunked/i.test(r.headers.get("transfer-encoding") || ""), "an admitted read is written in slices, never built whole");
      docs.push(await r.json());
    }
    ok(docs.every((d) => d.status === "completed" && d.result?.body?.data?.[0]?.b64_json?.length === b64Len), "every admitted read delivers the whole result");
    const v = budget.view();
    ok(v.peakBytes <= 128 * MB && v.heldBytes === 0, `the budget was never passed and is free once the answers are written (peak ${Math.round(v.peakBytes / MB)} MB)`);
    const again = await fetch(`${base}/api/jobs/${t.taskId}`);
    const doc = await again.json();
    ok(again.status === 200 && doc.result?.body?.data?.[0]?.b64_json?.length === b64Len, "the result stays for the next poll");
    // A caller that leaves mid-answer gives its place back.
    const ac = new AbortController();
    const cut = await fetch(`${base}/api/jobs/${t.taskId}`, { signal: ac.signal });
    const reader = cut.body.getReader();
    await reader.read();
    ac.abort();
    for (let i = 0; i < 100 && budget.view().heldBytes > 0; i++) await new Promise((r) => setTimeout(r, 10));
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

rmSync(dir, { recursive: true, force: true });
console.log(`\njob result ceiling: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
