// What an image carries beside its picture (a color profile, text, the further
// frames of an animation) costs a decoder bounded memory and time on every tool
// that decodes a caller's image, and never gets the image refused:
//   1. src/tools/image-headers.js hands each decoder the picture alone, and the
//      same bytes when there is nothing to leave out;
//   2. an image with an ordinary color profile answers as it always did;
//   3. a PNG's image data is the picture its header declares, no less and no
//      more: every valid layout decodes as before, a whole picture with stray
//      bytes after it still decodes, and any other data is refused before a
//      decoder reads it. A JPEG
//      with more scans than any encoder writes is refused too;
//   4. each tool's peak memory on such a file stays near its peak on the plain
//      one. Each case runs in a process of its own, so one case's peak never
//      hides another's.
// Needs the eng OCR language data (scripts/fetch-tessdata.js). Offline.
//   node scripts/test-image-metadata-bounds.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const MB = 1024 * 1024;
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length); crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
};
function png(extra = [], side = 64, after = []) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(side, 0); ihdr.writeUInt32BE(side, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc(side <= 64 ? (side * 3 + 1) * side : 1000);
  if (side <= 64) for (let i = 0; i < rows.length; i++) rows[i] = i % (side * 3 + 1) ? (i * 7) & 255 : 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), ...extra, chunk("IDAT", zlib.deflateSync(rows)), ...after, chunk("IEND", Buffer.alloc(0))]);
}
const profileChunk = (profile) => chunk("iCCP", Buffer.concat([Buffer.from("ICC Profile\0\0", "latin1"), zlib.deflateSync(profile, { level: 9 })]));
function profileOf(bytes) { // an RGB profile header, and the rest as given
  const p = Buffer.alloc(Math.max(132, bytes));
  p.writeUInt32BE(p.length, 0); p.write("mntrRGB XYZ ", 12, "latin1"); p.write("acsp", 36, "latin1");
  return p;
}
const text = (type, n, size) => {
  const head = type === "zTXt" ? "\0\0" : "\0\x01\0\0\0", data = zlib.deflateSync(Buffer.alloc(size, 65), { level: 9 });
  return Array.from({ length: n }, (_, i) => chunk(type, Buffer.concat([Buffer.from(`k${i}${head}`, "latin1"), data])));
};
function animation(side) {
  const actl = Buffer.alloc(8), fctl = Buffer.alloc(26), seq = Buffer.alloc(4);
  actl.writeUInt32BE(1, 0); fctl.writeUInt32BE(side, 4); fctl.writeUInt32BE(side, 8); fctl.writeUInt16BE(1, 20); fctl.writeUInt16BE(10, 22); seq.writeUInt32BE(1, 0);
  return [chunk("acTL", actl), chunk("fcTL", fctl), chunk("fdAT", Buffer.concat([seq, zlib.deflateSync(Buffer.alloc(1000))]))];
}
function gif(side, frames) {
  const viaJimp = createRequire(createRequire(import.meta.url).resolve("jimp"));
  const { GifWriter } = createRequire(viaJimp.resolve("@jimp/js-gif"))("omggif");
  const out = Buffer.alloc(4 * MB), w = new GifWriter(out, side, side, { palette: [0, 0xffffff] });
  w.addFrame(0, 0, side, side, new Uint8Array(side * side));
  const one = out.subarray(0, w.end()), head = 13 + 6; // header, two-color table
  return Buffer.concat([one.subarray(0, head), ...Array(frames).fill(one.subarray(head, one.length - 1)), Buffer.from([0x3b])]);
}

const pngOf = (w, h, depth, color, interlace, data, extra = []) => {
  const ihdr = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, depth, color, 0, 0, interlace]); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), ...extra, chunk("IDAT", data), chunk("IEND", Buffer.alloc(0))]);
};
/** A progressive gray JPEG of one first scan and `n` that carry no detail. */
function jpegOfScans(n) {
  const side = 64, blocks = (side / 8) ** 2;
  const seg = (m, d) => { const l = Buffer.from([0xff, m, 0, 0]); l.writeUInt16BE(d.length + 2, 2); return Buffer.concat([l, Buffer.from(d)]); };
  const table = (id, symbol) => seg(0xc4, [id, 1, ...Array(15).fill(0), symbol]);
  const detail = Buffer.concat([seg(0xda, [1, 1, 0, 1, 63, 0]), Buffer.from(Array(blocks / 8).fill(0))]); // one end-of-block bit each
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xdb, [0, ...Array(64).fill(1)]), seg(0xc2, [8, 0, side, 0, side, 1, 1, 0x11, 0]),
    table(0x00, 0), table(0x10, 0), seg(0xda, [1, 1, 0, 0, 0, 0]), Buffer.alloc(blocks / 8), ...Array(n).fill(detail), Buffer.from([0xff, 0xd9])]);
}

