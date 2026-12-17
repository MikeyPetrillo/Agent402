// PDF toolkit — deterministic, pure-JS (pdf-lib) PDF manipulation, no AI and no
// native binaries. Directly serves the marketplace's top unmet demand
// ("convert pdf", 0% supply). Inputs are public URLs (SSRF-guarded via
// safeFetch); manipulation tools return the new PDF as base64 so agents can
// chain them. The transforms are pure functions over Buffers (testable in
// isolation); the handlers just fetch then delegate.
import { safeFetch, httpUrlOf } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { bad, parsePages, assertImagesToPdfPixels } from "./pdf-ops.js";
import { runPdfOp, withPdfInputs, withPdfPixels } from "./pdf-offthread.js";
import { readInlineImage, isDataUrl, inlineImageSchemaText, decodableImage } from "../inline-image.js";
import { heicDecodeEnabled, withHeic } from "../heic-switch.js";
import { heicCallBudget } from "./image-heif.js";
import { MAX_SRC_PIXELS } from "./image-ops.js";
import { relaysStrangersText } from "./provenance.js";

export { parsePages };

const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_INPUTS = 20;
// An inline page image: the shared reader (src/inline-image.js), at the caps
// the image tools use; the body limit (13 MB) bounds all of them together.
// A HEIC photo is decoded to JPEG for the page (src/tools/image-heif.js), its
// declared size held to the same pixel cap first, on a server that sets
// HEIC_DECODE=on (src/heic-switch.js); with it off a HEIC photo answers 415.
const PDF_INLINE = { formats: withHeic(["png", "jpeg"]), maxBytes: 9_000_000, maxPixels: MAX_SRC_PIXELS };
const HEIC_ON = heicDecodeEnabled();
const pageImage = (buf, field, callBudget) => decodableImage(buf, { formats: PDF_INLINE.formats, field, tool: "images-to-pdf", maxPixels: MAX_SRC_PIXELS, output: "jpeg", callBudget });

function need(input, field) {
  const v = input[field];
  if (v === undefined || v === null || v === "") throw bad(`Missing or invalid "${field}"`);
  return v;
}
async function fetchBuf(url, label = "url") {
  if (typeof url !== "string" || !url) throw bad(`Missing or invalid "${label}"`);
  await assertRobotsAllow(url);
  const { buffer } = await safeFetch(url, { binary: true, maxBytes: MAX_PDF_BYTES });
  return buffer;
}

// ---- transforms, each run in a worker thread (src/tools/pdf-worker.js) -----
// pdf-lib parses and decodes synchronously, so a hostile document would hold
// the event loop and grow without bound. The worker caps decoded stream bytes,
// carries a heap limit and is terminated at a deadline.
export const pdfInfo = (buffer) => runPdfOp("info", [buffer]);
export const mergePdfs = (buffers) => runPdfOp("merge", buffers);
export const extractPages = (buffer, spec) => runPdfOp("extract", [buffer], [spec]);
export const rotatePdf = (buffer, deg, spec) => runPdfOp("rotate", [buffer], [deg, spec]);
export const imagesToPdf = async (buffers) => withPdfPixels(assertImagesToPdfPixels(buffers), () => runPdfOp("imagesToPdf", buffers));
/** The input checks of pdf-merge, run before payment and before any source is read. */
function readPdfMergeInput(i) {
  const urls = i.urls;
  if (!Array.isArray(urls) || urls.length < 2) throw bad('"urls" must be an array of at least 2 PDF URLs');
  if (urls.length > MAX_INPUTS) throw bad(`At most ${MAX_INPUTS} PDFs per merge`);
  return { urls };
}

