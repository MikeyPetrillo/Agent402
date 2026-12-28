// A tool page as markdown (/tools/<slug>.md, or /tools/<slug> with an Accept
// that prefers text/markdown; src/markdown-negotiation.js): what the tool
// does, its price, how it is paid, its input fields, the published example
// request and a sample answer, and the JSON forms. Every value is read from
// the catalog entry the HTML page reads (the price the 402 quotes, the
// description with its credits and markings, the published example), never
// typed here, and the copy is bounded (TOOL_MD_BUDGET_BYTES).
import { maxOf } from "./spread-safe.js";
import { CATEGORIES, curlExample, displayPrice, exampleQueryString, priceWords, toolLine, toolList, toolMarkdownPath } from "./pages.js";
import { binaryTypesOf } from "./tool-media-type.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { paysThirdParty } from "./third-party-routes.js";
import { railsOrFor, x402EvmOnly } from "./rails.js";
import { trimToBudget } from "./tool-output-examples.js";
import { fromPriceLabel } from "./quoted-from.js";
import { retiredEntryForSlug } from "./retired-tools.js";
import { mppOffered } from "./site-org.js";
import { markdownEtag, sendMarkdown } from "./markdown-negotiation.js";

/** Bytes one tool's markdown may take (scripts/test-tool-markdown.js reads every live tool against it). */
export const TOOL_MD_BUDGET_BYTES = 16 * 1024;
/** Bytes of the sample answer, before the copy's other parts. */
export const TOOL_MD_SAMPLE_BYTES = 3000;
/** Input fields listed by name; the rest are counted and left to the OpenAPI operation. */
export const TOOL_MD_MAX_FIELDS = 30;
const FIELD_DESC_MAX = 200;

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cut = (s, max) => {
  const t = oneLine(s);
  if (t.length <= max) return t;
  const head = t.slice(0, max + 1);
  const ws = head.lastIndexOf(" ");
  return `${trimEndOf(ws > max * 0.5 ? head.slice(0, ws) : head.slice(0, max), /[\s,;:-]/)}...`;
};
// `s` less its trailing characters of one class, in one pass from the end
// (a `[...]+$` pattern retries from every start inside a long inner run).
function trimEndOf(s, oneChar) {
  let end = s.length;
  while (end > 0 && oneChar.test(s[end - 1])) end--;
  return s.slice(0, end);
}
// Inline text in a list item: a backtick or a bracket would end the span early.
const inline = (s) => oneLine(s).replace(/([\\`*_[\]<>|])/g, "\\$1");
// A fence longer than any run of backticks in the code it holds.
const fence = (code, lang = "") => {
  const runs = String(code).match(/`+/g) || [];
  const n = Math.max(3, maxOf(runs.map((r) => r.length + 1)));
  return `${"`".repeat(n)}${lang}\n${code}\n${"`".repeat(n)}`;
};

function typeOf(p) {
  if (!p || typeof p !== "object") return "any";
  if (Array.isArray(p.type)) return p.type.join(" or ");
  if (p.type === "array") return `array of ${typeOf(p.items)}`;
  if (p.type) return String(p.type);
  if (Array.isArray(p.enum)) return "enum";
  if (Array.isArray(p.oneOf) || Array.isArray(p.anyOf)) return "one of several shapes";
  return "any";
}

function fieldLines(tool) {
  const schema = tool.discovery?.inputSchema || {};
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  // Required fields first, then the rest, each group in schema order.
  const names = Object.keys(props).sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
  if (!names.length) return [`${tool.name} takes no input: any request to \`${tool.path}\` runs it.`];
  const shown = names.slice(0, TOOL_MD_MAX_FIELDS).map((n) => {
    const p = props[n] || {};
    const bits = [typeOf(p), required.has(n) ? "required" : "optional"];
    if (Array.isArray(p.enum) && p.enum.length && p.enum.length <= 12) bits.push(`one of ${p.enum.map((v) => `\`${inline(typeof v === "string" ? v : JSON.stringify(v))}\``).join(", ")}`);
    if (p.default !== undefined && typeof p.default !== "object") bits.push(`default \`${inline(String(p.default))}\``);
    const desc = p.description ? `: ${inline(cut(p.description, FIELD_DESC_MAX))}` : "";
    return `- \`${inline(n)}\` (${bits.join(", ")})${desc}`;
  });
  const more = names.length - shown.length;
  return [...shown, ...(more > 0 ? [`- and ${more} more fields, each in the OpenAPI operation below`] : [])];
}

