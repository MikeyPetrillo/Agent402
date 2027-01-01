// Text a self-hosted copy sends or shows as its own, written for the hosted
// service first: outgoing mail, the card checkout's product and consent
// lines, tool descriptions that name an address to call, and the docs.
// Every function answers its input unchanged on the hosted service
// (src/operator-identity.js decides which server this is).
//
// Three readings, from the narrowest:
//   ownAddresses  the addresses a reader would CALL (the API, the model
//                 gateway, the connector) become this server's own
//   ownContacts   and the hosted company's mailboxes, wallet name and address
//                 become this operator's
//   ownVoice      and the hosted service's own name becomes this site's: for
//                 mail and the checkout, where "Agent402" is the sender and
//                 the seller, not the software
import { serveSellerRow as servedRow } from "./listing-text.js";
import { bundledDocsShown, operatorIdentity, walletDisplayName, HOSTED_ORIGIN, HOSTED_WALLET_NAME } from "./operator-identity.js";
import { escapeHtml } from "./email-text.js";
import { ownSamples } from "./own-samples.js";
import { fixtureBase } from "./own-examples.js";
import { REPO_URL } from "./repo-link.js";
import { FAILED_CALL_TEXT, SETTLE_FIRST_TEXT, ownFailedCall, ownSettleFirst, REVIEW_PROMISE, ownReviewWords } from "./settle-first-copy.js";

/** The hosted service's published Base receiving wallet. */
export const HOSTED_WALLET = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";
const hostOf = (base) => { try { return new URL(base).host; } catch { return ""; } };
/** BASE_URL with no closing slash; unset, the address the server itself falls
 *  back to (src/server.js), or "" when the port is not known here. */
export function baseOf(env = process.env) {
  let b = String(env.BASE_URL || "").trim();
  if (!b) { const port = String(env.PORT ?? "3000").trim(); return port && port !== "0" ? `http://127.0.0.1:${port}` : ""; }
  while (b.endsWith("/")) b = b.slice(0, -1);
  return b;
}
const plain = (s) => s;
// The example address of a wallet tool on a copy that names no wallet of its
// own: the burn address, which belongs to nobody.
export const EXAMPLE_WALLET = "0x000000000000000000000000000000000000dEaD";
const HOSTED_WALLET_ANY_CASE = new RegExp(HOSTED_WALLET, "gi");
// A server with one network: "One chains", "1 rails".
const ONE_OF_MANY = /(?<![\w.,$-])([Oo]ne|1) (chain|rail|network|population)s\b/g;
// A refund the hosted company promises of a balance it holds. A copy says who
// decides instead.
const UNSPENT_REFUND = /(?:the )?unspent balance (?:is )?refunded on request(?: to the payment method that paid)?/gi;

