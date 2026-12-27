// HEIC photos on the image tools (src/tools/image-heif.js, its worker, and
// the reader in src/inline-image.js):
//   - real HEVC-coded HEIC files (a single image and a grid of tiles) decode,
//     and run through image-ocr, image-exif, image-crop, image-resize,
//     barcode-decode and images-to-pdf as inline images;
//   - image-exif reads a HEIC file's EXIF item from its boxes, no decode;
//   - a file declaring a huge canvas (its own size, a grid's output, its
//     tiles, any other image item) is refused 413 before any decoder starts;
//   - a coding this path does not decode (AV1) is a 415 that says so;
//   - a truncated or damaged file is a clean 4xx, never a crash or a 500;
//   - a decode past its deadline is answered 422 and its thread ended, and
//     the next decode still runs;
//   - the decoder's memory is held to its ceiling (a decode past it is a
//     422), and a 12 MP decode stays inside a measured RSS bound;
//   - a decode is counted at its ceiling plus the encoder's memory from its
//     declared pixels: a small file declaring a canvas whose count passes the
//     bound is refused 413 before a thread starts, the largest decode the
//     bound admits stays under its count, and two decodes whose counts do not
//     fit together run one after the other.
// HEIC decoding is off unless HEIC_DECODE=on (src/heic-switch.js); this suite
// runs with it on, and scripts/test-heic-switch.js covers it off.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.HEIC_DECODE = "on";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const throwsWith = async (fn, status, re, m) => {
  try { await fn(); ok(false, `${m} (did not throw)`); }
  catch (e) { ok(e?.statusCode === status && (!re || re.test(String(e.message))), `${m} (got ${e?.statusCode}: ${String(e?.message).slice(0, 160)})`); }
};