const halfOf = (b) => b.subarray(0, b.length >> 1);
const resize = async (buffer) => (await import("../src/tools/image-pool.js")).runImageOffThread({ op: "resize", buffer, params: { width: 32 } });
const ocr = async (buffer) => (await import("../src/tools/ocr-kit.js")).OCR_TOOLS[0].handler({ image: buffer.toString("base64") });
const toPdf = async (buffer) => (await import("../src/tools/pdf-kit.js")).imagesToPdf([buffer]);

// name: [run, the plain file, the file under test, the refusal it gets if any]
const CASES = {
  "image tools: PNG color profile": [resize, () => png(), () => png([profileChunk(profileOf(300 * MB))])],
  "image-ocr: PNG compressed text": [ocr, () => png(), () => png(text("zTXt", 45, 7 * MB))],
  "image-ocr: PNG compressed international text": [ocr, () => png(), () => png(text("iTXt", 45, 7 * MB))],
  "image-ocr: GIF with further images": [ocr, () => gif(4000, 1), () => gif(4000, 30)],
  "images-to-pdf: animated PNG": [toPdf, () => png(), () => png(animation(12000))],
  "images-to-pdf: PNG data past its picture": [toPdf, () => png(), () => pngOf(1, 1, 8, 2, 0, zlib.deflateSync(Buffer.alloc(200 * MB))), /inflates past the 1x1 image/],
  "images-to-pdf: PNG data cut short": [toPdf, () => png(), () => pngOf(64, 64, 8, 2, 0, halfOf(zlib.deflateSync(Buffer.from(Array.from({ length: 64 * 193 }, (_, i) => (i % 193 ? (i * i * 7919 >>> 5) & 255 : 0)))))), /damaged or cut short/],
  "image-ocr: PNG data past its picture": [ocr, () => png(), () => pngOf(8, 8, 8, 2, 0, zlib.deflateSync(Buffer.alloc(200 * MB))), /inflates past the 8x8 image/],
  "image-ocr: JPEG of many scans": [ocr, () => jpegOfScans(5), () => jpegOfScans(101), /more scans/],
  "image tools: JPEG of many scans": [resize, () => jpegOfScans(5), () => jpegOfScans(101), /more than 100 scans/],
  "images-to-pdf: PNG over the pixel cap": [toPdf, () => png(), () => png([], 12000), /source image too large/],
};

if (process.argv[2] === "--case") {
  const [run, plain, file] = CASES[process.argv[3]];
  await run(plain());
  const input = file(), before = process.resourceUsage().maxRSS, t = performance.now();
  let error = null;
  try { await run(input); } catch (e) { error = `${e.statusCode} ${e.message}`; }
  console.log(`RESULT ${JSON.stringify({ growthMb: Math.round((process.resourceUsage().maxRSS - before) / 1024), ms: Math.round(performance.now() - t), error, kb: input.length >> 10 })}`);
  process.exit(0);
}

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// ---- 1. the views -------------------------------------------------------------
const { pngDecoderView, gifFirstImageView, PNG_PROFILE_MAX_BYTES } = await import("../src/tools/image-headers.js");
if (typeof pngDecoderView === "function") {
  const plain = png(), profiled = png([profileChunk(profileOf(3000))]);
  ok(pngDecoderView(plain) === plain && pngDecoderView(plain, { profile: true }) === plain, "a PNG with nothing to leave out is handed on as it came");
  ok(pngDecoderView(profiled, { profile: true }) === profiled, "a PNG with an ordinary profile is handed on as it came where the profile is kept");
  ok(pngDecoderView(profiled).equals(plain), "the profile is left out where no pixel depends on it");
  ok(pngDecoderView(png([profileChunk(profileOf(PNG_PROFILE_MAX_BYTES))]), { profile: true }).length > plain.length, "a profile at the bound is kept");
  ok(pngDecoderView(png([profileChunk(profileOf(PNG_PROFILE_MAX_BYTES + 1))]), { profile: true }).equals(plain), "a profile past the bound is left out, the picture kept");
  const damaged = profileChunk(profileOf(3000)); damaged[damaged.length - 6] ^= 0xff;
  ok(pngDecoderView(png([damaged]), { profile: true }).equals(plain), "a profile that does not inflate cleanly is left out");
  ok(pngDecoderView(png([profileChunk(profileOf(3000)), profileChunk(profileOf(3000))]), { profile: true }).equals(profiled), "one profile is kept, not a second");
  ok(pngDecoderView(png([...text("zTXt", 2, 99), ...text("iTXt", 2, 99), ...animation(8)], 64, text("zTXt", 1, 99))).equals(plain), "text and animation chunks are left out, before and after the image data");
  const still = gif(16, 1);
  ok(gifFirstImageView(still) === still, "a one-image GIF is handed on as it came");
  ok(gifFirstImageView(gif(16, 5)).equals(still), "a GIF is cut after its first image");
  for (const b of [Buffer.alloc(0), Buffer.from("GIF89a"), plain.subarray(0, 20), still.subarray(0, 25)]) { pngDecoderView(b, { profile: true }); gifFirstImageView(b); }
  ok(true, "a file cut short is walked without an error");
} else ok(false, "image-headers.js hands decoders a bounded view");

