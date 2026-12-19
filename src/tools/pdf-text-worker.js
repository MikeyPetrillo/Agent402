// A long-lived PDF text extraction worker (pdf.js through pdf-parse) for
// pdf-offthread.js runPdfText: pdf-parse is loaded once, then each message
// { id, ab } is one document, answered { id, result } or { id, error,
// statusCode }, one at a time. pdf.js parses and lays out text
// synchronously, so a crafted document can hold this thread for many seconds;
// it holds only this worker, which the job's deadline terminates (the pool
// starts a fresh one), never the server's event loop. The extracted text is
// capped before it is posted back.
//
// Decoded streams are held to the cap the transform pool holds them to
// (pdf-decode-cap.js): pdf.js grows every decoded stream through its own
// DecodeStream.prototype.ensureBuffer, a class its worker module does not
// export. A load hook, in this thread only, adds that export, and the image
// decoder streams' (turned off here: skipImageDecoders), to the module's source; the module is imported here, its method wrapped, and set
// as globalThis.pdfjsWorker, the handler pdf.js runs in-thread, so every
// stream of every document read here is counted. A pdf.js build without the
// class fails the import, and every job then answers 500: the cap is never
// silently missing.
import { parentPort } from "node:worker_threads";
import { registerHooks } from "node:module";
import { loadPdfParse } from "./lazy-deps.js";
import { textToMarkdown, markdownWords } from "./pdf-markdown.js";
import { capDecodeStreams, decodeCapMessage, skipImageDecoders, PDF_TEXT_IMAGE_MAX_PIXELS } from "./pdf-decode-cap.js";

const PDFJS_WORKER_URL = new URL("./pdf.worker.mjs", import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href;
const DECODE_STREAM_EXPORT = "__agent402DecodeStream";
const IMAGE_DECODERS = ["JpegStream", "JpxStream", "Jbig2Stream"];
const exportOf = (name) => `__agent402${name}`;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== PDFJS_WORKER_URL) return loaded;
    const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
    return { ...loaded, source: `${source}\nexport { DecodeStream as ${DECODE_STREAM_EXPORT}, ${IMAGE_DECODERS.map((n) => `${n} as ${exportOf(n)}`).join(", ")} };\n` };
  },
});
const decodeCap = import(PDFJS_WORKER_URL).then((mod) => {
  const meter = capDecodeStreams(mod[DECODE_STREAM_EXPORT]?.prototype);
  skipImageDecoders(IMAGE_DECODERS.map((n) => mod[exportOf(n)]?.prototype));
  globalThis.pdfjsWorker = mod;
  return meter;
}, (e) => { throw new Error(`PDF decode cap: pdf.js's DecodeStream could not be read (${e?.message || e})`); });
decodeCap.catch(() => {});

// Cap on extracted text bytes: a small (within fetch budget) PDF can still
// expand into hundreds of MB of text via heavy compression. Truncate so we
// neither OOM nor return an unsendable response.
const MAX_EXTRACTED_TEXT_BYTES = 8 * 1024 * 1024;

// Loaded while the first document is on its way, after the cap is in place.
const loading = decodeCap.then(() => loadPdfParse());
loading.catch(() => {});

async function extract(data, decodeCapBytes, asMarkdown) {
  const decoded = await decodeCap;
  const PDFParse = await loading;
  decoded.reset(decodeCapBytes);
  const parser = new PDFParse({ data, maxImageSize: PDF_TEXT_IMAGE_MAX_PIXELS });
  try {
    // The cap's refusal is the answer whether pdf.js passed its error on,
    // wrapped it, or swallowed it and went on with the next stream.
    const capped = () => new Error(decodeCapMessage(decodeCapBytes));
    let textResult;
    try {
      textResult = await parser.getText();
    } catch (e) {
      throw decoded.hit ? capped() : e;
    }
    if (decoded.hit) throw capped();
    let info = {};
    try {
      info = (await parser.getInfo())?.info ?? {};
    } catch {
      // Document info is best-effort; some PDFs have metadata the worker can't clone.
    }
    let text = (textResult.text || "").trim();
    let truncated = false;
    if (Buffer.byteLength(text, "utf8") > MAX_EXTRACTED_TEXT_BYTES) {
      // Byte-truncate (don't slice by chars: multibyte). A last char cut
      // mid-codepoint is dropped by re-decoding.
      text = Buffer.from(text, "utf8").subarray(0, MAX_EXTRACTED_TEXT_BYTES).toString("utf8");
      truncated = true;
    }
    if (decoded.hit) throw capped();
    const md = asMarkdown ? textToMarkdown(text) : null;
    return {
      pages: textResult.total ?? textResult.pages?.length ?? null,
      info: {
        title: info.Title || null,
        author: info.Author || null,
        creationDate: info.CreationDate || null,
      },
      // A markdown answer carries the markdown and its own count, not the text too.
      ...(asMarkdown ? { wordCount: markdownWords(md), markdown: md } : { wordCount: text.split(/\s+/).filter(Boolean).length, text }),
      truncated,
      // Read by policy-finder (its PDF dating); pdfToText (src/tools/pdf.js) names
      // its own fields, so pdf-to-markdown's answer does not carry it.
      modDate: info.ModDate || null,
    };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

parentPort.on("message", async ({ id, ab, decodeCapBytes, markdown }) => {
  try {
    parentPort.postMessage({ id, result: await extract(new Uint8Array(ab), decodeCapBytes, markdown === true) });
  } catch (e) {
    const capMissing = /PDF decode cap/.test(e?.message || "");
    parentPort.postMessage({ id, error: capMissing ? `PDF text extraction is unavailable: ${e.message}` : `Could not parse PDF: ${e?.message}`, statusCode: capMissing ? 500 : 422 });
  }
});