function payLines(tool, { computePayable, mpp, baseUrl }) {
  const orMpp = mpp ? " or MPP" : "";
  const pw = priceWords(tool);
  // A quoted route says its range once, as the HTML page does.
  const payWhat = tool.quoteRange && Number.isFinite(tool.quoteRange.maxUsd) && tool.quoteRange.maxUsd > tool.quoteRange.minUsd
    ? `per request (${displayPrice(fromPriceLabel(tool))} to ${displayPrice(`$${tool.quoteRange.maxUsd}`)}, quoted from the request body)`
    : pw.long;
  const hasOnly = Array.isArray(tool.onlyNetworks) && tool.onlyNetworks.length > 0;
  const how = x402EvmOnly(tool)
    ? `Pay ${payWhat} over x402 with ${hasOnly ? railsOrFor(tool) : "USDC on an EVM chain"}${tool.longRunning ? orMpp : ""}.`
    : `Pay ${payWhat} over x402${orMpp}.`;
  if (tool.creditsOnly === true) return [`Pay ${payWhat} from a prepaid credits key only; it takes no wallet payment. ${creditsSalesEnabled() ? `Buy prepaid credits by card at ${baseUrl}/credits and send` : "Send"} the key as \`Authorization: Bearer a402_<key>\`. The price comes off the balance only when the call succeeds.`];
  // The card way first, while credits are on sale and pay this route.
  const byCard = creditsSalesEnabled() && !(tool.identityBound || paysThirdParty(tool));
  const lines = [
    ...(byCard ? [`Pay ${payWhat} by card, with no wallet: buy prepaid credits at ${baseUrl}/credits and send the key as \`Authorization: Bearer a402_<key>\`. The price comes off the balance only when the call succeeds.`] : []),
    byCard ? how.replace(/^Pay .*? over x402/, "Or pay from a wallet over x402") : how,
    "Send the request with no payment: the 402 answer names the price and every accepted way to pay. Sign one and send the same request again with the payment header.",
  ];
  if (computePayable) lines.push(`Or call it free with proof-of-work, no wallet: fetch a challenge from \`${baseUrl}/api/pow/challenge?slug=${tool.slug}\`, find a nonce whose sha256 meets its difficulty, and resend with \`X-Pow-Solution: <token>:<nonce>\`.`);
  return lines;
}

