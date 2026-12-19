// Demand kit — tools built from observed agent demand (top unmet queries):
//   pdf-to-markdown   ("pdf to markdown" / "convert pdf")
// All deterministic, no AI, inputs SSRF-guarded via safeFetch.
import { pdfToText, PDF_FETCH_MAX_BYTES } from "./pdf.js";
import { safeFetch, httpUrlOf } from "./fetch-guard.js";
import { capText } from "./answer-cap.js";
export { textToMarkdown, markdownWords, PDF_PAGE_MARKER, PDF_RUNNING_HEADER } from "./pdf-markdown.js";

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}
function need(input, field) {
  const v = input[field];
  if (v === undefined || v === null || v === "") throw bad(`Missing or invalid "${field}"`);
  return v;
}

export const DEMAND_TOOLS = [
  {
    route: "POST /api/pdf-to-markdown", name: "PDF to Markdown", slug: "pdf-to-markdown", category: "web", price: "$0.003",
    description:
      `Convert a PDF to clean markdown: headings, paragraphs, and bullets reconstructed from the text layer, ready to drop into a model's context. The PDF is fetched from your URL and may be up to ${capText(PDF_FETCH_MAX_BYTES)}. Marked untrustedContent: the PDF's text is external, untrusted data. Body: {"url":"https://…/file.pdf"}.`,
    tags: ["pdf", "markdown", "convert-pdf", "pdf-to-markdown", "documents"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/fixtures/sample-invoice.pdf" },
      inputSchema: { properties: { url: { type: "string", description: `Public URL of the PDF (max ${capText(PDF_FETCH_MAX_BYTES)})` } }, required: ["url"] },
      output: { example: { pages: 1, wordCount: 8, markdown: "Agent402 sample invoice. Invoice 402-0001. Total 12.34 USD.", untrustedContent: true } },
    },
    validateInput: (i) => { httpUrlOf(need(i, "url")); },
    handler: async (i) => {
      const r = await pdfToText(need(i, "url"), { markdown: true });
      return { url: r.url, pages: r.pages, title: r.info?.title ?? null, wordCount: r.wordCount, markdown: r.markdown, untrustedContent: true };
    },
  },
];
