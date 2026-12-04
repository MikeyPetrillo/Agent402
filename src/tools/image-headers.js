// Container structure readers for the image tools: what each decoder will
// size its buffers from, read without decoding a pixel.
//
// The pixel cap in image-ops.js is only as good as the agreement between the
// header it reads and the header the decoder acts on. Each reader here follows
// the decoder's own walk of the container (or runs the decoder's own parser),
// so a file whose first size field is small and whose decoded size is not is
// refused with a 400 before any canvas is allocated. The section for each
// format says which field its decoder really sizes from.
//
// Pure byte reads plus zlib: no network, no filesystem, no jimp import.
import { createRequire } from "node:module";
import zlib from "node:zlib";

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// ---------------------------------------------------------------- PNG ------

const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** The chunk list as pngjs walks it: length-prefixed, linear, ending at IEND.
 *  Returns how many IHDR chunks it holds and, with `payloads` (the worker's
 *  call), the IDAT payloads in order: a file can hold a chunk every 12 bytes,
 *  and the main-thread check keeps nothing per chunk. */
export function pngChunks(buf, { payloads = false } = {}) {
  let ihdr = 0;
  const idat = [];
  let i = 8;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString("latin1", i + 4, i + 8);
    if (type === "IHDR") ihdr++;
    else if (type === "IDAT" && payloads) idat.push(buf.subarray(i + 8, Math.min(i + 8 + len, buf.length)));
    else if (type === "IEND") break;
    i += 12 + len;
  }
  return { ihdr, idat, firstIsIhdr: buf.length >= 16 && buf.toString("latin1", 12, 16) === "IHDR" };
}

/** A PNG the decoder would size from a header other than the first: refused. */
export function assertPngHeader(buf) {
  const { ihdr, firstIsIhdr } = pngChunks(buf);
  if (!firstIsIhdr) throw bad("png does not start with an IHDR chunk");
  if (ihdr > 1) throw bad(`png carries ${ihdr} IHDR chunks; exactly one is allowed`);
}

/** Bytes a PNG's image data inflates to, exactly: each row one filter byte plus
 *  its packed samples, over the whole picture or the seven Adam7 passes of an
 *  interlaced one. Null for a header that names no valid layout. */
export function pngDataSize(buf) {
  if (buf.length < 29) return null;
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20), interlace = buf[28];
  const bits = buf[24] * (PNG_CHANNELS[buf[25]] || 0);
  if (!width || !height || !bits || ![1, 2, 4, 8, 16].includes(buf[24]) || interlace > 1) return null;
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  let total = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const w = Math.ceil((width - x0) / dx), h = Math.ceil((height - y0) / dy);
    if (w > 0 && h > 0) total += h * (1 + Math.ceil((w * bits) / 8));
  }
  return total;
}

// Inflate under an output bound. Answers the inflated length, -1 when the
// stream runs past the bound, and null for a stream that is damaged: the
// decoder reports that one itself. A failed inflate keeps its zlib buffer
// until the next collection, so no caller here goes on to another stream
// after a null or a -1.
function inflatedLength(data, bound, raw) {
  const opts = { maxOutputLength: Math.max(1, Math.floor(bound)), finishFlush: zlib.constants.Z_SYNC_FLUSH };
  try { return (raw ? zlib.inflateRawSync : zlib.inflateSync)(data, opts).length; }
  catch (e) { return e?.code === "ERR_BUFFER_TOO_LARGE" ? -1 : null; }
}

const INFLATE_SLACK = 64;

// Chunks no pixel depends on and a decoder still reads whole: text (one
// decoder inflates each compressed one and keeps it) and the frames of an
// animated PNG (one decoder sizes a buffer from each frame's own header; the
// tools use the still image). Keyed by the chunk type as a big-endian uint32.
const u32Type = (t) => Buffer.from(t, "latin1").readUInt32BE(0);
const PNG_UNREAD = new Set(["tEXt", "zTXt", "iTXt", "acTL", "fcTL", "fdAT"].map(u32Type));
const PNG_ICCP = u32Type("iCCP"), PNG_IDAT = u32Type("IDAT"), PNG_IEND = u32Type("IEND");
// The largest color profile kept, inflated. Display and camera profiles run
// from under 1 KB to a few hundred KB; the largest print tables are 2 to 3 MB.
export const PNG_PROFILE_MAX_BYTES = 4 * 1024 * 1024;

// A profile chunk is kept only when its data inflates whole inside the bound:
// damaged data is dropped too, since two inflaters can disagree on it.
function profileWithinBound(data) {
  const nameEnd = data.indexOf(0);
  if (nameEnd < 1 || data[nameEnd + 1] !== 0) return false;
  const length = inflatedLength(data.subarray(nameEnd + 2), PNG_PROFILE_MAX_BYTES, false);
  return length !== null && length >= 0;
}

/** The PNG a decoder is handed: the same file without the chunks no pixel
 *  depends on (above) and without its color profile, or with `profile` (the
 *  decoder that writes the profile back out) with one profile that inflates
 *  inside PNG_PROFILE_MAX_BYTES. The pixels are unchanged, so an image is never
 *  refused for its metadata. Answers `buf` itself when nothing is dropped.
 *  With `profile` this inflates, so that call belongs in a worker. */
