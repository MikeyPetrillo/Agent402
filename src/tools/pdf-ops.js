// Pure PDF transforms over Buffers (pdf-lib), split out of pdf-kit.js so they
// run inside src/tools/pdf-worker.js. Nothing here touches the network or the
// filesystem: the handlers fetch through safeFetch on the main thread and hand
// the bytes to the worker, which runs one of these per job.
import { loadPdfLib } from "./lazy-deps.js";
import { PDF_ANSWER_MAX_BYTES, assertAnswerBytes } from "./answer-cap.js";
import { assertDeclaredWithinPixelCap, declaredDimensions, MAX_SRC_PIXELS } from "./image-ops.js";
import { pngPicture } from "./image-headers.js";

export function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
/** The saved PDF as base64, refused (413) past the answer cap before the
 *  base64 copy is made. */
export function pdfBase64(bytes, cap = PDF_ANSWER_MAX_BYTES) {
  assertAnswerBytes(bytes.length, cap, "The PDF", { hint: "send fewer or smaller files, or fewer pages" });
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString("base64");
}
const b64 = pdfBase64;

// pdf-lib stamps itself as Creator and Producer and sets both dates to now on
// load unless told not to. Harmless for a PDF we produce, wrong for a read:
// pdf-info reported every document as made by pdf-lib a moment ago.
async function load(buffer, label = "url", { readOnly = false } = {}) {
  const { PDFDocument } = await loadPdfLib();
  try {
    return await PDFDocument.load(buffer, { ignoreEncryption: true, ...(readOnly ? { updateMetadata: false } : {}) });
  } catch {
    throw bad(`"${label}" is not a readable PDF`);
  }
}
// Parse a 1-based page selector like "1-3,5,8-10" into 0-based indices.
export function parsePages(spec, pageCount) {
  if (spec === undefined || spec === null || spec === "") return [...Array(pageCount).keys()];
  const out = [];
  for (const part of String(spec).split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw bad(`Invalid page range "${part}" (use e.g. "1-3,5")`);
    const a = parseInt(m[1], 10);
    const b = m[2] ? parseInt(m[2], 10) : a;
    if (a < 1 || b < 1 || a > pageCount || b > pageCount) throw bad(`Page out of range in "${part}" (document has ${pageCount} pages)`);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i - 1);
  }
  return out;
}

async function pdfInfo(buffer) {
  const doc = await load(buffer, "url", { readOnly: true });
  const d = (fn) => { try { const v = fn(); return v instanceof Date ? v.toISOString() : v || null; } catch { return null; } };
  return {
    pages: doc.getPageCount(),
    title: d(() => doc.getTitle()),
    author: d(() => doc.getAuthor()),
    subject: d(() => doc.getSubject()),
    keywords: d(() => doc.getKeywords()),
    creator: d(() => doc.getCreator()),
    producer: d(() => doc.getProducer()),
    created: d(() => doc.getCreationDate()),
    modified: d(() => doc.getModificationDate()),
    encrypted: doc.isEncrypted,
    bytes: buffer.length,
  };
}
async function mergePdfs(buffers) {
  const { PDFDocument } = await loadPdfLib();
  const out = await PDFDocument.create();
  for (const [idx, buf] of buffers.entries()) {
    const doc = await load(buf, `urls[${idx}]`);
    const pages = await out.copyPages(doc, doc.getPageIndices());
    for (const p of pages) out.addPage(p);
  }
  const bytes = await out.save();
  return { pages: out.getPageCount(), bytes: bytes.length, pdfBase64: b64(bytes) };
}
async function extractPages(buffer, spec) {
  const { PDFDocument } = await loadPdfLib();
  const doc = await load(buffer);
  const indices = parsePages(spec, doc.getPageCount());
  if (!indices.length) throw bad("No pages selected");
  const out = await PDFDocument.create();
  const pages = await out.copyPages(doc, indices);
  for (const p of pages) out.addPage(p);
  const bytes = await out.save();
  return { pages: out.getPageCount(), bytes: bytes.length, pdfBase64: b64(bytes) };
}
async function rotatePdf(buffer, deg, spec) {
  if (![90, 180, 270].includes(deg)) throw bad('"degrees" must be 90, 180, or 270');
  const { degrees } = await loadPdfLib();
  const doc = await load(buffer);
  const indices = new Set(parsePages(spec, doc.getPageCount()));
  doc.getPages().forEach((page, idx) => {
    if (indices.has(idx)) page.setRotation(degrees((page.getRotation().angle + deg) % 360));
  });
  const bytes = await doc.save();
  return { pages: doc.getPageCount(), bytes: bytes.length, pdfBase64: b64(bytes) };
}
// The PNG pixels one images-to-pdf call may convert. pdf-lib decodes every PNG
// page to RGBA, outside the worker's heap limit, and keeps it until it is
// embedded; each page is embedded (compressed) before the next is decoded, so
// a call holds one image's pixels at a time (MAX_SRC_PIXELS at most), while
// its time still grows with its PNG pixels together (a JPEG page is embedded
// as it is and costs neither). The bound is set where
// every call past it misses the 20 s deadline anyway: the fastest content
// (grayscale PNGs of zeros, 1 or 8 bits) runs about 30 ms per million pixels
// on a laptop core, linear from 40 to 476 million; on a CI-sized runner core,
// taken as half as fast, 300 million is about 18 s, and every call past about
// 330 million times out whatever its content. RGB and RGBA pages run slower,
// so no call under the bound is one that would have finished and is refused.
export const IMAGES_TO_PDF_MAX_PNG_PIXELS = 300_000_000;
const isPng = (buf) => buf.length >= 4 && buf.readUInt32BE(0) === 0x89504e47;
/** The declared pixels of the PNGs among `buffers`, refused (413) past
 *  IMAGES_TO_PDF_MAX_PNG_PIXELS: checked from the headers, before any decode.
 *  The handler runs it as each image is read and the transform runs it first. */
