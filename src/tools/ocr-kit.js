// OCR kit — extract text from images. Pure-CPU via tesseract.js (WASM
// Tesseract bundled, no native bins, no API keys, no upstream calls). Agents
// constantly need to OCR a scanned doc, screenshot, or receipt before any
// downstream text tool can run — Bazaar has zero coverage here, Agent402 had
// zero coverage here, so this is the canonical gap filler.
//
// Accepts either a base64-encoded image (same contract as image-kit) OR a URL
// to fetch via safeFetch. Returns extracted text + confidence + per-line boxes
// so a caller can pick up coordinates for hit-testing (receipts, invoices).
//
// Pricing tier $0.01 — OCR is meaningfully more compute than a hash but less
// than browser/PDF tooling. PoW-eligible (pure CPU, no network in the hot path).
import { loadTesseract } from "./lazy-deps.js";
import { safeFetch } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { placeCallerOf } from "../dispatch-caller.js";
import { createCallerTurns, TurnRefused } from "../caller-turns.js";
import { cdnSyncLeftMs } from "../cdn-sync-window.js";
import { evmCredentialBudgetMs } from "../evm-validity.js";
import { freeModeOn } from "../payer.js";
import { hasPaidRecord } from "../paid-record.js";
import { notChargedOn } from "../not-charged.js";
import { readInlineImage, isDataUrl, inlineImageSchemaText, decodableImage } from "../inline-image.js";
import { heicDecodeEnabled, withHeic } from "../heic-switch.js";
import { pngDecoderView, pngDataWithinPicture, gifFirstImageView, jpegHasTooManyScans } from "./image-headers.js";
import { existsSync } from "node:fs";
import { privateCacheDir } from "../private-cache-dir.js";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { responseOff, responseOnce } from "../response-events.js";
import { relaysStrangersText } from "./provenance.js";

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const MAX_FETCH = 8 * 1024 * 1024; // 8 MB cap when fetching from a URL

// Language data is read from a local directory, never fetched at request time:
// scripts/fetch-tessdata.js installs the pinned, hash-checked files there (the
// Dockerfile runs it at build time). OCR_TESSDATA_DIR overrides the default
// <repo>/tessdata. tesseract.js caches nothing (cacheMethod "none"), and its
// cachePath points at this user's own private temp folder (0700, never a link,
// never another user's: src/private-cache-dir.js) so no code path writes into
// the working directory or a folder another user of the host made.
export const TESSDATA_DIR = resolve(process.env.OCR_TESSDATA_DIR || fileURLToPath(new URL("../../tessdata", import.meta.url)));
const TESS_CACHE_PREFIX = "agent402-tessdata-cache";
const TESSERACT_WORKER = fileURLToPath(new URL("./tesseract-worker.cjs", import.meta.url));

export function tessdataInstalled(lang) {
  return existsSync(join(TESSDATA_DIR, `${lang}.traineddata.gz`));
}

// What recognize() is asked for. tesseract.js returns only the text unless an
// output is named: `blocks` is the page tree (blocks, paragraphs, lines, words)
// the per-line text and boxes come from, and `tsv` carries each word's
// confidence to six places, which the tree rounds down to a whole number.
export const OCR_OUTPUT = Object.freeze({ text: true, blocks: true, tsv: true });

/** Each word's confidence per line, from the TSV, keyed by the line's box
 *  (null for a box two lines share, so neither borrows the other's words). */
function tsvLineWords(tsv) {
  const out = new Map();
  if (typeof tsv !== "string") return out;
  let words = null;
  for (const row of tsv.split("\n")) {
    const c = row.split("\t");
    if (c[0] === "4") {
      const [x0, y0, w, h] = [c[6], c[7], c[8], c[9]].map(Number);
      const box = `${x0},${y0},${x0 + w},${y0 + h}`;
      words = out.has(box) ? null : [];
      out.set(box, words);
    } else if (c[0] === "5" && words) {
      const conf = Number(c[10]);
      if (Number.isFinite(conf)) words.push(conf);
    }
  }
  return out;
}

/**
 * The answer's per-line rows from a recognize() result: the text, the line's
 * confidence (0-100, two places) and its box, in reading order. Tesseract's
 * line confidence is 100 + 5 x its words' mean certainty, which is the mean of
 * the words' confidences while no word is clipped at 0; the tree carries it
 * rounded down to a whole number. So a line whose words the TSV lists (same
 * box) with none at 0 gets that mean, and any other line the whole number.
 */
export function ocrLines(data) {
  const words = tsvLineWords(data?.tsv);
  const lines = [];
  for (const b of data?.blocks ?? []) for (const p of b?.paragraphs ?? []) for (const l of p?.lines ?? []) lines.push(l);
  return lines.map((l) => {
    const bbox = l.bbox ? { x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1 } : null;
    let confidence = typeof l.confidence === "number" ? l.confidence : null;
    const ws = bbox ? words.get(`${bbox.x0},${bbox.y0},${bbox.x1},${bbox.y1}`) : null;
    if (confidence !== null && ws?.length && ws.every((x) => x > 0)) {
      const mean = ws.reduce((a, x) => a + x, 0) / ws.length;
      if (Math.floor(mean) === Math.floor(confidence)) confidence = mean;
    }
    return {
      text: (l.text ?? "").trimEnd(),
      confidence: confidence === null ? null : +confidence.toFixed(2),
      bbox,
    };
  });
}

// One tesseract.js worker per language, in a small map with least-recently-used
// eviction. tesseract.js workers load the language model on first use, so a
// warm worker keeps model loading off the per-call path. Every worker that
// leaves the map (evicted, or dropped after a failure) is terminated once its
// in-flight recognition finishes, so a caller alternating languages never grows
// the thread count past the cap. An image over OCR_LARGE_PIXELS is read by an
// engine of its own (never a language's warm worker), which counts toward the
// same cap and is terminated when the image is done.
export const OCR_WORKER_MAX = 3;
const OCR_INIT_TIMEOUT_MS = Number(process.env.OCR_INIT_TIMEOUT_MS) || 30_000;
const workers = new Map(); // lang -> { promise, active, retired }
let ownEngines = 0; // engines alive outside the map (one large image each)
const standIns = new Map(); // lang -> a stand-in engine (tests)