const CALLED = /https:\/\/agent402\.tools(?=\/(?:api|v1|v1beta|mcp|openapi\.json|llms\.txt|llms-full\.txt|\.well-known)(?:[/?"'`\s<)&,.;:\\]|$))/g;
// A client pointed at a server in a code sample (base_url="...").
const SAMPLE_BASE = /\b(?:base_?url|baseURL)\s*[=:]\s*(?:"|'|&quot;|&#39;)https:\/\/agent402\.tools(?=\/?(?:"|'|&quot;|&#39;))/gi;
const MAILBOX = /(?:help|security|safety|mike|press|legal|abuse|privacy|billing)@agent402\.tools|hello@havok\.holdings/g;
const MAIL_LINK = /\[(?:[a-z]+@agent402\.tools|hello@havok\.holdings)\]\(mailto:([^)]*)\)/g;
// The hosted company's own publications: no copy serves one (src/operator-identity.js),
// so a link to one becomes its words.
const PUBLICATION = "(?:https:\\/\\/agent402\\.tools)?\\/(?:blog|changelog|transparency)(?![\\w-])";
const PUBLICATION_LINK = new RegExp(`<a\\b[^>]{0,300}\\bhref="${PUBLICATION}[^"]{0,200}"[^>]{0,300}>([\\s\\S]{0,2000}?)</a>`, "g");
const PUBLICATION_MD = new RegExp(`\\[([^\\]\\n]{1,200})\\]\\(${PUBLICATION}[^)\\s]{0,200}\\)`, "g");
const PUBLICATION_ITEM = / · \[(?:Blog|Changelog)\]\(https:\/\/agent402\.tools\/(?:blog|changelog)\)|\[(?:Blog|Changelog)\]\(https:\/\/agent402\.tools\/(?:blog|changelog)\) · |^- [^\n[]{0,60}https:\/\/agent402\.tools\/blog\/[\w-]+\n/gm;
// Sentences of the docs that speak of the hosted service's own address.
const HOSTED_IN_DOCS = [
  [/\[changelog\]\(https:\/\/agent402\.tools\/changelog\)/g, (base) => `[list of catalog changes](${base}/api/catalog-changes)`],
  [/(<code>|`)https:\/\/agent402\.tools(<\/code>|`) \(hosted instance\) or your self-hosted root/g, (base) => (_m, a, b) => `${a}${base}${b}`],
  [/Live hosted demo:/g, () => "This server:"],
  [/(<a\b[^>]{0,200}href="|\[Agent402\]\()https:\/\/agent402\.tools("[^>]{0,200}>Agent402<|\))/g, () => (_m, a, b) => `${a}${REPO_URL}${b}`],
  [/ from agent402\.tools for /g, () => " from the hosted service for "],
  [/(HTTP ─+► )agent402\.tools/g, () => "$1this server   "],
  [/redirected to agent402\.tools/g, () => "redirected to the hosted service"],
  [/the agent402\.tools domain/g, () => "the hosted service's domain"],
  [/ Hosted at (?:<a [^>]{0,200}>)?https:\/\/live\.agent402\.tools(?:<\/a>)?\./g, () => ""],
];
// The software's name where it is the software that is named ("the open source
// Agent402 software", a client class in a code sample) stays.
const NAMED = /(?<!new |import \{ )(?<![\w@./-])Agent402(?:\.[Tt]ools)?(?![\w-]|\s+(?:software|project)\b|\(| \})/g;

/** What this site calls itself in a sentence: its set name, else its host. */
export function ownSiteWords(env = process.env) {
  const who = operatorIdentity(env.BASE_URL, env);
  return who.hosted ? "Agent402" : who.siteName || hostOf(String(env.BASE_URL || "").trim()) || "this server";
}

/** What this server calls itself in a machine answer (`service`, `name`). */
export const serviceName = (env = process.env) => (operatorIdentity(env.BASE_URL, env).hosted ? "Agent402.Tools" : ownSiteWords(env));
/** A seller row as served, with this server's own row under its own name
 *  (src/listing-text.js is shipped in the npm server too and holds the hosted one). */
export function serveSellerRow(row) {
  const r = servedRow(row);
  return r?.self === true && "name" in r ? { ...r, name: serviceName() } : r;
}
/** The brand of what this server sells: the site's own name on a copy. */
export const brandName = ownSiteWords;
/** Every string of a value, by ownContacts (an example answer: its titles and pages stay). */
export const ownExample = (value, env = process.env) => deep(value, env, (r) => r.contacts);

/** The host a sample names: this server's. */
export const ownHost = (env = process.env) => (operatorIdentity(env.BASE_URL, env).hosted ? "agent402.tools" : hostOf(String(env.BASE_URL || "").trim()) || "this-server");

// "this server", the name of a site with none, opens a sentence with a capital:
// at the start of the text or of a block, or after a full stop, inline tags aside.
// A blank line is read as two line breaks with no third between them, so a long
// run of them is read once.
const SENTENCE_START = /(?:^|[.!?]["')\]]?\s+|<(?:h[1-6]|p|li|td|th|div|title|summary|dd|dt|figcaption|button)\b[^>]{0,300}>\s*|\n[^\S\n]*\n[^\S\n]*|\n[^\S\n]*[#>*-]+\s+)(?:<(?:a|b|strong|em|i|span)\b[^>]{0,300}>\s*)*$/;
const atStart = (name, text, at) => (name === "this server" && /^[\w.]+ \w/.test(text.slice(at, at + 40)) && SENTENCE_START.test(text.slice(Math.max(0, at - 700), at)) ? "This server" : name);

// The replacements for one environment, read once per document. Null on the
// hosted service.
function rewriter(env) {
  const who = operatorIdentity(env.BASE_URL, env);
  if (who.hosted) return null;
  const base = baseOf(env);
  const wallet = String(env.WALLET_ADDRESS || "").trim();
  const walletWords = walletDisplayName(env.BASE_URL, env) || wallet || "the address in /.well-known/x402";
  const site = ownSiteWords(env);
  const mail = (m) => (m.startsWith("security") && who.security?.kind === "email" ? who.security.value : who.contactEmail) || "this server's operator";
  const addresses = (t) => (base ? t.replace(CALLED, () => base) : t);
  // Every other link, command and address of the docs, the guides and the
  // samples: this server serves the same path.
  const links = (t) => (!base || !t.includes("agent402.tools") && !/\/(?:blog|changelog|transparency)\b/.test(t) ? t
    : HOSTED_IN_DOCS.reduce((s, [re, to]) => s.replace(re, to(base)), t.replace(PUBLICATION_ITEM, "")).replace(PUBLICATION_LINK, "$1").replace(PUBLICATION_MD, "$1")
      .replace(/https:\/\/(?:www\.)?agent402\.tools\/fixtures(?=\/)/g, () => fixtureBase(base))
      .replace(/https:\/\/(?:www\.)?agent402\.tools(?![\w-]|\.\w)/g, () => base)
      .replace(/(?<![\w@./-])agent402\.tools(?=\/[a-z])|(?<=<a [^>]{0,200}>|\[)agent402\.tools(?=<\/a>|\])/g, () => hostOf(base)));
  const contacts = (t, put = plain) => links(mailContacts(t, put));
  const mailContacts = (t, put = plain) => promises(ownSamples(addresses(t), base), put)
    .replace(ONE_OF_MANY, "$1 $2")
    .replace(/(snippets below run against\s)(?:<a href="https:\/\/agent402\.tools">agent402\.tools<\/a>|\[agent402\.tools\]\(https:\/\/agent402\.tools\))/g, "$1this server")
    .replace(/(?<![\w@./-])Agent402\.Tools\b/g, (_m, at, all) => put(atStart(site, all, at)))
    .replace(/(?<![\w@./-])Agent402(?= lets it act\b| is its applied layer\b)/g, (_m, at, all) => put(atStart(site, all, at)))
    .replace(SAMPLE_BASE, (m) => (base ? m.replace(HOSTED_ORIGIN, () => base) : m))
    .replace(/(realm=\\?(?:"|&quot;))agent402\.tools/g, (_m, p) => `${p}${hostOf(base) || "agent402.tools"}`)
    .replace(MAIL_LINK, (_m, a) => (who.contactEmail ? `[${mail(a)}](mailto:${mail(a)})` : "[this server's operator](/company#contact)"))
    .replace(MAILBOX, (m) => put(mail(m)))
    .replaceAll(HOSTED_WALLET_NAME, () => put(walletWords))
    .replace(HOSTED_WALLET_ANY_CASE, () => put(wallet || EXAMPLE_WALLET));
  // What the hosted company promises about an owed refund is not this
  // operator's promise: its own refund terms, or that it states them.
  const promises = (t, put) => t
    .replaceAll(FAILED_CALL_TEXT, () => put(ownFailedCall(who.refundUrl)))
    .replaceAll(SETTLE_FIRST_TEXT, () => put(ownSettleFirst(who.refundUrl)))
    .replaceAll(REVIEW_PROMISE, () => put(ownReviewWords(who.refundUrl)))
    .replace(UNSPENT_REFUND, (m) => put(`${/^[TU]/.test(m) ? "R" : "r"}efunds of an unspent balance follow the refund terms the operator of this server sets${who.refundUrl ? ` (${who.refundUrl})` : ""}`));
  const names = (t, put = plain) => t.replace(NAMED, (_m, at, all) => put(atStart(site, all, at)));
  const voice = (text, put) => {
    let t = mailContacts(text, put);
    // A bare "agent402.tools" can be the site a buyer asked us to watch: only
    // the host as the place the mail speaks of is this server's.
    if (base) t = t.replace(/https:\/\/agent402\.tools(?=\/(?:account|alerts|api|company|credits|monitor|my|privacy|refunds|reports|start|support|terms|v1)\b)/g, () => base).replace(/(?<=\b(?:on|at|to|from) )agent402\.tools(?![\w-])|(?<![\w@./-])agent402\.tools(?=\/[a-z])/g, () => hostOf(base));
    return names(t, put).replace(/Havok Holdings LLC/g, () => put(who.name || "this server's operator"));
  };
  return { addresses, contacts, names, voice };
}
// f(text) on a self-hosted copy, the text itself on the hosted service.
const own = (text, env, f) => {
  const r = typeof text === "string" ? rewriter(env) : null;
  return r ? f(r) : text;
};

/** The addresses a reader calls become this server's. A sample input that
 *  names a public page (https://agent402.tools/fixtures/...) stays: it is a
 *  page to read, and it answers. */
export const ownAddresses = (text, env = process.env) => own(text, env, (r) => r.addresses(text));
/** ownAddresses, and the mailboxes, wallet name and wallet address. */
export const ownContacts = (text, env = process.env) => own(text, env, (r) => r.contacts(text));
/** The site's name in a machine document or a tool listing, where "Agent402" is
 *  this server's own label (TRADEMARKS.md: a copy names itself in discovery
 *  manifests). With no name set it is the server's host. */
export const ownNames = (text, env = process.env) => own(text, env, (r) => r.names(text));
/** Every string of a value, by ownNames and ownContacts. A `software` member
 *  is the credit to the software this server runs, and stays as it is. */
export const ownStrings = (value, env = process.env) => deep(value, env, (r) => (v) => r.names(r.contacts(v)));
function deep(value, env, pick) {
  const r = rewriter(env);
  if (!r) return value;
  const f = pick(r);
  const walk = (v, key) => (key === "software" ? v
    : typeof v === "string" ? f(v)
      : Array.isArray(v) ? v.map((x) => walk(x))
        : v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)])) : v);
  return walk(value);
}
/** A text document (llms.txt, agents.md, SKILL.md). The line that says who owns
 *  and licenses the software's code is about the software, and stays. */
export const ownText = (text, env = process.env) => own(text, env, (r) => text.split("\n").filter((l) => bundledDocsShown(env) || !l.startsWith("- [/guides")).map((l) => (/Ownership and licensing\]/.test(l) ? l : r.names(r.contacts(l)))).join("\n"));
const ownPage = (html, env) => own(html, env, (r) => r.contacts(html, escapeHtml));

// Pages whose commands and notes are written with the hosted service's
// address. The market pages are left out: there agent402.tools can be a listed
// seller, and its routes are its own.
const PAGES = /^\/(?:$|101|agents|ai-chat|audio|alerts|agentic-finance|claude|chatgpt|compare|contribute|crawler|credits|docs|faq|get-a-wallet|glossary|guides?|how-to-pay|images-and-video|integrations|learn|markets|memory|monitors|paid-mcp-tools|playground|pricing|reports|quickstart|recipes|revenue|sell|skills?|speech|start|status|support|tollbooth|tools|transparency|weather|what-is-\w+|x402-test)(?:[/.]|$)/;
const DOCUMENTS = /^\/(?:llms(?:-full)?\.txt|agents\.md|skill\.md)$/i;
/** On a self-hosted copy: the pages and text files above, as this server's own.
 *  The hosted service never mounts it. */
export function ownCopyText(env = process.env) {
  return (req, res, next) => {
    const fix = DOCUMENTS.test(req.path) ? ownText : PAGES.test(req.path) ? ownPage : null;
    if (!fix || (req.method !== "GET" && req.method !== "HEAD")) return next();
    const send = res.send;
    res.send = function sendAsOwn(body) {
      const type = String(res.getHeader("Content-Type") || "text/html");
      return send.call(this, typeof body === "string" && /^text\/(?:html|plain|markdown)/.test(type) ? fix(body, env) : body);
    };
    next();
  };
}

/** ownContacts, in the site's own name. `html` escapes what is put in, and
 *  leaves a <code> or <pre> block (a key, a signed receipt) as it is; a text
 *  mail's signed statement (a line of JSON) stays too: a receipt covers it. */
export const ownVoice = (text, { html = false, env = process.env } = {}) => own(text, env, (r) => (html
  ? text.split(/(<(?:code|pre)\b[\s\S]*?<\/(?:code|pre)>)/).map((part, i) => (i % 2 ? part : r.voice(part, escapeHtml))).join("")
  : text.split("\n").map((l) => (l.startsWith('{"kind":') ? l : r.voice(l))).join("\n")));

/** A mail as this server sends it. */
export const ownMail = ({ subject, html, text }, env = process.env) => ({ subject: ownVoice(subject, { env }), html: ownVoice(html, { html: true, env }), text: ownVoice(text, { env }) });
