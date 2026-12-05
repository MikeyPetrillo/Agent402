// Writes the GIFs the image suites read: one screen, any number of images.
const le16 = (v) => [v & 255, v >> 8];

// A color table is a power of two; `palette` is a list of 0xRRGGBB.
const bitsOf = (palette) => Math.max(1, Math.ceil(Math.log2(palette.length)));
const table = (palette) => Array.from({ length: 1 << bitsOf(palette) }, (_, i) => palette[i] ?? 0).flatMap((c) => [c >> 16, (c >> 8) & 255, c & 255]);

function imageData(indexes, minCodeSize) {
  const clear = 1 << minCodeSize, bytes = [];
  const children = new Uint16Array(4096 << 8); // code and next index -> code
  let next = clear + 2, size = minCodeSize + 1, bits = 0, held = 0;
  const put = (code) => {
    bits |= code << held;
    for (held += size; held >= 8; held -= 8) { bytes.push(bits & 255); bits >>>= 8; }
  };
  put(clear);
  let code = indexes[0];
  for (let i = 1; i < indexes.length; i++) {
    const key = (code << 8) | indexes[i];
    if (children[key]) { code = children[key]; continue; }
    put(code);
    if (next < 4096) {
      if (next === 1 << size) size++;
      children[key] = next++;
    } else { put(clear); children.fill(0); next = clear + 2; size = minCodeSize + 1; }
    code = indexes[i];
  }
  put(code);
  // The reader adds an entry for that code too, and may widen on it.
  if (next === 1 << size && size < 12) size++;
  put(clear + 1);
  if (held) bytes.push(bits & 255);
  const out = [minCodeSize];
  for (let i = 0; i < bytes.length; i += 255) out.push(Math.min(255, bytes.length - i), ...bytes.slice(i, i + 255));
  return Buffer.from([...out, 0]);
}

/** frames: [x, y, width, height, one index or all of them in stored order,
 *  { palette, transparent, interlaced }] */
export function gifFile(width, height, { palette } = {}, frames) {
  const flags = (p) => (p ? 0x80 | (bitsOf(p) - 1) : 0);
  const parts = [Buffer.from([...Buffer.from("GIF89a"), ...le16(width), ...le16(height), flags(palette), 0, 0, ...(palette ? table(palette) : [])])];
  for (const [x, y, w, h, index, { palette: own, transparent, interlaced } = {}] of frames) {
    if (transparent !== undefined) parts.push(Buffer.from([0x21, 0xf9, 4, 1, 0, 0, transparent, 0]));
    const indexes = typeof index === "number" ? new Uint8Array(w * h).fill(index) : index;
    parts.push(Buffer.from([0x2c, ...le16(x), ...le16(y), ...le16(w), ...le16(h), flags(own) | (interlaced ? 0x40 : 0), ...(own ? table(own) : [])]));
    parts.push(imageData(indexes, Math.max(2, bitsOf(own || palette))));
  }
  return Buffer.concat([...parts, Buffer.from([0x3b])]);
}
