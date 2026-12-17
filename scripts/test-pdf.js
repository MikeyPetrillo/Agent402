// Unit-test the PDF transforms on in-memory buffers (no network — the fetch
// layer is SSRF-guarded and tested separately). Covers the new pdf-* tools.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { PDFDocument } from "pdf-lib";
import { oursMs } from "./lib/ours-clock.js";
import zlib from "node:zlib";
import { pdfInfo, mergePdfs, extractPages, rotatePdf, imagesToPdf, parsePages } from "../src/tools/pdf-kit.js";
import { withPdfInputs, pdfInputsHeld, PDF_INPUTS_MAX_BYTES, PDF_INPUTS_HELD_MAX_BYTES, runPdfOp, pdfPoolState, PDF_WORKERS_MAX, PDF_QUEUE_MAX } from "../src/tools/pdf-offthread.js";
import { serverSource } from "./lib/server-source.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };

async function makePdf(pageCount, title) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  for (let i = 0; i < pageCount; i++) doc.addPage([300, 400]);
  return Buffer.from(await doc.save());
}
const png1x1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6390afeafe0f0004040224a90c68430000000049454e44ae426082",
  "hex"
);

const a = await makePdf(3, "Doc A");
const b = await makePdf(2, "Doc B");

const info = await pdfInfo(a);
if (info.pages !== 3 || info.title !== "Doc A") fail(`pdf-info wrong: ${JSON.stringify(info)}`);
console.log("pdf-info ✓ (3 pages, title)");

// A read reports the document's own metadata. pdf-lib stamps itself as
// Creator/Producer and the dates as now on load unless told not to, so every
// PDF used to read as made by pdf-lib a moment ago.
{
  const doc = await PDFDocument.create();
  doc.addPage([300, 400]);
  doc.setCreator("Fixture Writer");
  doc.setProducer("Fixture Press");
  doc.setCreationDate(new Date("2020-01-02T03:04:05Z"));
  const own = await pdfInfo(Buffer.from(await doc.save({ updateFieldAppearances: false })));
  if (own.creator !== "Fixture Writer" || own.producer !== "Fixture Press") fail(`pdf-info overwrote creator/producer: ${JSON.stringify(own)}`);
  if (own.created !== "2020-01-02T03:04:05.000Z") fail(`pdf-info overwrote the creation date: ${own.created}`);
  console.log("pdf-info ✓ (reports the document's own creator, producer and date)");
}

const merged = await mergePdfs([a, b]);
if (merged.pages !== 5) fail(`pdf-merge wrong: ${merged.pages}`);
if ((await PDFDocument.load(Buffer.from(merged.pdfBase64, "base64"))).getPageCount() !== 5) fail("merged base64 did not reload as 5 pages");
console.log("pdf-merge ✓ (3+2 → 5, base64 reloads)");

const ex = await extractPages(a, "1-2");
if (ex.pages !== 2) fail(`pdf-extract-pages wrong: ${ex.pages}`);
console.log("pdf-extract-pages ✓ (1-2 → 2 pages)");

const rot = await rotatePdf(a, 90);
const rotDoc = await PDFDocument.load(Buffer.from(rot.pdfBase64, "base64"));
if (rotDoc.getPage(0).getRotation().angle !== 90) fail("pdf-rotate did not apply 90°");
console.log("pdf-rotate ✓ (90° applied, reloads)");

const i2p = await imagesToPdf([png1x1, png1x1]);
if (i2p.pages !== 2) fail(`images-to-pdf wrong: ${i2p.pages}`);
console.log("images-to-pdf ✓ (2 PNGs → 2 pages)");