const heif = await import("../src/tools/image-heif.js");
const { heifLayout, heifExifBuffer, decodeHeic, heicPoolState, __setHeicWorkerForTest } = heif;
const { sniffImageFormat } = await import("../src/inline-image.js");
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const TEXT = fixture("sample-text.heic");    // 720x140, one HEVC image (the OCR fixture's text)
const PHOTO = fixture("sample-photo.heic");  // 120x80, one HEVC image with an EXIF item
const TILE = fixture("heic-tile-512.heic");  // 512x512, one HEVC image: the grids below reuse its stream
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString("base64")}`;

// --- a HEIF writer for grids built from the tile's own coded stream -----------
const box = (type, ...parts) => { const body = Buffer.concat(parts); const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, "latin1"); return Buffer.concat([h, body]); };
const full = (type, version, flags, ...parts) => { const vf = Buffer.alloc(4); vf.writeUInt32BE(((version & 255) << 24) | (flags & 0xffffff)); return box(type, vf, ...parts); };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
function kids(buf, start, end) {
  const out = [];
  for (let at = start; at + 8 <= end;) { const size = buf.readUInt32BE(at); out.push({ type: buf.toString("latin1", at + 4, at + 8), start: at, body: at + 8, end: at + size }); at += size; }
  return out;
}
/** The tile's hvcC property box and its coded stream (one iloc extent). */
function tileParts(buf) {
  const meta = kids(buf, 0, buf.length).find((b) => b.type === "meta");
  const m = kids(buf, meta.body + 4, meta.end);
  const ipco = kids(buf, m.find((b) => b.type === "iprp").body, m.find((b) => b.type === "iprp").end).find((b) => b.type === "ipco");
  const hvcC = kids(buf, ipco.body, ipco.end).find((b) => b.type === "hvcC");
  const iloc = m.find((b) => b.type === "iloc");
  const v = buf[iloc.body], sizes = buf[iloc.body + 4], base = buf[iloc.body + 5] >> 4;
  const os = sizes >> 4, ls = sizes & 15;
  const pitm = m.find((b) => b.type === "pitm");
  const primary = buf.readUInt16BE(pitm.body + 4);
  let at = iloc.body + 6; const count = buf.readUInt16BE(at); at += 2;
  const rd = (n) => { const x = n === 4 ? buf.readUInt32BE(at) : n === 2 ? buf.readUInt16BE(at) : n === 8 ? Number(buf.readBigUInt64BE(at)) : 0; at += n; return x; };
  for (let i = 0; i < count; i++) {
    const id = rd(2); if (v >= 1) rd(2); rd(2); const b0 = rd(base); const ext = rd(2);
    for (let e = 0; e < ext; e++) { const off = rd(os); const len = rd(ls); if (id === primary) return { hvcC: buf.subarray(hvcC.start, hvcC.end), stream: buf.subarray(b0 + off, b0 + off + len) }; }
  }
  throw new Error("tile stream not found");
}
const PARTS = tileParts(TILE);
/**
 * A HEIC grid of rows x columns tiles that all point at the tile's stream.
 * Options override what the file declares: outW/outH (grid output and
 * ispe), tileW/tileH (tiles' ispe), tiles (how many tiles are listed),
 * tileType, extra (more image items with a declared size).
 */
function grid({ rows, columns, outW = columns * 512, outH = rows * 512, tileW = 512, tileH = 512, tiles = rows * columns, tileType = "hvc1", primaryType = "grid", extra = null }) {
  const gridId = 1, tileIds = Array.from({ length: tiles }, (_, k) => 2 + k);
  const extraId = 2 + tiles;
  const wide = outW > 65535 || outH > 65535;
  const gridData = Buffer.concat([Buffer.from([0, wide ? 1 : 0, rows - 1, columns - 1]), wide ? Buffer.concat([u32(outW), u32(outH)]) : Buffer.concat([u16(outW), u16(outH)])]);
  const infe = (id, type) => full("infe", 2, 0, u16(id), u16(0), Buffer.from(type, "latin1"), Buffer.from([0]));
  const items = [infe(gridId, primaryType), ...tileIds.map((id) => infe(id, tileType)), ...(extra ? [infe(extraId, "hvc1")] : [])];
  const iinf = full("iinf", 0, 0, u16(items.length), ...items);
  const iref = full("iref", 0, 0, box("dimg", u16(gridId), u16(tileIds.length), ...tileIds.map(u16)));
  const ispe = (w, h) => full("ispe", 0, 0, u32(w), u32(h));
  // ipco: 1 hvcC, 2 tile ispe, 3 grid ispe, 4 extra ispe
  const ipco = box("ipco", PARTS.hvcC, ispe(tileW, tileH), ispe(outW, outH), ...(extra ? [ispe(extra.width, extra.height)] : []));
  const assoc = [[gridId, [3]], ...tileIds.map((id) => [id, [0x81, 2]]), ...(extra ? [[extraId, [0x81, 4]]] : [])];
  const ipma = full("ipma", 0, 0, u32(assoc.length), ...assoc.map(([id, ps]) => Buffer.concat([u16(id), Buffer.from([ps.length, ...ps])])));
  const iprp = box("iprp", ipco, ipma);
  const hdlr = full("hdlr", 0, 0, u32(0), Buffer.from("pict", "latin1"), Buffer.alloc(12), Buffer.from([0]));
  const pitm = full("pitm", 0, 0, u16(gridId));
  const idat = box("idat", gridData);
  const ftyp = box("ftyp", Buffer.from("heic", "latin1"), u32(0), Buffer.from("mif1heic", "latin1"));
  // iloc v1: offset 4, length 4, base 0; the grid's data in idat (method 1), the tiles at the mdat's stream.
  const build = (mdatAt) => {
    const entries = [
      Buffer.concat([u16(gridId), u16(1), u16(0), u16(1), u32(0), u32(gridData.length)]),
      ...[...tileIds, ...(extra ? [extraId] : [])].map((id) => Buffer.concat([u16(id), u16(0), u16(0), u16(1), u32(mdatAt), u32(PARTS.stream.length)])),
    ];
    const iloc = full("iloc", 1, 0, Buffer.from([0x44, 0x00]), u16(entries.length), ...entries);
    return full("meta", 0, 0, hdlr, pitm, iloc, iinf, iref, iprp, idat);
  };
  const metaLen = build(0).length;
  const mdatAt = ftyp.length + metaLen + 8;
  return Buffer.concat([ftyp, build(mdatAt), box("mdat", PARTS.stream)]);
}

// 1. Layout, read without a decode.
{
  ok(sniffImageFormat(TEXT) === "heic" && sniffImageFormat(PHOTO) === "heic", "the fixtures are sniffed as HEIC from their ftyp brand");
  const t = heifLayout(TEXT);
  ok(t.primaryType === "hvc1" && t.width === 720 && t.height === 140, `the text fixture is one HEVC image of 720x140 (${t.primaryType} ${t.width}x${t.height})`);
  const g = heifLayout(grid({ rows: 2, columns: 3 }));
  ok(g.primaryType === "grid" && g.grid.rows === 2 && g.grid.columns === 3 && g.grid.tiles.length === 6 && g.width === 1536 && g.height === 1024, `a built grid reads as 2x3 tiles, 1536x1024 (${JSON.stringify({ t: g.primaryType, r: g.grid?.rows, c: g.grid?.columns, n: g.grid?.tiles.length, w: g.width, h: g.height })})`);
  const exif = heifExifBuffer(PHOTO);
  ok(exif && exif.toString("latin1", 0, 2).match(/II|MM/), "the photo fixture's EXIF item is found and starts at its TIFF header");
}

// 2. Decodes: a single image and a grid, to PNG of the declared size.
{
  const a = await decodeHeic(TEXT, { maxPixels: 40e6 });
  const p = PNG.sync.read(a.buffer);
  ok(a.contentType === "image/png" && p.width === 720 && p.height === 140, `the text fixture decodes to a 720x140 PNG (${p.width}x${p.height})`);
  // Dark text on a light page: a real decode has both.
  let dark = 0, light = 0;
  for (let i = 0; i < p.data.length; i += 4) { const l = p.data[i] + p.data[i + 1] + p.data[i + 2]; if (l < 200) dark++; else if (l > 600) light++; }
  ok(dark > 500 && light > 50_000, `its pixels hold text on a page (${dark} dark, ${light} light)`);
  const g = await decodeHeic(grid({ rows: 2, columns: 2, outW: 1000, outH: 900 }), { maxPixels: 40e6 });
  const gp = PNG.sync.read(g.buffer);
  ok(gp.width === 1000 && gp.height === 900, `a 2x2 grid with a cropped canvas decodes to 1000x900 (${gp.width}x${gp.height})`);
  // The tile's gradient (red rises with x) repeats in the next tile column.
  const px = (x, y) => gp.data[(y * gp.width + x) * 4];
  ok(Math.abs(px(100, 100) - px(612, 100)) <= 6 && px(400, 100) > px(100, 100) + 60, `tiles land in their grid cells (${px(100, 100)}, ${px(612, 100)}, ${px(400, 100)})`);
  const j = await decodeHeic(PHOTO, { maxPixels: 40e6, output: "jpeg" });
  ok(j.contentType === "image/jpeg" && j.buffer[0] === 0xff && j.buffer[1] === 0xd8, "output: jpeg answers a JPEG");
}

// 3. Through the tools, as inline images.
{
  const { OCR_TOOLS } = await import("../src/tools/ocr-kit.js");
  const ocr = OCR_TOOLS.find((t) => t.slug === "image-ocr");
  const r = await ocr.handler({ image: dataUrl("image/heic", TEXT), lang: "eng" }, { headers: {} });
  const want = ocr.discovery.output.example.text;
  ok(typeof r.text === "string" && r.lineCount === 2 && r.text.replace(/\s+/g, " ").toLowerCase().includes(want.split("\n")[0].trim().toLowerCase().split(" ").slice(0, 2).join(" ")), `image-ocr reads the HEIC photo's text (${JSON.stringify(r.text)})`);
  const r2 = await ocr.handler({ url: dataUrl("image/heif", TEXT) }, { headers: {} });
  ok(r2.lineCount === 2, "image-ocr reads a HEIC data: URL sent where it takes a url");

  const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
  const tool = (slug) => IMAGE_TOOLS.find((t) => t.slug === slug);
  const e = await tool("image-exif").handler({ image: PHOTO.toString("base64") });
  ok(e.format === "heic" && e.width === 120 && e.height === 80, `image-exif reports HEIC 120x80 from the boxes (${e.format} ${e.width}x${e.height})`);
  ok(e.hasExif && e.exif.Make === "Agent402" && e.exif.Model === "Fixture Camera" && e.gps && Math.abs(e.gps.latitude - 51.477222) < 1e-4, `image-exif reads the HEIC EXIF item (${JSON.stringify({ make: e.exif.Make, model: e.exif.Model, gps: e.gps })})`);
  const c = await tool("image-crop").handler({ url: dataUrl("image/heic", PHOTO), left: 10, top: 10, width: 60, height: 40, dataUri: true });
  ok(c.width === 60 && c.height === 40 && c.dataUri.startsWith("data:image/png;base64,"), `image-crop crops the HEIC photo (${c.width}x${c.height})`);
  const rs = await tool("image-resize").handler({ image: PHOTO.toString("base64"), width: 60 });
  const rp = PNG.sync.read(rs.__binary);
  ok(rp.width === 60 && rp.height === 40, `image-resize (a proof-of-work tool) resizes the HEIC photo (${rp.width}x${rp.height})`);
  const schema = tool("image-crop").discovery.inputSchema.properties.image.description;
  ok(/HEIC/.test(schema), "the image tools' input schema names HEIC");
  await throwsWith(() => tool("image-resize").handler({ image: grid({ rows: 8, columns: 8 }).toString("base64"), width: 10 }), 413, /4096x4096.*16 megapixels/, "image-resize holds a HEIC to its own 16 MP cap before the decode (413)");

  const { PDF_TOOLS } = await import("../src/tools/pdf-kit.js");
  const pdf = await PDF_TOOLS.find((t) => t.slug === "images-to-pdf").handler({ images: [dataUrl("image/heic", PHOTO), TEXT.toString("base64")] });
  ok(pdf.pages === 2 && pdf.bytes > 1000, `images-to-pdf embeds two HEIC photos as two pages (${pdf.pages})`);

  const { BARCODE_TOOLS } = await import("../src/tools/barcode-kit.js");
  const qr = BARCODE_TOOLS.find((t) => t.slug === "barcode-decode");
  const q = await qr.handler({ image: dataUrl("image/heic", fixture("sample-qr.heic")) });
  ok(q.found && q.text === "AGENT402", `barcode-decode reads a QR code in a HEIC photo (${JSON.stringify(q)})`);
}

