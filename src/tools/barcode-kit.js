// Barcode / QR decode — read the data out of a barcode image. The ecosystem
// gap scan found zero x402 suppliers for this, and it's one of the few gaps
// that's honestly serveable: fully deterministic, pure-CPU (proof-of-work
// eligible), no network, no LLM. Accepts a base64 PNG or JPEG and returns the
// decoded payload + format. zxing readers cover QR, DataMatrix, and
// 1D symbologies (EAN/UPC/Code39/Code128/ITF/Codabar); jsQR is a QR fallback.
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
// zxing and jsQR load on the first decode (./lazy-deps.js), not at boot.
// zxing is read through its default export, not named ESM imports:
// @zxing/library ships CJS only, so a named import does not resolve.
import { loadZxing, loadJsQR } from "./lazy-deps.js";
import { declaredDimensions, pngPicture } from "./image-ops.js";
import { runImageOffThread } from "./image-pool.js";
import { readInlineImage, inlineImageSchemaText, decodableImage } from "../inline-image.js";
import { heicDecodeEnabled, withHeic } from "../heic-switch.js";
import { currentCallUnpaid } from "../dispatch-caller.js";
import { relaysStrangersText } from "./provenance.js";

function bad(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

const MAX_B64 = 12_000_000; // ~9 MB decoded; bounds CPU/memory per call
const MAX_PIXELS = 4096 * 4096;

// Validate a base64 PNG/JPEG (optionally a data: URL) and return its bytes.
// Runs on the main thread and reads only the container header: the pixel cap
// is checked against the declared width and height, so an oversized or
// unreadable image is refused before any decoder allocates its canvas.
// The shared inline reader (src/inline-image.js): the decoded size, the
// format and the header's size are held to the caps before any decoder. A
// HEIC photo is decoded to PNG under the same pixel cap (src/tools/image-heif.js)
// on a server that sets HEIC_DECODE=on (src/heic-switch.js); with it off, 415.
const BARCODE_INLINE = { formats: withHeic(["png", "jpeg"]), maxBytes: Math.floor((MAX_B64 * 3) / 4) };
const HEIC_ON = heicDecodeEnabled();
const B64_FORMATS = HEIC_ON ? "PNG, JPEG or HEIC" : "PNG or JPEG";
async function toImageBuffer(imageField) {
  if (typeof imageField !== "string" || !imageField.trim()) throw bad(`Missing "image" (base64 ${B64_FORMATS}, optionally a data: URL)`);
  const read = readInlineImage(imageField, { tool: "barcode-decode", ...BARCODE_INLINE });
  const format = read.format === "heic" ? "png" : read.format;
  // A HEIC photo is decoded on a paid call only (currentCallUnpaid: a
  // proof-of-work or free connector call answers 415).
  const buf = await decodableImage(read.buffer, { formats: BARCODE_INLINE.formats, tool: "barcode-decode", maxPixels: MAX_PIXELS, unpaid: currentCallUnpaid() });
  // The header's size, before any decoder (400s, as this tool always answered).
  const dims = declaredDimensions(buf);
  if (!dims || !(dims.width > 0) || !(dims.height > 0)) throw bad(`could not decode ${format === "png" ? "PNG" : "JPEG"} image: unreadable header`);
  if (dims.width * dims.height > MAX_PIXELS) throw bad(`image too large (${dims.width}x${dims.height}; max ${MAX_PIXELS} px)`);
  return buf;
}

// Decode PNG/JPEG bytes to { data: RGBA, width, height }. Called inside the
// image worker (decodeBarcodeBuffer), never on the main thread.
function toRgba(buf) {
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  let img;
  try {
    if (isPng) {
      // The image data is proven to be the picture the header declares first
      // (a 400 otherwise): the decoder itself does not check that.
      const png = PNG.sync.read(pngPicture(buf));
      img = { data: png.data, width: png.width, height: png.height };
    } else {
      // The decoder applies the pixel cap to whichever frame header it acts on.
      const j = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 64, maxResolutionInMP: MAX_PIXELS / 1e6 });
      img = { data: j.data, width: j.width, height: j.height };
    }
  } catch (e) {
    if (e?.statusCode === 400) throw e;
    throw bad(`could not decode ${isPng ? "PNG" : "JPEG"} image: ${e.message}`);
  }
  if (img.width * img.height > MAX_PIXELS) throw bad(`image too large (${img.width}x${img.height}; max ${MAX_PIXELS} px)`);
  return img;
}

function luminance(rgba, width, height) {
  const len = width * height;
  const lum = new Uint8ClampedArray(len);
  for (let i = 0; i < len; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    lum[i] = (r * 0.299 + g * 0.587 + b * 0.114) | 0;
  }
  return lum;
}

// The readers this tool runs, in order. They are named here, not taken from
// zxing's MultiFormatReader: since 0.22 that one also runs the Micro QR and
// MaxiCode readers, and Micro QR reads a short number out of an image that
// holds no code; since 0.23 it prints a stack trace for every reader that finds
// nothing. The 1D list leaves out RSS Expanded, which zxing marks not ready.
function barcodeReaders(zxing) {
  const { QRCodeReader, DataMatrixReader, AztecCodeReader, PDF417Reader, MultiFormatOneDReader, BarcodeFormat: F, DecodeHintType } = zxing;
  const hints = new Map([
    [DecodeHintType.TRY_HARDER, true],
    [DecodeHintType.POSSIBLE_FORMATS, [F.EAN_13, F.UPC_A, F.EAN_8, F.UPC_E, F.CODE_39, F.CODE_93, F.CODE_128, F.ITF, F.RSS_14]],
  ]);
  return { hints, readers: [new QRCodeReader(), new DataMatrixReader(), new AztecCodeReader(), new PDF417Reader(), new MultiFormatOneDReader(hints)] };
}