// Each entry carries `gone`, settled once its worker has terminated (or never
// started), so a caller that must wait for the thread to be gone can await it.
function newEntry(promise) {
  const entry = { promise, active: 0, retired: false, terminated: null };
  entry.gone = new Promise((r) => { entry.markGone = r; });
  return entry;
}
function terminateEntry(entry, worker) {
  if (!entry.terminated) {
    entry.terminated = Promise.resolve(worker ?? entry.promise).then((w) => w.terminate()).catch(() => { /* never started */ });
    entry.terminated.finally(() => entry.markGone?.());
  }
  return entry.terminated;
}
function retireEntry(entry) {
  entry.retired = true;
  if (entry.active === 0) terminateEntry(entry);
}

function dropEntry(lang, entry) {
  if (workers.get(lang) === entry) workers.delete(lang);
  retireEntry(entry);
}

/** Start an engine for `lang` (not yet in the map): its worker, under the
 *  startup deadline. */
function startEntry(lang) {
  if (standIns.has(lang)) return newEntry(Promise.resolve(standIns.get(lang)));
  if (!tessdataInstalled(lang)) {
    throw bad(`OCR language data for "${lang}" is not installed on this server`, 503);
  }
  const cachePath = privateCacheDir(TESS_CACHE_PREFIX);
  const entry = newEntry(null);
  const started = loadTesseract().then(({ createWorker }) => createWorker(lang, undefined, {
    langPath: TESSDATA_DIR,
    cachePath,
    // The package's worker script, answering each job once (see the file).
    workerPath: TESSERACT_WORKER,
    cacheMethod: "none",
    gzip: true,
    // CRITICAL: on a worker 'reject' (e.g. a malformed image tesseract can't
    // decode) tesseract.js rejects the recognize() promise AND, when no
    // errorHandler is set, `throw`s inside its own message handler, which
    // escapes as an uncaughtException and, with the A402-10 fatal handler,
    // would let one bad image crash the whole server (a DoS). Providing a
    // handler routes that error here instead of throwing; the same error
    // still rejects recognize(), which the caller below try/catches into a
    // clean 422 (undecodable image) or 500 (engine failure). So this contains
    // the stray throw without hiding the failure.
    errorHandler: (e) => {
      console.error("[ocr] tesseract worker error (contained):", (e && e.message) || e);
    },
  }));
  // tesseract.js never settles createWorker when language initialization fails
  // (an unreadable data file), so startup carries its own deadline. A worker
  // that starts after the deadline, or after its entry was retired (a run
  // ended before the engine was up), is terminated as soon as it appears.
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(bad(`OCR engine for "${lang}" did not start`, 503)), OCR_INIT_TIMEOUT_MS);
    timer.unref?.();
  });
  entry.promise = Promise.race([started, deadline]);
  entry.promise.finally(() => clearTimeout(timer)).catch(() => {});
  started.then((w) => { if (entry.retired && entry.active === 0) w.terminate(); }).catch(() => {});
  return entry;
}

/** Engines alive never pass OCR_WORKER_MAX: the least recently used language
 *  worker leaves the map to make room for one more (never `keep`). */
function makeRoom(keep = null) {
  while (workers.size + ownEngines > OCR_WORKER_MAX) {
    const others = [...workers.entries()].filter(([, e]) => e !== keep);
    // An idle worker first: one that is reading stays warm for its language.
    const oldest = others.find(([, e]) => e.active === 0) ?? others[0];
    if (!oldest) return;
    dropEntry(oldest[0], oldest[1]);
  }
}

function getWorkerEntry(lang) {
  let entry = workers.get(lang);
  if (entry) {
    workers.delete(lang); // re-insert to mark most recently used
    workers.set(lang, entry);
    return entry;
  }
  entry = startEntry(lang);
  // A worker that fails to start leaves the map so the next request retries.
  entry.promise.catch(() => dropEntry(lang, entry));
  workers.set(lang, entry);
  makeRoom(entry);
  return entry;
}

/** An engine for one large image, outside the map and inside the cap. */
function startOwnEngine(lang) {
  const entry = startEntry(lang);
  entry.own = true;
  ownEngines++;
  entry.gone.then(() => { ownEngines--; });
  entry.promise.catch(() => retireEntry(entry));
  makeRoom();
  return entry;
}

/** Test hook: how many engines are held, and terminate them all. */
export const __ocrTest = {
  workerCount: () => workers.size + ownEngines,
  /** Put a stand-in engine in a language's place (fault-path tests): every
   *  engine started for that language is this one, until the next inject. */
  inject(lang, worker) { standIns.set(lang, worker); workers.delete(lang); },
  async shutdown() { standIns.clear(); for (const [lang, entry] of [...workers]) dropEntry(lang, entry); },
};

// An inline image ("image", or a data: URL in "url"): the shared reader
// (src/inline-image.js) holds the decoded size and the declared type to the
// bytes before any decode, and fetches nothing; the format and the header's
// size are then read by imageFormatOf and checkImageHeader below, before the
// engine sees a byte. On a server that sets HEIC_DECODE=on (src/heic-switch.js),
// a HEIC photo is decoded to PNG first (src/tools/image-heif.js,
// its declared size held to the engine's caps before the decode), and the PNG
// then takes the same path.
export const OCR_INLINE_MAX_BYTES = 9_000_000; // the 12,000,000 base64 characters this field always took
// then takes the same path; with it off a HEIC photo answers 415.
const OCR_INLINE_FORMATS = withHeic(["png", "jpeg", "gif", "bmp", "tiff", "webp", "pnm"]);
function decodeImageInput(input, field = "image") {
  return heicForEngine(readInlineImage(input, { field, tool: "image-ocr", formats: OCR_INLINE_FORMATS, maxBytes: OCR_INLINE_MAX_BYTES, toolReadsHeader: true }).buffer, field);
}
function heicForEngine(buf, field) {
  return decodableImage(buf, { formats: OCR_INLINE_FORMATS, field, tool: "image-ocr", maxPixels: OCR_MAX_PIXELS, maxSide: OCR_MAX_SIDE });
}