function sampleBlock(tool) {
  const types = binaryTypesOf(tool);
  if (types) return `A 200 carries raw bytes, not JSON, with \`Content-Type\` ${types.map((t) => `\`${inline(t)}\``).join(" or ")}.`;
  const example = tool.discovery?.output?.example;
  if (example === undefined || example === null) return "The answer's fields and a sample are in the OpenAPI operation below.";
  const { example: trimmed, fits } = trimToBudget(example, TOOL_MD_SAMPLE_BYTES);
  if (!fits) return "The sample answer is larger than this page holds: it is in the OpenAPI operation below.";
  const shortened = JSON.stringify(trimmed) !== JSON.stringify(example);
  return `${fence(JSON.stringify(trimmed, null, 2), "json")}${shortened ? "\n\nShortened here (long arrays and strings cut); the whole sample is in the OpenAPI operation below." : ""}`;
}

/**
 * The markdown copy of one tool's page. `tool` is a toolList() row (route,
 * method, path and the catalog entry). Options as the HTML page reads them.
 */
export function toolMarkdown(baseUrl, tool, { computePayable = false, mpp = true } = {}) {
  const page = `${baseUrl}/tools/${tool.slug}`;
  const cat = CATEGORIES[tool.category];
  const pw = priceWords(tool);
  const description = oneLine(tool.description);
  const line = toolLine(tool);
  // The rest of the description, after the line when it leads with it.
  const about = description.startsWith(line) ? description.slice(line.length).trim() : description;
  const url = `${baseUrl}${tool.path}${tool.method === "GET" ? exampleQueryString(tool) : ""}`;
  const parts = [
    `# ${oneLine(tool.name)}`,
    "",
    line,
    "",
    `- Route: \`${tool.method} ${tool.path}\``,
    `- Price: ${pw.long}${computePayable ? ", or free with proof-of-work" : ""}`,
    ...(cat ? [`- Category: [${inline(cat.label)}](${baseUrl}/tools/${tool.category}.md)`] : []),
    `- Page: ${page}`,
    "",
    // The whole description: it carries the tool's source credits and its
    // model-backed marking, which the one line may leave out.
    ...(about ? ["## About", "", about, ""] : []),
    "## How to pay",
    "",
    ...payLines(tool, { computePayable, mpp, baseUrl }),
    "",
    "## Input",
    "",
    ...fieldLines(tool),
    "",
    "## Example request",
    "",
    fence(curlExample(baseUrl, tool), "bash"),
    "",
    `Unpaid, it answers 402${tool.creditsOnly === true ? "" : " with the quote"}. Request URL: ${url}`,
    "",
    "## Example answer",
    "",
    sampleBlock(tool),
    "",
    "## Machine forms",
    "",
    `- OpenAPI operation (input and output schemas, the whole sample): ${baseUrl}/openapi.json?tool=${tool.slug}`,
    `- Every route and price as JSON: ${baseUrl}/api/pricing`,
    `- Find a tool for a task: ${baseUrl}/api/find?q=<task>`,
    `- The catalog in markdown: ${baseUrl}/tools.md`,
    "",
  ];
  return parts.join("\n");
}

// The markdown copy of a tool page, served (src/markdown-negotiation.js) and built once per
// tool and kept while the entry's price and the page's switches are the
// same: a crawler reading every tool daily costs one build per tool. Returns
// a function that answers /tools/<slug>.md and a page request that prefers
// markdown; it answers false when the slug is neither live nor retired.
const TOOL_MD_MEMO_MAX = 4000;
export function toolMarkdownServer({ BASE_URL, CATALOG, POW_SLUGS, retiredPage }) {
  const memo = new Map();
  return function serveToolMarkdown(req, res, slug, { negotiated = false } = {}) {
    let row = null;
    for (const [route, def] of Object.entries(CATALOG)) if (def && def.slug === slug) { row = toolList({ [route]: def })[0]; break; }
    if (!row) {
      const gone = retiredEntryForSlug(slug);
      if (gone) { retiredPage(res, gone, { markdown: true, negotiated }); return true; }
      return false;
    }
    const computePayable = POW_SLUGS.has(slug);
    const mpp = mppOffered();
    const key = `${row.route}|${row.price}|${JSON.stringify(row.quoteRange || null)}|${computePayable}|${mpp}`;
    let hit = memo.get(slug);
    if (!hit || hit.key !== key) {
      const md = toolMarkdown(BASE_URL, row, { computePayable, mpp });
      hit = { key, md, etag: markdownEtag(md) };
      if (!memo.has(slug) && memo.size >= TOOL_MD_MEMO_MAX) memo.delete(memo.keys().next().value);
      memo.set(slug, hit);
    }
    sendMarkdown(req, res, hit.md, { negotiated, mdPath: toolMarkdownPath(slug), canonical: `${BASE_URL}/tools/${slug}`, etag: hit.etag });
    return true;
  };
}
