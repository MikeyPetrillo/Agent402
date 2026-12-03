// Runs one PDF text extraction (pdf.js through pdf-parse) per thread, for
// pdf-offthread.js runPdfText. pdf.js parses and lays out text synchronously,
// so a crafted document can hold its thread for many seconds; here that holds
// only this worker, which the caller's deadline terminates, never the server's
// event loop. The extracted text is capped before it is posted back.
import { parentPort, workerData } from "node:worker_threads";
import { loadPdfParse } from "./lazy-deps.js";

// Cap on extracted text bytes: a small (within fetch budget) PDF can still
// expand into hundreds of MB of text via heavy compression. Truncate so we
// neither OOM nor return an unsendable response.
const MAX_EXTRACTED_TEXT_BYTES = 8 * 1024 * 1024;

const { buffer } = workerData;
let parser = null;
try {
  const PDFParse = await loadPdfParse();
  parser = new PDFParse({ data: buffer });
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
  parentPort.postMessage({
    result: {
      pages: textResult.total ?? textResult.pages?.length ?? null,
      info: {
        title: info.Title || null,
        author: info.Author || null,
        creationDate: info.CreationDate || null,
      },
      wordCount: text.split(/\s+/).filter(Boolean).length,
      text,
      truncated,
    },
  });
} catch (e) {
  parentPort.postMessage({ error: `Could not parse PDF: ${e?.message}`, statusCode: 422 });
} finally {
  await parser?.destroy().catch(() => {});
}