// Tesseract supports a long list of languages by 3-letter ISO 639-2 code.
// Validate to a conservative whitelist of the common ones; each has pinned,
// locally installed language data (scripts/fetch-tessdata.js).
export const SUPPORTED_LANGS = new Set([
  "eng", "spa", "fra", "deu", "ita", "por", "nld", "rus", "pol", "tur",
  "chi_sim", "chi_tra", "jpn", "kor", "ara", "hin", "tha", "vie", "ukr", "ell",
]);

// The image formats the bundled Leptonica reads, by magic bytes. Anything
// else is refused before the engine sees it: Leptonica answers a PDF, a
// webpage or an SVG with a bare decode failure, which used to surface as a
// 500 "OCR failed: unknown" (2026-11-05).
export function imageFormatOf(buf) {
  if (!buf || buf.length < 8) return null;
  const b = buf;
  if (b[0] === 0x89 && b.subarray(1, 4).toString("latin1") === "PNG") return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  const s4 = b.subarray(0, 4).toString("latin1");
  if (s4 === "GIF8") return "gif";
  if (b[0] === 0x42 && b[1] === 0x4d) return "bmp";
  if (s4 === "II*\0" || s4 === "MM\0*") return "tiff";
  if (s4 === "RIFF" && b.length >= 12 && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (b[0] === 0x50 && b[1] >= 0x31 && b[1] <= 0x36 && /\s/.test(String.fromCharCode(b[2]))) return "pnm";
  return null;
}

export const OCR_FORMATS_TEXT = heicDecodeEnabled() ? "PNG, JPEG, GIF, BMP, TIFF, WebP, PNM or HEIC" : "PNG, JPEG, GIF, BMP, TIFF, WebP or PNM";

// The engine decodes the whole image into memory before it reads a line, and a
// small file can declare a huge canvas (a 150 KB PNG declaring 30000x30000
// grew the process by about 400 MB and kept it). The header's dimensions are
// read here and an image over the cap is refused before the engine sees it.
export const OCR_MAX_PIXELS = 64_000_000; // 64 megapixels, e.g. 8000x8000 or 9792x6528
export const OCR_MAX_SIDE = 32_767;
const OCR_MAX_MEGAPIXELS = OCR_MAX_PIXELS / 1e6;

/**
 * The longest side, in pixels, to downscale an image to so that it fits both
 * caps at its own aspect ratio. A resizer rounds the short side to a whole
 * pixel, so it is taken as rounded up, which keeps the result under the cap
 * whichever way the caller's resizer rounds.
 */
export function ocrDownscaleSide(width, height) {
  const long = Math.max(width, height), short = Math.min(width, height);
  // One above the floating-point estimate, then down to the first side that fits.
  let side = Math.min(OCR_MAX_SIDE, long, Math.floor(long * Math.sqrt(OCR_MAX_PIXELS / (width * height))) + 1);
  while (side > 1 && side * Math.max(1, Math.ceil((short * side) / long)) > OCR_MAX_PIXELS) side--;
  return side;
}

/** The 422 for an image over the cap: the limits, the image's own size and the
 *  side to downscale to, in fields and in the message (a connector shows the
 *  message alone). The handler adds the charge sentence on a route call only
 *  (`chargeClaim`, src/not-charged.js). */
function tooLarge(width, height) {
  const megapixels = Math.round((width * height) / 1e4) / 100;
  const side = ocrDownscaleSide(width, height);
  const fix = `Downscale the image so its longest side is at most ${side} pixels (that keeps its aspect ratio and lands under ${OCR_MAX_MEGAPIXELS} megapixels) and send it again. Text that stays about 20 pixels tall or more reads as well at that size as at full size.`;
  return Object.assign(
    bad(`the image is ${width}x${height} pixels (${megapixels} megapixels); image-ocr reads images up to ${OCR_MAX_MEGAPIXELS} megapixels and ${OCR_MAX_SIDE} pixels a side. ${fix}`, 422),
    {
      chargeClaim: true,
      hint: "image-too-large",
      width, height, megapixels,
      maxMegapixels: OCR_MAX_MEGAPIXELS, maxSide: OCR_MAX_SIDE, maxPixels: OCR_MAX_PIXELS,
      downscaleToLongestSide: side,
      fix,
      howToCallNote: `Send this request again with the image downscaled so its longest side is at most ${side} pixels.`,
    },
  );
}

/** A 422 for bytes that start like an image and do not hold a readable one. */
function undecodable(fmt, why) {
  return Object.assign(
    bad(`the image could not be decoded: it starts like a ${fmt.toUpperCase()} file but ${why}`, 422),
    { hint: "image-decode-failed" },
  );
}

const u16le = (b, o) => (o + 2 <= b.length ? b.readUInt16LE(o) : null);
const u16be = (b, o) => (o + 2 <= b.length ? b.readUInt16BE(o) : null);
const u32le = (b, o) => (o + 4 <= b.length ? b.readUInt32LE(o) : null);
const u32be = (b, o) => (o + 4 <= b.length ? b.readUInt32BE(o) : null);

function pngSize(b) {
  if (b.length < 24 || b.subarray(12, 16).toString("latin1") !== "IHDR") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpegSize(b) {
  let o = 2;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) return null;
    const m = b[o + 1];
    if (m === 0xff) { o++; continue; } // fill byte
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; } // no length
    if (m === 0xd9 || m === 0xda) return null; // end, or scan data before any frame header
    const len = b.readUInt16BE(o + 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (o + 9 > b.length) return null;
      return { height: b.readUInt16BE(o + 5), width: b.readUInt16BE(o + 7) };
    }
    o += 2 + len;
  }
  return null;
}