// images-to-pdf holds a call's PNG pixels together to IMAGES_TO_PDF_MAX_PNG_PIXELS.
// Twenty 40 MP PNGs of zeros (154 KB each) were decoded one after another,
// about 750 MB held, until the 20 s deadline answered 422. The bound sits just
// above what finishes inside the deadline, so the call is refused 413 from the
// headers, before any decode, in the handler and again in the transform.
{
  // A w x h RGBA PNG of zeros, deflated a row at a time (the raw picture is never held).
  const pngOf = async (w, h) => {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); td.copy(out, 4); out.writeUInt32BE(crc(td), 8 + data.length); return out; };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    const def = zlib.createDeflate({ level: 9 });
    const z = [];
    def.on("data", (d) => z.push(d));
    const ended = new Promise((r) => def.on("end", r));
    const row = Buffer.alloc(1 + w * 4);
    for (let y = 0; y < h; y++) if (!def.write(row)) await new Promise((r) => def.once("drain", r));
    def.end();
    await ended;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", Buffer.concat(z)), chunk("IEND", Buffer.alloc(0))]);
  };
  const big = await pngOf(6300, 6300);
  const tool = (await import("../src/tools/pdf-kit.js")).PDF_TOOLS.find((t) => t.slug === "images-to-pdf");
  const attempt = async (fn) => { const t0 = performance.now(); try { const r = await fn(); return { r, ms: performance.now() - t0 }; } catch (e) { return { e, ms: performance.now() - t0 }; } };
  // The transform: twenty 40 MP pages, a short deadline so the old code is cut off quickly.
  const viaOp = await attempt(() => runPdfOp("imagesToPdf", Array.from({ length: 20 }, () => big), [], { timeoutMs: 3000 }));
  if (viaOp.e?.statusCode !== 413 || !/million pixels together/.test(viaOp.e.message) || viaOp.ms > 2500) fail(`images-to-pdf transform: 20 PNGs of 40 MP should be refused 413 before decoding (got ${viaOp.e ? `${viaOp.e.statusCode} ${viaOp.e.message}` : "an answer"} in ${Math.round(viaOp.ms)} ms)`);
  const { IMAGES_TO_PDF_MAX_PNG_PIXELS: CAP, assertImagesToPdfPixels } = await import("../src/tools/pdf-ops.js");
  if (!(CAP > 0 && Number.isFinite(CAP))) fail(`images-to-pdf: a finite PNG pixel bound (${CAP})`);
  // The route's handler, inline images: just past the bound, refused before the transform.
  const overCount = Math.floor(CAP / (6300 * 6300)) + 1;
  const inline = Array.from({ length: Math.min(20, overCount) }, () => `data:image/png;base64,${big.toString("base64")}`);
  const viaRoute = await attempt(() => tool.handler({ images: inline }));
  if (viaRoute.e?.statusCode !== 413 || !/million pixels together/.test(viaRoute.e.message) || viaRoute.ms > 2500) fail(`images-to-pdf: ${inline.length} inline 40 MP PNGs (${(inline.length * 6300 * 6300 / 1e6).toFixed(0)} MP) should be refused 413 up front (got ${viaRoute.e ? `${viaRoute.e.statusCode} ${viaRoute.e.message}` : "an answer"} in ${Math.round(viaRoute.ms)} ms)`);
  // Controls: ten 12 MP phone-size PNGs are inside the bound (headers only),
  // ten 2 MP screenshots convert, and JPEG pages are never counted.
  const head1 = (await pngOf(1, 1)).subarray(0, 33);
  const twelve = Array.from({ length: 10 }, () => Buffer.from(head1));
  for (const b of twelve) { b.writeUInt32BE(4000, 16); b.writeUInt32BE(3000, 20); }
  if (assertImagesToPdfPixels(twelve) !== 120_000_000) fail("images-to-pdf: ten 12 MP PNGs are counted at 120 million pixels and admitted");
  const jpegHead = Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex");
  if (assertImagesToPdfPixels([...twelve, ...Array.from({ length: 20 }, () => jpegHead)]) !== 120_000_000) fail("images-to-pdf: JPEG pages are not counted");
  const shot = await pngOf(1920, 1080);
  const ten = await attempt(() => tool.handler({ images: Array.from({ length: 10 }, () => shot.toString("base64")) }));
  if (ten.r?.pages !== 10) fail(`images-to-pdf: ten 1920x1080 PNG screenshots should convert (got ${ten.e ? `${ten.e.statusCode} ${ten.e.message}` : JSON.stringify(ten.r).slice(0, 80)})`);
  // Each page's decoded pixels go before the next page is decoded: held until
  // the save, seven 40 MP pages took 1.1 GB outside the worker's heap limit.
  const { PDFDocument } = await import("pdf-lib");
  const { PDF_OPS } = await import("../src/tools/pdf-ops.js");
  const embedPng = PDFDocument.prototype.embedPng, seen = [], heldAtDecode = [];
  PDFDocument.prototype.embedPng = async function (...x) { heldAtDecode.push(seen.filter((i) => i.embedder).length); const i = await embedPng.apply(this, x); seen.push(i); return i; };
  try { await PDF_OPS.imagesToPdf([shot, shot, shot]); } finally { PDFDocument.prototype.embedPng = embedPng; }
  if (heldAtDecode.join() !== "0,0,0") fail(`images-to-pdf: an earlier page's decoded pixels are held while the next is decoded (${heldAtDecode.join()})`);
  console.log(`images-to-pdf ✓ (PNG pixels per call bounded at ${CAP / 1e6} million: 20x40 MP refused 413 in ${Math.round(viaOp.ms)} ms, ${inline.length} inline in ${Math.round(viaRoute.ms)} ms; ten screenshots convert in ${Math.round(ten.ms)} ms)`);
}