export function pngDecoderView(buf, { profile = false } = {}) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return buf;
  let out = null, used = 0, kept = 0; // [kept, i) is the run not copied yet
  let mayKeepProfile = profile;
  let i = 8;
  while (i + 8 <= buf.length) {
    const type = buf.readUInt32BE(i + 4);
    if (type === PNG_IEND) break;
    const end = Math.min(i + 12 + buf.readUInt32BE(i), buf.length);
    let drop = PNG_UNREAD.has(type);
    if (type === PNG_IDAT) mayKeepProfile = false; // a profile after the image data is not read
    else if (type === PNG_ICCP) {
      drop = !(mayKeepProfile && profileWithinBound(buf.subarray(i + 8, Math.max(i + 8, end - 4))));
      mayKeepProfile = false;
    }
    if (drop) {
      out ??= Buffer.allocUnsafe(buf.length);
      used += buf.copy(out, used, kept, i);
      kept = end;
    }
    i = end;
  }
  if (!out) return buf;
  used += buf.copy(out, used, kept, buf.length);
  return out.subarray(0, used);
}

// Image data past the last row that a file may hold: an encoder's spare rows or
// padding. More than this is no picture's, and the file is refused.
export const PNG_DATA_SLACK = 64 * 1024;

const pngChunk = (type, data) => {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

// Adler-32, the checksum at the end of a PNG's image data. 3800 bytes is the
// longest run whose sums stay inside 31 bits.
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(i + 3800, buf.length);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// The picture's rows, inflated once: `clean` when the data is one whole stream
// of exactly `size` bytes with its own checksum and nothing after it, which
// every decoder reads alike. The checksum is read here, not by the inflater: a
// wrong one after whole rows still leaves the rows, with no second inflate.
function pngRows(data, size) {
  const opts = { maxOutputLength: size + PNG_DATA_SLACK, chunkSize: size + PNG_DATA_SLACK, finishFlush: zlib.constants.Z_SYNC_FLUSH, info: true };
  try {
    const { buffer, engine } = zlib.inflateRawSync(data.subarray(2), opts);
    const end = 2 + engine.bytesWritten; // the checksum follows the stream
    const clean = buffer.length === size && end + 4 === data.length
      && (data[0] & 0x0f) === 8 && !(data[1] & 0x20) && data.readUInt16BE(0) % 31 === 0 && data.readUInt32BE(end) === adler32(buffer);
    return { rows: buffer, clean };
  } catch (e) { return e?.code === "ERR_BUFFER_TOO_LARGE" ? { over: true } : { rows: null }; }
}

// Gives a picture-sized buffer back now instead of at the next collection, so
// a request of many images holds one at a time.
const release = (buf) => { if (buf && buf.byteLength > 1024 * 1024 && !buf.buffer.detached) buf.buffer.transfer?.(0); };

/** The PNG a decoder is handed, its image data proven to be the picture its
 *  header declares: the data is inflated here first, with the picture's own
 *  size as the limit, and a file that holds less or more than it is refused
 *  (400): the decoders do not all check this themselves. A whole picture
 *  followed by stray bytes is handed on without them. Includes pngDecoderView. This
 *  inflates, so it belongs in a worker. */
export function pngPicture(buf, { profile = false } = {}) {
  const view = pngDecoderView(buf, { profile });
  const size = pngDataSize(view);
  if (size === null) throw bad("png header names no valid size, color type, bit depth or interlacing");
  const idat = [];
  let headEnd = 8, whole = true; // where the image data starts; every chunk ends inside the file
  for (let i = 8; i + 8 <= view.length;) {
    const type = view.readUInt32BE(i + 4), next = i + 12 + view.readUInt32BE(i);
    if (type === PNG_IEND) break;
    if (next > view.length) whole = false;
    if (type === PNG_IDAT) idat.push(view.subarray(i + 8, next > view.length ? view.length : next - 4));
    else if (!idat.length) headEnd = next;
    i = next;
  }
  if (!idat.length) throw bad("png has no image data");
  const { rows, clean, over } = pngRows(idat.length === 1 ? idat[0] : Buffer.concat(idat), size);
  if (over) throw bad(`png image data inflates past the ${view.readUInt32BE(16)}x${view.readUInt32BE(20)} image its header declares`);
  try {
    if (!rows || rows.length < size) throw bad("png image data is damaged or cut short");
    if (clean && whole) return view;
    return Buffer.concat([view.subarray(0, headEnd), pngChunk("IDAT", zlib.deflateSync(rows.subarray(0, size), { level: 1 })), pngChunk("IEND", Buffer.alloc(0))]);
  } finally { release(rows); }
}

/** Whether a PNG's image data stays inside the picture its header declares,
 *  read without holding it and off this thread (the zlib pool): for a decoder
 *  that inflates all of the data it is given. Damaged data answers true: that
 *  decoder stops at the same byte and says so. */
export function pngDataWithinPicture(buf) {
  const size = pngDataSize(buf);
  if (size === null) return Promise.resolve(true);
  const { idat } = pngChunks(buf, { payloads: true });
  return new Promise((resolve) => {
    const inflate = zlib.createInflate({ chunkSize: 256 * 1024 });
    let total = 0;
    const done = (within) => { resolve(within); inflate.destroy(); };
    inflate.on("data", (d) => { total += d.length; if (total > size + PNG_DATA_SLACK) done(false); });
    inflate.on("end", () => done(true));
    inflate.on("error", () => done(true));
    inflate.end(Buffer.concat(idat));
  });
}

/** A GIF cut after its first image, for a decoder that decodes every image in
 *  the file and answers with the first. `buf` itself when nothing follows it. */
export function gifFirstImageView(buf) {
  if (buf.length < 13 || buf.toString("latin1", 0, 3) !== "GIF") return buf;
  const colorTable = (flags) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  const subBlocks = (p) => { while (p < buf.length && buf[p] !== 0) p += buf[p] + 1; return p + 1; };
  let i = 13 + colorTable(buf[10]);
  while (i < buf.length) {
    if (buf[i] === 0x21) { i = subBlocks(i + 2); continue; }
    if (buf[i] !== 0x2c) return buf; // trailer, or a file the decoder refuses
    const end = subBlocks(i + 10 + colorTable(buf[i + 9]) + 1);
    return end >= buf.length || buf[end] === 0x3b ? buf : Buffer.concat([buf.subarray(0, end), Buffer.from([0x3b])]);
  }
  return buf;
}

// ---------------------------------------------------------------- JPEG -----

const isFrameHeader = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/** Frame headers (SOFn) on a JPEG's top-level marker chain, in order, up to
 *  `max` of them: [{ width, height }]. Segments are skipped by their length, so
 *  a thumbnail inside an APPn segment is never read as a frame of this image;
 *  after a start-of-scan the entropy-coded data is skipped to the next marker
 *  (0xFF followed by anything but a stuffed zero or a restart marker). Stops at
 *  the end-of-image marker, as the decoder does. */
export function jpegFrameHeaders(buf, max = Infinity) { return jpegWalk(buf, max).frames; }

// The walk itself, which also counts the scans it passes, up to `maxScans`.
// `keep` false counts without holding a frame header.
function jpegWalk(buf, max, maxScans = Infinity, keep = true) {
  const frames = [];
  let scans = 0;
  let i = 2;
  while (i + 3 < buf.length && frames.length < max) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; } // fill byte
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    if (marker === 0xd9) break;
    const len = buf.readUInt16BE(i + 2);
    if (keep && isFrameHeader(marker) && i + 9 <= buf.length) {
      frames.push({ height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) });
    }
    if (len < 2) break;
    i += 2 + len;
    if (marker === 0xda) {
      if (++scans >= maxScans) break;
      // Entropy-coded data: hop between 0xFF bytes (native search) to the next
      // real marker.
      for (;;) {
        const ff = buf.indexOf(0xff, i);
        if (ff < 0 || ff + 1 >= buf.length) { i = buf.length; break; }
        const next = buf[ff + 1];
        if (next !== 0x00 && !(next >= 0xd0 && next <= 0xd7)) { i = ff; break; }
        i = ff + 2;
      }
    }
  }
  return { frames, scans };
}