// The logical screen and the first image's own size (the engine reads the
// first image; take the larger of the two).
function gifSize(b) {
  if (b.length < 13) return null;
  let width = b.readUInt16LE(6), height = b.readUInt16LE(8);
  let o = 13;
  if (b[10] & 0x80) o += 3 * (1 << ((b[10] & 7) + 1));
  while (o < b.length) {
    const t = b[o];
    if (t === 0x2c) {
      const w = u16le(b, o + 5), h = u16le(b, o + 7);
      if (w == null || h == null) return null;
      return { width: Math.max(width, w), height: Math.max(height, h) };
    }
    if (t !== 0x21) break; // trailer or junk before any image
    o += 2;
    while (o < b.length && b[o] !== 0) o += b[o] + 1; // sub-blocks
    o++;
  }
  return null; // no image in the file
}

// tesseract.js converts every BMP with bmp-js before the engine sees it, and
// bmp-js reads a 40-byte info header, then a palette, then pixel rows from the
// end of the palette, allocating width x height x 4 bytes first. So a BMP is
// checked against what that reader will touch: an unchecked one answered 500
// with the reader's RangeError text (2026-11-07).
const BMP_DEPTHS = new Set([1, 4, 8, 16, 24, 32]);
function bmpCheck(b) {
  if (b.length < 54) return { problem: "is shorter than a BMP header" };
  const headerSize = b.readUInt32LE(14);
  if (headerSize < 40 || headerSize > 124) return { problem: "its header type is not one this reader takes" };
  const width = b.readInt32LE(18);
  const rawHeight = b.readInt32LE(22);
  const height = Math.abs(rawHeight);
  const bpp = b.readUInt16LE(28);
  const compress = b.readUInt32LE(30);
  const colors = b.readUInt32LE(46);
  if (width <= 0 || height === 0) return { problem: "its header gives no width or height" };
  if (!BMP_DEPTHS.has(bpp)) return { problem: `its bit depth (${bpp}) is not one this reader takes` };
  let pos = 54;
  if (bpp < 15) {
    const entries = colors === 0 ? 1 << bpp : colors;
    if (entries > 1 << bpp) return { problem: "its palette is larger than its bit depth allows" };
    pos += entries * 4;
    if (pos > b.length) return { problem: "is truncated (the palette runs past the end)" };
  }
  const rle = (bpp === 8 && compress === 1) || (bpp === 4 && compress === 2);
  if (!rle) {
    if (compress !== 0 && compress !== 3) return { problem: "uses a compression this reader does not take" };
    const stride = Math.ceil((width * bpp) / 32) * 4;
    if (pos + stride * height > b.length) return { problem: "is truncated (its pixel rows run past the end)", width, height };
  }
  return { width, height };
}

function tiffSize(b) {
  const le = b[0] === 0x49;
  const r16 = le ? u16le : u16be, r32 = le ? u32le : u32be;
  const ifd = r32(b, 4);
  if (ifd == null) return null;
  const n = r16(b, ifd);
  if (n == null) return null;
  let width = null, height = null;
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    const tag = r16(b, e), type = r16(b, e + 2);
    if (tag == null || type == null) return null;
    if (tag !== 256 && tag !== 257) continue;
    const v = type === 3 ? r16(b, e + 8) : type === 4 ? r32(b, e + 8) : null;
    if (v == null) return null;
    if (tag === 256) width = v; else height = v;
  }
  return width != null && height != null ? { width, height } : null;
}

