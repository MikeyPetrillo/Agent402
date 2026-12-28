// "Run with my credits": a signed-in holder of prepaid credits runs one tool
// from a page, on its own page (/tools/<slug>) or from the search on the
// balance page. This module says which tools have the control and what the page
// draws; assets/js/credits-run.js draws it, and the run itself is the runner
// behind the six ready examples (src/credits-start.js `runTool`): the same
// session, the same limiter, the same hold and debit, one charge per press.
//
// OFFERED where a credits key pays one fixed price and the answer comes back
// in the time the page waits (runKind): never on a route bound to a wallet,
// one that buys from an outside seller, one priced per request, one whose
// effect outlives its answer, one that takes a password or another secret, or
// one this server is not configured to serve. A tool that is free in the
// playground is sent there: its credits price would buy nothing more.
//
// The page never holds a key and keeps nothing in the browser unless
// CREDITS_LAST_ANSWER is on (src/credits-last-answer.js): the session
// cookie belongs to the balance page's own path, so only a request to that
// path (the run, the list of balances) carries it.
import { coverageReady, creditsPay, fixedPriceUsd } from "./credits-coverage.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { defHasLastingEffect } from "./hangup-forgiveness.js";
import { secretField, walletPayFields } from "./wallet-pay.js";
import { freeModeServer } from "./next-step-copy.js";
import { esc, jsSrc } from "./ledger-chrome.js";
import { lastAnswerAttr } from "./credits-last-answer.js";

/** The page waits this long for a run (src/credits-start.js waits as long). */
export const CREDITS_RUN_MAX_SECONDS = 90;
/** The most tools one search asks about (it shows the best five of them). */
export const RUN_TOOLS_MAX = 10;

const plain = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const usdText = (n) => `$${n.toFixed(4).replace(/0{1,2}$/, "")}`;

/** How a tool runs from a page: "run" on credits, "free" in the playground, or "" for neither. */
export function runKind(def, { isFree = false } = {}) {
  if (!def?.slug || !coverageReady(def.slug)) return "";
  if (isFree) return "free";
  if (!creditsPay(def) || fixedPriceUsd(def) == null || defHasLastingEffect(def)) return "";
  if (Number(def.asyncProfile?.maxSeconds) > CREDITS_RUN_MAX_SECONDS) return "";
  const d = def.discovery || {};
  if (d.input != null && !plain(d.input)) return "";
  if (d.bodyType && d.bodyType !== "json") return "";
  if ([...Object.keys(d.inputSchema?.properties || {}), ...Object.keys(d.input || {})].some(secretField)) return "";
  return "run";
}

// A chat whose example is one written question: which part of a message holds
// its words ("content", or "parts" in the other format), or "".
function chatShape(v) {
  if (!Array.isArray(v) || v.length !== 1 || !plain(v[0]) || typeof v[0].role !== "string") return "";
  if (typeof v[0].content === "string") return "content";
  return Array.isArray(v[0].parts) && v[0].parts.length === 1 && typeof v[0].parts[0]?.text === "string" ? "parts" : "";
}
const ANSWER_LIMIT = /^(max_tokens|max_output_tokens|max_completion_tokens|generationConfig)$/;
const CHAT_MAX_TOKENS = 1024;
/** The form's fields: the wallet form's (one schema reading for both), a list
 *  of plain words marked so the page takes one per line, and a chat marked so
 *  the page asks for one question. A chat's example caps its answer at a few
 *  words: the form leaves an optional cap to the tool, and asks for a full
 *  answer where the tool requires one. */
