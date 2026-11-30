// HEIC (HEIF with HEVC-coded images, the format phone cameras write by
// default) for the image tools: the container is read here, on the main
// thread, with byte reads only, and the picture is decoded in a thread of its
// own (image-heif-worker.js) into PNG, which the tool then reads as it reads
// any PNG, under its own caps. Nothing is stored or logged.
//
// Before any decoder sees a byte (heifLayout):
//   - the boxes are walked with a bound on their count and on every length
//     against the file's own size;
//   - the primary item must be HEVC-coded ("hvc1") or a grid of HEVC tiles,
//     and every other coding answers 415 (no AV1, JPEG, uncompressed or
//     derived-image decoder runs on this path);
//   - the size its "ispe" property declares, a grid's output size and its
//     tiles' combined area, and every other image item's declared size are held to the
//     tool's pixel and side caps (413), so a small file declaring a huge
//     canvas never reaches the decoder.
// The decode then runs with a fresh decoder instance per image, a ceiling on
// that instance's memory sized from the declared pixels, a deadline that
// terminates its thread, and a small pool with the same per-caller admission
// as the other worker pools (src/pool-admission.js). The memory a decode can
// reach outside the decoder (the encoder's filtered rows and the PNG it
// writes) is counted with that ceiling from the declared pixels: a decode
// whose total passes HEIC_RUNNING_MEMORY_MAX_BYTES is refused (413) before a
// thread starts, and decodes run together only while their totals fit it.
//
// Nothing here runs unless the server sets HEIC_DECODE=on (src/heic-switch.js):
// with it off, decodeHeic answers 415 before the decoder module is read.
import { Worker } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { threadEnv } from "./child-env.js";
import { createPoolAdmission, poolCaller } from "../pool-admission.js";
import { notChargedHere } from "../not-charged.js";
import { heicDecodeEnabled, HEIC_CONVERT_TEXT } from "../heic-switch.js";
import { currentCallerLeftSignal } from "../dispatch-caller.js";
import { capByCeiling, ceilingPassed, ceilingCutError } from "../run-ceiling.js";

const HEIF_WORKER = fileURLToPath(new URL("./image-heif-worker.js", import.meta.url));
const require = createRequire(import.meta.url);

// The brands a HEIC from a phone or an image editor carries (major or compatible).
export const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);
const MAX_TOP_BOXES = 64;
const MAX_CHILD_BOXES = 4096;
const MAX_ITEMS = 4096;
// A 48 MP photo is a grid of 192 tiles of 512x512; a grid of more is refused.
export const HEIF_MAX_TILES = 1024;
// Property links one image item may carry (a camera photo uses fewer than ten).
export const HEIF_MAX_ITEM_PROPS = 64;
export const HEIC_JOB_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 30_000;
// Decoder memory: YCbCr planes and the RGBA picture take about 5.5 bytes a
// pixel (measured on a 12 MP photo); the ceiling leaves headroom over that and
// never passes HEIC_MEMORY_MAX_BYTES.
const MEMORY_BASE_BYTES = 48 * 1024 * 1024;
const MEMORY_PER_PIXEL = 8;
export const HEIC_MEMORY_MAX_BYTES = 512 * 1024 * 1024;
// Each running decode may hold its memory ceiling, so this is a memory bound.
export const HEIC_WORKERS_MAX = 2;
// Outside the decoder's own memory, the encoder holds its filtered rows (4
// bytes a pixel and a byte a row) and the encoded image (at most about as
// much again): counted at 9 bytes a declared pixel, with the decoder's ceiling,
// and every running decode's total together held to this bound.
const OUTSIDE_PER_PIXEL = 9;
export const HEIC_RUNNING_MEMORY_MAX_BYTES = 960 * 1024 * 1024;
/** The memory one decode of `pixels` declared pixels is counted at. */
export function heicDecodeMemoryBytes(pixels) {
  return Math.min(HEIC_MEMORY_MAX_BYTES, MEMORY_BASE_BYTES + MEMORY_PER_PIXEL * pixels) + OUTSIDE_PER_PIXEL * pixels;
}
// One call that decodes several photos (images-to-pdf takes 20) holds a slot
// for each of them in turn: their decodes share this much slot time in all,
// so one flat-priced call cannot keep a slot for minutes. Each decode's own
// deadline is cut to what the call has left, and a decode that would start
// with nothing left is refused (422) before it waits for a slot.
export const HEIC_CALL_BUDGET_MS = 30_000;
let callBudgetMs = HEIC_CALL_BUDGET_MS;
/** Tests: a smaller per-call budget (null restores it). */
export function __setHeicCallBudgetForTest(ms) { callBudgetMs = ms > 0 ? ms : HEIC_CALL_BUDGET_MS; }
/** A per-call budget of slot time, passed to every decodeHeic of one call. */
export function heicCallBudget() {
  const totalMs = callBudgetMs;
  let spentMs = 0;
  return { totalMs, leftMs: () => totalMs - spentMs, spend(ms) { spentMs += Math.max(0, ms); } };
}
const QUEUE_MAX = 8;
const QUEUE_HARD_MAX = 12;
const QUEUE_HARD_BYTES = 120 * 1024 * 1024;

