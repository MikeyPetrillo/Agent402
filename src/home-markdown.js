// The homepage as markdown, JSON or plain text, for a client that asks for it:
// GET / with an Accept that prefers that form to HTML (homeForm). Off unless
// HOME_MARKDOWN=on.
//
// The homepage is kept by the CDN under a rule of its own, keyed on the
// address alone. Another form that rule kept would be shown to people, so each
// form is answered only while the CDN is seen to pass a request naming it
// through uncached (createHomeMarkdownGate): the server asks its own public
// homepage, with an Accept that names the form but prefers HTML (so the
// request matches the CDN's exclusion and its answer is always the HTML), and
// reads the CDN's cache word. Only DYNAMIC (never eligible for its cache)
// opens the gate: BYPASS means the rule still covers the request and only this
// answer was not kept. Any other word, none, an error or an old reading closes
// it, and the page is HTML for everyone. Each form has its own reading, so a
// rule that leaves out only markdown opens markdown alone. The read is a GET:
// the CDN answers DYNAMIC to every HEAD, whatever the rule says.
// scripts/test-home-markdown.js; scripts/check-home-markdown.js reads production.
import { LEAD_TITLE, leadForSurface } from "./positioning.js";
import { serviceName } from "./own-copy.js";
import { cardPaySentence } from "./front-door-copy.js";
import { a2aEnabled, A2A_PATH, A2A_VERSION } from "./a2a-switch.js";
import { AGENTS_MD_PATH } from "./front-door.js";
import { API_CATALOG_PATH } from "./well-known-indexes.js";
import { CDN_NEGOTIATED_PAGE, MARKDOWN_TYPE, withFrontMatter } from "./markdown-negotiation.js";

export function homeMarkdownOn(env = process.env) {
  return String(env.HOME_MARKDOWN || "").trim().toLowerCase() === "on";
}

/** Each form and the words that must be in Accept, as the CDN rule matches them (lowercase). */
export const HOME_FORMS = { markdown: "text/markdown", json: "application/json", text: "text/plain" };
/** A request naming one form that the CDN's exclusion matches and this server answers in HTML. */
export const homeProbeAccept = (form) => `text/html, ${HOME_FORMS[form]};q=0.1`;
export const HOME_PROBE_EVERY_MS = 60_000;
/** A good reading older than this opens nothing. */
export const HOME_PROBE_FRESH_MS = 150_000;

const FORM_OF = new Map(Object.entries(HOME_FORMS).map(([form, type]) => [type, form]));

/**
 * The form an Accept asks for: "markdown", "json", "text", or null for the HTML.
 * The heaviest type wins, and of two as heavy the one named first. HTML takes
 * the weight of the most specific range that covers it (RFC 9110, 12.5.1); a
 * wildcard never asks for another form, and stands after any type named
 * outright. A browser names text/html first, at full weight.
 */