// Scans a JPEG may hold. A decoder goes over the whole picture once for each,
// however little data the scan carries. A progressive file has about ten, and
// the reference encoder takes no scan script longer than this.
export const JPEG_SCANS_MAX = 100;
export const jpegHasTooManyScans = (buf) => jpegWalk(buf, Infinity, JPEG_SCANS_MAX + 1, false).scans > JPEG_SCANS_MAX;

/** The decoder keeps the last frame header it meets, so more than one is
 *  refused, and so are more scans than any encoder writes. */
export function assertJpegHeader(buf) {
  const { frames, scans } = jpegWalk(buf, 2, JPEG_SCANS_MAX + 1);
  if (scans > JPEG_SCANS_MAX) throw bad(`jpeg carries more than ${JPEG_SCANS_MAX} scans`);
  if (frames.length > 1) throw bad("jpeg carries more than one frame header (SOF); exactly one is allowed");
}

// ---------------------------------------------------------------- GIF ------

// The parser the decoder itself uses: the omggif copy that jimp's GIF codec
// loads, resolved through jimp's own packages so this file declares no
// dependency of its own. Loaded on the first GIF, not at boot.
let GifReader = null;
function loadGifReader() {
  if (!GifReader) {
    const here = createRequire(import.meta.url);
    const jimpGif = createRequire(here.resolve("jimp")).resolve("@jimp/js-gif");
    GifReader = createRequire(jimpGif)("omggif").GifReader;
  }
  return GifReader;
}

/** Frame 0 of a GIF as the decoder reads it: { screen: { width, height },
 *  frame: { x, y, width, height, dataOffset, dataLength } }. The constructor
 *  only walks the block list. Throws a 400 for a GIF the reader rejects or
 *  that has no frame. */
export function gifFirstFrame(buf) {
  let reader;
  try { reader = new (loadGifReader())(buf); }
  catch (e) { throw bad(`gif could not be read: ${String(e?.message || e).slice(0, 120)}`); }
  if (reader.numFrames() < 1) throw bad("gif has no image frame");
  const f = reader.frameInfo(0);
  return {
    screen: { width: reader.width, height: reader.height },
    frame: { x: f.x, y: f.y, width: f.width, height: f.height, dataOffset: f.data_offset, dataLength: f.data_length },
  };
}