const err = (message, statusCode, hint) => Object.assign(new Error(message), { statusCode, ...(hint ? { hint } : {}) });
const fourcc = (buf, at) => buf.toString("latin1", at, at + 4);

/** The boxes in buf[start, end): [{ type, start, body, end }], bounded. */
function boxes(buf, start, end, max) {
  const out = [];
  let at = start;
  while (at < end) {
    if (out.length >= max) throw err("HEIC file holds more boxes than an image needs", 400, "image-header-unreadable");
    if (end - at < 8) throw err("HEIC file ends inside a box header", 400, "image-header-unreadable");
    let size = buf.readUInt32BE(at);
    const type = fourcc(buf, at + 4);
    let body = at + 8;
    if (size === 1) {
      if (end - at < 16) throw err("HEIC file ends inside a box header", 400, "image-header-unreadable");
      const big = buf.readBigUInt64BE(at + 8);
      if (big > BigInt(end - at)) throw err(`HEIC box "${type}" runs past the end of the file`, 400, "image-header-unreadable");
      size = Number(big);
      body = at + 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < body - at || size > end - at) throw err(`HEIC box "${type.replace(/[^\x20-\x7e]/g, "?")}" runs past the end of the file`, 400, "image-header-unreadable");
    out.push({ type, start: at, body, end: at + size });
    at += size;
  }
  return out;
}

function need(box, at, n) {
  if (at + n > box.end) throw err(`HEIC box "${box.type}" is shorter than its fields`, 400, "image-header-unreadable");
}
function uint(buf, box, at, size) {
  need(box, at, size);
  if (size === 0) return 0;
  if (size === 2) return buf.readUInt16BE(at);
  if (size === 4) return buf.readUInt32BE(at);
  if (size === 8) {
    const v = buf.readBigUInt64BE(at);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw err("HEIC file holds an offset past any file", 400, "image-header-unreadable");
    return Number(v);
  }
  throw err("HEIC file holds a field of an unknown width", 400, "image-header-unreadable");
}

function parseIinf(buf, box) {
  const version = buf[box.body];
  const countSize = version === 0 ? 2 : 4;
  const count = uint(buf, box, box.body + 4, countSize);
  if (count > MAX_ITEMS) throw err("HEIC file lists more items than an image needs", 400, "image-header-unreadable");
  const types = new Map();
  for (const infe of boxes(buf, box.body + 4 + countSize, box.end, MAX_ITEMS)) {
    if (infe.type !== "infe") continue;
    need(infe, infe.body, 4);
    const v = buf[infe.body];
    if (v < 2) continue; // item info without an item type: no image item
    const idSize = v === 2 ? 2 : 4;
    const id = uint(buf, infe, infe.body + 4, idSize);
    need(infe, infe.body + 4 + idSize + 2, 4);
    types.set(id, fourcc(buf, infe.body + 4 + idSize + 2));
  }
  return types;
}