// parsePages + validation
if (JSON.stringify(parsePages("1-3,5", 10)) !== JSON.stringify([0, 1, 2, 4])) fail("parsePages wrong");
let threw = false;
try { parsePages("9", 3); } catch { threw = true; }
if (!threw) fail("parsePages should reject out-of-range");
try { await rotatePdf(a, 45); fail("rotate should reject 45°"); } catch {}
try { await pdfInfo(Buffer.from("not a pdf")); fail("pdfInfo should reject non-PDF"); } catch {}
console.log("validation ✓ (ranges, bad angle, non-PDF rejected)");

// Decompression bound and the event loop. A small object stream that inflates
// to hundreds of MB is refused with a 422 from the worker's decode cap, while
// the main thread's loop stays free; the type name is also written with a
// #-escape, which pdf-lib decodes, to show the cap does not depend on it.
function objStmBomb(mb, typeName) {
  const header = "1 0 ";
  const comp = zlib.deflateSync(Buffer.concat([Buffer.from(header), Buffer.alloc(mb * 1048576, 0x20), Buffer.from("null")]), { level: 9 });
  return Buffer.concat([
    Buffer.from("%PDF-1.7\n2 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj\n3 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n"),
    Buffer.from(`4 0 obj\n<< /Type /${typeName} /N 1 /First ${header.length} /Filter /FlateDecode /Length ${comp.length} >>\nstream\n`),
    comp, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 2 0 R >>\n%%EOF\n"),
  ]);
}
for (const typeName of ["ObjStm", "Obj#53tm"]) {
  const bomb = objStmBomb(200, typeName);
  // Gaps read on the ours clock: the smaller of a gap's wall length and the time the thread had a core inside it.
  let worst = 0, last = performance.now(), lastOurs = oursMs();
  const iv = setInterval(() => { const n = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(n - last, c - lastOurs)); last = n; lastOurs = c; }, 5);
  let err = null;
  try { await pdfInfo(bomb); } catch (e) { err = e; }
  clearInterval(iv);
  if (!err || err.statusCode !== 422 || !/decode past/.test(err.message)) fail(`${typeName} bomb (${bomb.length} bytes) should be refused 422 by the decode cap (got ${err ? `${err.statusCode} ${err.message}` : "an answer"})`);
  if (worst >= 150) fail(`${typeName} bomb held the event loop ${Math.round(worst)} ms (bound 150)`);
}
// The deadline terminates a job that overruns it.
try { await runPdfOp("info", [a], [], { timeoutMs: 1 }); fail("a job past its deadline should be refused"); }
catch (e) { if (e.statusCode !== 422 || !/longer than/.test(e.message)) fail(`deadline refusal should be 422 (got ${e.statusCode} ${e.message})`); }
console.log("bounds ✓ (inflation bomb refused off-thread, deadline enforced)");