export function creditsRunFields(def) {
  const props = def.discovery?.inputSchema?.properties || {}, all = walletPayFields(def);
  const chat = all.find((f) => (f.type === "json" && chatShape(f.value)) || (f.key === "input" && typeof f.value === "string" && all.some((x) => x.key === "max_output_tokens")));
  return all.map((f) => {
    if (f === chat) return f.type === "json" ? { ...f, type: "chat", shape: chatShape(f.value) } : { ...f, question: true };
    if (chat && ANSWER_LIMIT.test(f.key) && f.value !== undefined) {
      if (f.required) return { ...f, value: Math.max(CHAT_MAX_TOKENS, Number(f.value) || 0) };
      const { value, ...rest } = f;
      return rest;
    }
    const p = props[f.key] || {};
    const words = Array.isArray(f.value) ? f.value.length > 0 && f.value.every((x) => typeof x === "string" && !x.includes("\n")) : p.items?.type === "string";
    return f.type === "json" && words && [].concat(p.type || "array").includes("array") ? { ...f, type: "lines" } : f;
  });
}

// How the page lays out a long answer, in plain labels: sections in the order
// read, the first ones open and the rest folded. `text` shows sentences at the
// given paths, `table` one row per item of a list, `items` one folded entry per
// item. A path is keys joined by dots. The whole answer stays beside it as
// data. A tool with no entry is written out as before.
export const READABLE_VIEWS = Object.freeze({
  "demand-radar": [
    { title: "In short", open: true, text: ["summary.skippedOptions", "summary.headline", "summary.whatStandsOut", "summary.trend", "summary.callersAre", "summary.outsideChecked"] },
    { title: "What to build", open: true, at: "whatToBuild", table: [["build", "What is missing", "topic"], ["callers", "Callers"], ["lastAsked", "Last asked"]], none: "No unmet need that we could describe came from two callers yet." },
    { title: "Why each one", at: "whatToBuild", items: ["topic"], fields: [["why", "Why"], ["ourSellingTools", "Our own tools that sold"], ["searchesInTopic", "All searches in this topic"]] },
    { title: "Every topic", at: "topics", items: ["topic", ["callers", "callers"]], fields: [["differentRequests", "Different requests"], ["callers", "Callers, counted per day"], ["callersLast30Days", "Callers in the last 30 days"], ["callersPrior30Days", "Callers in the 30 days before"], ["firstSeen", "First asked"], ["lastSeen", "Last asked"], ["notServedHere", "Requests no tool of ours serves"], ["closeHere", "Requests a tool of ours serves in part"], ["servedHere", "Requests a tool of ours serves"], ["gaps", "Unserved requests from two callers or more"], ["whatIsMissing", "What is missing"], ["closestTools", "Our closest tools"], ["outsideSellers", "Outside sellers"]] },
    { title: "Requests in the askers' own words", at: "radar", items: ["text"], fields: [["callers", "Callers, counted per day"], ["lastSeen", "Last asked"], ["closestTool.name", "Our closest tool"], ["whyMissed", "Why our search missed it"], ["marketplace.matches", "Outside listings that use its words"]], none: "None can be shown yet. The counts above cover every request." },
    { title: "Our tools that agents already buy", at: "summary.alreadyPaidFor", table: [["slug", "Tool", "topic"], ["buyers", "Known buyers"], ["sales", "Sales"], ["price", "Price"]], none: "No sale in the last 30 days." },
    { title: "All searches by topic", text: ["searchesByTopic.says", "searchesByTopic.leftOut"], at: "searchesByTopic.topics", table: [["topic", "Topic"], ["searches", "Searches"], ["noToolMatched", "No tool matched"]] },
    { title: "How to read this report", text: ["summary.writtenByHand", "summary.coverage", "summary.wording", "summary.notes"] },
  ],
});

/** What the page draws for one tool. */
export function creditsRunConfig(def) {
  const priceUsd = fixedPriceUsd(def), slow = Number(def.asyncProfile?.maxSeconds) > 20;
  return { slug: def.slug, name: def.name || def.slug, priceUsd, price: usdText(priceUsd), ...(def.modelBacked ? { modelBacked: true } : {}), ...(slow ? { slow: true } : {}), ...(Object.hasOwn(READABLE_VIEWS, def.slug) ? { view: READABLE_VIEWS[def.slug] } : {}), fields: creditsRunFields(def) };
}