function webpSize(b) {
  if (b.length < 30) return null;
  const kind = b.subarray(12, 16).toString("latin1");
  if (kind === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (kind === "VP8L") {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === "VP8X") {
    return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  return null;
}

function pnmSize(b) {
  const head = b.subarray(2, 1024).toString("latin1").replace(/#[^\n]*/g, " ");
  const m = /^\s+(\d{1,9})\s+(\d{1,9})/.exec(head);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

/**
 * Read the dimensions an image declares, and refuse one that the engine would
 * choke on: a header that does not give its size, a BMP the converter would
 * read past the end of, or a canvas over OCR_MAX_PIXELS / OCR_MAX_SIDE.
 */
export function checkImageHeader(buf, fmt) {
  let size;
  if (fmt === "bmp") {
    const r = bmpCheck(buf);
    if (r.problem) throw undecodable(fmt, r.problem);
    size = r;
  } else {
    const read = { png: pngSize, jpeg: jpegSize, gif: gifSize, tiff: tiffSize, webp: webpSize, pnm: pnmSize }[fmt];
    size = read ? read(buf) : null;
    if (!size) throw undecodable(fmt, "its header does not give the image's size");
  }
  const { width, height } = size;
  if (!(width > 0) || !(height > 0)) throw undecodable(fmt, "its header gives no width or height");
  if (width > OCR_MAX_SIDE || height > OCR_MAX_SIDE || width * height > OCR_MAX_PIXELS) throw tooLarge(width, height);
  return { width, height };
}

/** What a non-image body looks like, for the refusal's wording. */
function describeNonImage(buf) {
  const head = buf.subarray(0, 512).toString("latin1").trimStart();
  if (head.startsWith("%PDF-")) return "a PDF (use pdf-to-markdown for a PDF's text)";
  if (/^<\?xml[\s\S]*<svg|^<svg/i.test(head)) return "an SVG (a vector format; render it to PNG first)";
  if (/^<(!doctype html|html|head|body)/i.test(head)) return "an HTML page, not an image";
  if (/^[{[]/.test(head)) return "JSON, not an image";
  if (buf.subarray(4, 8).toString("latin1") === "ftyp") return "an HEIC/AVIF or video file (convert it to PNG or JPEG first)";
  return "not a recognized image";
}

/** A 422 for a body that is not an image the engine reads. */
function notAnImage(buf, from) {
  return Object.assign(
    bad(`${from} is ${describeNonImage(buf)}; image-ocr reads ${OCR_FORMATS_TEXT}`, 422),
    { hint: "unsupported-image-format" },
  );
}

// tesseract.js rejects with a STRING (its worker posts err.toString()), so a
// rejection has no .message: read both shapes.
const rejectionText = (e) => String((e && typeof e === "object" && e.message) || e || "").slice(0, 200);
// Leptonica's read failure, the WASM abort a malformed body causes (a
// truncated PNG aborts libpng) and the BMP converter reading past the end of
// its buffer: the bytes start like an image but do not decode. A bare WASM
// RuntimeError (a trap) is not here: on an image whose header checked out it
// is an engine fault, a 5xx, never the caller's.
export const DECODE_FAILURE = /attempting to read image|pixRead|Aborted\(|ERR_OUT_OF_RANGE|ERR_BUFFER_OUT_OF_BOUNDS/i;

// TURNS IN THE ENGINE. A large image costs the engine several bytes a pixel
// while it reads (a 64 MP photo grew the process by about 560 MB), so only one
// image above OCR_LARGE_PIXELS is in an engine at a time, in an engine of its
// own that is terminated when the image is done (its memory is gone before
// the next one starts, up to OCR_LARGE_RETIRE_WAIT_MS). Smaller images run on
// their language's worker, one at a time per language, and never wait behind
// a large one. At most OCR_WORKER_MAX engines run at once.
//
// Whose image is read next is decided across callers, not requests
// (src/caller-turns.js): a caller is every key its request carries (the
// signed payer, a credits key, a Tempo sender, the client address; for a step
// an in-process executor runs, those of the call that dispatched it,
// src/dispatch-caller.js). Images are read in the order they arrived, except
// that a caller's images are ordered as if each had arrived when its earlier
// one left the engine: one caller's second image waits behind every other
// caller's image that arrived before its first one ended.
//
// An image holds its engine for a bounded time:
//   - OCR_RUN_MAX_MS at most, and never past the time its own call can still
//     be answered and settled (its connection's CDN window, its payment
//     authorization's life: `callLeftMs`); past that it is a 422 that says
//     to downscale it;
//   - for a caller that has already used an engine in the last
//     OCR_FRESH_WINDOW_MS (ten minutes; every key counts, answered or not):
//     once another caller's image waits for that engine, OCR_TURN_MS from the
//     later of its own start and that image's place in line; then the image
//     in the engine gives way with a retryable 503 and the waiting one is
//     read. A caller's first image in that window is never asked to give
//     way: it runs to the limit above even while others wait, so ordinary
//     demand never ends one caller's one long image. ON THE LARGE LANE that
//     holds for a caller with a paid record (ocrLargeFirstRunWhole: a signed
//     payer or Tempo sender with a paid sale, a credits key); a caller with
//     none gives way on its first large image as a returning caller does,
//     once another caller's image waits, and is refused nothing. So parties
//     that never pay cannot each hold the one large engine for a whole run
//     while paying callers wait out their time;
//   - until its caller's connection closes: an abandoned image leaves the
//     engine, or the line, at once.
// Every one of those answers is uncharged, so the engine time such an image
// held (and a body that did not decode) counts OCR_UNPAID_WEIGHT times
// against its caller's place in line: a caller whose images fail, run out of
// time or are abandoned stands behind what other callers send meanwhile. That
// weight is kept only on an identity of the caller's own (the signed payer, a
// credits key, a Tempo sender); a caller that names none takes its plain
// engine time, so nobody behind a shared address waits for another's image.
//
// So an image waits, for each caller that stood ahead of it when it arrived,
// at most OCR_TURN_MS plus the engine's retirement when that caller has used
// an engine in the window, and at most that caller's own run limit when it
// has not (its first image). OCR_LARGE_WAIT_MS, the longest a call waits in
// line, covers one whole first image ahead. A call that waited out its
// time keeps its place in line for its retry (a ticket, two minutes, renewed
// by each retry), and no call that arrives later is ever read ahead of it.
//
// The line is bounded for memory, twice (src/caller-places.js). OCR_QUEUE_MAX
// images wait in all (OCR_LARGE_QUEUE_MAX of them large), holding at most
// OCR_QUEUE_MAX_BYTES between them: at that bound a caller that already holds
// a place is the one answered busy (its own images wait), and a caller that
// holds nothing is admitted over it, nobody giving way, up to the hard bound:
// OCR_QUEUE_HARD_MAX images (OCR_LARGE_QUEUE_HARD_MAX large) holding at most
// OCR_QUEUE_HARD_MAX_BYTES, the most the waiting images hold in memory. Only
// there does a caller holding nothing take a waiting place, the newest of the
// party holding the most (a caller's own key, then an address several wallets
// pay from), never from a caller holding one place while another party holds
// several.
export const OCR_LARGE_PIXELS = 16_000_000;
const envMs = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 1_000 ? n : dflt; };
export const OCR_TURN_MS = envMs("OCR_TURN_MS", 30_000);
export const OCR_RUN_MAX_MS = Math.max(OCR_TURN_MS, envMs("OCR_RUN_MAX_MS", 120_000));
export const OCR_LARGE_RETIRE_WAIT_MS = 10_000;
export const OCR_LARGE_WAIT_MS = OCR_RUN_MAX_MS + OCR_LARGE_RETIRE_WAIT_MS + 5_000;
/** A caller with no engine time in this long is never asked to give way (src/caller-turns.js). */
export const OCR_FRESH_WINDOW_MS = 10 * 60_000;
export const OCR_LARGE_QUEUE_MAX = 8;
export const OCR_QUEUE_MAX = 64;
export const OCR_QUEUE_MAX_BYTES = 96 * 1024 * 1024;
export const OCR_LARGE_QUEUE_HARD_MAX = 2 * OCR_LARGE_QUEUE_MAX;
export const OCR_QUEUE_HARD_MAX = 2 * OCR_QUEUE_MAX;
export const OCR_QUEUE_HARD_MAX_BYTES = 144 * 1024 * 1024;
/** Engine time that ended without an answer counts this many times (src/caller-turns.js). */
export const OCR_UNPAID_WEIGHT = 4;
/** A call waits in line only while its connection still leaves this long to read it. */
const OCR_MIN_RUN_MS = 5_000;
const LARGE_LANE = "large";
const laneOf = (lang) => `lang:${lang}`;
const limits = { turnMs: OCR_TURN_MS, runMaxMs: OCR_RUN_MAX_MS, waitMs: OCR_LARGE_WAIT_MS, retireMs: OCR_LARGE_RETIRE_WAIT_MS };
const turns = createCallerTurns({
  maxRunning: OCR_WORKER_MAX,
  maxWaiters: OCR_QUEUE_MAX,
  maxWaitersOf: (lane) => (lane === LARGE_LANE ? OCR_LARGE_QUEUE_MAX : OCR_QUEUE_MAX),
  maxBytes: OCR_QUEUE_MAX_BYTES,
  hardWaiters: OCR_QUEUE_HARD_MAX,
  hardWaitersOf: (lane) => (lane === LARGE_LANE ? OCR_LARGE_QUEUE_HARD_MAX : OCR_QUEUE_HARD_MAX),
  hardBytes: OCR_QUEUE_HARD_MAX_BYTES,
  unpaidWeight: OCR_UNPAID_WEIGHT,
  freshWindowMs: OCR_FRESH_WINDOW_MS,
});

function largeBusyError() {
  return Object.assign(
    bad(`image-ocr is reading another image over ${OCR_LARGE_PIXELS / 1e6} megapixels; retry in a minute, or send this one downscaled below ${OCR_LARGE_PIXELS / 1e6} megapixels to be read at once.`, 503),
    { retryAfter: 60, shed: true, hint: "large-image-busy", chargeClaim: true },
  );
}

function laneBusyError() {
  return Object.assign(
    bad("image-ocr has other images in this language waiting ahead of this one; retry in a few seconds.", 503),
    { retryAfter: 10, shed: true, hint: "ocr-busy", chargeClaim: true },
  );
}

/** The line is full and this caller already has an image in an engine or
 *  waiting: its own next image is the one refused. */
function ownImagesWaitError(large) {
  return Object.assign(
    bad("image-ocr already has an image of yours in an engine or waiting, and its line is full; send this one once that one is answered.", 503),
    { retryAfter: large ? 60 : 10, shed: true, hint: large ? "large-image-busy" : "ocr-busy", chargeClaim: true },
  );
}

/** The image in the engine gave its turn to another caller's waiting image. */
function gaveWayError(large, ms) {
  return Object.assign(
    bad(`image-ocr gave this image's turn to another caller's waiting image after ${Math.round(ms / 1000)} s in the engine; send it again, or downscaled so it reads sooner.`, 503),
    { retryAfter: 30, shed: true, hint: large ? "large-image-busy" : "ocr-busy", chargeClaim: true },
  );
}

/** The image was not read inside the time one image may hold an engine, or
 *  (`own`) inside the time its own call could still be answered and settled. */
function tooSlowError(ms, own = false) {
  const fix = "Downscale or crop the image and send it again. Text that stays about 20 pixels tall or more reads as well at a smaller size.";
  const limit = own ? "as long as this call's connection and payment authorization allow" : "as long as image-ocr spends on one image";
  return Object.assign(
    bad(`the image was not read within ${Math.round(ms / 1000)} s, ${limit}. ${fix}`, 422),
    { hint: "image-too-slow", chargeClaim: true, fix, howToCallNote: "Send this request again with the image downscaled or cropped." },
  );
}

/** The caller's connection closed before the image was read: the dispatcher
 *  reads this shape (src/hangup-settlement.js isClientGoneAbort) as a 499. */
function clientGone() {
  return Object.assign(new Error("The connection closed before the image was read."), { name: "AbortError", statusCode: 499, clientGone: true, chargeClaim: true });
}

/** True when the request's connection closed before any response header. */
function clientLeft(req) {
  if (!req || typeof req !== "object") return false;
  const res = req.res;
  if (!res || typeof res !== "object" || res.headersSent) return false;
  if (Object.hasOwn(req, "__a402ClientGoneAt") && Number(req.__a402ClientGoneAt) > 0) return true;
  return res.destroyed === true || req.socket?.destroyed === true;
}

/** Call `left` once if the request's connection closes unanswered; returns the unwatch. */
function watchClient(req, left) {
  const res = req && typeof req === "object" ? req.res : null;
  if (!res || typeof res.once !== "function" || typeof res.removeListener !== "function") return () => {};
  const onClose = () => { if (clientLeft(req)) left(); };
  responseOnce(res, "close", onClose);
  return () => responseOff(res, "close", onClose);
}

/** Does this caller's first large image run whole (never asked to give way)?
 *  True for a caller with a paid record: a signed payer or a Tempo sender the
 *  paid record holds (src/paid-record.js hasPaidRecord, which reads an
 *  unreadable ledger as paid), or a prepaid credits key. A caller that names
 *  none of those (an address, a payment that signs no payer) has no record
 *  to read. On a free server nobody can pay, so every caller's does. */
export function ocrLargeFirstRunWhole(who) {
  if (freeModeOn()) return true;
  const keys = Array.isArray(who) ? who : typeof who === "string" ? [who] : [];
  return keys.some((k) => {
    if (typeof k !== "string") return false;
    if (k.startsWith("credits:")) return true;
    const m = /^(?:payer|tempo):(.+)$/.exec(k);
    return !!m && hasPaidRecord(m[1]);
  });
}
/** Take a turn on a lane under the rule above. */
function takeTurn(lane, who, opts) {
  return turns.acquire(lane, who, { ...opts, firstRunWhole: lane !== LARGE_LANE || ocrLargeFirstRunWhole(who) });
}

/** Test hook for the engines' turns. */
export const __ocrLargeTest = {
  /** Take a turn on the large lane; resolves to its release function. */
  acquire(waitMs = limits.waitMs, who = null, bytes = 0) {
    const pending = takeTurn(LARGE_LANE, who, { waitMs, bytes });
    const out = pending.then((turn) => Object.assign((how) => turn.release(how), { turn }), (e) => { throw e instanceof TurnRefused && e.why !== "left" ? (e.why === "own" ? ownImagesWaitError(true) : largeBusyError()) : e; });
    out.cancel = () => pending.cancel();
    return out;
  },
  state: () => turns.state(LARGE_LANE),
  lane: (lang) => turns.state(laneOf(lang)),
  recognize: doRecognize,
  /** Set the time limits for a test; returns the function that restores them. */
  limits(next) { const was = { ...limits }; Object.assign(limits, next); return () => { Object.assign(limits, was); }; },
  /** Forget every caller's used time and kept place. */
  reset: () => turns.reset(),
};

/** The caller a large image's place is held for: the request's, else the
 *  caller an in-process executor runs this call for (src/dispatch-caller.js),
 *  else one shared key, so a place is never held uncounted. */
function ocrCallerOf(req) {
  return placeCallerOf(req);
}

/** How long this request's call can still be answered and settled: its
 *  connection's CDN answer window (src/cdn-sync-window.js) and its payment
 *  authorization's settleable life, or a run window its gate presented
 *  (src/evm-validity.js), whichever ends first; null when nothing bounds it.
 *  In FREE_MODE no payment header is verified, so none bounds a call there. */
function callLeftMs(req) {
  if (!req || typeof req !== "object") return null;
  let left = cdnSyncLeftMs(req);
  try {
    const paid = req.headers && typeof req.headers === "object" && !freeModeOn() ? evmCredentialBudgetMs(req) : null;
    if (paid !== null) left = left === null ? paid : Math.min(left, paid);
  } catch { /* no bound to read */ }
  return left;
}

const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((r) => { timer = setTimeout(r, ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
};

async function doRecognize(buf, lang, fmt, pixels = 0, who = null, req = null, heldBytes = buf.length) {
  const large = pixels > OCR_LARGE_PIXELS;
  const busy = () => (large ? largeBusyError() : laneBusyError());
  const left = callLeftMs(req);
  const windowEnd = left === null ? Infinity : Date.now() + left;
  if (clientLeft(req)) throw clientGone();
  const pending = takeTurn(large ? LARGE_LANE : laneOf(lang), who, { waitMs: Math.min(limits.waitMs, windowEnd - Date.now() - OCR_MIN_RUN_MS), bytes: heldBytes });
  // A caller that leaves gives up its place in line, then its engine.
  let onLeft = () => pending.cancel();
  const unwatch = watchClient(req, () => onLeft());
  let turn;
  try { turn = await pending; } catch (e) {
    unwatch();
    if (e instanceof TurnRefused) throw e.why === "left" ? clientGone() : e.why === "own" ? ownImagesWaitError(large) : busy();
    throw e;
  }
  let entry = null, cut = null, timer = null, failed = false, unpaid = false;
  try {
    const stop = new Promise((resolve) => {
      const end = (why) => { if (!cut) { cut = why; resolve({ cut }); } };
      onLeft = () => end("gone");
      const deadlineAt = Math.min(turn.startedAt + limits.runMaxMs, windowEnd);
      const arm = () => {
        clearTimeout(timer);
        if (cut) return;
        const now = Date.now();
        // The call's own time ending on an image that waited in line is the line's doing.
        if (now >= deadlineAt) return end(deadlineAt !== windowEnd ? "deadline" : turn.waitedMs > 1_000 ? "line" : "window");
        const yieldAt = turn.yieldAt(limits.turnMs);
        if (now >= yieldAt) return end("yield");
        timer = setTimeout(arm, Math.min(deadlineAt, yieldAt) - now);
      };
      turn.onChange = arm;
      arm();
    });
    if (clientLeft(req)) onLeft();
    let out = cut ? { cut } : null;
    if (!out) {
      entry = large ? startOwnEngine(lang) : getWorkerEntry(lang);
      entry.active++;
      // A run that is cut short is not waited for: its engine is terminated below.
      const work = entry.promise.then((worker) => worker.recognize(buf, {}, OCR_OUTPUT)).then((r) => ({ data: r.data }), (error) => ({ error }));
      out = await Promise.race([work, stop]);
    }
    if (out.cut) {
      unpaid = true;
      const ms = Date.now() - turn.startedAt;
      throw out.cut === "gone" ? clientGone() : out.cut === "yield" ? gaveWayError(large, ms) : out.cut === "line" ? busy() : tooSlowError(ms, out.cut === "window");
    }
    if ("error" in out) {
      failed = true;
      const e = out.error;
      if (e?.statusCode === 503) throw e;
      const why = rejectionText(e);
      if (DECODE_FAILURE.test(why)) { unpaid = true; throw undecodable(fmt, "is corrupt or truncated"); }
      // An engine fault on an image that passed the header check: the reason
      // goes to the log, the caller gets a 5xx (not charged) without it.
      console.error("[ocr] engine failed:", why || "no reason given");
      throw bad("OCR engine failed on this image; retry the call", 500);
    }
    return out.data;
  } finally {
    clearTimeout(timer);
    turn.onChange = null;
    unwatch();
    if (entry) {
      entry.active--;
      // The engine's WASM memory grows to fit the largest image it read and
      // never shrinks, so a large image's own engine is terminated when the
      // image is done. A run that was cut short is still inside its engine,
      // and a failed one may have poisoned it: that engine is terminated too
      // and the next call gets a fresh one. The turn passes on once the
      // engine is gone.
      if (entry.own) retireEntry(entry);
      else if (cut || failed) dropEntry(lang, entry);
      else if (entry.retired) retireEntry(entry);
      if (entry.own || cut) await within(entry.gone, limits.retireMs);
    }
    turn.release({ unpaid });
  }
}

export const OCR_TOOLS = [
  {
    route: "POST /api/image-ocr",
    name: "Image OCR",
    slug: "image-ocr",
    category: "data",
    price: "$0.004",
    description:
      `Extract text from an image (${OCR_FORMATS_TEXT}, up to ${OCR_MAX_MEGAPIXELS} megapixels and ${OCR_MAX_SIDE.toLocaleString("en-US")} pixels a side): returns the full text, overall confidence (0-100), and per-line bounding boxes. Send either {image: base64 or a data: URL} or {url: 'https://…'}; an inline image is read as sent and nothing is fetched for it. Pure-CPU Tesseract via tesseract.js, no upstream API, no keys. Default lang 'eng'; pass 'lang' (ISO 639-2) for others.`,
    tags: ["ocr", "image", "text-extraction", "tesseract", "scanned-document", "receipt", "extract", "text"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/fixtures/sample-text.png" },
      inputSchema: {
        properties: {
          image: { type: "string", description: `Base64 ${OCR_FORMATS_TEXT} (data: URL prefix accepted), up to ${OCR_MAX_MEGAPIXELS} megapixels and ${OCR_MAX_SIDE} pixels a side. Either this or url is required. ${inlineImageSchemaText({ formats: OCR_INLINE_FORMATS, maxBytes: OCR_INLINE_MAX_BYTES })}` },
          url: { type: "string", description: `HTTPS URL to fetch the image from (max 8 MB, same pixel limits), or a data: URL, read inline and never fetched. Either this or image is required.` },
          lang: { type: "string", description: "Language code, ISO 639-2. Default 'eng'. Supported: eng, spa, fra, deu, ita, por, nld, rus, pol, tur, chi_sim, chi_tra, jpn, kor, ara, hin, tha, vie, ukr, ell." },
        },
      },
      output: {
        example: {
          text: "Agent402 sample text for OCR.\nInvoice 402-0001 total 12.34 USD.",
          confidence: 94,
          lang: "eng",
          lineCount: 2,
          lines: [
            { text: "Agent402 sample text for OCR.", confidence: 94.34, bbox: { x0: 24, y0: 29, x1: 469, y1: 60 } },
            { text: "Invoice 402-0001 total 12.34 USD.", confidence: 96.31, bbox: { x0: 27, y0: 81, x1: 514, y1: 106 } },
          ],
          source: "tesseract.js (Tesseract WASM, Apache-2.0)",
        },
      },
    },
    validateInput: (i) => { const lang = String(i.lang ?? "eng").toLowerCase(); if (!SUPPORTED_LANGS.has(lang)) throw bad(`unsupported lang "${lang}". Supported: ${[...SUPPORTED_LANGS].join(", ")}`); },
    handler: async (i, req) => {
      try { return await readImageText(i, req); } catch (err) {
        if (err?.chargeClaim && typeof err.message === "string") { err.message += notChargedOn(req); delete err.chargeClaim; }
        throw err;
      }
    },
  },
];

/** The image-ocr handler's body; the handler adds the charge sentence. */
async function readImageText(i, req) {
  const lang = String(i.lang ?? "eng").toLowerCase();
  if (!SUPPORTED_LANGS.has(lang)) {
    throw bad(`unsupported lang "${lang}". Supported: ${[...SUPPORTED_LANGS].join(", ")}`);
  }

  let buf;
  let from;
  if (i.image) {
    buf = await decodeImageInput(i.image);
    from = '"image"';
  } else if (isDataUrl(i.url)) {
    // A photo sent as a data: URL where a URL is expected: read inline, never fetched.
    buf = await decodeImageInput(i.url, "url");
    from = '"url"';
  } else if (i.url) {
    const url = String(i.url).trim();
    if (!/^https?:\/\//i.test(url)) throw bad('"url" must be http(s)');
    await assertRobotsAllow(url);
    const { buffer } = await safeFetch(url, { binary: true, maxBytes: MAX_FETCH });
    if (!buffer || buffer.length < 8) throw bad("fetched image too small or empty", 502);
    buf = await heicForEngine(buffer, "url");
    from = "The file at that URL";
  } else {
    throw bad('Provide either "image" (base64) or "url"');
  }

  const fmt = imageFormatOf(buf);
  if (!fmt) throw notAnImage(buf, from);
  const { width, height } = checkImageHeader(buf, fmt);
  // The engine inflates a PNG's text chunks and decodes every image of a GIF,
  // and reads text from neither: it is handed the one picture.
  // It also inflates all of a PNG's image data, and goes over the picture once
  // for each scan of a JPEG, so both are held to what a picture needs.
  if (fmt === "png") {
    buf = pngDecoderView(buf);
    if (!(await pngDataWithinPicture(buf))) throw undecodable(fmt, `its image data inflates past the ${width}x${height} image its header declares`);
  } else if (fmt === "gif") buf = gifFirstImageView(buf);
  else if (fmt === "jpeg" && jpegHasTooManyScans(buf)) throw undecodable(fmt, "it holds more scans than any encoder writes");
  // What this call holds while it waits: the image, and its base64 text when sent that way.
  const heldBytes = buf.length + (typeof i.image === "string" ? i.image.length : isDataUrl(i.url) ? i.url.length : 0);
  const data = await doRecognize(buf, lang, fmt, width * height, ocrCallerOf(req), req, heldBytes);
  const lines = ocrLines(data);
  return {
    text: (data.text ?? "").trimEnd(),
    confidence: typeof data.confidence === "number" ? +data.confidence.toFixed(2) : null,
    lang,
    lineCount: lines.length,
    lines,
    source: "tesseract.js (Tesseract WASM, Apache-2.0)",
  };
}

// What others wrote (the words in a picture) is marked as data (provenance.js).
relaysStrangersText(OCR_TOOLS);