export function homeForm(req) {
  const accept = req?.headers?.accept;
  if (typeof accept !== "string") return null;
  const lower = accept.toLowerCase();
  if (!Object.values(HOME_FORMS).some((type) => lower.includes(type))) return null;
  let html = { w: 0, at: Infinity }, htmlRank = 0, best = null;
  lower.split(",").forEach((part, at) => {
    const [range, ...params] = part.split(";").map((s) => s.trim());
    const form = FORM_OF.get(range);
    const q = params.find((p) => /^q\s*=/.test(p));
    let w = 1;
    // A weight that does not read never favours another form: 0 on it, 1 on any other range.
    if (q !== undefined) { const v = q.slice(q.indexOf("=") + 1).trim(); w = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(v) ? Number(v) : form ? 0 : 1; }
    if (form && w > 0 && (!best || w > best.w)) best = { form, w, at };
    const rank = range === "text/html" ? 3 : range === "text/*" ? 2 : range === "*/*" ? 1 : 0;
    const place = rank === 3 ? at : Infinity;
    if (rank > htmlRank) { htmlRank = rank; html = { w, at: place }; } else if (rank && rank === htmlRank && w > html.w) html = { w, at: place };
  });
  if (!best) return null;
  return best.w > html.w || (best.w === html.w && best.at < html.at) ? best.form : null;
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

/** The page as plain text: the markdown's words without its marks. */
export function homeText(baseUrl, opts) {
  return homeMarkdown(baseUrl, opts).replace(/^#+ /gm, "").replace(/`/g, "");
}

/** The page as JSON: the same title, lead and addresses. */
export function homeJson(baseUrl, { mpp = true } = {}) {
  const b = String(baseUrl).replace(/\/+$/, "");
  const lead = leadForSurface({ mpp });
  const card = cardPaySentence(b);
  return {
    name: serviceName(),
    title: LEAD_TITLE,
    description: lead.sentences.slice(0, 2).join(" "),
    url: `${b}/`,
    pay: { summary: lead.pay, ...(card ? { card } : {}), wallet: "Call the route. An unpaid call answers HTTP 402 with the price and the ways to pay; send it again with the payment.", more: `${b}/how-to-pay` },
    links: {
      findTool: `${b}/api/find?q={task}`,
      mcp: `${b}/mcp`,
      ...(a2aEnabled() ? { a2aCard: `${b}/.well-known/agent-card.json` } : {}),
      tools: `${b}/tools`,
      pricing: `${b}/api/pricing`,
      openapi: `${b}/openapi.json`,
      x402: `${b}/.well-known/x402`,
      apiCatalog: `${b}${API_CATALOG_PATH}`,
      agents: `${b}${AGENTS_MD_PATH}`,
      llmsTxt: `${b}/llms.txt`,
      docs: `${b}/docs`,
      terms: `${b}/terms`,
    },
  };
}

/**
 * Whether the CDN passes a request for `/` that names one form through uncached,
 * as last seen. `check()` reads once; `start()` reads now and every HOME_PROBE_EVERY_MS.
 */
export function createHomeMarkdownGate({ baseUrl, form = "markdown", fetchImpl = fetch, now = Date.now, log = console } = {}) {
  let good = null, word = "unread";
  const check = async () => {
    let read;
    try {
      const r = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}/`, { headers: { accept: homeProbeAccept(form), "user-agent": "Agent402-home-check" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
      try { await r.body?.cancel(); } catch { /* only the head is read */ }
      read = r.status === 200 ? String(r.headers.get("cf-cache-status") || "none").toUpperCase() : `HTTP ${r.status}`;
    } catch { read = "unreadable"; }
    const pass = read === "DYNAMIC";
    good = pass ? now() : null;
    if (read !== word) log[pass ? "log" : "warn"](`[home-markdown] the CDN's word for a ${form} request is ${read.slice(0, 20)}: ${pass ? `${form} is answered` : "HTML only"}`);
    word = read;
    return pass;
  };
  return {
    check,
    open: () => good !== null && now() - good < HOME_PROBE_FRESH_MS,
    start() { void check(); const t = setInterval(() => void check(), HOME_PROBE_EVERY_MS); t.unref?.(); return () => clearInterval(t); },
  };
}

/** One gate per form: `open(form)`, and `start()` for all. */
export function createHomeFormGates(opts) {
  const gates = Object.fromEntries(Object.keys(HOME_FORMS).map((form) => [form, createHomeMarkdownGate({ ...opts, form })]));
  return { open: (form) => gates[form].open(), start() { const stops = Object.values(gates).map((g) => g.start()); return () => stops.forEach((stop) => stop()); } };
}

/** Before the homepage's own handler; mounted only while the switch is on.
 *  Every answer varies on Accept. A form other than the HTML is kept by no
 *  cache: private and no-store, and no-store again in the header the CDN reads
 *  first. It is built per request, never from the kept HTML page. */
export function homeMarkdownHandler({ baseUrl, gates, mpp = () => true }) {
  return (req, res, next) => {
    res.vary("Accept");
    const form = homeForm(req);
    if (!form || !gates.open(form)) return next();
    res.status(200).set("Cache-Control", "private, no-store").set("CDN-Cache-Control", CDN_NEGOTIATED_PAGE);
    if (form === "json") return res.json(homeJson(baseUrl, { mpp: mpp() }));
    if (form === "text") return res.type("text/plain; charset=utf-8").send(homeText(baseUrl, { mpp: mpp() }));
    // The markdown form opens with front matter, like every other markdown copy; the text form does not.
    return res.type(MARKDOWN_TYPE).send(withFrontMatter(homeMarkdown(baseUrl, { mpp: mpp() }), `${String(baseUrl).replace(/\/+$/, "")}/`));
  };
}