function decodeBarcode({ data, width, height }, zxing, jsQR) {
  const { RGBLuminanceSource, BinaryBitmap, HybridBinarizer, BarcodeFormat } = zxing;
  // Primary: zxing, the first reader that finds its code.
  const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(luminance(data, width, height), width, height)));
  const { hints, readers } = barcodeReaders(zxing);
  for (const reader of readers) {
    try {
      const res = reader.decode(bitmap, hints);
      return { found: true, format: BarcodeFormat[res.getBarcodeFormat()], text: res.getText(), decoder: "zxing" };
    } catch { /* not this symbology: the next reader, then the QR fallback */ }
  }
  // Fallback: jsQR (robust on noisy/low-contrast QR).
  const code = jsQR(new Uint8ClampedArray(data), width, height);
  if (code && code.data) return { found: true, format: "QR_CODE", text: code.data, decoder: "jsqr" };
  return { found: false, format: null, text: null };
}

/** Decode + scan, as one unit of synchronous CPU: run by src/tools/image-worker.js
 *  so neither the pixel decode nor the symbology search holds the event loop. */
export async function decodeBarcodeBuffer(buf) {
  const rgba = toRgba(buf);
  const [zxing, jsQR] = await Promise.all([loadZxing(), loadJsQR()]);
  return decodeBarcode(rgba, zxing, jsQR);
}

export const BARCODE_TOOLS = [
  {
    route: "POST /api/barcode-decode", name: "Barcode / QR decode", slug: "barcode-decode", category: "data", price: "$0.001",
    // Reads an inline image under its own caps: served free from a large connector message.
    largeInput: true,
    description:
      `Decode a barcode or QR code from an image. Send a base64 PNG or JPEG (or a data: URL${HEIC_ON ? "; a HEIC photo is read on a paid call" : ""}); returns the decoded text and the symbology. Reads QR, DataMatrix, and 1D barcodes (EAN/UPC/Code39/Code128/ITF/Codabar). Deterministic, no network, no model.`,
    tags: ["barcode", "qr", "qr-code", "decode", "scanner", "ean", "upc", "datamatrix"],
    discovery: {
      bodyType: "json",
      // A real, decodable QR ("AGENT402") so the tool's own example works end to end.
      input: { image: "iVBORw0KGgoAAAANSUhEUgAAAGwAAABsCAYAAACPZlfNAAAAAklEQVR4AewaftIAAALNSURBVO3BW2rgUAwFwT7C+99yTz4vImDjvNCgqviBNUaxRinWKMUapVijXHwiCX9N5bskoVO5k4S/pnIq1ijFGqVYoxRrlIuHVH5KEp5IwknlrSScVJ5Q+SlJuFOsUYo1SrFGKdYoF1+QhDdU3lC5k4TflIQ3VN4o1ijFGqVYo1wMloRO5YkkTFSsUYo1SrFGKdYoF4Mk4aTyRBL+F8UapVijFGuUYo1y8QUqv0nlThKeUPkOKr+pWKMUa5RijXLxUBL+WhJOKk+odEk4qTyRhL9UrFGKNUqxRinWKPED/5EkdCr/i2KNUqxRijVKsUa5+EQSOpUuCSeVLgmdyikJncqdJLyVhJPKG0noVO4koVO5U6xRijVKsUaJH3gpCXdU/loSOpVTEjqVLgknlTeS8ITKqVijFGuUYo1SrFEuPpGEJ1S+QxI6lS4JJ5UuCd8lCW8k4Y5Kl4Q7xRqlWKMUa5RijRI/0CThCZVTEjqVLgknlTeS8JNUuiS8ofIdijVKsUYp1ijFGiV+oElCp9Il4aTSJeENlS4JJ5UnktCpnJLwhkqXhDdU7hRrlGKNUqxR4geGSMIbKm8k4Y5Kl4Q7Km8Ua5RijVKsUYo1ysUnkvDXVDqVUxLeSsJJpVO5k4QnVO4koVM5FWuUYo1SrFGKNcrFQyo/JQlvqHRJeELlThLuqLyRhE7lTrFGKdYoxRrl4guS8IbKG0k4qXQqTyThpPKEyikJnUqXhDtJ6FROxRqlWKMUa5RijXIxiMopCZ1Kl4RO5ZSETuWOyhMqpyR0KneKNUqxRinWKMUa5WKQJJxUflISOpVTEp5QOal0SehUTsUapVijFGuUiy9Q+U0qpyR0Kk8k4Y5Kl4STyhtJeKNYoxRrlGKNUqxRLh5Kwl9LwndROSWhS0KnckpCp9Il4aTSJeFOsUYp1ijFGqVYo8QPrDGKNUqxRinWKP8AIFwq4iXMWtcAAAAASUVORK5CYII=" },
      inputSchema: {
        properties: {
          image: { type: "string", description: `base64-encoded ${B64_FORMATS}, optionally a data: URL. ${inlineImageSchemaText({ ...BARCODE_INLINE, restBodyBytes: 100 * 1024 })}${HEIC_ON ? " A HEIC photo is decoded on a paid call only." : ""}` },
        },
        required: ["image"],
      },
      output: { example: { found: true, format: "QR_CODE", text: "AGENT402", decoder: "zxing" } },
    },
    handler: async (i) => {
      const buf = await toImageBuffer(i.image);
      return runImageOffThread({ op: "barcode", buffer: buf, maxPixels: MAX_PIXELS });
    },
  },
];

// What others wrote (the text a code holds) is marked as data (provenance.js).
relaysStrangersText(BARCODE_TOOLS, { only: ["barcode-decode"] });
