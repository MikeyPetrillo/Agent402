// Pure-CPU image primitives, split out of image-kit.js so the SAME code runs on
// the main thread (for the wallet-only tools) and inside src/tools/image-worker.js
// (for the three compute-payable tools that are free on the authless connector
// and via proof-of-work). Sharing one implementation is the point: the worker
// must produce byte-identical output and byte-identical error messages, and a
// second copy of the resize/convert/thumbnail logic would drift.
//
// Nothing here may touch the network or the filesystem: this module is loaded in
// a worker thread where safeFetch's SSRF guard is not the gate that ran. The
// one process it starts is its own decoder child (decodeInChild, below).
// jimp loads with the first decode (./lazy-deps.js), not at boot: on the main
// thread that keeps its evaluation off the startup path; the worker preloads it.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadJimp } from "./lazy-deps.js";
import { childEnv } from "./child-env.js";
import { IMAGE_ANSWER_MAX_BYTES, assertAnswerBytes } from "./answer-cap.js";
import {
  assertGifHeader, assertPngHeader,
  pngPicture, assertJpegHeader, jpegFrameHeaders, assertTiffHeader, tiffSettledView, assertTiffStreams,
} from "./image-headers.js";

// Re-exported for the other decoders of buyer images (barcode-kit, frame-diff).
export { assertPngHeader, pngPicture };

export function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export const MAX_SRC_PIXELS = 40_000_000; // ~6300x6300 source cap
export const MAX_DIM = 4096; // output dimension cap
export const UPSCALE_MAX_FACTOR = 4; // op "upscale": the largest factor, before the MAX_DIM cap
// The same strings JimpMime carries; spelled out so the table exists before jimp loads.
export const MIME = { png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", bmp: "image/bmp" };

// Source-pixel ceiling for the base64-only loader, which is used by exactly the
// three compute-payable image tools (resize/convert/thumbnail) - i.e. the ones
// reachable FREE on the authless connector and via proof-of-work. Jimp decodes
// in pure JS and synchronously, so source pixels translate directly into
// blocking milliseconds on whichever thread runs the decode. 16M (4000x4000)
// still covers a resize up to the 4096 output cap while refusing the small-file
// /huge-canvas shape (a ~100KB solid-colour PNG can declare 25M pixels). The
// URL-capable loader keeps the full MAX_SRC_PIXELS - those slugs are wallet-only.
// The cap survives the move off-thread because it is now what bounds a WORKER's
// memory: one 16M-pixel bitmap is a 64MB Buffer, and the pool size multiplies it.
export const FREE_MAX_SRC_PIXELS = 16_000_000;

export const posInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };

export function sniffFormat(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return "png";
  if (buf.length >= 6 && buf.toString("ascii", 0, 3) === "GIF") return "gif";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 2 && buf.toString("ascii", 0, 2) === "BM") return "bmp";
  if (buf.length >= 4 && (buf.toString("ascii", 0, 4) === "II*\0" || buf.toString("ascii", 0, 4) === "MM\0*")) return "tiff";
  return "unknown";
}

/** Declared pixel dimensions from the container HEADER, without decoding.
 *  Returns null when the format carries no cheap size field (readImage refuses
 *  those). PNG: the first chunk's IHDR. JPEG: the first frame header on the
 *  marker chain. BMP: the DIB header. GIF: the logical screen descriptor.
 *  TIFF: the first directory. This reports a size; whether the decoder is
 *  held to it is assertDeclaredWithinPixelCap's job. */