// 4. Refused before any decoder: a declared canvas past the caps, a grid that
// does not add up, a coding this path does not read.
{
  // A decoder that would answer if it ran: every refusal below must come first.
  const dir = mkdtempSync(join(tmpdir(), "heic-"));
  const ran = join(dir, "ran-worker.js");
  writeFileSync(ran, 'import { parentPort } from "node:worker_threads"; parentPort.postMessage({ error: "DECODER RAN", statusCode: 418 });\n');
  __setHeicWorkerForTest(ran);
  const bombText = Buffer.from(TEXT);
  const at = bombText.indexOf("ispe", 0, "latin1");
  bombText.writeUInt32BE(30000, at + 8); bombText.writeUInt32BE(30000, at + 12);
  await throwsWith(() => decodeHeic(bombText, { maxPixels: 40e6, maxSide: 20000 }), 413, /declares 30000x30000/, "a HEIC declaring 30000x30000 is a 413 before the decode");
  const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
  const crop = IMAGE_TOOLS.find((t) => t.slug === "image-crop");
  await throwsWith(() => crop.handler({ image: bombText.toString("base64"), width: 1, height: 1 }), 413, /30000x30000/, "image-crop refuses the HEIC pixel bomb before its decoder (413)");
  const { OCR_TOOLS } = await import("../src/tools/ocr-kit.js");
  await throwsWith(() => OCR_TOOLS[0].handler({ image: bombText.toString("base64") }, { headers: {} }), 413, /30000x30000.*64 megapixels/, "image-ocr refuses the HEIC pixel bomb before its decoder (413)");
  await throwsWith(() => decodeHeic(grid({ rows: 2, columns: 2, outW: 60000, outH: 60000 }), { maxPixels: 40e6 }), 413, /60000x60000/, "a grid declaring a 60000x60000 output is a 413");
  await throwsWith(() => decodeHeic(grid({ rows: 2, columns: 2, tileW: 20000, tileH: 20000 }), { maxPixels: 40e6, maxSide: 32767 }), 413, /20000x20000/, "a grid whose tiles each declare 20000x20000 is a 413");
  await throwsWith(() => decodeHeic(grid({ rows: 4, columns: 4, outW: 1024, outH: 1024 }), { maxPixels: 40e6 }), 413, /far more pixels than its canvas/, "a grid of many tiles on a small canvas is a 413");
  await throwsWith(() => decodeHeic(grid({ rows: 2, columns: 2, tiles: 3 }), { maxPixels: 40e6 }), 400, /do not match its layout/, "a grid listing fewer tiles than its layout is a 400");
  await throwsWith(() => decodeHeic(grid({ rows: 1, columns: 1, extra: { width: 50000, height: 50000 } }), { maxPixels: 40e6 }), 413, /holds an image declaring 50000x50000/, "a hidden image item declaring 50000x50000 is a 413");
  await throwsWith(() => decodeHeic(grid({ rows: 1, columns: 2, tileType: "av01" }), { maxPixels: 40e6 }), 415, /not HEVC-coded/, "a grid of AV1 tiles is a 415");
  await throwsWith(() => decodeHeic(grid({ rows: 1, columns: 1, primaryType: "av01" }), { maxPixels: 40e6 }), 415, /AV1 \(AVIF\).*HEVC-coded HEIC/, "an AV1-coded primary image is a 415 that names the coding");
  await throwsWith(() => decodeHeic(grid({ rows: 1, columns: 1, primaryType: "iden" }), { maxPixels: 40e6 }), 415, /coded as "iden"/, "a derived (iden) primary image is a 415");
  // Damaged containers are clean 400s from the box walk.
  await throwsWith(() => decodeHeic(TEXT.subarray(0, Math.floor(TEXT.length / 2)), { maxPixels: 40e6 }), 400, /runs past the end of the file/, "a truncated HEIC is a 400 from its box walk");
  const lying = Buffer.from(TEXT); lying.writeUInt32BE(0xfffffff0, TEXT.indexOf("meta", 0, "latin1") - 4); // the meta box claims 4 GB
  await throwsWith(() => decodeHeic(lying, { maxPixels: 40e6 }), 400, /runs past the end/, "a box length past the file is a 400");
  await throwsWith(() => decodeHeic(Buffer.concat([Buffer.from("\0\0\0\x14ftypavif\0\0\0\0avif", "latin1"), Buffer.alloc(64)]), { maxPixels: 40e6 }), 415, /no HEIC brand/, "an AVIF file is a 415");
  ok(heicPoolState().running === 0, "no decode slot is held after the refusals");
  const startedBefore = heicPoolState().started;
  // The reviewer's shape: a 14 KB file declaring a 15x15 grid (7680x7680,
  // inside image-ocr's 64 MP cap) is refused on its memory count, no thread.
  const wide = grid({ rows: 15, columns: 15 });
  ok(wide.length < 64 * 1024, `the 15x15 grid is a small file (${wide.length} bytes)`);
  ok(heif.heicDecodeMemoryBytes(7680 * 7680) > heif.HEIC_RUNNING_MEMORY_MAX_BYTES, "a 7680x7680 decode counts past the running memory bound");
  // Raced with a watchdog: a job past the bound that were admitted would wait forever.
  const watched = (p) => { let w; return Promise.race([p, new Promise((_, reject) => { w = setTimeout(() => reject(Object.assign(new Error("no answer within 10 s"), { statusCode: 0 })), 10_000); w.unref(); })]).finally(() => clearTimeout(w)); };
  await throwsWith(() => watched(decodeHeic(wide, { maxPixels: 64e6, maxSide: 32767 })), 413, /more memory than this server gives one image/, "a HEIC whose decode counts past the memory bound is a 413 before a thread starts");
  await throwsWith(() => watched(OCR_TOOLS[0].handler({ image: wide.toString("base64") }, { headers: {} })), 413, /more memory than this server gives one image/, "image-ocr refuses the same file 413 inside its own pixel cap");
  ok(heicPoolState().started === startedBefore, `no decode thread started for any refusal (${heicPoolState().started - startedBefore})`);
  __setHeicWorkerForTest(null);
}

