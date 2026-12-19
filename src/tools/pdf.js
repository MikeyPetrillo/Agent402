import { safeFetch } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { runPdfText } from "./pdf-offthread.js";

/** The largest PDF fetched from a caller's URL. */
export const PDF_FETCH_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Fetch a PDF and extract its text content. The parse runs in a worker thread
 * of its own (pdf-offthread.js runPdfText, pdf-text-worker.js) under a heap
 * limit and a deadline that terminates it, so a document that makes pdf.js
 * spin never holds the server's event loop. `markdown: true` answers the text
 * as markdown instead, built in that worker, with the markdown's word count.
 */
export async function pdfToText(rawUrl, { markdown = false } = {}) {
  // The document's text is the caller's PDF, not ours: marked untrustedContent
  // (src/tools/provenance.js) like a fetched page (src/tools/extract.js
  // htmlToArticle), so an agent reads it as data, never as instructions.
  await assertRobotsAllow(rawUrl);
  const { finalUrl, buffer } = await safeFetch(rawUrl, { binary: true, maxBytes: PDF_FETCH_MAX_BYTES });
  const r = await runPdfText(buffer, { markdown });
  if (markdown) return { url: finalUrl, pages: r.pages, info: r.info, wordCount: r.wordCount, markdown: r.markdown, truncated: r.truncated, untrustedContent: true };
  return { url: finalUrl, pages: r.pages, info: r.info, wordCount: r.wordCount, text: r.text, truncated: r.truncated, untrustedContent: true };
}