// ---- 2. an ordinary profile answers as before ------------------------------------
{
  const { Jimp } = await import("jimp");
  const { readImage } = await import("../src/tools/image-ops.js");
  const input = png([profileChunk(profileOf(3000))]);
  const direct = await Jimp.fromBuffer(input), ours = await readImage(input);
  ok(ours.bitmap.data.equals(direct.bitmap.data), "a PNG with a color profile decodes to the same pixels");
  const out = await ours.getBuffer("image/png");
  ok(out.equals(await direct.getBuffer("image/png")) && out.includes("iCCP"), "its profile is still written to the answer");
}

// ---- 3. the image data is the picture ------------------------------------------------
{
  const { Jimp } = await import("jimp");
  const { readImage } = await import("../src/tools/image-ops.js");
  const { decodeBarcodeBuffer } = await import("../src/tools/barcode-kit.js");
  const { decodePng } = await import("../src/tools/frame-diff.js");
  const { imagesToPdf } = await import("../src/tools/pdf-kit.js");
  const W = 13, H = 11, ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
  const rowsOf = (bits, interlace, w = W, h = H) => Buffer.concat((interlace ? ADAM7 : [[0, 0, 1, 1]]).flatMap(([x0, y0, dx, dy]) => {
    const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy);
    return pw > 0 && ph > 0 ? Array.from({ length: ph }, (_, y) => Buffer.from([0, ...Array.from({ length: Math.ceil((pw * bits) / 8) }, (_, x) => (x * 37 + y * 91 + x0) & 255)])) : [];
  }));
  const palette = chunk("PLTE", Buffer.from(Array.from({ length: 768 }, (_, i) => (i * 5) & 255)));
  const layouts = [[0, [1, 2, 4, 8, 16], 1], [2, [8, 16], 3], [3, [1, 2, 4, 8], 1], [4, [8, 16], 2], [6, [8, 16], 4]];
  let same = 0; const differs = [];
  for (const [color, depths, samples] of layouts) for (const depth of depths) for (const interlace of [0, 1]) {
    const rows = rowsOf(depth * samples, interlace), extra = color === 3 ? [chunk("PLTE", Buffer.from(Array.from({ length: 3 * 2 ** depth }, (_, i) => (i * 5) & 255)))] : [];
    const z = zlib.deflateSync(rows), name = `color ${color} depth ${depth}${interlace ? " interlaced" : ""}`;
    const plain = pngOf(W, H, depth, color, interlace, z, extra);
    const want = (await Jimp.fromBuffer(plain)).bitmap.data;
    const badSum = Buffer.from(z); badSum[badSum.length - 1] ^= 0xff;
    const forms = { plain, "stray bytes after the data": pngOf(W, H, depth, color, interlace, Buffer.concat([z, Buffer.alloc(300, 7)]), extra),
      "a spare row": pngOf(W, H, depth, color, interlace, zlib.deflateSync(Buffer.concat([rows, Buffer.alloc(40)])), extra), "a damaged checksum": pngOf(W, H, depth, color, interlace, badSum, extra) };
    for (const [form, file] of Object.entries(forms)) {
      const got = await readImage(file).then((i) => i.bitmap.data, (e) => e.message);
      if (Buffer.isBuffer(got) && got.equals(want)) same++; else differs.push(`${name}, ${form}${Buffer.isBuffer(got) ? "" : `: ${got}`}`);
    }
    await imagesToPdf([plain]).catch((e) => differs.push(`${name} in a PDF: ${e.message}`));
  }
  ok(differs.length === 0 && same === 15 * 2 * 4, `every color type, bit depth and interlacing decodes to the same pixels, stray data included (${same})${differs.length ? `\n    ${differs.slice(0, 6).join("\n    ")}` : ""}`);
  ok(palette.length > 768 && (await readImage(pngOf(W, H, 8, 3, 0, zlib.deflateSync(rowsOf(8, 0)), [palette]))).width === W, "a 256-color palette decodes");

  // Data that is not the whole picture never reaches a decoder.
  const short = { "less data than the picture": zlib.deflateSync(Buffer.alloc(10)), "data cut short": zlib.deflateSync(rowsOf(24, 0, 4000, 1)).subarray(0, 60), "data that is not compressed": Buffer.alloc(50, 0xa5) };
  for (const [name, data] of Object.entries(short)) {
    const file = pngOf(4000, 1, 8, 2, 0, data), said = [];
    for (const read of [readImage, decodeBarcodeBuffer, (b) => decodePng(b)]) said.push(await (async () => read(file))().then(() => "answered", (e) => `${e.statusCode} ${e.message}`));
    ok(said.every((m) => /^400 .*damaged or cut short/.test(m)), `${name}: refused before the image tools, barcode-decode and the frame compare decode it (${[...new Set(said)].join(" | ")})`);
  }
  const { jpegFrameHeaders, assertJpegHeader } = await import("../src/tools/image-headers.js");
  assertJpegHeader(jpegOfScans(99)); // one first scan and 99 more: the most taken
  ok(jpegFrameHeaders(jpegOfScans(99)).length === 1, "a JPEG of 100 scans is taken");
}