{
  // At most PDF_WORKERS_MAX workers at once; PDF_QUEUE_MAX more wait; the rest
  // answer 503 at once, and every slot is returned afterwards.
  const n = PDF_WORKERS_MAX + PDF_QUEUE_MAX + 3;
  const refusals = [];
  const calls = Array.from({ length: n }, () => runPdfOp("info", [a]).then(() => "ok", (e) => { refusals.push(e); return e.statusCode; }));
  const busy = pdfPoolState();
  if (busy.running !== PDF_WORKERS_MAX || busy.waiting !== PDF_QUEUE_MAX) fail(`pool while saturated: ${JSON.stringify(busy)}`);
  const out = await Promise.all(calls);
  if (out.filter((x) => x === "ok").length !== PDF_WORKERS_MAX + PDF_QUEUE_MAX || out.filter((x) => x === 503).length !== 3) fail(`saturated pool answers: ${out.join(",")}`);
  if (!refusals.every((e) => e.statusCode === 503 && e.retryAfter === 5 && e.shed === true)) fail("a busy refusal carries Retry-After 5 and the shed mark (never a tool failure)");
  const src = serverSource();
  if ((src.match(/if \(err\?\.shed === true[^)]*\) res\.locals\.shed = true;/g) || []).length !== 2) fail("both tool error responders mark a shed refusal for the failure monitor");
  const after = pdfPoolState();
  if (after.running !== 0 || after.waiting !== 0) fail(`slots not returned: ${JSON.stringify(after)}`);
  console.log(`pool ✓ (${PDF_WORKERS_MAX} running, ${PDF_QUEUE_MAX} queued, the rest 503; slots returned)`);
}
// The inputs of a call that reads several documents are counted from the first read.
{
  const MB = 1024 * 1024, doc = (mb) => ({ length: mb * MB }); // the count reads a length only
  const refusal = async (p) => { try { await p; return null; } catch (e) { return e; } };
  let loads = 0;
  const over = await refusal(withPdfInputs(async (read) => { for (let i = 0; i < 20; i++) await read(async () => { loads++; return doc(20); }, 20 * MB); }));
  if (over?.statusCode !== 413 || loads !== PDF_INPUTS_MAX_BYTES / (20 * MB) || pdfInputsHeld() !== 0) fail(`twenty 20 MB inputs are refused 413 before the sixth read (${over?.statusCode}, ${loads} reads, ${pdfInputsHeld()} held)`);
  let open; const gate = new Promise((r) => { open = r; });
  const calls = Array.from({ length: 2 }, () => withPdfInputs(async (read) => { for (let i = 0; i < 5; i++) await read(async () => doc(20), 20 * MB); await gate; return "ok"; }));
  await new Promise((r) => setTimeout(r, 50));
  if (pdfInputsHeld() !== PDF_INPUTS_HELD_MAX_BYTES / 2) fail(`two full calls hold their inputs while they run (${pdfInputsHeld() / MB} MB)`);
  const own = await refusal(withPdfInputs((read) => read(async () => doc(1), 20 * MB), { waitMs: 50 }));
  const waited = withPdfInputs((read) => read(async () => doc(1), 20 * MB));
  if (own?.statusCode !== 503 || own.shed !== true) fail(`a caller holding its share is answered busy (${own?.statusCode})`);
  open();
  if ((await waited).length !== MB) fail("a read that finds no room is served once there is some");
  const small = await Promise.all(Array.from({ length: 40 }, () => withPdfInputs(async (read) => { for (let i = 0; i < 2; i++) await read(async () => { await new Promise((r) => setTimeout(r, 5)); return { length: 1024 }; }, 20 * MB); return "ok"; })));
  if (small.some((x) => x !== "ok")) fail("forty small merges at once are all served");
  if ((await Promise.all(calls)).some((x) => x !== "ok") || pdfInputsHeld() !== 0) fail("the bytes are given back when the calls end");
  // Bytes the call holds already are counted, and every key its caller carries.
  let seen = 0;
  const heldBig = await refusal(withPdfInputs(async (read) => { await read.hold(60 * MB); seen = pdfInputsHeld(); await read.hold(50 * MB); }));
  if (seen !== 60 * MB || heldBig?.statusCode !== 413 || pdfInputsHeld() !== 0) fail("bytes a call holds already count against its bound");
  const { runAsCallerOf } = await import("../src/dispatch-caller.js");
  const as = (wallet, fn) => runAsCallerOf({ headers: { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453", scheme: "exact" }, payload: { authorization: { from: wallet } } })).toString("base64") }, ip: "198.51.100.9" }, fn);
  let free; const until = new Promise((r) => { free = r; });
  const full = (w) => as(w, () => withPdfInputs(async (read) => { for (let i = 0; i < 5; i++) await read(async () => doc(20), 20 * MB); await until; }));
  const two = [full(`0x${"a1".repeat(20)}`), full(`0x${"a2".repeat(20)}`)];
  await new Promise((r) => setTimeout(r, 50));
  const third = await refusal(as(`0x${"a3".repeat(20)}`, () => withPdfInputs((read) => read(async () => doc(1), 20 * MB), { waitMs: 50 })));
  if (third?.statusCode !== 503) fail(`a third wallet on one address finds its address's share taken (${third?.statusCode})`);
  free(); await Promise.all(two);
  const { withPdfPixels, pdfPixelsHeld, PDF_PIXELS_HELD_MAX } = await import("../src/tools/pdf-offthread.js");
  let go; const goes = new Promise((r) => { go = r; });
  const big = withPdfPixels(300e6, () => goes), tiny = withPdfPixels(10e6, async () => "ok");
  const second = await refusal(withPdfPixels(300e6, async () => "ok", { waitMs: 50 })), queued = withPdfPixels(300e6, async () => "ok");
  if (second?.statusCode !== 503 || (await tiny) !== "ok" || pdfPixelsHeld() > PDF_PIXELS_HELD_MAX) fail("two calls at the pixel bound never decode together, and a small one still runs");
  go(); await big;
  if ((await queued) !== "ok" || pdfPixelsHeld() !== 0) fail("a call waiting for pixel room runs once there is some");
  // A large call that waits for room goes ahead of small ones that came later, once half its wait is used.
  {
    const hold = (ms) => () => new Promise((r) => setTimeout(() => r("ok"), ms));
    let stop = false;
    const stream = Promise.all(Array.from({ length: 3 }, async (_, i) => { await new Promise((r) => setTimeout(r, i * 30)); while (!stop) await withPdfPixels(100e6, hold(90)); }));
    await new Promise((r) => setTimeout(r, 40));
    const large = await refusal(withPdfPixels(300e6, async () => "ok", { waitMs: 1500 }));
    stop = true; await stream;
    if (large || pdfPixelsHeld() !== 0) fail(`a large call is served while small ones keep coming (${large?.statusCode})`);
  }
  // One caller's run of large calls: another caller's small call starts at
  // once, and its large one is next when room frees, ahead of every call the
  // first has waiting (it was refused 503 each time).
  {
    const A = "198.51.100.21", B = "198.51.100.22", ran = [];
    const run = (ip, name, n, ms) => runAsCallerOf({ headers: {}, ip }, () => withPdfPixels(n, async () => { ran.push(name); await new Promise((r) => setTimeout(r, ms)); return "ok"; }, { waitMs: 3000 }));
    let stop = false;
    const loops = Array.from({ length: 6 }, async (_, i) => { await new Promise((r) => setTimeout(r, i * 10)); while (!stop) await refusal(run(A, "a", 288e6, 150)); });
    await new Promise((r) => setTimeout(r, 400));
    let slowest = 0;
    for (let i = 0; i < 4; i++) { const t0 = performance.now(); if (await refusal(run(B, "small", 64, 0))) fail("another caller's small call is served beside a run of large ones"); slowest = Math.max(slowest, performance.now() - t0); await new Promise((r) => setTimeout(r, 60)); }
    if (slowest > 100) fail(`another caller's small call waits for no large one (${Math.round(slowest)} ms)`);
    for (let i = 0; i < 3; i++) {
      const from = ran.length;
      if (await refusal(run(B, "b", 300e6, 10))) fail("another caller's large call is served beside a run of large ones");
      const before = ran.slice(from).indexOf("b");
      if (before > 1) fail(`another caller's large call is next when room frees (${before} of the first caller's went before it)`);
    }
    stop = true; await Promise.all(loops);
    if (pdfPixelsHeld() !== 0) fail("the pixel room is given back");
  }
  // Ten merges of three 13 MB documents at once from one caller: each holds
  // what it read while it waits, and the oldest always has room to finish.
  {
    const slow = (ms) => new Promise((r) => setTimeout(r, ms));
    let peak = 0;
    const merge = () => withPdfInputs(async (read) => {
      for (let i = 0; i < 3; i++) await read(async () => { await slow(5); peak = Math.max(peak, pdfInputsHeld()); return doc(13); }, 20 * MB);
      read.done(); await slow(20); return "ok";
    }, { waitMs: 3000 });
    const out = await Promise.all(Array.from({ length: 10 }, () => merge().catch((e) => e.statusCode)));
    if (out.some((x) => x !== "ok") || peak > PDF_INPUTS_HELD_MAX_BYTES / 2 || pdfInputsHeld() !== 0) fail(`ten mid-size merges at once are all served inside the caller's share (${out.join()}, peak ${peak / MB} MB)`);
    // Callers that share nothing but the total: forty at once, twenty wallets at twenty addresses.
    const away = (n, fn) => runAsCallerOf({ headers: {}, ip: `203.0.113.${n}` }, fn);
    peak = 0;
    const many = await Promise.all(Array.from({ length: 40 }, (_, i) => away(1 + (i % 20), () => merge().catch((e) => e.statusCode))));
    if (many.some((x) => x !== "ok") || peak > PDF_INPUTS_HELD_MAX_BYTES || pdfInputsHeld() !== 0) fail(`forty merges from twenty callers are all served inside the total (${many.join()}, peak ${peak / MB} MB)`);
  }
  const broke = await refusal(withPdfInputs((read) => read(async () => { throw new Error("no such host"); }, 20 * MB)));
  if (broke?.message !== "no such host" || pdfInputsHeld() !== 0) fail("a read that fails gives its bytes back");
  console.log("multi-document inputs ✓ (413 over the call's bound, 503 over the caller's share, given back)");
}
console.log("\nPDF toolkit: all assertions passed");
process.exit(0);
