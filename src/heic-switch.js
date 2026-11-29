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

/** What a refused HEIC photo's caller does next: the conversion is the
 *  caller's own, on their device; this server never converts it. */
export const HEIC_CONVERT_TEXT = "Convert the photo to JPEG or PNG on your own device (most phones and AI apps can share a photo as JPEG) and send it again.";

/** True only with HEIC_DECODE=on (trimmed, any case). */
export function heicDecodeEnabled(env = process.env) {
  return String(env.HEIC_DECODE || "").trim().toLowerCase() === "on";
}

/** A tool's inline formats, with "heic" added only while the switch is on. */
export function withHeic(formats) {
  return heicDecodeEnabled() ? [...formats, "heic"] : [...formats];
}