// 5. A damaged stream inside a whole container: the decoder answers (a 4xx)
// or decodes what it can; never a 500, never a crash, and the pool recovers.
{
  // The mdat box's payload (its header may carry a 64-bit size).
  const mdat = TEXT.indexOf("mdat", 0, "latin1") - 4;
  const body = mdat + (TEXT.readUInt32BE(mdat) === 1 ? 16 : 8);
  for (const [label, mutate] of [
    ["zeroed stream", (b) => b.fill(0, body, b.length)],
    ["random stream", (b) => { let s = 7; for (let i = body + 32; i < b.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b[i] = s & 255; } }],
    ["cut stream", null],
  ]) {
    let buf = Buffer.from(TEXT);
    if (mutate) mutate(buf);
    else {
      // The stream cut short, the mdat box resized to match: the boxes hold together, the item's extent does not.
      buf = Buffer.from(TEXT.subarray(0, body + 200));
      if (TEXT.readUInt32BE(mdat) === 1) buf.writeBigUInt64BE(BigInt(buf.length - mdat), mdat + 8); else buf.writeUInt32BE(buf.length - mdat, mdat);
    }
    let status = 200;
    try { await decodeHeic(buf, { maxPixels: 40e6 }); } catch (e) { status = e.statusCode; }
    ok(status === 200 || (status >= 400 && status < 500), `a HEIC with a ${label} is answered cleanly (${status})`);
    if (!mutate) ok(status === 400, "a stream cut short is refused from its item's extent before the decode (400)");
  }
  const again = await decodeHeic(PHOTO, { maxPixels: 40e6 });
  ok(again.width === 120, "a decode after the damaged files still runs");
}