export function declaredDimensions(buf) {
  try {
    const format = sniffFormat(buf);
    if (format === "png" && buf.length >= 24 && buf.toString("ascii", 12, 16) === "IHDR") {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (format === "bmp" && buf.length >= 26) {
      // The decoder reads the width unsigned and takes a negative height as a
      // top-down image, so a "negative" width is a width past 2^31 here too.
      return { width: buf.readUInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
    }
    if (format === "gif" && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (format === "tiff" && buf.length >= 8) {
      // IFD0: tag 256 = ImageWidth, 257 = ImageLength. A 138-byte TIFF declaring
      // 30000x30000 reached 4.4 GB in the decoder before the post-decode cap
      // (review 2026-08-28), so the header must be read here.
      const le = buf.toString("ascii", 0, 2) === "II";
      const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      const ifd = u32(4);
      if (ifd + 2 <= buf.length) {
        const n = Math.min(u16(ifd), 512);
        let width = 0, height = 0;
        for (let k = 0; k < n; k++) {
          const e = ifd + 2 + k * 12;
          if (e + 12 > buf.length) break;
          const tag = u16(e), type = u16(e + 2);
          const val = type === 3 ? u16(e + 8) : u32(e + 8);
          if (tag === 256) width = val; else if (tag === 257) height = val;
        }
        if (width && height) return { width, height };
      }
    }
    if (format === "webp" && buf.length >= 30) {
      const chunk = buf.toString("ascii", 12, 16);
      if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") { const b = buf.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
    }
    if (format === "jpeg") {
      // The first Start-Of-Frame on the marker chain (segments skipped by their
      // length, so an EXIF thumbnail's own frame header is never read).
      const [frame] = jpegFrameHeaders(buf, 1);
      if (frame) return { height: frame.height, width: frame.width };
    }
  } catch { /* malformed header, so fall through to the decoder's own error */ }
  return null;
}

/** Header pre-check for the source-pixel cap. Throws the same 400 the decoded
 *  check throws, so it does not matter which side of the worker boundary the
 *  refusal happens on. Cheap enough to run on the main thread BEFORE a worker is
 *  handed the job, which keeps a hostile small-file/huge-canvas request from
 *  even occupying a pool slot.
 *
 *  The declared size only bounds the decode when the decoder sizes its buffers
 *  from that same field, so the container's structure is checked against its
 *  decoder here too (src/tools/image-headers.js). All of it is a linear walk
 *  of headers. `mainThread` (the pool's call) also holds that walk to a fixed
 *  budget: past it the file is left for the worker, which runs this whole
 *  check again before it decodes. */
export function assertDeclaredWithinPixelCap(buf, maxPixels, { mainThread = false } = {}) {
  const declared = declaredDimensions(buf);
  if (declared && declared.width > 0 && declared.height > 0 && declared.width * declared.height > maxPixels) {
    throw bad(`source image too large (${declared.width}x${declared.height}; max ${maxPixels} pixels)`);
  }
  const format = sniffFormat(buf);
  if (format === "gif") assertGifHeader(buf, { mainThread });
  if (format === "png") assertPngHeader(buf);
  if (format === "jpeg") assertJpegHeader(buf);
  if (format === "tiff") assertTiffHeader(buf, maxPixels, { mainThread });
}

export async function readImage(buf, { maxPixels = MAX_SRC_PIXELS, deadlineMs } = {}) {
  // The header check runs first because the post-decode check below arrives too
  // late to protect the thread doing the decoding: Jimp's decode is pure JS and
  // synchronous, so a small file declaring a huge canvas costs seconds of solid
  // CPU before any dimension is known.
  assertDeclaredWithinPixelCap(buf, maxPixels);
  // A container whose size cannot be read from its header is refused: the
  // decoder would otherwise allocate the full canvas before any check runs.
  if (!declaredDimensions(buf)) throw bad("unsupported or unreadable image container (png, jpeg, gif, bmp, webp, tiff with a readable header)");
  const format = sniffFormat(buf);
  // A TIFF is decoded from a view in which the image the tools use is the
  // only directory; its strip data is bounded first.
  let source = buf, isolated = false;
  // A PNG's image data is proven to be its declared picture before the decoder
  // reads it, and its color profile is held to a bound.
  if (format === "png") source = pngPicture(buf, { profile: true });
  if (format === "tiff") {
    // The view is what gets checked: it is what the decoder reads.
    const { view, layout } = tiffSettledView(buf, maxPixels);
    assertTiffStreams(view, layout, maxPixels);
    source = view;
    isolated = Boolean(layout.page?.fax);
  }
  const { Jimp } = await loadJimp();
  let img;
  if (isolated) img = Jimp.fromBitmap(decodeInChild(source, maxPixels, deadlineMs));
  else {
    // fromBuffer is what Jimp.read runs for a Buffer; called directly because it
    // is the form that hands per-format options to the decoder. The JPEG decoder
    // then enforces the pixel cap itself on whichever frame header it acts on.
    try { img = await Jimp.fromBuffer(source, { "image/jpeg": { maxResolutionInMP: maxPixels / 1e6 } }); }
    catch (e) { throw e.statusCode === 400 ? e : bad(`could not decode image: ${e.message}`); }
  }
  if (img.width * img.height > maxPixels) throw bad(`source image too large (${img.width}x${img.height})`);
  return img;
}

// CCITT (fax) TIFF data is decoded in a one-shot child process. That decoder
// builds each row in an array that grows with the strip data, not with the
// page width, so no header bounds its memory; the child's heap ceiling does,
// and reaching it ends the child alone. The child gets the decoder's view of
// the file on stdin, an allowlisted environment, and a deadline inside the
// job's own; it answers width, height and RGBA on stdout.
const IMAGE_CHILD = fileURLToPath(new URL("./image-child.js", import.meta.url));
// Heap only: the page's own buffers are typed arrays the header already
// bounds. A 6300x6300 fax page decodes under this with room to spare.
const CHILD_HEAP_MB = 96;
const CHILD_DEADLINE_MS = 4000;

/** Exported for the suite, which runs it against a stand-in script to read the
 *  environment and the deadline the child really gets. */
export function decodeInChild(view, maxPixels, deadlineMs, { script = IMAGE_CHILD } = {}) {
  const r = spawnSync(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, script], {
    input: view, env: childEnv(), timeout: Math.max(500, (deadlineMs || CHILD_DEADLINE_MS + 750) - 750),
    killSignal: "SIGKILL", maxBuffer: maxPixels * 4 + 65536, windowsHide: true,
  });
  if (r.error?.code === "ETIMEDOUT") throw Object.assign(new Error("image transform timed out (fax data did not decode within its deadline)"), { statusCode: 503 });
  if (r.status === 0 && r.stdout.length >= 8) {
    const width = r.stdout.readUInt32LE(0), height = r.stdout.readUInt32LE(4);
    if (r.stdout.length === 8 + width * height * 4) {
      // A buffer of its own: fromBitmap reads the whole ArrayBuffer behind it.
      const data = Buffer.alloc(width * height * 4);
      r.stdout.copy(data, 0, 8);
      return { width, height, data };
    }
  }
  if (r.status === 2) throw bad(`could not decode image: ${String(r.stderr || "").slice(0, 200) || "decoder error"}`);
  if (r.error && r.error.code !== "ENOBUFS") throw Object.assign(new Error(`image decoder process could not start: ${r.error.code || r.error.message}`), { statusCode: 503 });
  // Ended by its heap ceiling (or wrote more than the page allows).
  throw bad("tiff fax data does not decode within the memory its page size allows");
}

export async function toBuffer(img, format, quality) {
  const fmt = String(format || "png").toLowerCase();
  const mime = Object.hasOwn(MIME, fmt) ? MIME[fmt] : null;
  if (!mime) throw bad('format must be "png", "jpeg", or "bmp"');
  const opts = mime === MIME.jpeg ? { quality: Math.min(Math.max(posInt(quality) || 80, 1), 100) } : undefined;
  const buffer = await img.getBuffer(mime, opts);
  // The encoders here write about four bytes a pixel at most; a file past
  // that bound is never handed to the serving thread.
  assertAnswerBytes(buffer.length, IMAGE_ANSWER_MAX_BYTES, "The image", { hint: "request a smaller width and height" });
  return { __binary: buffer, contentType: mime };
}

/** Crop-to-fill an exact w x h box without a large intermediate. jimp's
 *  cover() scales the WHOLE source by the cover factor before it crops, so a
 *  narrow, tall source (32x32768) asked for a 256 box scales to 256x262144
 *  first. Here the source is cropped to the box's aspect at its own
 *  resolution (the same centered framing, coverRect), then that crop is
 *  resized to w x h: no bitmap along the way is larger than the source or the
 *  box, and a box over maxPixels is refused before any work. */
export function coverBox(img, w, h, maxPixels) {
  if (w * h > maxPixels) throw bad(`the output ${w}x${h} is over ${maxPixels.toLocaleString("en-US")} pixels; ask for a smaller width or height`, 422);
  const rect = img.coverRect({ w, h });
  if (rect.w * rect.h > maxPixels) throw bad(`source image too large (${rect.w}x${rect.h})`);
  img.crop(rect);
  img.resize({ w, h });
  return img;
}

/** Decode + transform + encode for the three compute-payable tools, as one unit
 *  of work. It is one function because the whole pipeline is synchronous CPU
 *  (decode, resize and encode alike), so splitting it across the worker boundary
 *  would leave part of the cost back on the event loop. Validation order matches
 *  what the handlers did inline before the move (decode errors surface before
 *  parameter errors), so caller-visible behaviour is unchanged. */
export async function runImageOp({ op, buffer, maxPixels = FREE_MAX_SRC_PIXELS, params = {}, deadlineMs }) {
  const img = await readImage(buffer, { maxPixels, deadlineMs });
  if (op === "resize") {
    let w = posInt(params.width), h = posInt(params.height);
    if (!w && !h) throw bad("provide width and/or height");
    if (w && w > MAX_DIM) w = MAX_DIM;
    if (h && h > MAX_DIM) h = MAX_DIM;
    // One dimension → scale proportionally from the source aspect ratio.
    // The derived side is held to MAX_DIM as well (a narrow source asked for
    // a wide width derives a height far past it), and the output may hold no
    // more pixels than the source cap this run reads with.
    if (w && !h) h = Math.min(MAX_DIM, Math.max(1, Math.round(img.height * (w / img.width))));
    if (h && !w) w = Math.min(MAX_DIM, Math.max(1, Math.round(img.width * (h / img.height))));
    if (w * h > maxPixels) throw bad(`the output ${w}x${h} is over ${maxPixels.toLocaleString("en-US")} pixels; ask for a smaller width or height`, 422);
    img.resize({ w, h });
    return toBuffer(img, params.format, params.quality);
  }
  if (op === "convert") {
    return toBuffer(img, params.format, params.quality);
  }
  if (op === "upscale") {
    // Resampling, bicubic: more pixels from the ones the picture has, no
    // detail drawn in. The long side stops at MAX_DIM; a picture already there
    // is the caller's 422.
    const factor = Number(params.factor);
    if (!(factor > 1 && factor <= UPSCALE_MAX_FACTOR)) throw bad(`upscale factor must be above 1 and at most ${UPSCALE_MAX_FACTOR}`);
    const scale = Math.min(factor, MAX_DIM / Math.max(img.width, img.height));
    const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
    if (!(w > img.width || h > img.height)) throw bad(`the picture is already ${img.width}x${img.height}; an upscale stops at ${MAX_DIM} px on the long side`, 422);
    img.resize({ w, h, mode: "bicubicInterpolation" });
    return { ...(await toBuffer(img, params.format, params.quality)), width: w, height: h };
  }
  if (op === "cover") {
    // Crop-to-fill an exact WxH (the LinkedIn sizes): scale so the image
    // covers the box, then centre-crop. Both dimensions required.
    let w = posInt(params.width), h = posInt(params.height);
    if (!w || !h) throw bad("cover needs width and height");
    if (w > MAX_DIM) w = MAX_DIM;
    if (h > MAX_DIM) h = MAX_DIM;
    coverBox(img, w, h, maxPixels);
    return toBuffer(img, params.format, params.quality);
  }
  if (op === "thumbnail") {
    const size = Math.min(Math.max(posInt(params.size) || 128, 1), 1024);
    coverBox(img, size, size, maxPixels);
    return toBuffer(img, params.format, params.quality);
  }
  if (op === "crop") {
    const w = posInt(params.width), h = posInt(params.height);
    const x = Math.max(0, Math.trunc(Number(params.left ?? params.x ?? 0)) || 0);
    const y = Math.max(0, Math.trunc(Number(params.top ?? params.y ?? 0)) || 0);
    const rotate = params.rotate === undefined ? 0 : Number(params.rotate);
    const flip = params.flip === undefined ? "" : String(params.flip).toLowerCase();
    if (rotate && ![90, 180, 270].includes(rotate)) throw bad("rotate must be 90, 180, or 270");
    if (flip && !["horizontal", "vertical", "both"].includes(flip)) throw bad('flip must be "horizontal", "vertical", or "both"');
    if ((w && !h) || (!w && h)) throw bad("provide both width and height for the crop box");
    if (!w && !h && !rotate && !flip) throw bad("provide a crop box (left, top, width, height) and/or rotate/flip");
    if (w && h) {
      if (w > MAX_DIM || h > MAX_DIM) throw bad(`crop box exceeds ${MAX_DIM}px`);
      if (x + w > img.width || y + h > img.height) {
        throw bad(`crop box (${x},${y} ${w}x${h}) exceeds image bounds (${img.width}x${img.height})`);
      }
      img.crop({ x, y, w, h });
    }
    if (rotate) img.rotate(rotate);
    if (flip) img.flip({ horizontal: flip === "horizontal" || flip === "both", vertical: flip === "vertical" || flip === "both" });
    const out = await toBuffer(img, params.format, params.quality);
    return { ...out, width: img.width, height: img.height };
  }
  if (op === "dominant-color") {
    const { width, height } = img;
    const n = Math.min(Math.max(posInt(params.colors) || 5, 1), 10);
    // Bound the work: sample from a ≤96px-wide copy (deterministic resize).
    if (img.width > 96) img.resize({ w: 96 });
    const data = img.bitmap.data;
    const buckets = new Map();
    let sampled = 0;
    for (let p = 0; p < data.length; p += 4) {
      if (data[p + 3] < 128) continue; // skip transparent
      sampled++;
      const key = ((data[p] >> 4) << 8) | ((data[p + 1] >> 4) << 4) | (data[p + 2] >> 4);
      let b = buckets.get(key);
      if (!b) buckets.set(key, (b = { n: 0, r: 0, g: 0, b: 0 }));
      b.n++; b.r += data[p]; b.g += data[p + 1]; b.b += data[p + 2];
    }
    if (!sampled) throw bad("image has no opaque pixels");
    const colors = [...buckets.entries()]
      .sort((a, b) => b[1].n - a[1].n || a[0] - b[0])
      .slice(0, n)
      .map(([, v]) => {
        const rgb = [Math.round(v.r / v.n), Math.round(v.g / v.n), Math.round(v.b / v.n)];
        const hex = "#" + rgb.map((c) => c.toString(16).padStart(2, "0")).join("");
        return { hex, rgb, ratio: Math.round((v.n / sampled) * 1e4) / 1e4 };
      });
    return { result: { width, height, sampled, colors } };
  }
  throw bad(`unknown image operation: ${op}`);
}