/** Whether every code in a frame's LZW data is one its code table defines at
 *  that point. The decoder follows a code's chain of prefixes through the
 *  table until it reaches a literal; a code the table does not define yet
 *  (above the next free slot, or the next free slot right after a clear code)
 *  is stored as a prefix all the same, which can leave a table entry that
 *  names itself, and the walk over it never ends. This runs the decoder's own
 *  code reader (same bit packing, code widths, clear and end codes, and the
 *  same stop once the frame is full) and keeps only each code's chain length,
 *  so it is one pass over the data with no pixel written. */
export function gifCodesDefined(buf, dataOffset, pixels) {
  let p = dataOffset;
  const minCodeSize = buf[p++];
  const clear = 1 << minCodeSize, end = clear + 1;
  let next = end + 1, size = minCodeSize + 1, mask = (1 << size) - 1;
  let shift = 0, cur = 0, out = 0, prev = null;
  let sub = buf[p++];
  const chain = new Uint16Array(4096); // prefix hops from a table code down to a literal
  for (;;) {
    while (shift < 16) {
      if (sub === 0) break;
      cur |= buf[p++] << shift;
      shift += 8;
      if (sub === 1) sub = buf[p++]; else --sub;
    }
    if (shift < size) return true;
    const code = cur & mask;
    cur >>= size;
    shift -= size;
    if (code === clear) { next = end + 1; size = minCodeSize + 1; mask = (1 << size) - 1; prev = null; continue; }
    if (code === end) return true;
    if (code > next || (code === next && prev === null)) return false;
    const from = code < next ? code : prev;
    const hops = from > clear ? chain[from] : 0;
    const after = out + hops + (from !== code ? 1 : 0);
    if (after > pixels) return true; // the decoder stops at a full frame
    out = after + 1;
    if (prev !== null && next < 4096) {
      chain[next++] = (prev > clear ? chain[prev] : 0) + 1;
      if (next >= mask + 1 && size < 12) { ++size; mask = (mask << 1) | 1; }
    }
    prev = code;
  }
}

// Frame data the main-thread check reads itself; a longer frame is left to
// the worker's check (one pass over 64 KB is well under a millisecond).
export const GIF_MAIN_THREAD_BYTES = 65536;
// The block walk itself keeps an entry per frame, and a file can hold a frame
// every dozen bytes: past this size the main thread leaves the whole GIF check
// to the worker.
export const GIF_MAIN_THREAD_FILE = 262144;

/** The decoder sizes its index buffer from frame 0's own rectangle, so a frame
 *  that reaches past the screen in either direction is refused, and so is
 *  frame data the decoder's table walk would not come back from. With
 *  `mainThread`, a file past GIF_MAIN_THREAD_FILE or frame data past
 *  GIF_MAIN_THREAD_BYTES is not read here: the worker runs this whole check
 *  before it decodes. */
export function assertGifHeader(buf, { mainThread = false } = {}) {
  if (mainThread && buf.length > GIF_MAIN_THREAD_FILE) return;
  const { screen, frame } = gifFirstFrame(buf);
  // The decoder's table keeps a literal in 8 bits. A minimum code size past 8
  // (the format's own limit) makes literals wider than that, they spill into
  // the prefix half of an entry, and the prefix walk can circle.
  if (buf[frame.dataOffset] > 8) throw bad(`gif minimum code size ${buf[frame.dataOffset]} is outside the format's 2 to 8`);
  if (frame.x + frame.width > screen.width || frame.y + frame.height > screen.height) {
    throw bad(`gif frame (${frame.width}x${frame.height} at ${frame.x},${frame.y}) extends past its ${screen.width}x${screen.height} canvas`);
  }
  if (mainThread && frame.dataLength > GIF_MAIN_THREAD_BYTES) return;
  if (!gifCodesDefined(buf, frame.dataOffset, frame.width * frame.height)) {
    throw bad("gif image data uses a code its table does not define");
  }
}

// ---------------------------------------------------------------- TIFF -----
//
// The image tools use one image of a TIFF: the first directory the decoder
// keeps. The decoder itself reads every directory in the chain and decodes
// each page, follows sub-directories and maker notes, loops once per value a
// tag declares, and sizes buffers from the sample layout, the tile size and
// (for JPEG and deflate data) from fields inside the compressed stream. So:
//  - tiffLayout reads that one directory the way the decoder does and bounds
//    what it declares;
//  - tiffDecoderView hands the decoder a copy of the file in which that
//    directory is the only one, the tags that start a further walk carry an
//    unused tag number, and no strip or tile runs past the end of the file.
//    None of that changes the pixels of the image the tools use;
//  - assertTiffStreams (worker) bounds the data whose size the directory does
//    not state: deflate output and embedded JPEG frame headers.
// CCITT data is the one kind the header cannot bound (the decoder's row buffer
// grows with the data, not with the page width), so readImage decodes those in
// a one-shot child process with its own heap ceiling and deadline.

