// An image sent inline (a `data:` URL or bare base64 in a JSON string field)
// instead of a URL: the photo an AI app attaches, passed through the hosted
// connector or a REST body without being hosted first. One reader for every
// image tool that takes one, so each gets the same checks in the same order,
// all of them before an image decoder sees a byte:
//
//   1. the string's length bounds the bytes it can hold, so a string too long
//      for the cap is refused (413) before it is scanned;
//   2. a `data:` header is read from a bounded prefix and must say base64;
//   3. the decoded size is computed from the base64 length (no decode) and
//      held to the cap (413);
//   4. only then is it decoded (native base64, linear), and the format is
//      read from its magic bytes: a type the tool does not read is refused
//      (415), and so is a `data:` type that names another format (415);
//   5. the width and height are read from the container header and held to
//      the tool's pixel and side caps (413), so a small file that declares a
//      huge canvas never reaches a decoder. A HEIC file's size is read from
//      its HEIF boxes (src/tools/image-heif.js), which also refuse a coding
//      this path does not decode.
//
// On a server that sets HEIC_DECODE=on (src/heic-switch.js), a HEIC image is
// then decoded to PNG by `decodableImage` (in a thread of its own, under the
// tool's caps), so the tool reads it as it reads any PNG; with it off, a HEIC
// image answers 415 there and no decoder is loaded.
//
// No URL is read on this path, so nothing is fetched for an inline image; the
// bytes live in the request only and are never logged or stored here. Every
// pattern below is linear in its input (the free tier's ReDoS guard sends
// these fields long hostile strings).
import { declaredDimensions } from "./tools/image-ops.js";
import { heifLayout, assertHeifDecodable, decodeHeic } from "./tools/image-heif.js";
import { heicDecodeEnabled, HEIC_CONVERT_TEXT } from "./heic-switch.js";
import { notChargedHere } from "./not-charged.js";
import { currentCallUnpaid } from "./dispatch-caller.js";

export const INLINE_IMAGE_MIME = Object.freeze({
  png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  bmp: "image/bmp", tiff: "image/tiff", pnm: "image/x-portable-anymap", heic: "image/heic",
});
const NAMES = { png: "PNG", jpeg: "JPEG", gif: "GIF", webp: "WebP", bmp: "BMP", tiff: "TIFF", pnm: "PNM", heic: "HEIC" };
// A data: type and the format it names (aliases a browser or app may write).
const MIME_FORMAT = {
  "image/png": "png", "image/apng": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/pjpeg": "jpeg",
  "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp", "image/x-bmp": "bmp", "image/x-ms-bmp": "bmp",
  "image/tiff": "tiff", "image/tif": "tiff", "image/x-portable-anymap": "pnm", "image/x-portable-pixmap": "pnm",
  "image/x-portable-graymap": "pnm", "image/x-portable-bitmap": "pnm", "image/heic": "heic", "image/heif": "heic",
  "image/heic-sequence": "heic", "image/heif-sequence": "heic",
};
// What a data: header may hold: a type, optional parameters, then ;base64.
const DATA_HEADER = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)((?:;[a-z0-9._+-]+=[a-z0-9._+-]+)*);base64$/i;
const HEADER_MAX = 256;
// The alphabets with whitespace admitted where a line break may fall (the
// native decoder skips it), so a MIME-wrapped text is never copied to strip it.
const BASE64_BODY = /^[A-Za-z0-9+/\s]*(?:=\s*){0,2}$/;
const BASE64URL_BODY = /^[A-Za-z0-9_\s-]*(?:=\s*){0,2}$/;
const WS = /\s/;
const WS_ALL = /\s+/g;
// Line breaks are a small share of a wrapped text (76 columns with CRLF is
// under 3%); a text with more whitespace than this share is refused before
// it is read further, so counting it stays a bounded number of native searches.
export const INLINE_WHITESPACE_MAX_SHARE = 1 / 20;
const WS_ALLOWANCE_MIN = 64;
/** Whitespace characters in `text`, counted up to `max` (returns more once past it). */
function whitespaceWithin(text, max) {
  const re = new RegExp(WS_ALL.source, "g");
  let n = 0, m;
  while ((m = re.exec(text))) { n += m[0].length; if (n > max) return n; }
  return n;
}