function parseIloc(buf, box) {
  const version = buf[box.body];
  need(box, box.body, 8);
  const sizes = buf[box.body + 4];
  const offsetSize = sizes >> 4, lengthSize = sizes & 15;
  const more = buf[box.body + 5];
  const baseSize = more >> 4, indexSize = version >= 1 ? more & 15 : 0;
  let at = box.body + 6;
  const countSize = version < 2 ? 2 : 4;
  const count = uint(buf, box, at, countSize); at += countSize;
  if (count > MAX_ITEMS) throw err("HEIC file lists more items than an image needs", 400, "image-header-unreadable");
  const locs = new Map();
  for (let i = 0; i < count; i++) {
    const idSize = version < 2 ? 2 : 4;
    const id = uint(buf, box, at, idSize); at += idSize;
    let method = 0;
    if (version >= 1) { method = uint(buf, box, at, 2) & 15; at += 2; }
    at += 2; // data_reference_index
    const base = uint(buf, box, at, baseSize); at += baseSize;
    const extents = uint(buf, box, at, 2); at += 2;
    if (extents > 64) throw err("HEIC item is split into more pieces than an image needs", 400, "image-header-unreadable");
    const list = [];
    for (let e = 0; e < extents; e++) {
      at += indexSize; need(box, at, 0);
      const offset = uint(buf, box, at, offsetSize); at += offsetSize;
      const length = uint(buf, box, at, lengthSize); at += lengthSize;
      list.push({ offset: base + offset, length });
    }
    locs.set(id, { method, extents: list });
  }
  return locs;
}

function parseIpma(buf, box) {
  need(box, box.body, 8);
  const version = buf[box.body];
  const wide = (buf.readUInt32BE(box.body) & 1) === 1;
  const count = buf.readUInt32BE(box.body + 4);
  if (count > MAX_ITEMS) throw err("HEIC file lists more items than an image needs", 400, "image-header-unreadable");
  let at = box.body + 8;
  const assoc = new Map();
  for (let i = 0; i < count; i++) {
    const idSize = version < 1 ? 2 : 4;
    const id = uint(buf, box, at, idSize); at += idSize;
    need(box, at, 1);
    const n = buf[at]; at += 1;
    const props = [];
    for (let k = 0; k < n; k++) {
      if (wide) { props.push(uint(buf, box, at, 2) & 0x7fff); at += 2; } else { need(box, at, 1); props.push(buf[at] & 0x7f); at += 1; }
    }
    assoc.set(id, props);
  }
  return assoc;
}

function parseIref(buf, box) {
  const version = buf[box.body];
  const idSize = version === 0 ? 2 : 4;
  const refs = [];
  for (const ref of boxes(buf, box.body + 4, box.end, MAX_ITEMS)) {
    let at = ref.body;
    const from = uint(buf, ref, at, idSize); at += idSize;
    const n = uint(buf, ref, at, 2); at += 2;
    const to = [];
    for (let k = 0; k < n; k++) { to.push(uint(buf, ref, at, idSize)); at += idSize; }
    refs.push({ type: ref.type, from, to });
  }
  return refs;
}