// What a chat tool does, for a person: its own line names the format it takes.
const CHAT_LINE = "Ask an AI model a question, or give it a task in your own words.";
/** The one line under a tool a search found, from its written line (src/pages.js toolLine). */
export const creditsRunLine = (def, line) => (isChat(def) ? CHAT_LINE : line.length > 120 && line.includes(" - ") ? `${line.split(" - ")[0]}.` : line);
/** Whether a tool is a chat: one asks what every other would answer. */
export const isChat = (def) => creditsRunFields(def).some((f) => f.type === "chat" || f.question);

/** A run's input as the form sends it: only the form's own fields; null when it is not one. */
export function creditsRunInput(def, raw) {
  if (raw === undefined) return {};
  if (!plain(raw)) return null;
  const names = new Set(creditsRunFields(def).map((f) => f.key));
  return Object.fromEntries(Object.entries(raw).filter(([k, v]) => names.has(k) && v !== undefined));
}

/** Whether `tool`'s own page carries the control on this server. */
export const creditsRunOffered = (tool, { isFree = false, sales = creditsSalesEnabled(), env = process.env } = {}) => Boolean(sales) && !freeModeServer(env) && runKind(tool, { isFree }) === "run";

/** The control on a tool's page, hidden until the script draws it ("" where it is not offered). */
export function creditsRunHtml(tool, opts = {}) {
  if (!creditsRunOffered(tool, opts)) return "";
  return `<section class="cx" id="run-with-credits"${lastAnswerAttr()} data-credits-run="${esc(JSON.stringify(creditsRunConfig(tool)))}" aria-labelledby="cx-h" hidden>
  <h2 class="tp-h2" id="cx-h">Run it here</h2>
  <p class="tp-sub">Paid from credits you <a href="/credits">buy by card</a>.</p>
</section>`;
}
// THE TOOL A BUYER CAME FROM. Its slug rides the address from its page to the
// packs, the sign-in, the checkout and back (?tool=), so each of those pages
// can link back to it. Only a slug this catalog lists is ever used, and the
// link is built from the catalog's entry, never from the address.
/** { slug, name } of the catalog's tool with this slug, or null. */
export function toolCameFrom(slug, catalog) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) return null;
  const def = Object.values(catalog || {}).find((d) => d?.slug === slug);
  return def ? { slug: def.slug, name: String(def.name || def.slug) } : null;
}
/** "&tool=<slug>" for a return address, or "". */
export const toolQuery = (tool, lead = "&") => (tool ? `${lead}tool=${encodeURIComponent(tool.slug)}` : "");
/** The line that links back to it ("" with none); the page's script reads the slug here. */
export const backToToolHtml = (tool, { hidden = false } = {}) => (tool ? `<p id="back-to-tool" data-back-tool="${esc(tool.slug)}" style="margin:var(--sp-3) 0 0"${hidden ? " hidden" : ""}><a class="btn btn-secondary btn-sm" href="/tools/${esc(tool.slug)}#run-with-credits">Back to ${esc(tool.name)}</a></p>` : "");

export const creditsRunScript = (html) => (html ? `<script src="${jsSrc("credits-run.js")}" defer></script>` : "");