// Bytes per value for the tag types the decoder reads; any other type is skipped.
const TIFF_UNIT = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
// Types the decoder reads with one loop turn per declared value.
const TIFF_LOOPED = new Set([3, 4, 5, 8, 9, 10, 11, 12, 13]);
// Tags whose first value sizes an allocation or picks a code path, and tags
// that hold file offsets or byte counts. Each must be BYTE, SHORT or LONG, so
// this reader and the decoder take the same number from it.
const TIFF_SCALAR = new Set([256, 257, 258, 259, 262, 277, 278, 284, 322, 323, 513, 514, 50885]);
const TIFF_OFFSETS = new Set([273, 279, 324, 325, 519, 520, 521]);
// Tags that make the decoder read further directories or parse a maker note.
// Nothing they lead to feeds the pixels of the first image.
const TIFF_WALKED = new Set([330, 34665, 34853, 61440, 50740, 37500]);
const TIFF_INERT_TAG = 65000;
const TIFF_FAX = new Set([2, 3, 4]);
const TIFF_JPEG = new Set([6, 7, 34892]);
// Compressions whose decoder sizes its buffers from fields inside its own
// stream, with no reader here: CineForm (9) and Panasonic raw (34316).
const TIFF_UNBOUNDED = new Set([9, 34316]);
// Directories the decoder may drop before the one it keeps.
const TIFF_MAX_SKIPPED = 64;
// Decoded sample bytes allowed per pixel of the cap (16-bit RGBA).
const TIFF_BYTES_PER_CAP_PIXEL = 8;
// Directory entries and strip-table rows the main-thread check will read
// before it leaves the file to the worker's check. The real TIFFs measured
// hold at most 27 entries in the first directory and 64 strips (1,965 files); a directory
// can declare 65,535 and a strip table millions.
export const TIFF_MAIN_THREAD_BUDGET = 4096;
const TIFF_DEFERRED = Symbol("tiff layout left to the worker");

/** The first image of a TIFF as the decoder will read it. Returns
 *  { directory, next, renames, clamps, page }: the directory's offset, where
 *  its next-directory offset sits, the entries tiffDecoderView renames or
 *  clamps, and for a directory with a width the page's size, compression and
 *  strip or tile table (null otherwise). Throws a 400 for a directory whose
 *  decode the header cannot bound: tags declaring more values than the file
 *  holds, a size tag of a non-integer type, a page, tile or sample layout
 *  past `maxPixels`, or a compression with size fields no reader here covers. */
