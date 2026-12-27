// A .ico file built from PNG images: the icon directory, then each PNG as it
// is (the PNG-in-ICO form every current browser and icon fetcher reads). The
// favicon route (src/server.js) uses it so /favicon.ico is a real, small icon
// file and not the 512 pixel PNG under an .ico name.

/** The largest side an .ico entry can state (a width byte of 0 means 256). */
export const ICO_MAX_SIDE = 256;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

/**
 * Build an .ico from PNG buffers. Each must be a square PNG no larger than
 * 256 pixels a side; its size is read from the PNG's own header, so an entry
 * never states a size the image does not have. Throws on anything else.
 */
export function icoFromPngs(pngs) {
  if (!Array.isArray(pngs) || pngs.length === 0 || pngs.length > 16) throw new Error("ico: one to sixteen PNG images are needed");
  const entries = pngs.map((png) => {
    if (!Buffer.isBuffer(png) || png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("ico: an image is not a PNG");
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    if (width !== height || width < 1 || width > ICO_MAX_SIDE) throw new Error(`ico: an image is ${width} by ${height}, not a square of at most ${ICO_MAX_SIDE}`);
    return { side: width, png };
  }).sort((a, b) => a.side - b.side);
  const header = Buffer.alloc(6 + 16 * entries.length);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  entries.forEach(({ side, png }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(side === ICO_MAX_SIDE ? 0 : side, at); // width
    header.writeUInt8(side === ICO_MAX_SIDE ? 0 : side, at + 1); // height
    header.writeUInt8(0, at + 2); // palette colors: none
    header.writeUInt8(0, at + 3); // reserved
    header.writeUInt16LE(1, at + 4); // color planes
    header.writeUInt16LE(32, at + 6); // bits per pixel
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...entries.map((e) => e.png)]);
}

/** Read an .ico's directory: [{ side, bytes, offset, png }] (png: whether the entry holds PNG data), or null when it is not an .ico. */
export function readIcoDirectory(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
  const n = buf.readUInt16LE(4);
  if (n < 1 || buf.length < 6 + 16 * n) return null;
  const out = [];
  for (let i = 0; i < n; i++) {
    const at = 6 + 16 * i;
    const bytes = buf.readUInt32LE(at + 8), offset = buf.readUInt32LE(at + 12);
    if (offset + bytes > buf.length) return null;
    out.push({ side: buf.readUInt8(at) || ICO_MAX_SIDE, bytes, offset, png: buf.subarray(offset, offset + 8).equals(PNG_SIGNATURE) });
  }
  return out;
}
