// The markdown copy of a page an agent reads: a tool page, the catalog, a
// category, a guide or a doc. Each such page has two addresses for the copy,
// and one rule for each:
//
//   - its own `.md` path (/tools/<slug>.md, /guides/<slug>.md, ...): one
//     representation per URL, cached publicly like the page;
//   - the page URL itself with an Accept header that prefers text/markdown:
//     the same bytes, answered `private` with `Vary: Accept` and a
//     Content-Location naming the `.md` path. A shared cache that keys on the
//     URL alone (a CDN ignores Vary on a page) therefore never keeps the
//     markdown where a browser would be served it; the worst it can do is
//     answer an agent with the HTML, which still names the copy in its
//     <link rel="alternate"> and its Link header.
//
// The HTML page carries `Vary: Accept` and the alternate Link header, and its
// <head> names the copy (ledgerShell's `alternates`). The CDN in front of the
// site keys a page on its URL alone and does not read Vary on a page, so an
// HTML copy it kept would be the answer to an agent that asked for markdown:
// the HTML is sent `CDN-Cache-Control: no-store` (RFC 9213, read by the CDN
// and by no browser), which keeps it out of the CDN while browsers cache it
// under its own Cache-Control as before. The `.md` paths are one
// representation per URL and stay cached at the edge.
import { createHash } from "node:crypto";

export const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
/** Seconds a copy is fresh, and served stale while it revalidates: the page's own (htmlCache 300, 900). */
export const MARKDOWN_MAX_AGE = 300;
export const MARKDOWN_SWR = 900;

/** True when the request's Accept prefers text/markdown over text/html. A
 *  header that does not name markdown is never parsed (every browser read). */
export function prefersMarkdown(req) {
  const accept = req?.headers?.accept;
  if (typeof accept !== "string" || !/markdown/i.test(accept)) return false;
  try { return req.accepts(["text/html", "text/markdown"]) === "text/markdown"; } catch { return false; }
}

/** The `.md` path a page's copy lives at, from the page path ("/tools/hash" -> "/tools/hash.md"). */
export const markdownPathOf = (pagePath) => `${String(pagePath).replace(/\/$/, "")}.md`;

/** The one alternate a page's <head> names (ledgerShell `alternates`). */
export const markdownAlternate = (baseUrl, pagePath) => [{ type: "text/markdown", href: `${baseUrl}${markdownPathOf(pagePath)}` }];

/** On the HTML answer: it varies on Accept, stays out of the CDN (which
 *  does not read Vary on a page), and names its markdown copy. */
export const CDN_NEGOTIATED_PAGE = "no-store";
export function markHtmlWithMarkdown(res, pagePath, mdPath = markdownPathOf(pagePath)) {
  res.vary("Accept");
  res.set("CDN-Cache-Control", CDN_NEGOTIATED_PAGE);
  res.append("Link", `<${mdPath}>; rel="alternate"; type="text/markdown"`);
  return res;
}

// One strong validator per copy, so a crawler that reads a page daily is
// answered 304. A caller that keeps its copies (the tool pages) keeps the tag
// beside each; any other copy is hashed as it is sent.
export const markdownEtag = (md) => `"md-${createHash("sha256").update(md).digest("base64url").slice(0, 22)}"`;

/** The agent catalog's address (src/well-known-indexes.js AI_CATALOG_PATH; held equal by scripts/test-tool-markdown.js). */
const AGENT_CATALOG_PATH = "/.well-known/ai-catalog.json";

/**
 * The front matter of a markdown copy: the page's title and canonical URL,
 * and an `agent:` block of the addresses an agent reads next on this origin
 * (the index, the agent catalog, the MCP connector, the OpenAPI document, the
 * tool search and the page on how to pay, which covers card buyers). Every value is an address this
 * server answers; the block states no capability. Strings are written as
 * JSON, which YAML reads as double-quoted scalars.
 */
export function markdownFrontMatter({ title = "", canonical = "", baseUrl }) {
  // Closing slashes are counted off the end, not matched: one pass whatever the text.
  let b = String(baseUrl), end = b.length;
  while (end > 0 && b.charCodeAt(end - 1) === 47) end--;
  b = b.slice(0, end);
  const q = (v) => JSON.stringify(String(v));
  return [
    "---",
    ...(title ? [`title: ${q(title)}`] : []),
    ...(canonical ? [`canonical: ${q(canonical)}`] : []),
    "agent:",
    `  index: ${q(`${b}/llms.txt`)}`,
    `  catalog: ${q(`${b}${AGENT_CATALOG_PATH}`)}`,
    `  mcp: ${q(`${b}/mcp`)}`,
    `  openapi: ${q(`${b}/openapi.json`)}`,
    `  find: ${q(`${b}/api/find?q={task}`)}`,
    `  payment: ${q(`${b}/how-to-pay`)}`,
    "---",
    "",
  ].join("\n");
}

/** A copy with its front matter: the title is the copy's own first heading,
 *  and the origin is the canonical URL's. A copy that already opens with
 *  front matter, or has no canonical URL, is returned as it is. */
export function withFrontMatter(md, canonical) {
  const text = String(md);
  if (!canonical || text.startsWith("---\n")) return text;
  let baseUrl;
  try { baseUrl = new URL(canonical).origin; } catch { return text; }
  const title = (/^# (.+)$/m.exec(text) || [])[1] || "";
  return `${markdownFrontMatter({ title: title.trim(), canonical, baseUrl })}\n${text}`;
}

/** A copy without its front matter (a reader that wants the page's first heading). */
export const stripFrontMatter = (md) => String(md).replace(/^---\n[\s\S]*?\n---\n\n?/, "");

/**
 * Send a markdown copy. A 200 with a canonical URL opens with front matter
 * (withFrontMatter); the validator is taken over the copy without it, which
 * the front matter is a pure function of. `negotiated`: answered at the page URL by Accept (so
 * private, Vary: Accept, Content-Location). `canonical`: the page's absolute
 * URL, named as the copy's canonical in a Link header. `status`: 200, or a
 * 410 for a retired page.
 */
export function sendMarkdown(req, res, md, { negotiated = false, pagePath = null, mdPath = null, canonical = null, status = 200, etag = null } = {}) {
  const tag = etag || markdownEtag(md);
  res.vary("Accept");
  if (negotiated) {
    res.set("Cache-Control", `private, max-age=${MARKDOWN_MAX_AGE}`);
    if (mdPath || pagePath) res.set("Content-Location", mdPath || markdownPathOf(pagePath));
  } else {
    res.set("Cache-Control", `public, max-age=${MARKDOWN_MAX_AGE}, stale-while-revalidate=${MARKDOWN_SWR}`);
  }
  if (canonical) res.append("Link", `<${canonical}>; rel="canonical"`);
  res.set("ETag", tag);
  if (status === 200 && String(req.headers["if-none-match"] || "").includes(tag)) return res.status(304).end();
  // The literal markdown type is set last, right before the body goes out: a markdown copy is never sent as HTML, whatever a caller set on the response earlier.
  res.status(status);
  res.set("Content-Type", "text/markdown; charset=utf-8");
  return res.send(status === 200 ? withFrontMatter(md, canonical) : md);
}