export function tiffLayout(buf, maxPixels = Infinity, budget = Infinity) {
  // Every entry and table row read is counted against `budget`.
  let work = 0;
  const spend = (n) => { work += n; if (work > budget) throw TIFF_DEFERRED; };
  const le = buf[0] === 0x49;
  // Reads past the end answer zero, as the decoder's do.
  const g = (p) => (p >= 0 && p < buf.length ? buf[p] : 0);
  const u16 = (p) => (le ? (g(p + 1) << 8) | g(p) : (g(p) << 8) | g(p + 1));
  const u32 = (p) => (le ? (g(p) | (g(p + 1) << 8) | (g(p + 2) << 16) | (g(p + 3) << 24)) : ((g(p) << 24) | (g(p + 1) << 16) | (g(p + 2) << 8) | g(p + 3))) >>> 0;
  let renames = [];

  // One directory. Returns its tags (tag -> { type, num, at }), or null when
  // the decoder drops it (an unreadable first entry).
  const readDirectory = (offset) => {
    const count = u16(offset);
    const tags = new Map();
    renames = [];
    // Bytes of tag values the decoder copies out of the file. Values do not
    // overlap in a real file, so the file's own length bounds them; BYTE and
    // UNDEFINED values are views, never copies.
    let valueBytes = 0;
    for (let k = 0; k < count; k++) {
      const e = offset + 2 + k * 12;
      if (e >= buf.length) break; // the rest read as empty entries
      spend(1);
      const tag = u16(e), type = u16(e + 2), num = u32(e + 4), voff = u32(e + 8);
      const unit = TIFF_UNIT[type];
      // Renamed whatever its type: the decoder follows these even when it
      // could not read their value.
      if (TIFF_WALKED.has(tag) && e + 2 <= buf.length) renames.push(e);
      if ((TIFF_SCALAR.has(tag) || TIFF_OFFSETS.has(tag)) && ((type !== 1 && type !== 3 && type !== 4) || num < 1)) {
        throw bad(`tiff tag ${tag} is not a BYTE, SHORT or LONG value`);
      }
      if (!unit) { if (num !== 0 && k === 0) return null; continue; }
      // Every value lives in the file, so no tag of any type can declare more
      // values than the file has bytes: a BYTE tag with a huge count would
      // otherwise size an array further down.
      if ((TIFF_LOOPED.has(type) || TIFF_OFFSETS.has(tag) || TIFF_SCALAR.has(tag)) && num * unit > buf.length) {
        throw bad(`tiff tag ${tag} declares ${num} values, more than the file holds`);
      }
      if (type !== 1 && type !== 7) {
        valueBytes += Math.min(num * unit, buf.length);
        if (valueBytes > buf.length) throw bad("tiff tags declare more value bytes than the file holds");
      }
      // Where the values sit: inline when they fit the 4-byte field.
      const inline = type === 3 || type === 8 ? num < 3 : type === 4 || type === 9 || type === 13 ? num < 2 : num < 5;
      tags.set(tag, { type, num, at: inline ? e + 8 : voff });
    }
    return tags;
  };
  const value = (tags, tag, j = 0) => {
    const t = tags.get(tag);
    if (!t || j >= t.num) return undefined;
    return t.type === 1 ? g(t.at + j) : t.type === 3 ? u16(t.at + 2 * j) : u32(t.at + 4 * j);
  };
  // Where value j of an integer tag sits, and how wide it is.
  const slot = (tags, tag, j) => { const t = tags.get(tag); const size = t.type === 1 ? 1 : t.type === 3 ? 2 : 4; return { at: t.at + size * j, size }; };

  // The decoder returns the first directory it keeps; a chain start it cannot
  // read ends the file there.
  let offset = u32(4), directory = -1, tags = null, count = 0;
  const seen = new Set();
  while (!tags) {
    count = u16(offset);
    const firstType = u16(offset + 4);
    if ((count !== 0 && (firstType < 1 || firstType > 13)) || seen.has(offset) || seen.size >= TIFF_MAX_SKIPPED) break;
    seen.add(offset);
    spend(1);
    tags = readDirectory(offset);
    if (tags) { directory = offset; break; }
    offset = u32(offset + 2 + count * 12);
    if (offset === 0) break;
  }
  if (!tags) throw bad("tiff has no readable image directory");
  const layout = { le, directory, next: directory + 2 + count * 12, renames, clamps: [], page: null };
  if (!tags.has(256)) return layout; // the decoder answers "no image width"

  const width = value(tags, 256), height = value(tags, 257) ?? 0;
  const compression = value(tags, 259) ?? 1;
  // Tag 45 switches the decoder to the Panasonic raw scheme whatever tag 259 says.
  if (TIFF_UNBOUNDED.has(compression) || tags.has(45)) {
    throw bad(`tiff compression ${tags.has(45) ? 34316 : compression} is not supported; send png or jpeg`);
  }
  const bitsPerSample = value(tags, 258) ?? 1, samples = value(tags, 277) ?? 1;
  // Bits per pixel, with the two overrides the decoder applies for raw files.
  let bitsPerPixel = bitsPerSample * samples;
  if (compression === 1 && tags.has(279) && tags.has(278) && value(tags, 262) === 32803) {
    bitsPerPixel = Math.round((value(tags, 279) * 8) / (width * value(tags, 278)));
  }
  if (value(tags, 50885) === 4) bitsPerPixel = bitsPerSample * 3;
  if (!(bitsPerPixel >= 0)) bitsPerPixel = Infinity;
  const sampleBytes = height * Math.ceil((width * bitsPerPixel) / 8);
  const tiled = tags.has(322);
  let tileBytes = 0, tiles = 0;
  if (tiled) {
    const tw = value(tags, 322), th = value(tags, 323) ?? 0;
    if (tw < 1 || th < 1) throw bad("tiff tile size is zero");
    if (tw * th > maxPixels) throw bad(`source image too large (tiff tile ${tw}x${th}; max ${maxPixels} pixels)`);
    tileBytes = Math.ceil((tw * th * bitsPerPixel) / 8);
    tiles = Math.floor((width + tw - 1) / tw) * Math.floor((height + th - 1) / th);
  }
  if (width * height > maxPixels) throw bad(`source image too large (${width}x${height}; max ${maxPixels} pixels)`);
  const maxBytes = maxPixels * TIFF_BYTES_PER_CAP_PIXEL;
  if (sampleBytes + tileBytes > maxBytes) throw bad(`source image too large (tiff samples decode to ${sampleBytes + tileBytes} bytes; max ${maxBytes})`);

  // The decoder takes strip offsets from 273 and byte counts from 279, and
  // the tile tables (324, 325) when the page is tiled or those are absent.
  const offsetsTag = !tags.has(273) || tiled ? 324 : 273;
  const countsTag = !tags.has(279) || tiled ? 325 : 279;
  const parts = tiled ? Math.min(tiles, tags.get(offsetsTag)?.num ?? 0) : tags.get(offsetsTag)?.num ?? 0;
  // A page holds one strip per `rowsPerStrip` rows (per sample plane when the
  // planes are stored apart). The decoder runs once per strip the table lists,
  // whatever the page needs, so a table that lists more is refused here.
  const rowsPerStrip = Math.min(value(tags, 278) ?? height, height);
  if (!tiled && rowsPerStrip >= 1) {
    const most = Math.ceil(height / rowsPerStrip) * (value(tags, 284) === 2 ? Math.max(1, samples) : 1);
    if (parts > most) throw bad(`tiff lists ${parts} strips for a page that holds ${most}`);
  }
  // Each strip or tile is read for as many bytes as its count says, so a count
  // that runs past the end of the file is clamped to the file in the decoder's
  // view. One uncompressed strip is sized from the page instead.
  const lengths = new Map(), starts = new Map();
  if (tags.has(countsTag) && !(compression === 1 && !tiled && parts === 1)) {
    // Strips do not share bytes in a real file, so together they are no longer
    // than the file; the decoders read every one of them in full.
    let listed = 0;
    for (let j = 0; j < parts; j++) {
      spend(1);
      const at = value(tags, offsetsTag, j), length = value(tags, countsTag, j);
      listed += Math.min(length ?? 0, Math.max(0, buf.length - at));
      if (listed > buf.length * 2 + 65536) throw bad("tiff strips cover the same bytes more than once");
      if (length === undefined || at + length <= buf.length) continue;
      const kept = Math.max(0, buf.length - at);
      lengths.set(j, kept);
      layout.clamps.push({ ...slot(tags, countsTag, j), value: kept });
      // An offset past the end has nothing to read; the view moves it to zero
      // so no decoder counts its way up to it.
      if (at >= buf.length) { starts.set(j, 0); layout.clamps.push({ ...slot(tags, offsetsTag, j), value: 0 }); }
    }
  }
  const part = (j) => ({ offset: starts.get(j) ?? value(tags, offsetsTag, j), length: lengths.get(j) ?? value(tags, countsTag, j) });
  let jpeg = null;
  if (TIFF_JPEG.has(compression)) {
    spend((tags.get(519)?.num ?? 0) + (tags.get(520)?.num ?? 0) + (tags.get(521)?.num ?? 0));
    const list = (tag) => Array.from({ length: Math.min(tags.get(tag)?.num ?? 0, buf.length) }, (_, j) => value(tags, tag, j));
    // JPEGTables, a byte field the decoder puts ahead of every strip.
    const tables = tags.get(347);
    if (tables && tables.type !== 1 && tables.type !== 7) throw bad("tiff tag 347 is not a byte field");
    jpeg = {
      old: compression === 6,
      tables: tables ? { at: tables.at, length: tables.num } : null,
      interchange: tags.has(513) ? { offset: value(tags, 513), length: value(tags, 514) ?? 0 } : null,
      quant: list(519), huffman: [...list(520), ...list(521)],
      scanHeader: value(tags, 324) ?? value(tags, 273) ?? value(tags, 513),
    };
    // The old-style decoder copies the interchange stream into a buffer of its
    // declared length and writes a frame header with one entry per sample.
    if (jpeg.old && jpeg.interchange && jpeg.interchange.offset + jpeg.interchange.length > buf.length) {
      throw bad("tiff jpeg interchange stream runs past the end of the file");
    }
    if (jpeg.old && samples > 4) throw bad(`tiff jpeg page declares ${samples} samples per pixel; at most 4 can be decoded`);
  }
  const stripBytes = rowsPerStrip >= 1 ? rowsPerStrip * Math.ceil((width * bitsPerPixel) / 8) : sampleBytes;
  layout.page = { width, height, compression, sampleBytes, stripBytes, tileBytes, tiled, parts, part, jpeg, fax: TIFF_FAX.has(compression) };
  return layout;
}