// 6. Deadline: a decode that never answers is ended at its deadline (422) and
// its thread terminated; the slot is free for the next decode.
{
  const dir = mkdtempSync(join(tmpdir(), "heic-"));
  const hang = join(dir, "hang-worker.js");
  writeFileSync(hang, 'import { parentPort } from "node:worker_threads"; parentPort.postMessage({ started: true }); for (;;) {}\n');
  __setHeicWorkerForTest(hang);
  const t0 = performance.now();
  // A watchdog of our own, so a deadline that never fires fails here instead of hanging the suite.
  let watchdog;
  const raced = () => Promise.race([decodeHeic(PHOTO, { maxPixels: 40e6, timeoutMs: 400 }), new Promise((_, reject) => { watchdog = setTimeout(() => reject(Object.assign(new Error("no answer within 10 s"), { statusCode: 0 })), 10_000); })]);
  await throwsWith(raced, 422, /longer than 0.4s/, "a decode past its deadline is a 422");
  clearTimeout(watchdog);
  ok(performance.now() - t0 < 5000 && heicPoolState().running === 0, `the hung decode's thread is ended and its slot freed (${Math.round(performance.now() - t0)} ms)`);
  // The thread itself is gone: counted down on its exit event, not on the slot.
  const until = Date.now() + 3000;
  while (heicPoolState().live > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  ok(heicPoolState().live === 0, `no decode thread is alive after the deadline (${heicPoolState().live} alive)`);
  // Two decodes whose memory counts do not fit the bound together run one after the other.
  const big = grid({ rows: 12, columns: 16 }); // 8192x6144, the largest phone-camera size class
  const count = heif.heicDecodeMemoryBytes(8192 * 6144);
  ok(count <= heif.HEIC_RUNNING_MEMORY_MAX_BYTES && 2 * count > heif.HEIC_RUNNING_MEMORY_MAX_BYTES, "one 8192x6144 decode fits the bound and two do not");
  const a = decodeHeic(big, { maxPixels: 64e6, timeoutMs: 300 }).catch((e) => e);
  const b = decodeHeic(big, { maxPixels: 64e6, timeoutMs: 300 }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 50));
  const both = heicPoolState();
  ok(both.running === 1 && both.waiting === 1 && both.runningBytes === count, `the second waits while the first holds its count (${JSON.stringify({ running: both.running, waiting: both.waiting })})`);
  const [ea, eb] = await Promise.all([a, b]);
  ok(ea?.statusCode === 422 && eb?.statusCode === 422 && heicPoolState().running === 0 && heicPoolState().runningBytes === 0, "both are answered in turn and the pool's count returns to zero");
  __setHeicWorkerForTest(null);
  const after = await decodeHeic(PHOTO, { maxPixels: 40e6 });
  ok(after.width === 120, "the next decode runs after a terminated one");
}

