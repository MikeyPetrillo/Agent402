// The Jimp class the image tools use: the package's own formats and plugins,
// with two codecs of ours, so the pictures stay the same across its releases.
//
// GIF: only the first image is read (gif-first-frame.js), by the same parser
// that checked its size.
// JPEG: jpeg-js, the codec the package used up to 2.0. Its later codec keeps
// color at half resolution below quality 90 and rounds decoded colors another
// way; both move colored edges by amounts a person can see.
//
// Loaded on first use through loadJimp (lazy-deps.js), never at boot.
import { createJimp } from "@jimp/core";
import { defaultFormats, defaultPlugins } from "jimp";
import jpegJs from "jpeg-js";
import { decodeGifFirstFrame } from "./gif-first-frame.js";

const EOI = Buffer.from([0xff, 0xd9]);
const JUNK_MAX = 64 * 1024;

/** The file in the shape jpeg-js reads. It stops at stray bytes between header
 *  segments and at a missing end marker; other readers step over both. */
export function jpegDecoderView(buf) {
  const marker = (p) => buf[p] === 0xff && buf[p + 1] >= 0xc0 && buf[p + 1] <= 0xfe;
  const pieces = [];
  let kept = 0;
  for (let p = 2; p + 3 < buf.length;) {
    if (buf[p] === 0xff && buf[p + 1] === 0xff) { p++; continue; } // fill byte
    if (!marker(p)) {
      let next = p + 1;
      const limit = Math.min(buf.length - 1, p + JUNK_MAX);
      while (next < limit && !marker(next)) next++;
      if (!marker(next)) { pieces.length = kept = 0; break; } // jpeg-js says what is wrong
      pieces.push(buf.subarray(kept, p));
      kept = p = next;
      continue;
    }
    const code = buf[p + 1];
    if (code === 0xda || code === 0xd9) break; // image data, or the end
    p += code >= 0xd0 && code <= 0xd8 ? 2 : 2 + buf.readUInt16BE(p + 2);
  }
  const ended = buf.length >= 2 && buf.readUInt16BE(buf.length - 2) === 0xffd9;
  if (!pieces.length && ended) return buf;
  return Buffer.concat([...pieces, buf.subarray(kept), ...(ended ? [] : [EOI])]);
}

const gif = () => ({ mime: "image/gif", decode: decodeGifFirstFrame });
const jpeg = () => ({
  mime: "image/jpeg",
  encode: (bitmap, { quality = 100 } = {}) => jpegJs.encode(bitmap, quality).data,
  decode: (data, options) => jpegJs.decode(jpegDecoderView(data), options),
});

const ours = new Map([gif, jpeg].map((format) => [format().mime, format]));
export const Jimp = createJimp({
  formats: defaultFormats.map((format) => ours.get(format().mime) ?? format),
  plugins: defaultPlugins,
});