function refuse(message, statusCode, hint) {
  return Object.assign(new Error(message), { statusCode, ...(hint ? { hint } : {}) });
}

/** True when a string field holds an inline image rather than a URL: a
 *  `data:` URL. Bare base64 is told apart by the field it arrives in. */
export const isDataUrl = (v) => typeof v === "string" && /^\s*data:/i.test(v.slice(0, 16));

/** The format the magic bytes name, or null. */
export function sniffImageFormat(buf) {
  if (!buf || buf.length < 4) return null;
  const s = (a, b) => buf.toString("latin1", a, b);
  if (buf[0] === 0x89 && s(1, 4) === "PNG") return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (s(0, 4) === "GIF8") return "gif";
  if (buf.length >= 12 && s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return "webp";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  if (s(0, 4) === "II*\0" || s(0, 4) === "MM\0*") return "tiff";
  if (buf.length >= 12 && s(4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|heif)$/.test(s(8, 12))) return "heic";
  if (buf[0] === 0x50 && buf[1] >= 0x31 && buf[1] <= 0x36 && /\s/.test(String.fromCharCode(buf[2]))) return "pnm";
  return null;
}

/** Width and height from a WebP header (VP8, VP8L or VP8X), or null. */
export function webpDimensions(buf) {
  if (buf.length < 30) return null;
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (chunk === "VP8L" && buf[20] === 0x2f) {
    const b = buf.readUInt32LE(21);
    return { width: 1 + (b & 0x3fff), height: 1 + ((b >>> 14) & 0x3fff) };
  }
  if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** Width and height from a PNM header (P1-P6), read from its first 512 bytes. */
function pnmDimensions(buf) {
  const head = buf.toString("latin1", 0, Math.min(buf.length, 512));
  const tokens = [];
  let i = 2;
  while (tokens.length < 2 && i < head.length) {
    const c = head[i];
    if (c === "#") { while (i < head.length && head[i] !== "\n") i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    let j = i;
    while (j < head.length && head[j] >= "0" && head[j] <= "9") j++;
    if (j === i) return null;
    tokens.push(Number(head.slice(i, j)));
    i = j;
  }
  return tokens.length === 2 ? { width: tokens[0], height: tokens[1] } : null;
}

/** The size the header declares, or null when it gives none. No decode. */
export function inlineImageDimensions(buf, format) {
  if (format === "webp") return webpDimensions(buf);
  if (format === "pnm") return pnmDimensions(buf);
  if (format === "heic") {
    const layout = heifLayout(buf);
    return layout.width > 0 && layout.height > 0 ? { width: layout.width, height: layout.height } : null;
  }
  return declaredDimensions(buf);
}

/** The most bytes a base64 text of `chars` characters can decode to. */
export const decodedBytesOf = (chars, padding = 0) => Math.max(0, Math.floor((chars * 3) / 4) - padding);

/**
 * Read an inline image from a string field.
 * @param {string} value          a data: URL or bare base64 (standard or URL-safe alphabet; whitespace ignored)
 * @param {object} o
 * @param {string} [o.field]      the field's name, for the messages
 * @param {string} [o.tool]       the tool's slug, for the messages
 * @param {string[]} o.formats    the formats this tool reads (keys of INLINE_IMAGE_MIME)
 * @param {number} o.maxBytes     the decoded-size cap
 * @param {number} [o.maxPixels]  width x height cap
 * @param {number} [o.maxSide]    cap on either side
 * @param {boolean} [o.toolReadsHeader]  the tool reads the format and the header's size itself, before
 *                                  any decoder; this reader then stops after the size and type checks
 * @returns {{ buffer: Buffer, format: string, width: number|null, height: number|null, bytes: number }}
 */
export function readInlineImage(value, { field = "image", tool = "this tool", formats, maxBytes, maxPixels = Infinity, maxSide = Infinity, toolReadsHeader = false } = {}) {
  const accepted = NAMES_OF(formats);
  if (typeof value !== "string" || !value.trim()) throw refuse(`"${field}" must be a base64 image or a data: URL (${accepted})`, 400);
  // 1. The string's own length first: base64 holds 3 bytes in 4 characters,
  // and the slack covers a data: header and line breaks (76-column MIME).
  const encodedMax = Math.ceil(maxBytes / 3) * 4;
  if (value.length > Math.ceil(encodedMax * 1.04) + HEADER_MAX + 64) {
    throw refuse(`"${field}" is larger than ${tool} takes: at most ${mb(maxBytes)} of image data`, 413, "image-too-large");
  }
  let text = value.trim();
  let declared = null;
  // 2. A data: header, read from a bounded prefix.
  if (/^data:/i.test(text.slice(0, 5))) {
    const comma = text.slice(0, HEADER_MAX).indexOf(",");
    const header = comma > 0 ? text.slice(0, comma) : "";
    const m = DATA_HEADER.exec(header);
    if (!m) throw refuse(`"${field}" data URL must be data:<image type>;base64,<data>`, 400, "data-url-malformed");
    declared = m[1].toLowerCase();
    text = text.slice(comma + 1);
  }
  // Whitespace is counted, never stripped: the decoder skips it.
  let ws = 0;
  if (WS.test(text)) {
    const allowed = Math.max(WS_ALLOWANCE_MIN, Math.floor(text.length * INLINE_WHITESPACE_MAX_SHARE));
    ws = whitespaceWithin(text, allowed);
    if (ws > allowed) throw refuse(`"${field}" is not valid base64 (it holds more whitespace than line breaks would)`, 400, "base64-invalid");
  }
  const urlSafe = !BASE64_BODY.test(text);
  if (urlSafe && !BASE64URL_BODY.test(text)) throw refuse(`"${field}" is not valid base64`, 400, "base64-invalid");
  const chars = text.length - ws;
  if (chars % 4 === 1) throw refuse(`"${field}" is not valid base64 (its length cannot end a base64 text)`, 400, "base64-invalid");
  // 3. The decoded size, from the length of the base64 characters alone.
  const tail = ws ? text.slice(-16).replace(WS_ALL, "") : text;
  const padding = tail.endsWith("==") ? 2 : tail.endsWith("=") ? 1 : 0;
  const bytes = decodedBytesOf(chars, padding);
  if (bytes > maxBytes) throw refuse(`"${field}" decodes to ${bytes.toLocaleString("en-US")} bytes; ${tool} takes at most ${mb(maxBytes)} of image data`, 413, "image-too-large");
  if (bytes < 8) throw refuse(`"${field}" is too small to be an image`, 400);
  // A data: type that is no image is refused before the decode.
  const declaredFormat = declared ? MIME_FORMAT[declared] : null;
  if (declared && !declaredFormat) throw refuse(`"${field}" data URL names ${declared.slice(0, 60)}, not an image type ${tool} reads (${accepted})`, 415, "unsupported-image-format");
  // 4. Decode (native, linear) and read the magic bytes.
  const buffer = Buffer.from(text, urlSafe ? "base64url" : "base64");
  const format = sniffImageFormat(buffer);
  if (declaredFormat && format && declaredFormat !== format) {
    throw refuse(`"${field}" data URL says ${declared} but its bytes are ${NAMES[format]}; send the image's own type`, 415, "image-type-mismatch");
  }
  // A tool with its own header reader (image-ocr: its format words, its
  // pixel caps and their charge sentence) takes the bytes from here; that
  // reader runs before its engine does.
  if (toolReadsHeader) return { buffer, format, width: null, height: null, bytes: buffer.length };
  if (!format) throw refuse(`"${field}" is not an image ${tool} reads (${accepted}): its first bytes match none of them`, 415, "unsupported-image-format");
  if (!formats.includes(format)) {
    const more = format === "heic" ? ` ${HEIC_CONVERT_TEXT}${notChargedHere()}` : "";
    throw refuse(`"${field}" is ${NAMES[format]}; ${tool} reads ${accepted}.${more}`, 415, "unsupported-image-format");
  }
  // 5. The size the header declares, before any decoder. A HEIC file's boxes
  // also name its coding, and a coding no decoder here reads is refused now.
  if (format === "heic") {
    const { width, height } = assertHeifDecodable(heifLayout(buffer), { field, tool, maxPixels, maxSide });
    return { buffer, format, width, height, bytes: buffer.length };
  }
  let dims = null;
  try { dims = inlineImageDimensions(buffer, format); } catch { dims = null; }
  if (!dims || !(dims.width > 0) || !(dims.height > 0)) {
    if (Number.isFinite(maxPixels) || Number.isFinite(maxSide)) throw refuse(`"${field}" is ${NAMES[format]} but its header gives no width and height`, 400, "image-header-unreadable");
    dims = { width: null, height: null };
  } else if (dims.width > maxSide || dims.height > maxSide || dims.width * dims.height > maxPixels) {
    throw refuse(`"${field}" declares ${dims.width}x${dims.height} pixels; ${tool} takes at most ${Number.isFinite(maxPixels) ? `${(maxPixels / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })} megapixels` : "its pixel cap"}${Number.isFinite(maxSide) ? ` and ${maxSide.toLocaleString("en-US")} pixels a side` : ""}`, 413, "image-too-many-pixels");
  }
  return { buffer, format, width: dims.width, height: dims.height, bytes: buffer.length };
}

/**
 * The bytes a tool's decoder reads: a HEIC image decoded to PNG (its layout
 * held to the caps first, src/tools/image-heif.js) when `formats` (the formats
 * the tool reads) holds "heic", any other image as it came.
 * @returns {Promise<Buffer>}
 */
export async function decodableImage(buffer, { formats, field = "image", tool = "this tool", maxPixels = Infinity, maxSide = Infinity, output = "png", callBudget = null, unpaid = false } = {}) {
  if (sniffImageFormat(buffer) !== "heic") return buffer;
  // With HEIC_DECODE off (src/heic-switch.js) no HEVC decoder runs: the photo
  // is refused here, before the decoder module or its thread is loaded.
  if (!heicDecodeEnabled()) throw heicNotRead(field, tool, formats);
  if (!Array.isArray(formats) || !formats.includes("heic")) return buffer;
  // An unpaid call (src/dispatch-caller.js currentCallUnpaid: proof of work,
  // a trial, a free connector call, a first-call allowance grant) decodes no
  // HEIC, whichever tool it reached: the decode's cost is set by the pixels
  // the file declares, not by its size, and the decode threads are the ones
  // paid calls use. Read here, so no tool has to pass it. The same call paid
  // is decoded.
  if (unpaid === true || currentCallUnpaid()) throw heicNeedsPaidCall(field, tool);
  return (await decodeHeic(buffer, { field, tool, maxPixels, maxSide, output, callBudget })).buffer;
}

/** The 415 a HEIC photo gets on a server that does not set HEIC_DECODE=on. */
export function heicNotRead(field = "image", tool = "this tool", formats = null) {
  const list = Array.isArray(formats) ? formats.filter((f) => f !== "heic") : [];
  const reads = list.length ? `${tool} reads ${NAMES_OF(list)}` : `${tool} does not read HEIC on this server`;
  return refuse(`"${field}" is HEIC; ${reads}. ${HEIC_CONVERT_TEXT}${notChargedHere()}`, 415, "unsupported-image-format");
}

/** The 415 a HEIC photo gets on an unpaid call. */
export function heicNeedsPaidCall(field = "image", tool = "this tool") {
  return refuse(`"${field}" is HEIC; ${tool} decodes a HEIC photo on a paid call (x402 or MPP), not on a free or proof-of-work call. Pay for this call to send the photo as it is, or: ${HEIC_CONVERT_TEXT}${notChargedHere()}`, 415, "heic-needs-paid-call");
}

function NAMES_OF(formats) {
  const list = (formats || []).map((f) => NAMES[f] || f);
  return list.length > 1 ? `${list.slice(0, -1).join(", ")} or ${list.at(-1)}` : list.join("");
}
function mb(n) {
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toLocaleString("en-US", { maximumFractionDigits: 1 })} MB` : `${Math.round(n / 1024)} KB`;
}

/** The sentence an image field's schema carries about the inline option. */
export function inlineImageSchemaText({ formats, maxBytes, restBodyBytes = null }) {
  const size = restBodyBytes
    ? `up to ${mb(maxBytes)} decoded through the hosted MCP connector (a direct HTTP call to this route takes a ${mb(restBodyBytes)} body)`
    : `up to ${mb(maxBytes)} decoded`;
  return `Inline image: a data: URL (data:image/jpeg;base64,...) or bare base64, ${NAMES_OF(formats)}, ${size}; nothing is fetched for it, so a photo attached in an AI app can be sent without hosting it first.`;
}