// 7. Memory: the decoder's own memory is held to its ceiling, and a 12 MP
// grid (48 tiles of 512x512, the layout a phone camera writes) decodes inside
// a measured bound.
{
  const big = grid({ rows: 6, columns: 8, outW: 4032, outH: 3024 });
  await throwsWith(() => decodeHeic(big, { maxPixels: 40e6, memoryCapBytes: 32 * 1024 * 1024 }), 422, /more memory/, "a decode past the memory ceiling is a 422");
  const base = process.memoryUsage().rss;
  let peak = base;
  const iv = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  const t0 = performance.now();
  const r = await decodeHeic(big, { maxPixels: 40e6 });
  const ms = performance.now() - t0;
  clearInterval(iv);
  const grew = (peak - base) / 1048576;
  ok(r.width === 4032 && r.height === 3024, `a 12 MP grid decodes to 4032x3024 (${r.width}x${r.height})`);
  ok(grew < 640, `the 12 MP decode grows the process by under 640 MB (${grew.toFixed(0)} MB, ${Math.round(ms)} ms)`);
  ok(heif.HEIC_MEMORY_MAX_BYTES <= 512 * 1024 * 1024, "the decoder's memory ceiling is at most 512 MB");
  // The largest decode the bound admits stays under the count it was admitted at.
  const top = grid({ rows: 12, columns: 16 });
  const base2 = process.memoryUsage().rss;
  let peak2 = base2;
  const iv2 = setInterval(() => { peak2 = Math.max(peak2, process.memoryUsage().rss); }, 5);
  const r2 = await decodeHeic(top, { maxPixels: 64e6, timeoutMs: 60_000 });
  clearInterval(iv2);
  const counted = heif.heicDecodeMemoryBytes(8192 * 6144);
  ok(r2.width === 8192 && r2.height === 6144, `an 8192x6144 grid decodes (${r2.width}x${r2.height})`);
  ok(peak2 - base2 < counted, `its decode grows the process by less than its count (${Math.round((peak2 - base2) / 1048576)} MB of ${Math.round(counted / 1048576)} MB)`);
}

