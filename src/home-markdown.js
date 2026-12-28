// The homepage as markdown, for a client that asks for it: GET / with an
// Accept that names text/markdown at or above text/html. Off unless
// HOME_MARKDOWN=on.
//
// The homepage is kept by the CDN under a rule of its own, keyed on the
// address alone. A markdown answer that rule kept would be shown to people, so
// markdown is answered only while the CDN is seen to pass such a request
// through uncached (createHomeMarkdownGate): the server asks its own public
// homepage, with an Accept that names markdown but prefers HTML (so the
// request matches the CDN's exclusion and its answer is always the HTML), and
// reads the CDN's cache word. Only DYNAMIC (never eligible for its cache)
// opens the gate: BYPASS means the rule still covers the request and only this
// answer was not kept. Any other word, none, an error or an old reading closes
// it, and the page is HTML for everyone. The read is a GET: the CDN answers
// DYNAMIC to every HEAD, whatever the rule says.
// scripts/test-home-markdown.js; scripts/check-home-markdown.js reads production.
import { LEAD_TITLE, leadForSurface } from "./positioning.js";
import { cardPaySentence } from "./front-door-copy.js";
import { a2aEnabled, A2A_PATH, A2A_VERSION } from "./a2a-switch.js";
import { AGENTS_MD_PATH } from "./front-door.js";
import { API_CATALOG_PATH } from "./well-known-indexes.js";
import { CDN_NEGOTIATED_PAGE, MARKDOWN_TYPE } from "./markdown-negotiation.js";

export function homeMarkdownOn(env = process.env) {
  return String(env.HOME_MARKDOWN || "").trim().toLowerCase() === "on";
}

/** The words that must be in Accept, as the CDN rule matches them (lowercase). */
export const HOME_MARKDOWN_ACCEPT = "text/markdown";
/** A request the CDN's exclusion matches and this server answers in HTML. */
export const HOME_PROBE_ACCEPT = "text/html, text/markdown;q=0.1";
export const HOME_PROBE_EVERY_MS = 60_000;
/** A good reading older than this opens nothing. */
export const HOME_PROBE_FRESH_MS = 150_000;

/** The weight an Accept gives each of the two types (RFC 9110, 12.5.1): the
 *  most specific range that covers the type decides. */
function weights(accept) {
  const out = { markdown: null, html: 0 };
  let htmlRank = 0;
  for (const part of accept.toLowerCase().split(",")) {
    const [range, ...params] = part.split(";").map((s) => s.trim());
    const q = params.find((p) => /^q\s*=/.test(p));
    let w = 1;
    // A weight that does not read never favours markdown: 0 on it, 1 on any other range.
    if (q !== undefined) { const v = q.slice(q.indexOf("=") + 1).trim(); w = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(v) ? Number(v) : range === HOME_MARKDOWN_ACCEPT ? 0 : 1; }
    if (range === HOME_MARKDOWN_ACCEPT) out.markdown = Math.max(out.markdown ?? 0, w);
    const rank = range === "text/html" ? 3 : range === "text/*" ? 2 : range === "*/*" ? 1 : 0;
    if (rank > htmlRank) { htmlRank = rank; out.html = w; } else if (rank && rank === htmlRank) out.html = Math.max(out.html, w);
  }
  return out;
}

/** True only when Accept names text/markdown itself, with a weight above zero
 *  and at or above text/html's. A wildcard never asks for markdown. */
export function asksForHomeMarkdown(req) {
  const accept = req?.headers?.accept;
  if (typeof accept !== "string" || !accept.toLowerCase().includes(HOME_MARKDOWN_ACCEPT)) return false;
  const { markdown, html } = weights(accept);
  return markdown !== null && markdown > 0 && markdown >= html;
}

/** The page: the homepage's own title and lead (src/positioning.js), with the
 *  ways to pay read from the same switches. No figure is stated. */
export function homeMarkdown(baseUrl, { mpp = true } = {}) {
  const b = String(baseUrl).replace(/\/+$/, "");
  const lead = leadForSurface({ mpp });
  const card = cardPaySentence(b);
  return `# ${LEAD_TITLE}

${lead.sentences.slice(0, 2).join(" ")}

## Find a tool

- \`GET ${b}/api/find?q=<task>\` answers the tools that fit a task, each with its route, price and an example call.
- Over MCP, add \`${b}/mcp\` and call \`catalog.search\`.
${a2aEnabled() ? `- Over A2A (agent to agent) ${A2A_VERSION}, send \`SendMessage\` with your task as text to \`POST ${b}${A2A_PATH}\`. The card is at ${b}/.well-known/agent-card.json, the guide at ${b}/docs/A2A.\n` : ""}- Every tool: ${b}/tools

## Pay

${lead.pay}

${card ? `- ${card}\n` : ""}- From a wallet: call the route. An unpaid call answers HTTP 402 with the price and the ways to pay; send it again with the payment.
- More: ${b}/how-to-pay

## Read next

- For agents: ${b}${AGENTS_MD_PATH}
- Index: ${b}/llms.txt
- APIs: ${b}${API_CATALOG_PATH}
- Docs: ${b}/docs
- Terms: ${b}/terms
`;
}

/**
 * Whether the CDN passes a markdown request for `/` through uncached, as last
 * seen. `check()` reads once; `start()` reads now and every HOME_PROBE_EVERY_MS.
 */
export function createHomeMarkdownGate({ baseUrl, fetchImpl = fetch, now = Date.now, log = console } = {}) {
  let good = null, word = "unread";
  const check = async () => {
    let read;
    try {
      const r = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/`, { headers: { accept: HOME_PROBE_ACCEPT, "user-agent": "Agent402-home-check" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      try { await r.body?.cancel(); } catch { /* only the head is read */ }
      read = r.status === 200 ? String(r.headers.get("cf-cache-status") || "none").toUpperCase() : `HTTP ${r.status}`;
    } catch { read = "unreadable"; }
    const pass = read === "DYNAMIC";
    good = pass ? now() : null;
    if (read !== word) log[pass ? "log" : "warn"](`[home-markdown] the CDN's word for a markdown request is ${read.slice(0, 20)}: ${pass ? "markdown is answered" : "HTML only"}`);
    word = read;
    return pass;
  };
  return {
    check,
    open: () => good !== null && now() - good < HOME_PROBE_FRESH_MS,
    start() { void check(); const t = setInterval(() => void check(), HOME_PROBE_EVERY_MS); t.unref?.(); return () => clearInterval(t); },
  };
}

/** Before the homepage's own handler; mounted only while the switch is on.
 *  Both answers vary on Accept. The markdown is kept by no cache: private and
 *  no-store, and no-store again in the header the CDN reads first. */
export function homeMarkdownHandler({ baseUrl, gate, mpp = () => true }) {
  return (req, res, next) => {
    res.vary("Accept");
    if (!asksForHomeMarkdown(req) || !gate.open()) return next();
    res.set("Cache-Control", "private, no-store");
    res.set("CDN-Cache-Control", CDN_NEGOTIATED_PAGE);
    return res.status(200).type(MARKDOWN_TYPE).send(homeMarkdown(baseUrl, { mpp: mpp() }));
  };
}