export const CREDITS_RUN_CSS = `
  .cx[hidden],.cx [hidden]{display:none}
  .cx-box{max-width:640px;min-width:0;box-sizing:border-box;border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-4h);margin:var(--sp-3) 0}
  .cx-field{margin:0 0 var(--sp-3h)}
  .cx-field label{display:block;font-family:var(--font-body);font-size:var(--fs-sm);font-weight:600;color:var(--ink);margin:0 0 var(--sp-1)}
  .cx-field input,.cx-field select,.cx-field textarea{width:100%;box-sizing:border-box;min-height:44px;padding:var(--sp-2) var(--sp-3);font-family:var(--font-body);font-size:var(--fs-prose);color:var(--ink);background:var(--paper);border:1px solid var(--control);border-radius:var(--radius)}
  .cx-field textarea{min-height:88px;resize:vertical}
  .cx-field .cx-code{font-family:var(--font-mono);font-size:var(--fs-sm);min-height:132px}
  .cx-field [aria-invalid="true"]{border-color:var(--bad)}
  .cx-box p{margin:var(--sp-1) 0 0;font-size:var(--fs-sm);line-height:1.5;color:var(--muted);max-width:none;overflow-wrap:break-word}
  .cx-box .cx-err{color:var(--bad)}
  .cx-err:empty{display:none}
  .cx-box summary{cursor:pointer;min-height:44px;display:flex;align-items:center;font-size:var(--fs-md);font-weight:600;color:var(--ink)}
  .cx-box summary::before{content:"+";font-family:var(--font-mono);margin-right:var(--sp-2);color:var(--muted)}
  .cx-box details[open]>summary::before{content:"\\2212"}
  .cx-box summary::-webkit-details-marker{display:none}
  .cx-last h3{margin:0;font-size:var(--fs-md);font-weight:600;color:var(--ink)}
  .cx-last{margin:0 0 var(--sp-4)}
  .cx-waiting.cx-waiting{margin:0 0 var(--sp-4);font-size:var(--fs-md);color:var(--ink)}
  .cx-waiting a{color:var(--ink)}
  .cx-row{display:flex;flex-wrap:wrap;gap:var(--sp-3);align-items:center;margin-top:var(--sp-3)}
  .cx-row .btn{min-height:44px;white-space:normal}
  .cx-box .btn[aria-disabled="true"]{opacity:.5;cursor:default}
  .cx-box .cx-said{font-size:var(--fs-md);color:var(--ink);margin-top:var(--sp-3)}
  .cx-box .cx-said:empty{display:none}
  .cx-box .cx-said.bad{color:var(--bad)}
  .cx-said a{color:var(--ink)}
  .cx-out{margin-top:var(--sp-3);min-width:0}
  .cx-out pre{white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--font-body);font-size:var(--fs-md);line-height:1.55;color:var(--ink);max-height:28em;overflow:auto;margin:var(--sp-3) 0 0;padding:var(--sp-3h);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--paper)}
  .cx-out details pre{font-family:var(--font-mono);font-size:var(--fs-sm)}
  .cx-view section{margin:0 0 var(--sp-3h)}
  .cx-view h3{font-size:var(--fs-lg);font-weight:600;color:var(--ink);margin:var(--sp-3) 0 var(--sp-1)}
  .cx-view p,.cx-view dd{color:var(--ink);font-size:var(--fs-md);line-height:1.55;overflow-wrap:anywhere}.cx-view p+p{margin-top:var(--sp-2)}
  .cx-view details{border-top:1px solid var(--hairline)}.cx-view details details{margin-left:var(--sp-3)}
  .cx-view table{width:100%;border-collapse:collapse;font-size:var(--fs-md);line-height:1.5;color:var(--ink);margin:var(--sp-2) 0}
  .cx-view th{text-align:left;font-size:var(--fs-sm);font-weight:600;color:var(--muted);vertical-align:bottom;padding:var(--sp-1) var(--sp-2) var(--sp-1) 0;border-bottom:1px solid var(--hairline)}
  .cx-view td{vertical-align:top;padding:var(--sp-2) var(--sp-2) var(--sp-2) 0;border-bottom:1px solid var(--hairline);font-variant-numeric:tabular-nums}.cx-view td+td{white-space:nowrap}.cx-view td:first-child{overflow-wrap:anywhere}
  .cx-view td small{display:block;font-size:var(--fs-sm);color:var(--muted)}
  .cx-view dl{margin:0 0 var(--sp-3)}.cx-view dt{font-size:var(--fs-sm);font-weight:600;color:var(--muted);margin-top:var(--sp-2)}.cx-view dd{margin:0;white-space:pre-line}
  .cx-out img{display:block;max-width:100%;height:auto;border:1px solid var(--hairline);border-radius:var(--radius);margin:0 0 var(--sp-3)}
  @media (max-width:600px){.cx-box{padding:var(--sp-3h)}.cx-row .btn{width:100%}}
`;
