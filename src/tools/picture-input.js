// One picture a caller sends a model-backed media tool (image edit, image to
// video): base64, a data: URL, an https URL, or an MCP content block that
// carries one of those. Shared so every tool that takes a picture reads it
// the same way.
//
// A chat app that sends the picture inline often shrinks it first (the
// arguments of a tool call ride in the model's output); an https URL, or the
// original bytes, keeps the resolution. A URL is read through the fetch guard
// (src/tools/fetch-guard.js: every address checked, each redirect hop checked
// at connect), under a byte cap counted on the bytes as they arrive after any
// Content-Encoding is undone, and inside a time bound. Whatever the source,
// the bytes are judged the same way and never decoded here: PNG or JPEG read
// from the bytes (never from a declared type), one IHDR or one frame header
// (src/tools/image-headers.js), and each side and the pixel count the header
// declares inside the caller's caps, so a small file that declares a huge
// canvas is refused before it reaches a decoder or a provider. Before a URL
// is read, its site's robots.txt is read (src/tools/robots-gate.js, the rule
// /terms states): a path it disallows for our fetch token answers 403
// robots_disallowed and the picture is never fetched. Every caller reads its
// picture before its settle point and before any upstream call, so that
// refusal is never charged.
//
// MCP: a tool's arguments are JSON, so a client can name a picture only by
// value. Read here: an image content block ({ type: "image", data,
// mimeType }), an embedded resource with a base64 blob ({ type: "resource",
// resource: { blob } }), and a resource or resource link whose uri is https.
// A uri this server cannot open (file:, content:, a chat app's own
// attachment scheme) is refused with what to send instead.
import { createHash } from "node:crypto";
import { safeFetch } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { imageSize } from "./image-size.js";
import { assertPngHeader, assertJpegHeader } from "./image-headers.js";
import { reserveFetchedBytes } from "../dispatch-caller.js";

/** A fetched picture's memory as a multiple of its byte cap: the buffer, and
 *  the base64 data URL built from it (4/3 of it). */
export const FETCHED_PICTURE_RESERVE_FACTOR = 7 / 3;

export const PICTURE_FETCH_TIMEOUT_MS = 15_000;
export const PICTURE_URL_MAX_CHARS = 4_096;
const ACCEPT = "image/png,image/jpeg;q=0.9,*/*;q=0.1";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const mb = (n) => `${Number((n / 1048576).toFixed(1))} MB`;

/** The string a value names, unwrapping the object shapes callers send: an
 *  OpenAI-style { image_url: { url } }, { url }, { b64_json }, and the MCP
 *  content shapes above. */
function pictureString(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  if (v.type === "image" && typeof v.data === "string") return v.data;
  if (v.type === "resource" && v.resource && typeof v.resource === "object") {
    return typeof v.resource.blob === "string" && v.resource.blob ? v.resource.blob : v.resource.uri;
  }
  if (v.type === "resource_link") return v.uri;
  return v.image_url?.url ?? v.image_url ?? v.url ?? v.uri ?? v.b64_json;
}

/**
 * What a caller's value names, checked without reading anything: `{ url }`
 * for an https URL, `{ b64 }` for inline bytes. `label` names the field in
 * every refusal (for example '"image"'), `maxBytes` refuses an inline string
 * past the cap before it is decoded.
 */
export function pictureSourceOf(value, { label = '"image"', maxBytes } = {}) {
  const raw = pictureString(value);
  if (typeof raw !== "string" || !raw.trim()) throw bad(`${label} must be a picture: base64, a data: URL or an https URL (PNG or JPEG)`);
  const s = raw.trim();
  if (/^https:\/\//i.test(s)) {
    if (s.length > PICTURE_URL_MAX_CHARS) throw bad(`${label}: the URL is longer than ${PICTURE_URL_MAX_CHARS} characters`);
    let u;
    try { u = new URL(s); } catch { throw bad(`${label}: the URL does not parse`); }
    if (u.username || u.password) throw bad(`${label}: the URL may not carry a user name or password`);
    return { url: u.href };
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (scheme && scheme[1].toLowerCase() !== "data") {
    if (scheme[1].toLowerCase() === "http") throw bad(`${label}: the URL must be https`);
    throw bad(`${label}: a ${scheme[1].toLowerCase()}: reference is a file this server cannot open; send the picture's bytes (base64 or a data: URL) at its original size, or an https URL to it`);
  }
  const m = /^data:([^;,]*)(;base64)?,/i.exec(s);
  if (scheme && !m) throw bad(`${label}: the data: URL must be base64-encoded`);
  if (m && !m[2]) throw bad(`${label}: the data: URL must be base64-encoded`);
  const b64 = (m ? s.slice(m[0].length) : s).replace(/\s+/g, "");
  // Four base64 characters per three bytes: a string past the cap is refused before it is decoded.
  if (Number(maxBytes) > 0 && b64.length > Math.ceil(maxBytes / 3) * 4 + 4) throw bad(`${label} is over ${mb(maxBytes)}; send a smaller picture, or an https URL to it`, 413);
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) throw bad(`${label} is not valid base64 (send base64, a data: URL or an https URL)`);
  return { b64 };
}

