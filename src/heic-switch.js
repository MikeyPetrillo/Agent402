// HEIC_DECODE=on turns on HEIC (HEVC-coded HEIF) decoding for the image tools
// that decode pixels (the image tools, image-ocr, barcode-decode,
// images-to-pdf). Unset (the default) or any other value: no HEVC decoder runs
// on this server. A HEIC image sent to one of those tools answers 415 naming
// the formats the tool reads, before the decoder module or its worker thread
// is loaded (a 4xx, so nothing is charged), and no listing, schema or
// changelog line offers HEIC. image-exif reads a HEIC file's EXIF item from its
// boxes either way: that is a byte read of the container, not a decode.
//
// Every read of the switch goes through heicDecodeEnabled(). Kept apart from
// the decoder so the tool kits, the changelog and the tests can read it
// without importing src/tools/image-heif.js.
//
// The decoder package (libheif-js) is an optional dependency: an install
// without optional packages has no HEVC decoder at all. The switch then reads
// off whatever HEIC_DECODE says, so no listing offers what the server cannot
// decode. Its presence is resolved once, never loaded here.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let installed = null;
/** True when the decoder package is installed (resolved, not loaded). */
export function heicDecoderInstalled() {
  if (installed === null) {
    try { require.resolve("libheif-js/libheif-wasm/libheif.js"); installed = true; } catch { installed = false; }
  }
  return installed;
}

/** What a refused HEIC photo's caller does next: the conversion is the
 *  caller's own, on their device; this server never converts it. */
export const HEIC_CONVERT_TEXT = "Convert the photo to JPEG or PNG on your own device (most phones and AI apps can share a photo as JPEG) and send it again.";

/** True only with HEIC_DECODE=on (trimmed, any case) and the decoder
 *  package installed. `decoderInstalled` is injectable for the tests. */
export function heicDecodeEnabled(env = process.env, { decoderInstalled = heicDecoderInstalled } = {}) {
  return String(env.HEIC_DECODE || "").trim().toLowerCase() === "on" && decoderInstalled() === true;
}

/** A tool's inline formats, with "heic" added only while the switch is on. */
export function withHeic(formats) {
  return heicDecodeEnabled() ? [...formats, "heic"] : [...formats];
}

/** Every tool that decodes a HEIC photo's pixels while the switch is on
 *  (image-exif reads the file's boxes and decodes nothing). A grant that is
 *  never settled does not cover these routes while the switch is on
 *  (src/first-call-allowance.js), so a HEIC photo sent to one is always part
 *  of a paid call. scripts/test-heic-free-paths.js holds the list to the
 *  tools whose listings name HEIC. */
export const HEIC_DECODING_SLUGS = Object.freeze([
  "image-resize", "image-convert", "image-thumbnail", "image-dominant-color", "image-crop",
  "barcode-decode", "image-ocr", "images-to-pdf",
]);

/** True when `slug` decodes HEIC on this server now. */
export function decodesHeicNow(slug, env = process.env, opts = undefined) {
  return HEIC_DECODING_SLUGS.includes(slug) && heicDecodeEnabled(env, opts);
}
