// A long-lived PDF text extraction worker (pdf.js through pdf-parse) for
// pdf-offthread.js runPdfText: pdf-parse is loaded once, then each message
// { id, ab } is one document, answered { id, result } or { id, error,
// statusCode }, one at a time. pdf.js parses and lays out text
// synchronously, so a crafted document can hold this thread for many seconds;
// it holds only this worker, which the job's deadline terminates (the pool
// starts a fresh one), never the server's event loop. The extracted text is
// capped before it is posted back.
import { parentPort } from "node:worker_threads";
import { loadPdfParse } from "./lazy-deps.js";

// Cap on extracted text bytes: a small (within fetch budget) PDF can still
// expand into hundreds of MB of text via heavy compression. Truncate so we
// neither OOM nor return an unsendable response.
const MAX_EXTRACTED_TEXT_BYTES = 8 * 1024 * 1024;

// Loaded while the first document is on its way.
const loading = loadPdfParse();
loading.catch(() => {});

async function extract(data) {
  const PDFParse = await loading;
  const parser = new PDFParse({ data });
  try {
    const textResult = await parser.getText();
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
    return {
      pages: textResult.total ?? textResult.pages?.length ?? null,
      info: {
        title: info.Title || null,
        author: info.Author || null,
        creationDate: info.CreationDate || null,
      },
      wordCount: text.split(/\s+/).filter(Boolean).length,
      text,
      truncated,
      // Read by policy-finder (its PDF dating); pdfToText (src/tools/pdf.js) names
      // its own fields, so pdf-to-markdown's answer does not carry it.
      modDate: info.ModDate || null,
    };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

parentPort.on("message", async ({ id, ab }) => {
  try {
    parentPort.postMessage({ id, result: await extract(new Uint8Array(ab)) });
  } catch (e) {
    parentPort.postMessage({ id, error: `Could not parse PDF: ${e?.message}`, statusCode: 422 });
  }
});
