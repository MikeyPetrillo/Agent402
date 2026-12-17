// The decoded-stream cap both PDF worker pools enforce: the transforms
// (pdf-worker.js, pdf-lib) and text extraction (pdf-text-worker.js, pdf.js).
// Both libraries grow every decoded stream (Flate, LZW, RunLength, ASCII85,
// ASCIIHex, a predictor, a sequence of content streams) through one method,
// DecodeStream.prototype.ensureBuffer, with the same doubling from
// minBufferLength; capDecodeStreams wraps that method once per worker, so one
// count bounds the decoded bytes whatever the filter chain or object type.
// A decoded buffer is external memory, which a worker's heap limit does not
// bound: without the count a 1 MB document could inflate gigabytes.
// pdf.js's image decoders (JPEG, JPEG 2000, JBIG2) allocate from the sizes the
// image itself declares and never through ensureBuffer, so the count cannot see
// them, and any stream can name such a filter, a page's content included. Text
// extraction reads no pixel: skipImageDecoders turns them off in its worker.
// Loaded only inside the PDF workers and by pdf-offthread.js (the constant).

/** Decoded stream bytes one job may allocate. Real documents use a tiny
 *  fraction of this; a compressed stream that inflates past it is refused. */
export const PDF_DECODE_CAP_BYTES = 128 * 1024 * 1024;

/** The refusal's text, the same from either pool. */
export function decodeCapMessage(capBytes = PDF_DECODE_CAP_BYTES) {
  return `PDF streams decode past ${Math.round(capBytes / 1048576)} MB`;
}

/** Wrap a DecodeStream prototype's ensureBuffer with the cap. Returns the
 *  job's meter: `reset(capBytes)` before each job, `hit` once the cap was
 *  passed. A library can swallow an error thrown while it decodes an object
 *  it treats as invalid, so a caller reads `hit` again once its job returns;
 *  every later allocation of the job throws as well, so the bytes stay bounded. */
export function capDecodeStreams(proto) {
  if (!proto || typeof proto.ensureBuffer !== "function") throw new Error("PDF decode cap: no DecodeStream.ensureBuffer to wrap");
  const meter = {
    capBytes: PDF_DECODE_CAP_BYTES,
    allocated: 0,
    hit: false,
    reset(capBytes = PDF_DECODE_CAP_BYTES) { this.capBytes = capBytes; this.allocated = 0; this.hit = false; },
  };
  const ensureBuffer = proto.ensureBuffer;
  proto.ensureBuffer = function capped(requested) {
    const before = this.buffer ? this.buffer.byteLength : 0;
    if (requested > before) {
      // The same sizing the original applies (doubling from minBufferLength),
      // so the count is the bytes the next allocation will actually take.
      let size = this.minBufferLength || 512;
      while (size < requested) size *= 2;
      meter.allocated += size;
      if (meter.allocated > meter.capBytes) {
        meter.hit = true;
        throw Object.assign(new Error(decodeCapMessage(meter.capBytes)), { statusCode: 422 });
      }
    }
    return ensureBuffer.call(this, requested);
  };
  return meter;
}

/** The largest image, in pixels, text extraction lets pdf.js build (a Type 3
 *  glyph's picture is built while its font is read): four bytes a pixel come
 *  to the decoded-stream cap. */
export const PDF_TEXT_IMAGE_MAX_PIXELS = PDF_DECODE_CAP_BYTES / 4;

/** Make pdf.js's image decoder streams (their prototypes) answer no bytes
 *  instead of decoding. A picture's pixels hold no text, so the text read is
 *  the same; a missing class is refused, never left decoding uncounted. */
export function skipImageDecoders(protos) {
  for (const proto of protos) {
    if (!proto || typeof proto.decodeImage !== "function") throw new Error("PDF decode cap: no image decoder to turn off");
    const none = function () { this.buffer = new Uint8Array(0); this.bufferLength = 0; this.eof = true; return this.buffer; };
    proto.decodeImage = none;
    proto.readBlock = none;
  }
}