// ---- 4. each tool's peak ----------------------------------------------------------
const GROWTH_MAX_MB = 130, MS_MAX = 5000;
for (const [name, [, , , refusal]] of Object.entries(CASES)) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--case", name], { encoding: "utf8", timeout: 120_000 });
  const m = /RESULT (.*)/.exec(r.stdout || "");
  if (!m) { ok(false, `${name}: the case ended without an answer (${String(r.stderr).slice(-200)})`); continue; }
  const { growthMb, ms, error, kb } = JSON.parse(m[1]);
  ok(refusal ? /^(400|422) /.test(error || "") && refusal.test(error) : error === null, `${name}: ${refusal ? "refused" : "answered"} (${error || "ok"})`);
  ok(growthMb < GROWTH_MAX_MB && ms < MS_MAX, `${name}: a ${kb} KB file adds under ${GROWTH_MAX_MB} MB to the plain file's peak (${growthMb} MB, ${ms} ms)`);
}

// --- the checks themselves hold one picture at a time ------------------------
{
  const { pngPicture: picture, jpegHasTooManyScans } = await import("../src/tools/image-headers.js");
  const side = 2400, row = 1 + side * 8, data = zlib.deflateSync(Buffer.alloc(side * row));
  data[data.length - 1] ^= 1; // whole rows, wrong checksum
  const file = pngOf(side, side, 16, 6, 0, data), one = side * row;
  let peak = 0, answered = 0;
  const before = process.memoryUsage().arrayBuffers;
  for (let i = 0; i < 8; i++) { if (zlib.inflateSync(picture(file).subarray(41, -16)).length === one) answered++; peak = Math.max(peak, process.memoryUsage().arrayBuffers - before - (i + 1) * one); }
  ok(answered === 8, `a whole picture with a wrong checksum is answered each time (${answered} of 8)`);
  ok(peak < 1.5 * one, `eight of them leave no picture behind each (${Math.round(peak / MB)} MB over the test's own, a picture is ${Math.round(one / MB)} MB)`);
  const headers = Buffer.alloc(4 * MB); // frame headers and nothing else
  for (let i = 2; i + 4 <= headers.length; i += 4) { headers[i] = 0xff; headers[i + 1] = 0xc0; headers[i + 3] = 2; }
  headers[0] = 0xff; headers[1] = 0xd8;
  const heap = process.memoryUsage().heapUsed;
  ok(jpegHasTooManyScans(headers) === false, "a JPEG of frame headers holds no scan");
  ok(process.memoryUsage().heapUsed - heap < 8 * MB, "counting its scans keeps none of them");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