/** The cap applied to everything the first image makes the decoder allocate.
 *  With `mainThread`, the read stops at TIFF_MAIN_THREAD_BUDGET entries and
 *  answers false: the file is neither passed nor refused, and the worker runs
 *  the whole check before it decodes. */
export function assertTiffHeader(buf, maxPixels, { mainThread = false } = {}) {
  try { tiffLayout(buf, maxPixels, mainThread ? TIFF_MAIN_THREAD_BUDGET : Infinity); return true; }
  catch (e) { if (e === TIFF_DEFERRED) return false; throw e; }
}

/** The file as the decoder is shown it: a copy in which the chain ends at the
 *  directory the tools use (its next-directory offset is zero),
 *  sub-directory and maker-note tags carry an unused tag number so the decoder
 *  stores them without following them, and byte counts stop at the end of the
 *  file. The caller's buffer is not written to. */
export function tiffDecoderView(buf, layout = tiffLayout(buf)) {
  const { view, changed } = patchedCopy(buf, layout);
  return changed ? view : Buffer.from(buf);
}

/** The view, read again as the decoder will read it. The edits above land in
 *  the directory, and a file can point a tag's values (or a strip) at those
 *  same bytes, so what was checked in the file is not yet what the view
 *  holds. This returns { view, layout } only when the view passes the whole
 *  check on its own and asks for no further edit; a file that never settles
 *  is one whose directory overlaps its own data, and is refused. */
export function tiffSettledView(buf, maxPixels) {
  let view = buf;
  for (let pass = 0; pass < 3; pass++) {
    const layout = tiffLayout(view, maxPixels);
    const next = patchedCopy(view, layout);
    if (!next.changed) return { view: pass ? view : next.view, layout };
    view = next.view;
  }
  throw bad("tiff directory overlaps its own data");
}

function patchedCopy(buf, layout) {
  const view = Buffer.from(buf);
  const w16 = (v, at) => (layout.le ? view.writeUInt16LE(v, at) : view.writeUInt16BE(v, at));
  const w32 = (v, at) => (layout.le ? view.writeUInt32LE(v, at) : view.writeUInt32BE(v, at));
  if (layout.next + 4 <= view.length) w32(0, layout.next);
  for (const e of layout.renames) w16(TIFF_INERT_TAG, e);
  for (const { at, size, value } of layout.clamps) {
    if (at + size > view.length) continue;
    if (size === 1) view[at] = Math.min(value, 255); else if (size === 2) w16(Math.min(value, 65535), at); else w32(value, at);
  }
  return { view, changed: !view.equals(buf) };
}