/** The bytes of an item (file extents, or the meta box's idat), bounded by the file. */
function itemBytes(buf, loc, idat, maxBytes) {
  if (!loc) return null;
  const parts = [];
  let total = 0;
  for (const { offset, length } of loc.extents) {
    const src = loc.method === 1 ? idat : loc.method === 0 ? { start: 0, end: buf.length } : null;
    if (!src) return null;
    const from = src.start + offset;
    const len = length === 0 ? src.end - from : length;
    if (from < src.start || from + len > src.end || len < 0) throw err("HEIC item lies outside the file", 400, "image-header-unreadable");
    total += len;
    if (total > maxBytes) return null;
    parts.push(buf.subarray(from, from + len));
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

/**
 * The layout of a HEIF file, read without decoding: the primary image's coding,
 * declared size and rotation, its grid, and every image item's declared size.
 * Throws a 4xx Error for a file whose boxes do not hold together.
 */
export function heifLayout(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const top = boxes(buf, 0, buf.length, MAX_TOP_BOXES);
  const ftyp = top[0];
  if (!ftyp || ftyp.type !== "ftyp") throw err("HEIC file does not start with its file-type box", 400, "image-header-unreadable");
  need(ftyp, ftyp.body, 8);
  const brands = [fourcc(buf, ftyp.body)];
  for (let at = ftyp.body + 8; at + 4 <= ftyp.end && brands.length < 64; at += 4) brands.push(fourcc(buf, at));
  if (!brands.some((b) => HEIF_BRANDS.has(b))) throw err("HEIF file names no HEIC brand", 415, "unsupported-image-format");
  const meta = top.find((b) => b.type === "meta");
  if (!meta) throw err("HEIC file has no meta box", 400, "image-header-unreadable");
  need(meta, meta.body, 4);
  const kids = boxes(buf, meta.body + 4, meta.end, MAX_CHILD_BOXES);
  const kid = (t) => kids.find((b) => b.type === t);
  const hdlr = kid("hdlr");
  if (!hdlr || (need(hdlr, hdlr.body, 12), fourcc(buf, hdlr.body + 8)) !== "pict") throw err("HEIC file holds no picture handler", 400, "image-header-unreadable");
  const pitm = kid("pitm");
  if (!pitm) throw err("HEIC file names no primary image", 400, "image-header-unreadable");
  const primaryId = uint(buf, pitm, pitm.body + 4, buf[pitm.body] === 0 ? 2 : 4);
  const iinf = kid("iinf");
  const types = iinf ? parseIinf(buf, iinf) : new Map();
  const iloc = kid("iloc");
  const locs = iloc ? parseIloc(buf, iloc) : new Map();
  const idatBox = kid("idat");
  const idat = idatBox ? { start: idatBox.body, end: idatBox.end } : { start: 0, end: 0 };
  const iref = kid("iref");
  const refs = iref ? parseIref(buf, iref) : [];
  // Properties: ipco's children, numbered from 1, and each item's list of them.
  const iprp = kid("iprp");
  let props = [], assoc = new Map();
  if (iprp) {
    const p = boxes(buf, iprp.body, iprp.end, 16);
    const ipco = p.find((b) => b.type === "ipco");
    if (ipco) props = boxes(buf, ipco.body, ipco.end, MAX_CHILD_BOXES);
    for (const ipma of p.filter((b) => b.type === "ipma")) for (const [id, list] of parseIpma(buf, ipma)) {
      const have = assoc.get(id) || [];
      // A real item links a handful of properties; a file that links one item
      // to thousands is refused here, before any lookup multiplies the work.
      if (have.length + list.length > HEIF_MAX_ITEM_PROPS) throw err("HEIC file links too many properties to one image", 400, "image-header-unreadable");
      for (const i of list) have.push(i);
      assoc.set(id, have);
    }
  }
  const propsOf = (id) => (assoc.get(id) || []).map((i) => props[i - 1]).filter(Boolean);
  const ispeSeen = new Map();
  const ispeOf = (id) => {
    if (ispeSeen.has(id)) return ispeSeen.get(id);
    const b = propsOf(id).find((x) => x.type === "ispe");
    let size = null;
    if (b) { need(b, b.body, 12); size = { width: buf.readUInt32BE(b.body + 4), height: buf.readUInt32BE(b.body + 8) }; }
    ispeSeen.set(id, size);
    return size;
  };
  const primaryType = types.get(primaryId) || null;
  const primarySize = ispeOf(primaryId);
  let rotation = 0;
  const irot = propsOf(primaryId).find((x) => x.type === "irot");
  if (irot) { need(irot, irot.body, 1); rotation = (buf[irot.body] & 3) * 90; }
  // Every image item's declared size (thumbnails, alpha and depth planes too).
  const images = [];
  for (const [id, type] of types) {
    if (type === "Exif" || type === "mime" || type === "uri ") continue;
    const size = ispeOf(id);
    if (size) images.push({ id, type, ...size });
  }
  let grid = null;
  if (primaryType === "grid") {
    const tiles = (refs.find((r) => r.type === "dimg" && r.from === primaryId) || { to: [] }).to;
    const data = itemBytes(buf, locs.get(primaryId), idat, 64);
    if (!data || data.length < 8) throw err("HEIC grid gives no layout", 400, "image-header-unreadable");
    const wide = (data[1] & 1) === 1;
    if (wide && data.length < 12) throw err("HEIC grid gives no layout", 400, "image-header-unreadable");
    const rows = data[2] + 1, columns = data[3] + 1;
    const width = wide ? data.readUInt32BE(4) : data.readUInt16BE(4);
    const height = wide ? data.readUInt32BE(8) : data.readUInt16BE(6);
    // The tile list is the file's own reference count (up to 65,535): check it
    // against the layout and the tile cap before any per-tile work.
    if (tiles.length > HEIF_MAX_TILES || tiles.length !== rows * columns) throw err("HEIC grid tiles do not match its layout", 400, "image-header-unreadable");
    grid = { rows, columns, width, height, tiles: tiles.map((id) => ({ id, type: types.get(id) || null, ...(ispeOf(id) || { width: 0, height: 0 }) })) };
  }
  // The coded data of the primary image and its tiles lies inside the file.
  const inside = (id) => {
    const loc = locs.get(id);
    if (!loc) throw err("HEIC image names no location for its data", 400, "image-header-unreadable");
    const src = loc.method === 1 ? idat : loc.method === 0 ? { start: 0, end: buf.length } : null;
    if (!src) throw err("HEIC image data is stored in a way this reader does not follow", 415, "unsupported-image-format");
    for (const { offset, length } of loc.extents) {
      if (src.start + offset + length > src.end || length === 0 && src.start + offset >= src.end) throw err("HEIC image data lies outside the file (the file is cut short or damaged)", 400, "image-header-unreadable");
    }
  };
  if (primaryType === "hvc1") inside(primaryId);
  if (grid) for (const t of grid.tiles) inside(t.id);
  const exifId = [...types].find(([, t]) => t === "Exif")?.[0];
  return { brands, primaryId, primaryType, width: primarySize?.width ?? null, height: primarySize?.height ?? null, rotation, images, grid, exifLoc: exifId != null ? locs.get(exifId) : null, idat };
}

/**
 * Hold a HEIF layout to a tool's caps before the decoder runs: 415 for a
 * coding this path does not decode, 413 past the pixel or side cap, 400 for a
 * grid that does not add up. Answers the declared { width, height }.
 */
export function assertHeifDecodable(layout, { field = "image", tool = "this tool", maxPixels = Infinity, maxSide = Infinity } = {}) {
  const over = (w, h) => w > maxSide || h > maxSide || w * h > maxPixels;
  const capText = () => `${Number.isFinite(maxPixels) ? `${(maxPixels / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })} megapixels` : "its pixel cap"}${Number.isFinite(maxSide) ? ` and ${maxSide.toLocaleString("en-US")} pixels a side` : ""}`;
  const t = layout.primaryType;
  if (t !== "hvc1" && t !== "grid") {
    const what = t === "av01" ? "AV1 (AVIF)" : t ? `"${t.replace(/[^\x20-\x7e]/g, "?")}"` : "an unnamed coding";
    throw err(`"${field}" is a HEIF image coded as ${what}; ${tool} reads HEVC-coded HEIC (the format phone cameras write). Send it as JPEG or PNG.`, 415, "unsupported-image-format");
  }
  const { width, height } = layout;
  if (!(width > 0) || !(height > 0)) throw err(`"${field}" is HEIC but its header gives no width and height`, 400, "image-header-unreadable");
  if (over(width, height)) throw err(`"${field}" declares ${width}x${height} pixels; ${tool} takes at most ${capText()}`, 413, "image-too-many-pixels");
  for (const img of layout.images) {
    if (over(img.width, img.height)) throw err(`"${field}" holds an image declaring ${img.width}x${img.height} pixels; ${tool} takes at most ${capText()}`, 413, "image-too-many-pixels");
  }
  if (layout.grid) {
    const g = layout.grid;
    if (g.rows * g.columns !== g.tiles.length || g.tiles.length > HEIF_MAX_TILES) throw err(`"${field}" is a HEIC grid whose tiles do not match its layout`, 400, "image-header-unreadable");
    if (over(g.width, g.height) || g.width > width || g.height > height) throw err(`"${field}" declares a ${g.width}x${g.height} grid; ${tool} takes at most ${capText()} and the image's own size`, 413, "image-too-many-pixels");
    const first = g.tiles[0];
    for (const tile of g.tiles) {
      if (tile.type !== "hvc1") throw err(`"${field}" is a HEIC grid with tiles that are not HEVC-coded; ${tool} reads HEVC-coded HEIC`, 415, "unsupported-image-format");
      if (!(tile.width > 0) || !(tile.height > 0)) throw err(`"${field}" is a HEIC grid with a tile of no declared size`, 400, "image-header-unreadable");
      if (tile.width !== first.width || tile.height !== first.height) throw err(`"${field}" is a HEIC grid whose tiles differ in size`, 400, "image-header-unreadable");
    }
    // The tiles cover the canvas, with padding inside the last row and column
    // only, so the tiles together hold at most one tile's row and column more
    // than the canvas.
    const covers = (n, tile, out) => n * tile >= out && (n - 1) * tile < out;
    if (!covers(g.columns, first.width, g.width) || !covers(g.rows, first.height, g.height)) throw err(`"${field}" is a HEIC grid whose tiles declare far more pixels than its canvas`, 413, "image-too-many-pixels");
  }
  return { width, height };
}

/** The TIFF (EXIF) payload of a HEIF file's Exif item, or null. No decode. */
export function heifExifBuffer(buf) {
  let layout;
  try { layout = heifLayout(buf); } catch { return null; }
  const data = layout.exifLoc ? itemBytes(buf, layout.exifLoc, layout.idat, 4 * 1024 * 1024) : null;
  if (!data || data.length < 12) return null;
  // The payload starts with the offset of the TIFF header past these 4 bytes.
  const skip = data.readUInt32BE(0);
  const tiff = 4 + skip;
  if (tiff + 8 > data.length) return null;
  const head = data.toString("latin1", tiff, tiff + 4);
  return head === "II*\0" || head === "MM\0*" ? data.subarray(tiff) : null;
}

// --- the decode pool ---------------------------------------------------------
let wasmModule = null;
function decoderModule() {
  if (!wasmModule) {
    wasmModule = readFile(require.resolve("libheif-js/libheif-wasm/libheif.wasm")).then((b) => WebAssembly.compile(b));
    wasmModule.catch(() => { wasmModule = null; });
  }
  return wasmModule;
}
let running = 0;
let runningBytes = 0;
let live = 0;
let started = 0;
const waiting = [];
const admission = createPoolAdmission({ soft: QUEUE_MAX, hard: QUEUE_HARD_MAX, hardBytes: QUEUE_HARD_BYTES });
const shed = (message) => Object.assign(new Error(message), { statusCode: 503, retryAfter: 5, shed: true });
const fitsNow = (memory) => running < HEIC_WORKERS_MAX && runningBytes + memory <= HEIC_RUNNING_MEMORY_MAX_BYTES;
const leftError = (signal) => (signal?.reason instanceof Error && signal.reason.statusCode ? signal.reason : err("The connection closed before the HEIC photo was decoded; nothing more ran.", 499));
function acquire(who, bytes, memory, signal = null) {
  if (signal?.aborted) return Promise.reject(leftError(signal));
  // A free slot is taken at once only when nobody waits: a call's next photo
  // stands behind every job already waiting, which the pool's fairness orders.
  if (waiting.length === 0 && fitsNow(memory)) { running++; runningBytes += memory; admission.hold(who); return Promise.resolve(); }
  const admitted = admission.admit(waiting, who, bytes);
  if (admitted.refused) return Promise.reject(shed(admitted.refused === "own" ? `HEIC decoding is busy, with this caller's earlier images already waiting; send this one once one of them is answered.${notChargedHere()}` : `HEIC decoding is busy; retry in a few seconds.${notChargedHere()}`));
  for (const v of admitted.evicted) { admission.free(v.who); v.reject(shed(`HEIC decoding is busy; retry in a few seconds.${notChargedHere()}`)); }
  admission.hold(who);
  return new Promise((resolve, reject) => {
    // A caller whose connection closed (and whose call is no longer charged)
    // leaves the line: its place is freed and nothing of it is decoded.
    const job = { who, bytes, memory, resolve: () => { signal?.removeEventListener("abort", onLeft); resolve(); }, reject: (e) => { signal?.removeEventListener("abort", onLeft); reject(e); } };
    function onLeft() {
      const at = waiting.indexOf(job);
      if (at < 0) return;
      waiting.splice(at, 1);
      admission.free(who);
      reject(leftError(signal));
    }
    signal?.addEventListener("abort", onLeft, { once: true });
    waiting.push(job);
  });
}
function release(who, memory) {
  admission.free(who);
  running--;
  runningBytes -= memory;
  // The next job by the pool's fairness starts once its memory fits beside
  // the decodes still running; it never waits on an empty pool, since every
  // admitted job fits the bound alone.
  while (waiting.length) {
    const at = admission.next(waiting);
    if (at < 0 || !fitsNow(waiting[at].memory)) return;
    const job = waiting.splice(at, 1)[0];
    running++;
    runningBytes += job.memory;
    job.resolve();
  }
}
/**
 * The pool, for tests: decodes running and waiting, the memory the running
 * ones are counted at, decode threads alive now (counted down on each
 * thread's exit event), threads started, and whether the decoder module was
 * ever read.
 */
export function heicPoolState() { return { running, waiting: waiting.length, runningBytes, live, started, moduleLoaded: wasmModule !== null }; }
let workerPath = HEIF_WORKER;
/** Tests: run decodes on another worker script (null restores the decoder). */
export function __setHeicWorkerForTest(path) { workerPath = path || HEIF_WORKER; }
let onStart = null;
/** Tests: called with each decode's file size as its thread starts, in slot order (null clears it). */
export function __onHeicStartForTest(fn) { onStart = typeof fn === "function" ? fn : null; }

/**
 * Decode a HEIC image to PNG (or JPEG, `output: "jpeg"`) for a tool, after
 * holding its layout to the tool's caps. Resolves { buffer, contentType,
 * width, height }.
 */
export async function decodeHeic(buf, { field = "image", tool = "this tool", maxPixels = Infinity, maxSide = Infinity, output = "png", timeoutMs = HEIC_JOB_TIMEOUT_MS, memoryCapBytes: capOverride = null, callBudget = null, signal = currentCallerLeftSignal() } = {}) {
  if (!heicDecodeEnabled()) throw err(`"${field}" is HEIC; ${tool} does not read HEIC on this server. ${HEIC_CONVERT_TEXT}${notChargedHere()}`, 415, "unsupported-image-format");
  const layout = heifLayout(buf);
  const { width, height } = assertHeifDecodable(layout, { field, tool, maxPixels, maxSide });
  const memory = heicDecodeMemoryBytes(width * height);
  if (memory > HEIC_RUNNING_MEMORY_MAX_BYTES) throw err(`"${field}" declares ${width}x${height} pixels; decoding a HEIC photo that large needs more memory than this server gives one image. Send it as JPEG, or a smaller HEIC.`, 413, "image-too-many-pixels");
  // `memoryCapBytes` lowers the ceiling (tests); it never raises it.
  const memoryCapBytes = Math.min(HEIC_MEMORY_MAX_BYTES, MEMORY_BASE_BYTES + MEMORY_PER_PIXEL * width * height, capOverride > 0 ? capOverride : Infinity);
  const module = await decoderModule().catch(() => { throw err("HEIC decoder is unavailable right now; retry shortly", 503); });
  const spentText = () => `HEIC photos in one ${tool} call may take ${Math.round(callBudget.totalMs / 1000)}s of decoding in all, and this call used it up at "${field}". Send fewer HEIC photos per call, or send them as JPEG or PNG.${notChargedHere()}`;
  if (callBudget && callBudget.leftMs() <= 0) throw err(spentText(), 422, "image-too-slow");
  if (ceilingPassed()) throw ceilingCutError();
  const who = poolCaller();
  await acquire(who, buf.length, memory, signal);
  const heldAt = performance.now();
  try {
    // The whole run (thread start and decode) ends by the call's budget and
    // the run's ceiling, whichever is sooner.
    const budgetLeft = callBudget ? callBudget.leftMs() : Infinity;
    const runMs = capByCeiling(budgetLeft);
    const cutText = runMs < budgetLeft ? null : callBudget ? spentText() : null;
    return await runDecode({ module, buf, memoryCapBytes, maxPixels: Math.min(maxPixels, width * height), output: output === "jpeg" ? "jpeg" : "png", timeoutMs: Math.min(timeoutMs, runMs), runMs, cutText, signal, tool });
  } finally {
    callBudget?.spend(performance.now() - heldAt);
    release(who, memory);
  }
}

function runDecode({ module, buf, memoryCapBytes, maxPixels, output, timeoutMs, runMs = Infinity, cutText = null, signal = null, tool }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(leftError(signal)); return; }
    const worker = new Worker(workerPath, {
      env: threadEnv([]),
      workerData: { module, buffer: buf, memoryCapBytes, maxPixels, output },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    live++;
    started++;
    onStart?.(buf.length);
    worker.once("exit", () => { live--; });
    let done = false;
    const onLeft = () => finish(reject, leftError(signal));
    // The run's whole time (the call's budget, the run's ceiling): a ceiling
    // cut is a 504, a spent budget a 422 that names it.
    const whole = Number.isFinite(runMs) ? setTimeout(() => finish(reject, cutText ? err(cutText, 422, "image-too-slow") : ceilingCutError()), Math.max(1, runMs)) : null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (whole) clearTimeout(whole);
      signal?.removeEventListener("abort", onLeft);
      worker.terminate();
      fn(v);
    };
    signal?.addEventListener("abort", onLeft, { once: true });
    let timer = setTimeout(() => finish(reject, err(`HEIC decoder did not start within ${LOAD_TIMEOUT_MS / 1000}s; retry shortly`, 503)), LOAD_TIMEOUT_MS);
    worker.on("message", (msg) => {
      if (msg.started) {
        clearTimeout(timer);
        timer = setTimeout(() => finish(reject, err(`HEIC image took longer than ${timeoutMs / 1000}s to decode; ${tool} could not read it`, 422, "image-too-slow")), timeoutMs);
        return;
      }
      if (msg.error) finish(reject, err(msg.error, msg.statusCode || 422));
      else {
        const { image, contentType, width, height, decodeMs, encodeMs } = msg.result;
        finish(resolve, { buffer: Buffer.from(image.buffer, image.byteOffset, image.byteLength), contentType, width, height, decodeMs, encodeMs });
      }
    });
    worker.on("error", (e) => {
      if (e?.code === "ERR_WORKER_OUT_OF_MEMORY") finish(reject, err("HEIC image needs more memory to decode than this tool allows", 422));
      else finish(reject, err("HEIC image could not be decoded (damaged or truncated)", 422));
    });
    worker.on("exit", () => finish(reject, err("HEIC decoder stopped before it answered", 500)));
  });
}