export function assertImagesToPdfPixels(buffers) {
  let total = 0;
  for (const buf of buffers) {
    if (!isPng(buf)) continue;
    const d = declaredDimensions(buf);
    if (d && d.width > 0 && d.height > 0) total += d.width * d.height;
  }
  if (total > IMAGES_TO_PDF_MAX_PNG_PIXELS) {
    throw bad(`The PNG images hold ${(total / 1e6).toFixed(1)} million pixels together, over the ${IMAGES_TO_PDF_MAX_PNG_PIXELS / 1e6} million one call can turn into a PDF inside its time limit; send fewer or smaller PNG images, or JPEG photos, which are not counted`, 413);
  }
  return total;
}
async function imagesToPdf(buffers) {
  assertImagesToPdfPixels(buffers);
  const { PDFDocument } = await loadPdfLib();
  const out = await PDFDocument.create();
  for (const [idx, buf] of buffers.entries()) {
    const head = buf.subarray(0, 4).toString("hex");
    const png = head.startsWith("89504e47"); // PNG magic
    // pdf-lib decodes a PNG's pixels (a JPEG is embedded as it is), so its
    // declared size is held to the image tools' cap whichever way it arrived.
    // Its image data is proven to be that picture before pdf-lib inflates it.
    let picture = buf;
    if (png) {
      try { assertDeclaredWithinPixelCap(buf, MAX_SRC_PIXELS); picture = pngPicture(buf); }
      catch (e) { throw bad(`image ${idx + 1} (urls, then images): ${e.message}`); }
    }
    let img;
    try {
      if (png) img = await out.embedPng(picture);
      else if (head.startsWith("ffd8")) img = await out.embedJpg(buf); // JPEG magic
      else throw new Error("unsupported");
      // Written into the document now (compressed), which lets its decoded
      // pixels go: left to save(), every page's were held until then.
      await img.embed();
    } catch {
      throw bad(`image ${idx + 1} (urls, then images) is not a PNG or JPEG image`);
    }
    const page = out.addPage([img.width, img.height]);
    page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
  }
  const bytes = await out.save();
  return { pages: out.getPageCount(), bytes: bytes.length, pdfBase64: b64(bytes) };
}


/** The transforms by name; the worker runs exactly one per job. */
export const PDF_OPS = { info: pdfInfo, merge: mergePdfs, extract: extractPages, rotate: rotatePdf, imagesToPdf };
