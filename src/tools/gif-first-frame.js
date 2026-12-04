// The first image of a GIF, read here: its header for the size checks
// (image-headers.js) and its pixels for the image tools (image-codecs.js).
//
// Nothing after the first image is read. The walk is one pass over the blocks
// before it, the decode is one pass over its data that stops at a full frame,
// and the only buffers are the screen's pixels and the frame's indexes, which
// the screen holds. A file that breaks the format before
// the end of the first image is refused with a 400.

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// A code has at most 12 bits and stands for at most 4096 pixels, so a byte of
// image data is never worth more than this many.
const MAX_PIXELS_PER_BYTE = (8 * 4096) / 12;

/** Frame 0 and the screen it is drawn on. Reads descriptors only; throws a 400
 *  for a file that is not a GIF, is cut short, has no image, or has one that
 *  reaches past its screen. */
export function gifFirstFrame(buf) {
  const unreadable = (why) => bad(`gif could not be read: ${why}`);
  if (buf.length < 13 || !/^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) throw unreadable("no GIF87a or GIF89a header");
  // Past the last sub-block of the chain at `p`.
  const pastBlocks = (p) => {
    while (p < buf.length && buf[p] !== 0) p += buf[p] + 1;
    if (p >= buf.length) throw unreadable("the file is cut short");
    return p + 1;
  };
  const colorTable = (flags, offset) => (flags & 0x80 ? { offset, colors: 2 << (flags & 7) } : null);
  const screen = { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  const shared = colorTable(buf[10], 13);
  let p = 13 + (shared ? shared.colors * 3 : 0);
  let transparent = -1;
  while (p < buf.length && buf[p] !== 0x3b) {
    if (buf[p] === 0x21) { // an extension; the graphic control one names the transparent color
      const end = pastBlocks(p + 2);
      if (buf[p + 1] === 0xf9 && buf[p + 2] >= 4) transparent = buf[p + 3] & 1 ? buf[p + 6] : -1;
      p = end;
      continue;
    }
    if (buf[p] !== 0x2c) throw unreadable(`unknown block 0x${buf[p].toString(16)}`);
    if (p + 10 > buf.length) throw unreadable("the file is cut short");
    const flags = buf[p + 9], own = colorTable(flags, p + 10);
    const x = buf.readUInt16LE(p + 1), y = buf.readUInt16LE(p + 3), width = buf.readUInt16LE(p + 5), height = buf.readUInt16LE(p + 7);
    const dataOffset = p + 10 + (own ? own.colors * 3 : 0), dataLength = pastBlocks(dataOffset + 1) - dataOffset;
    if (buf[dataOffset] > 8) throw bad(`gif minimum code size ${buf[dataOffset]} is outside the format's 2 to 8`);
    if (x + width > screen.width || y + height > screen.height) {
      throw bad(`gif frame (${width}x${height} at ${x},${y}) extends past its ${screen.width}x${screen.height} canvas`);
    }
    return { screen, frame: { x, y, width, height, interlaced: (flags & 0x40) !== 0, palette: own || shared, transparent, dataOffset, dataLength } };
  }
  throw bad("gif has no image frame");
}

/** The frame's color indexes, `total` of them in stored order. Data that ends
 *  early leaves the rest at index 0. A code the table does not define yet is
 *  refused. */
function frameIndexes(buf, dataOffset, total) {
  const out = new Uint8Array(total);
  const minCodeSize = buf[dataOffset], clear = 1 << minCodeSize, end = clear + 1;
  const prefix = new Uint16Array(4096), suffix = new Uint8Array(4096), first = new Uint8Array(4096), length = new Uint16Array(4096).fill(1);
  for (let c = 0; c < clear; c++) suffix[c] = first[c] = c;
  let next = end + 1, size = minCodeSize + 1, prev = -1;
  let p = dataOffset + 1, left = buf[p++], bits = 0, held = 0, at = 0;
  while (at < total) {
    while (held < size) {
      if (left === 0) return out;
      bits |= buf[p++] << held;
      held += 8;
      if (--left === 0) left = buf[p++];
    }
    const code = bits & ((1 << size) - 1);
    bits >>>= size;
    held -= size;
    if (code === clear) { next = end + 1; size = minCodeSize + 1; prev = -1; continue; }
    if (code === end) return out;
    if (code > next || (code === next && prev < 0)) throw bad("gif image data uses a code its table does not define");
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next] = first[code === next ? prev : code];
      first[next] = first[prev];
      length[next] = length[prev] + 1;
      if (++next === 1 << size && size < 12) size++;
    }
    const stop = at + length[code]; // past the last pixel, the write is dropped
    for (let c = code, i = stop - 1; i >= at; i--, c = prefix[c]) out[i] = suffix[c];
    at = stop;
    prev = code;
  }
  return out;
}

/** The first image drawn on its screen: { width, height, data } in RGBA. The
 *  caller has held the screen to its pixel cap (declaredDimensions). */
export function decodeGifFirstFrame(buf) {
  const { screen: { width, height }, frame } = gifFirstFrame(buf);
  const total = frame.width * frame.height;
  if (!width || !height) throw bad(`gif declares a ${width}x${height} canvas`);
  if (total > frame.dataLength * MAX_PIXELS_PER_BYTE) throw bad(`gif image data is too short for a ${frame.width}x${frame.height} frame`);
  const indexes = frameIndexes(buf, frame.dataOffset, total);
  // One 32-bit word a pixel, written from a table in the same byte order.
  const pixels = new Uint32Array(width * height);
  const rgba = new Uint8Array(256 * 4), colors = new Uint32Array(rgba.buffer);
  for (let c = 0; c < 256; c++) {
    if (c < (frame.palette?.colors ?? 0)) rgba.set(buf.subarray(frame.palette.offset + c * 3, frame.palette.offset + c * 3 + 3), c * 4);
    rgba[c * 4 + 3] = 255; // an index with no color is black
  }
  if (frame.transparent >= 0) colors[frame.transparent] = 0;
  let from = 0;
  for (const [start, step] of frame.interlaced ? [[0, 8], [4, 8], [2, 4], [1, 2]] : [[0, 1]]) {
    for (let y = start; y < frame.height; y += step) {
      const to = (frame.y + y) * width + frame.x;
      for (let x = 0; x < frame.width; x++) pixels[to + x] = colors[indexes[from++]];
    }
  }
  return { width, height, data: Buffer.from(pixels.buffer) };
}