/** The input checks of pdf-rotate. */
function readRotateInput(i) {
  const url = need(i, "url"), degrees = parseInt(i.degrees, 10);
  httpUrlOf(url);
  if (![90, 180, 270].includes(degrees)) throw bad('"degrees" must be 90, 180, or 270');
  return { url, degrees };
}
/** The input checks of images-to-pdf that decode nothing. */
function readImageList(i) {
  const urls = i.urls === undefined ? [] : i.urls;
  const images = i.images === undefined ? [] : i.images;
  if (!Array.isArray(urls) || !Array.isArray(images)) throw bad('"urls" and "images" are arrays');
  if (urls.length + images.length < 1) throw bad('"urls" must be a non-empty array of image URLs (or send "images", inline images)');
  if (urls.length + images.length > MAX_INPUTS) throw bad(`At most ${MAX_INPUTS} images`);
  return { urls, images };
}

// ---- catalog tools (fetch + delegate) -------------------------------------
export const PDF_TOOLS = [
  {
    route: "POST /api/pdf-info", name: "PDF info", slug: "pdf-info", category: "web", price: "$0.001",
    description:
      "Inspect a PDF without downloading the whole thing into your model: page count, title, author, subject, creator, producer, creation/modification dates, encryption flag, and byte size. Body: {\"url\":\"https://…/file.pdf\"}.",
    tags: ["pdf", "documents", "metadata", "convert-pdf"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/fixtures/sample-invoice.pdf" },
      inputSchema: { properties: { url: { type: "string", description: "Public URL of the PDF" } }, required: ["url"] },
      output: { example: { pages: 1, title: null, encrypted: false, bytes: 634 } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); },
    handler: async (i) => pdfInfo(await fetchBuf(need(i, "url"))),
  },
  {
    route: "POST /api/pdf-merge", name: "Merge PDFs", slug: "pdf-merge", category: "web", price: "$0.003",
    description:
      "Combine several PDFs into one, in order. Body: {\"urls\":[\"https://…/a.pdf\",\"https://…/b.pdf\"]}. Returns the merged PDF as base64 plus page count and size.",
    tags: ["pdf", "merge", "combine", "convert-pdf", "documents"],
    discovery: {
      bodyType: "json",
      input: { urls: ["https://agent402.tools/fixtures/sample-invoice.pdf", "https://agent402.tools/fixtures/sample-invoice.pdf"] },
      inputSchema: { properties: { urls: { type: "array", description: "2–20 public PDF URLs, merged in order, up to 100 MB together" } }, required: ["urls"] },
      output: { example: { pages: 2, bytes: 944, pdfBase64: "JVBERi0xLjcK…" } },
    },
    validateInput: readPdfMergeInput,
    handler: async (i) => {
      const { urls } = readPdfMergeInput(i);
      return withPdfInputs(async (read) => {
        const buffers = [];
        for (const [idx, u] of urls.entries()) buffers.push(await read(() => fetchBuf(u, `urls[${idx}]`), MAX_PDF_BYTES));
        read.done();
        return mergePdfs(buffers);
      });
    },
  },
  {
    route: "POST /api/pdf-extract-pages", name: "Extract / split PDF pages", slug: "pdf-extract-pages", category: "web", price: "$0.003",
    description:
      "Pull a subset of pages into a new PDF (split). Body: {\"url\":\"https://…/file.pdf\",\"pages\":\"1-3,5\"}. Returns the new PDF as base64.",
    tags: ["pdf", "split", "extract", "pages", "convert-pdf", "documents"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/fixtures/sample-invoice.pdf", pages: "1" },
      inputSchema: {
        properties: {
          url: { type: "string", description: "Public URL of the PDF" },
          pages: { type: "string", description: 'Page selector, 1-based, e.g. "1-3,5,8-10"' },
        },
        required: ["url", "pages"],
      },
      output: { example: { pages: 1, bytes: 772, pdfBase64: "JVBERi0xLjcK…" } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); need(i, "pages"); },
    handler: async (i) => extractPages(await fetchBuf(need(i, "url")), need(i, "pages")),
  },
  {
    route: "POST /api/pdf-rotate", name: "Rotate PDF", slug: "pdf-rotate", category: "web", price: "$0.003",
    description:
      "Rotate pages by 90/180/270°. Body: {\"url\":\"https://…/file.pdf\",\"degrees\":90,\"pages\":\"1-3\"?}. Omit \"pages\" to rotate all. Returns the new PDF as base64.",
    tags: ["pdf", "rotate", "convert-pdf", "documents"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/fixtures/sample-invoice.pdf", degrees: 90 },
      inputSchema: {
        properties: {
          url: { type: "string", description: "Public URL of the PDF" },
          degrees: { type: "number", description: "90, 180, or 270 (clockwise)" },
          pages: { type: "string", description: "Optional page selector; default all" },
        },
        required: ["url", "degrees"],
      },
      output: { example: { pages: 1, bytes: 774, pdfBase64: "JVBERi0xLjcK…" } },
    },
    validateInput: readRotateInput,
    handler: async (i) => { const { url, degrees } = readRotateInput(i); return rotatePdf(await fetchBuf(url), degrees, i.pages); },
  },
  {
    route: "POST /api/images-to-pdf", name: "Images to PDF", slug: "images-to-pdf", category: "web", price: "$0.004",
    description:
      `Combine PNG/JPEG images${HEIC_ON ? " (a HEIC photo is read too)" : ""} into a single PDF, one image per page. Body: {"urls":["https://…/1.png","https://…/2.jpg"]}, or {"images":[...]} with inline images (data: URLs or base64), read as sent and never fetched. Returns the PDF as base64.`,
    tags: ["pdf", "images", "convert", "convert-pdf", "documents"],
    discovery: {
      bodyType: "json",
      input: { urls: ["https://agent402.tools/fixtures/sample-image.png", "https://agent402.tools/fixtures/sample-image.png"] },
      inputSchema: {
        properties: {
          urls: { type: "array", description: `1–20 public ${HEIC_ON ? "PNG/JPEG/HEIC" : "PNG/JPEG"} image URLs, up to 100 MB together (a data: URL in the list is read inline and never fetched)` },
          images: { type: "array", items: { type: "string" }, description: `Instead of (or after) urls: inline images, one per page. ${inlineImageSchemaText(PDF_INLINE)} Up to 20 images in all, 100 MB together; a direct HTTP call takes a 13 MB body.` },
        },
      },
      output: { example: { pages: 2, bytes: 16753, pdfBase64: "JVBERi0xLjcK…" } },
    },
    validateInput: (i) => { readImageList(i); },
    handler: async (i) => {
      const { urls, images } = readImageList(i);
      // Inline images (and data: URLs in "urls") are checked whole before any
      // fetch starts, so a refused one costs no outbound read.
      const inline = (v, label) => readInlineImage(v, { field: label, tool: "images-to-pdf", ...PDF_INLINE }).buffer;
      const plan = [
        ...urls.map((u, idx) => (isDataUrl(u) ? { buf: inline(u, `urls[${idx}]`), label: `urls[${idx}]` } : { url: u, label: `urls[${idx}]` })),
        ...images.map((v, idx) => ({ buf: inline(v, `images[${idx}]`), label: `images[${idx}]` })),
      ];
      // The call's HEIC photos share one bound on decode slot time
      // (heicCallBudget), each decoded in turn behind other callers' jobs.
      const callBudget = heicCallBudget();
      // The PNG pixels the call holds together are counted as each image is
      // read, so a call past the bound is refused before the next fetch and
      // before any decode (pdf-ops.js, which counts them again first).
      assertImagesToPdfPixels(plan.filter((p) => p.buf).map((p) => p.buf));
      return withPdfInputs(async (read) => {
        await read.hold(plan.reduce((n, p) => n + (p.buf?.length || 0), 0));
        const buffers = [];
        for (const p of plan) {
          const raw = p.buf || await read(() => fetchBuf(p.url, p.label), MAX_PDF_BYTES);
          const page = await pageImage(raw, p.label, callBudget);
          if (page !== raw) await read.hold(page.length - raw.length);
          buffers.push(page);
          assertImagesToPdfPixels(buffers);
        }
        read.done();
        return imagesToPdf(buffers);
      });
    },
  },
];

// What others wrote (a document's own title and author) is marked as data (provenance.js).
relaysStrangersText(PDF_TOOLS, { only: ["pdf-info"] });