// A hostile grid: its dimg reference names one tile thousands of times, and
// that tile links thousands of properties. The layout is refused before any
// per-tile or per-link work, so a small free-tier body cannot hold the loop.
{
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]); };
  const full = (type, v, flags, ...parts) => box(type, Buffer.from([v, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
  const hostile = ({ repeats, ipmaBoxes, links = 255 }) => {
    const ftyp = box("ftyp", Buffer.from("heic"), u32(0), Buffer.from("mif1heic"));
    const hdlr = full("hdlr", 0, 0, u32(0), Buffer.from("pict"), Buffer.alloc(12), Buffer.from([0]));
    const pitm = full("pitm", 0, 0, u16(1));
    const infe = (id, t) => full("infe", 2, 0, u16(id), u16(0), Buffer.from(t), Buffer.from([0]));
    const iinf = full("iinf", 0, 0, u16(2), infe(1, "grid"), infe(2, "hvc1"));
    const ipco = box("ipco", box("free"), full("ispe", 0, 0, u32(512), u32(512)));
    const ipmaOne = full("ipma", 0, 0, u32(1), u16(2), Buffer.from([links]), Buffer.alloc(links, 1));
    const iprp = box("iprp", ipco, ...Array(ipmaBoxes).fill(ipmaOne));
    const ids = Buffer.alloc(repeats * 2); for (let k = 0; k < repeats; k++) ids.writeUInt16BE(2, k * 2);
    const iref = full("iref", 0, 0, box("dimg", u16(1), u16(repeats), ids));
    const mkIloc = (g, t) => full("iloc", 0, 0, Buffer.from([0x44, 0x00]), u16(2), u16(1), u16(0), u16(1), u32(g), u32(8), u16(2), u16(0), u16(1), u32(t), u32(8));
    const body = (il) => Buffer.concat([Buffer.alloc(4), hdlr, pitm, iinf, il, iprp, iref]);
    const start = ftyp.length + 8 + body(mkIloc(0, 0)).length + 8;
    return Buffer.concat([ftyp, box("meta", body(mkIloc(start, start + 8))), box("mdat", Buffer.from([0, 0, 0, 0, 2, 0, 2, 0]), Buffer.alloc(8))]);
  };
  const timed = (buf) => { const t = oursMs(); let e = null; try { heifLayout(buf); } catch (x) { e = x; } return { e, ms: oursMs() - t }; };
  const many = timed(hostile({ repeats: 34000, ipmaBoxes: 1, links: 1 }));
  ok(many.e?.statusCode === 400 && /do not match its layout/.test(many.e.message) && many.ms < 100, `a grid whose tile list far exceeds its layout is refused 400 before per-tile work (${Math.round(many.ms)} ms)`);
  const links = timed(hostile({ repeats: 4, ipmaBoxes: 15 }));
  ok(links.e?.statusCode === 400 && /too many properties/.test(links.e.message), "an image linking thousands of properties is refused 400");
  ok(links.ms < 100, `the property-link refusal is quick (${Math.round(links.ms)} ms)`);
}

// 9. One call's photos share one bound on decode slot time: images-to-pdf
// with many slow (but in-deadline) HEIC photos is refused 422 naming the
// bound once its budget is spent, holding a slot no longer than the budget;
// a call's next photo stands behind another caller's waiting job; a caller
// whose connection closed leaves the line and its running decode ends (499).
{
  const { runAsCallerOf } = await import("../src/dispatch-caller.js");
  __setHeicWorkerForTest(fileURLToPath(new URL("./lib/slow-heif-worker.js", import.meta.url)));
  heif.__setHeicCallBudgetForTest(1000);
  const pdfTool = (await import("../src/tools/pdf-kit.js")).PDF_TOOLS.find((t) => t.slug === "images-to-pdf");
  const photo = dataUrl("image/heic", PHOTO);
  let held = 0, last = performance.now();
  const iv = setInterval(() => { const now = performance.now(); held += heicPoolState().running * (now - last); last = now; }, 5);
  const before = heicPoolState().started;
  await throwsWith(() => pdfTool.handler({ images: Array(20).fill(photo) }), 422, /may take 1s of decoding in all.*used it up at "images\[\d+\]"/, "images-to-pdf with 20 slow HEIC photos is refused once its call's decode budget is spent");
  clearInterval(iv);
  const ran = heicPoolState().started - before;
  ok(ran < 6, `the call stopped decoding at its budget (${ran} of 20 decodes started)`);
  ok(held < 1600, `the call held a decode slot for about its budget, not 20 decodes (${Math.round(held)} ms)`);
  ok(heicPoolState().running === 0 && heicPoolState().waiting === 0, "nothing of the call is left in the pool");
  // A single decode with a budget: its whole run ends at the budget.
  const tight = heif.heicCallBudget();
  tight.spend(tight.totalMs - 50);
  await throwsWith(() => decodeHeic(PHOTO, { maxPixels: 40e6, callBudget: tight }), 422, /used it up/, "a decode is ended when its call's budget runs out mid-run");
  const spent = heif.heicCallBudget();
  spent.spend(spent.totalMs);
  const startedSpent = heicPoolState().started;
  await throwsWith(() => decodeHeic(PHOTO, { maxPixels: 40e6, callBudget: spent }), 422, /used it up/, "a decode whose call's budget is already spent is refused");
  ok(heicPoolState().started === startedSpent, "no thread starts for a decode whose call's budget is spent");
  heif.__setHeicCallBudgetForTest(null);
  ok(heif.heicCallBudget().totalMs === heif.HEIC_CALL_BUDGET_MS, "the budget setter restores the default");

  // Turns: two calls hold both slots; a third caller's photo waits, and it is
  // the next decode to start, before either call's next photo (each of those
  // is queued behind it). Starts are recorded in slot order on the main thread.
  const starts = [];
  heif.__onHeicStartForTest((size) => starts.push(size));
  // A paid caller (its gate's own flag): an unpaid call decodes no HEIC
  // (scripts/test-heic-free-paths.js).
  const asCaller = (ip, fn) => runAsCallerOf(Object.assign({ ip, headers: {} }, { tempoSettling: true }), fn);
  const a = asCaller("198.51.100.1", () => pdfTool.handler({ images: Array(3).fill(photo) }));
  const c = asCaller("198.51.100.3", () => pdfTool.handler({ images: Array(3).fill(photo) }));
  const until = Date.now() + 3000;
  while (heicPoolState().running < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  const b = asCaller("198.51.100.2", () => decodeHeic(TEXT, { maxPixels: 40e6 }));
  const [pa, pc, pb] = await Promise.all([a, c, b]);
  heif.__onHeicStartForTest(null);
  ok(starts.length === 7 && starts.indexOf(TEXT.length) === 2, `the waiting caller's photo is the next decode to start, ahead of both calls' next photos (start ${starts.indexOf(TEXT.length) + 1} of ${starts.length})`);
  ok(pa.pages === 3 && pc.pages === 3 && pb.width === 720, "both calls still finish with every page, and the third caller's photo decodes");

  // A caller who left: its waiting job leaves the line, its running one ends.
  const gone = new AbortController();
  const hold1 = decodeHeic(PHOTO, { maxPixels: 40e6 });
  const hold2 = decodeHeic(PHOTO, { maxPixels: 40e6 });
  const queued = decodeHeic(PHOTO, { maxPixels: 40e6, signal: gone.signal }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 30));
  ok(heicPoolState().waiting === 1, "the third decode waits for a slot");
  gone.abort();
  const qe = await Promise.race([queued, new Promise((r) => setTimeout(() => r(null), 100))]);
  ok(qe?.statusCode === 499 && heicPoolState().waiting === 0 && heicPoolState().running === 2, `a waiting decode whose caller left is answered 499 at once and leaves the line while the others still run (${qe?.statusCode})`);
  await Promise.all([hold1, hold2]);
  const left = new AbortController();
  const runningOne = decodeHeic(PHOTO, { maxPixels: 40e6, signal: left.signal }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 30));
  ok(heicPoolState().running === 1, "the decode holds its slot");
  const t0 = performance.now();
  left.abort();
  const re = await runningOne;
  ok(re?.statusCode === 499 && heicPoolState().running === 0 && performance.now() - t0 < 200, `a running decode whose caller left ends at once and frees its slot (${re?.statusCode}, ${Math.round(performance.now() - t0)} ms)`);
  const pre = new AbortController(); pre.abort();
  const startedPre = heicPoolState().started;
  await throwsWith(() => decodeHeic(PHOTO, { maxPixels: 40e6, signal: pre.signal }), 499, null, "a caller already gone starts no decode");
  ok(heicPoolState().started === startedPre, "no thread started for it");
  __setHeicWorkerForTest(null);
}

// 10. A proof-of-work tool decodes HEIC on a paid call only: an unpaid call
// (a free connector call, a proof-of-work or trial call: no payment its gate
// took) is refused 415 before any decode starts, so free calls never hold
// the decode threads paid calls use. The same photo on a paid call (x402,
// Tempo, Stripe, credits), in FREE_MODE, or as a step inside a paid call's
// scope is decoded.
{
  const { runAsCallerOf, isUnpaidRequest } = await import("../src/dispatch-caller.js");
  const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
  const { BARCODE_TOOLS } = await import("../src/tools/barcode-kit.js");
  const tool = (slug) => [...IMAGE_TOOLS, ...BARCODE_TOOLS].find((t) => t.slug === slug);
  const free = () => ({ headers: {}, ip: "203.0.113.9" }); // the connector's free-call request
  const pow = () => ({ headers: { "x-pow-solution": "solved" }, ip: "203.0.113.9" });
  const x402 = () => ({ headers: { "payment-signature": "e30=" }, ip: "203.0.113.9" });
  const tempo = () => Object.assign({ headers: {}, ip: "203.0.113.9" }, { tempoSettling: true });
  const credits = () => Object.assign({ headers: {}, ip: "203.0.113.9" }, { creditsSettling: true });
  const inherited = Object.create({ tempoSettling: true, stripeSettling: true, creditsSettling: true }); inherited.headers = {};
  const prevFree = process.env.FREE_MODE; delete process.env.FREE_MODE;
  ok(isUnpaidRequest(free()) && isUnpaidRequest(pow()) && !isUnpaidRequest(x402()) && !isUnpaidRequest(tempo()) && !isUnpaidRequest(credits()), "a request is unpaid with no payment its gate took");
  ok(isUnpaidRequest(inherited), "a settling flag only inherited from a prototype pays nothing");
  const B64 = PHOTO.toString("base64");
  const calls = {
    "image-resize": { image: B64, width: 60 },
    "image-convert": { image: B64, format: "png" },
    "image-thumbnail": { image: B64, size: 32 },
    "barcode-decode": { image: dataUrl("image/heic", fixture("sample-qr.heic")) },
  };
  for (const [slug, input] of Object.entries(calls)) {
    for (const [label, req] of [["a free connector call", free()], ["a proof-of-work call", pow()]]) {
      const before = heicPoolState().started;
      try { await runAsCallerOf(req, () => tool(slug).handler(input, req)); ok(false, `${slug}: ${label} with a HEIC photo is refused`); }
      catch (e) { ok(e?.statusCode === 415 && e?.hint === "heic-needs-paid-call" && /paid call/.test(e.message), `${slug}: ${label} with a HEIC photo is a 415 naming the paid call (${e?.statusCode}: ${String(e?.message).slice(0, 120)})`); }
      ok(heicPoolState().started === before, `${slug}: ${label} starts no HEIC decode`);
    }
    for (const [label, req] of [["an x402 call", x402()], ["a Tempo call", tempo()], ["a credits call", credits()]]) {
      const r = await runAsCallerOf(req, () => tool(slug).handler(input, req)).catch((e) => e);
      ok(r && (r.__binary || r.found), `${slug}: ${label} decodes the HEIC photo${r instanceof Error ? ` (got ${r.statusCode})` : ""}`);
    }
  }
  // A PNG on an unpaid call is served as always.
  const png = new PNG({ width: 4, height: 4 }); png.data.fill(200);
  const small = PNG.sync.write(png).toString("base64");
  const rp = await runAsCallerOf(free(), () => tool("image-resize").handler({ image: small, width: 2 }));
  ok(PNG.sync.read(rp.__binary).width === 2, "an unpaid call's PNG is resized as before");
  // A request made for a step inside a paid call's scope is part of it.
  const nested = await runAsCallerOf(x402(), () => runAsCallerOf(free(), () => tool("image-resize").handler(calls["image-resize"]))).catch((e) => e);
  ok(nested?.__binary && PNG.sync.read(nested.__binary).width === 60, "a step's request inside a paid call's scope decodes the HEIC photo");
  // FREE_MODE takes no payment and holds nothing back.
  process.env.FREE_MODE = "true";
  const fm = await runAsCallerOf(free(), () => tool("image-resize").handler(calls["image-resize"])).catch((e) => e);
  ok(fm?.__binary && PNG.sync.read(fm.__binary).width === 60, "FREE_MODE: a call with no payment decodes the HEIC photo");
  if (prevFree === undefined) delete process.env.FREE_MODE; else process.env.FREE_MODE = prevFree;
  ok(/paid call/.test(tool("image-resize").discovery.inputSchema.properties.image.description) && /paid call/.test(tool("image-resize").description) && /paid call/.test(tool("barcode-decode").description), "the proof-of-work tools' listings say HEIC is decoded on a paid call");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