// Every place in [start, end) where a JPEG decoder could read a frame header:
// the two bytes 0xFF, SOFn. This is a scan of raw bytes on purpose. It sees a
// superset of what any marker walk sees, and a false match costs nothing
// unless it also declares a frame past the cap. The first byte is also read as
// if 0xFF came before it, since the decoder joins this range to other bytes.
function eachFrameHeader(buf, start, end, visit) {
  start = Math.max(0, start); end = Math.min(end, buf.length);
  if (!(end > start)) return 0;
  const at = (p) => {
    // A frame header the range ends inside would take its size from bytes
    // this scan cannot place.
    if (p + 10 > end) throw bad("tiff jpeg data ends inside a frame header");
    visit({ height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7), components: buf[p + 9] });
  };
  if (isFrameHeader(buf[start])) at(start - 1);
  for (let i = start; ;) {
    const ff = buf.indexOf(0xff, i);
    if (ff < 0 || ff + 1 >= end) break;
    if (isFrameHeader(buf[ff + 1])) at(ff);
    i = ff + 1;
  }
  return end - start;
}

/** Bounds the data whose decoded size the directory does not state, and throws
 *  a 400 when it passes what the page allows: each deflate strip or tile is
 *  inflated under the page's own size, and every frame header in the bytes an
 *  embedded-JPEG decoder is given must fit `maxPixels` with at most four
 *  components. This reads the strip data, so it runs in the worker. */
export function assertTiffStreams(buf, layout, maxPixels) {
  const page = layout.page;
  if (!page) return;
  if (page.compression === 8 || page.compression === 32946) {
    // One strip inflates to its own rows, and all of them to the page: the
    // loop is held to both, whatever the table lists.
    const each = Math.min(page.tiled ? page.tileBytes : page.stripBytes, page.sampleBytes + page.tileBytes) + INFLATE_SLACK;
    // Strips together may hold what their own rows hold: a writer may pad the
    // last strip to a full rowsPerStrip, which is more than the page's rows
    // and less than twice them (a strip is never taller than the page here).
    const perStrip = Math.min(page.stripBytes, page.sampleBytes);
    let left = (page.tiled ? page.parts * page.tileBytes : Math.max(page.sampleBytes, page.parts * perStrip)) + INFLATE_SLACK * 16;
    for (let j = 0; j < page.parts; j++) {
      // The decoder inflates the bytes between a 2-byte head and a 4-byte tail.
      const { offset, length } = page.part(j);
      const start = offset + 2, n = (length ?? NaN) - 6;
      if (!(n >= 0) || start + n > buf.length) break; // the decoder stops here on its own
      const got = inflatedLength(buf.subarray(start, start + n), Math.min(each, left + 1), true);
      if (got === null) break; // damaged: the decoder stops at this strip too
      if (got === -1 || (left -= got) < 0) {
        throw bad(`tiff ${page.tiled ? "tile" : "strip"} ${j} inflates past the ${page.width}x${page.height} page its directory declares`);
      }
    }
  }
  if (page.jpeg) {
    const { old, tables, interchange, quant, huffman, scanHeader } = page.jpeg;
    const visit = ({ width, height, components }) => {
      if (width * height > maxPixels) throw bad(`source image too large (tiff embedded jpeg frame ${width}x${height}; max ${maxPixels} pixels)`);
      if (components > 4) throw bad(`tiff embedded jpeg frame declares ${components} components; at most 4 can be decoded`);
    };
    // Strips may share bytes, but not without limit: the scan stops once it
    // has read the file sixteen times over.
    let scanned = 0;
    const scan = (start, end) => {
      scanned += eachFrameHeader(buf, start, end, visit);
      if (scanned > buf.length * 16 + 65536) throw bad("tiff jpeg strips cover the same bytes too many times");
    };
    const g = (p) => (p >= 0 && p < buf.length ? buf[p] : 0);
    // Each range below is one run of file bytes the decoder copies into the
    // stream it parses, with the same start and end the decoder uses.
    if (!old) {
      if (tables) {
        // The tables, up to their end-of-image marker (or less their last byte).
        const n = Math.max(0, Math.min(tables.length, buf.length - tables.at));
        let end = tables.at + Math.max(0, n - 1);
        for (let k = 0; k < n - 1; k++) if (buf[tables.at + k] === 0xff && buf[tables.at + k + 1] === 0xd9) { end = tables.at + k; break; }
        scan(tables.at, end);
      }
      for (let j = 0; j < page.parts; j++) {
        const { offset, length } = page.part(j);
        if (offset === undefined || length === undefined) continue;
        // Behind tables, a leading start-of-image marker is dropped.
        const start = tables && g(offset) === 0xff && g(offset + 1) === 0xd8 ? offset + 2 : offset;
        scan(start, offset + length);
      }
    } else {
      if (scanHeader !== undefined && g(scanHeader) === 0xff && g(scanHeader + 1) === 0xda) {
        scan(scanHeader, scanHeader + 2 + ((g(scanHeader + 2) << 8) | g(scanHeader + 3)));
      }
      for (let j = 0; j < page.parts; j++) {
        const { offset, length } = page.part(j);
        if (offset === undefined || length === undefined) continue;
        scan(offset, offset + length);
        // The old-style decoder reads its tables relative to each strip.
        if (interchange) {
          const from = offset + interchange.offset, n = interchange.length;
          scan(from, offset + length);
          scan(from, from + (g(from + n - 2) === 0xff && g(from + n - 1) === 0xd8 ? n - 2 : n));
        }
        for (const q of quant) scan(offset + q, offset + q + 64);
        for (const h of huffman) {
          let codes = 19; for (let k = 0; k < 16; k++) codes += g(offset + h + k);
          scan(offset + h, offset + h + 16 + codes);
        }
      }
    }
  }
}