/**
 * The picture's bytes judged from their header, never decoded. Options:
 * `label`, `maxBytes`, `minSide`, `maxSide`, `maxPixels`, and `check(buf,
 * format, width)` for a tool's own further check. Returns { dataUrl, format,
 * width, height, bytes, digest } (`digest`: sha256 hex of the bytes).
 */
export function pictureFromBytes(buf, { label = '"image"', maxBytes, minSide = 1, maxSide = Infinity, maxPixels = Infinity, check = null } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) throw bad(`${label} is not a PNG or JPEG picture (it is empty or too small)`);
  if (Number(maxBytes) > 0 && buf.length > maxBytes) throw bad(`${label} is ${mb(buf.length)}; a picture may be up to ${mb(maxBytes)}`, 413);
  const format = buf[0] === 0x89 ? "png" : buf[0] === 0xff ? "jpeg" : null;
  try {
    if (format === "png") assertPngHeader(buf);
    if (format === "jpeg") assertJpegHeader(buf);
  } catch (e) { throw bad(`${label}: ${String(e?.message || "the header does not read")}`); }
  const size = format ? imageSize(buf, format) : null;
  if (!size) throw bad(`${label} is not a PNG or JPEG picture (an animated PNG is not accepted)`);
  const { width, height } = size;
  if (width > maxSide || height > maxSide || width * height > maxPixels) {
    throw bad(`${label} declares ${width}x${height}; each side may be up to ${maxSide} pixels and the picture up to ${maxPixels / 1_000_000} megapixels`, 413);
  }
  if (width < minSide || height < minSide) throw bad(`${label} is ${width}x${height}; each side must be at least ${minSide} pixels`);
  if (typeof check === "function") check(buf, format, width);
  return { dataUrl: `data:image/${format};base64,${buf.toString("base64")}`, format, width, height, bytes: buf.length, digest: createHash("sha256").update(buf).digest("hex") };
}

/** The picture a source names: inline bytes decoded, or an https URL read
 *  through the fetch guard under `maxBytes` and `timeoutMs`; then
 *  pictureFromBytes with the same options. */
export async function readPicture(source, opts = {}) {
  const { label = '"image"', maxBytes, timeoutMs = PICTURE_FETCH_TIMEOUT_MS } = opts;
  if (source?.b64 !== undefined) {
    const b64 = source.b64;
    return pictureFromBytes(Buffer.from(b64, b64.includes("-") || b64.includes("_") ? "base64url" : "base64"), opts);
  }
  if (typeof source?.url !== "string") throw bad(`${label} names no picture`);
  // The bytes read and their data URL draw on the large-body budget with the
  // request's body, held until its response ends; busy (503) when they do not fit.
  if (Number(maxBytes) > 0) reserveFetchedBytes(Math.ceil(maxBytes * FETCHED_PICTURE_RESERVE_FACTOR));
  await assertRobotsAllow(source.url);
  let buffer;
  try {
    // A redirect hop is sent only when its own robots.txt allows it.
    ({ buffer } = await safeFetch(source.url, { binary: true, ...(Number(maxBytes) > 0 ? { maxBytes } : {}), timeoutMs, headers: { Accept: ACCEPT }, beforeRedirect: (next) => assertRobotsAllow(next) }));
  } catch (e) {
    if (e?.statusCode === 413) throw bad(`The picture at ${label} is over ${mb(maxBytes)}; send a smaller one`, 413);
    throw e;
  }
  return pictureFromBytes(buffer, opts);
}

/** pictureSourceOf, then readPicture: one value to a judged picture. */
export async function pictureInput(value, opts = {}) {
  return readPicture(pictureSourceOf(value, opts), opts);
}
