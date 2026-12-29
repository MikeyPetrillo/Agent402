// The lead sentence and the category line (src/positioning.js) on every
// first-contact surface. Surfaces that render in this repo read the sentence
// from the module; the ones that cannot import it (the README, the stdio MCP
// package, the package READMEs and descriptions) carry it verbatim. A surface
// that rewords it, or drops it, fails here.
//
// Offline: reads the repo and calls the pure renderers; no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LEAD_SENTENCE, CATEGORY_LINE, SUPPORT_LINE, leadSentence, categoryLine } from "../src/positioning.js";
import { receiptsServed } from "../src/receipt-signing.js";
import { ledgerHomePage } from "../src/ledger-home.js";
import { llmsTxt, llmsFullTxt } from "../src/seo.js";
import { mppMethodsSummary } from "../src/mpp-offers.js";
import { MCP_SERVER_DESCRIPTION as HOSTED_DESC, mcpInitializeInstructions as hostedInstructions, mcpServerDescription, mcpShortDescription } from "../src/mcp-flagship.js";
import { MCP_SERVER_DESCRIPTION as STDIO_DESC, mcpInitializeInstructions as stdioInstructions } from "../mcp/output-schemas.js";
import { pageText, stripInlineTags } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";
import { readChangelogMd } from "./lib/changelog-md.js"; // CHANGELOG.md and CHANGELOG-archive.md as one history

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => (p === "CHANGELOG.md" ? readChangelogMd() : readFileSync(join(ROOT, p), "utf8"));
// Markdown as a reader sees it: links by their text, no emphasis marks, one space.
const mdText = (s) => String(s).replace(/\[([^\]\n]*)\]\([^)\s]*\)/g, "$1").replace(/\*\*/g, "").replace(/\s+/g, " ");

// --- the sentence itself ---------------------------------------------------------
// The owner's line, its receipt clause scoped to what is signed
// (src/receipt-signing.js; a /ref/ copy, a plain stream and a failed call are not):
// the payment and trust layer leads, and the catalog's size is the
// supporting line, never the lead.
const APPROVED = "Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across x402 and MPP, with signed receipts on successful direct calls.";
ok(LEAD_SENTENCE === APPROVED, "the published lead sentence is the approved line, word for word");
// The receipt clause claims only what is signed (src/receipt-signing.js): a
// settled 200 (so not a failed or charged-failed call, a free or trial answer)
// on a direct route (not a /ref/ copy); a stream that cannot carry its receipt
// gets it fetchable at GET /api/receipt/<token>. No "every" over calls.
ok(/\bsigned receipts on successful direct calls\.$/.test(LEAD_SENTENCE) && !/\bevery\b|\beach one\b/.test(LEAD_SENTENCE), "the receipt clause is scoped to successful direct calls");
ok(!/\d/.test(LEAD_SENTENCE.replace(/x402|Agent402/g, "")) && !/tools|catalog/i.test(LEAD_SENTENCE), "the lead sentence carries no catalog size and no tool count");
ok(SUPPORT_LINE === "500+ ready tools on the same rails.", "the catalog is the supporting line, evergreen 500+");
ok(!/—/.test(LEAD_SENTENCE + CATEGORY_LINE + SUPPORT_LINE), "no em dash in the lead, the category line or the supporting line");
ok(leadSentence({ mpp: false }).includes("paid calls to Agent402, across x402, with signed receipts on successful direct calls.") && !/MPP/.test(leadSentence({ mpp: false })), "with MPP off the sentence offers x402 alone");
ok(leadSentence({ receipts: false }) === "Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402 across x402 and MPP." && !/every paid call/.test(leadSentence({ receipts: false })), "with no signing key the sentence drops the signed-receipt clause and claims no receipt for every call");
ok(!/signed receipt/.test(leadSentence({ mpp: false, receipts: false })) && /across x402\.$/.test(leadSentence({ mpp: false, receipts: false })), "MPP off and receipts off: x402 alone, no receipt clause");
ok(receiptsServed() === false, "control: this offline process loads no signing key, so the served surfaces below render the key-off line");
ok(/^[A-Z][^.]*\.$/.test(CATEGORY_LINE) && !/Agentic Finance|AIFI/.test(CATEGORY_LINE), "the category line is one plain sentence, not the category acronym");
ok(/\bx402 and MPP\b/.test(CATEGORY_LINE) && categoryLine({ mpp: false }) === "Payments and trust for AI agents, over x402." , "the category line names the wires (x402, and MPP only while it is offered)");

// --- home page: the h1 and lede are the owner's three-sentence lead -------------------
// (src/positioning.js LEAD_SENTENCES): the h1 is the first sentence's opening,
// the lede its actions and the fresh-read sentence; then, before the pay doors, how
// a call is paid in plain words (plainPayLine), and under them the pay sentence.
{
  const { LEAD_H1, LEAD_ACTIONS_LINE, LEAD_FRESH, LEAD_TITLE, payLine, plainPayLine } = await import("../src/positioning.js");
  const html = ledgerHomePage("https://agent402.tools", {}, {}, {}, [], { credits: false });
  const h1 = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "";
  ok(pageText(h1).trim() === LEAD_H1, `home h1 is the lead's opening (got "${pageText(h1).trim()}")`);
  ok(LEAD_H1 === "Your AI can read about the world. Agent402 lets it act.", `the lead's opening is the owner's approved headline (got "${LEAD_H1}")`);
  const lede = pageText(stripInlineTags((html.match(/<p class="hm-lede"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "")).replace(/\s+/g, " ").trim();
  ok(lede === `${LEAD_ACTIONS_LINE} ${LEAD_FRESH}`, `home hero lede is the rest of the lead, word for word ("${lede}")`);
  const support = pageText(stripInlineTags((html.match(/<p class="hm-support"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "")).replace(/\s+/g, " ").trim();
  ok(support === `${payLine({ cards: false, mpp: true })}` && html.indexOf('class="hm-support"') > html.indexOf('class="hm-lede"'), `credits off: the pay sentence names the wallet alone ("${support}")`);
  const card = ledgerHomePage("https://agent402.tools", {}, {}, {}, [], { credits: true, connector: false });
  const cardSupport = pageText(stripInlineTags((card.match(/<p class="hm-support"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "")).replace(/\s+/g, " ").trim();
  ok(cardSupport === `${payLine({ cards: true, mpp: true })}`, `credits on sale: the approved pay sentence ("${cardSupport}")`);
  // The line above the pay doors is for a visitor who knows no protocol: it names none, card first while cards are on sale.
  for (const [page, cards] of [[html, false], [card, true]]) {
    const hero = page.slice(page.indexOf("<header"), page.indexOf("</header>"));
    const upToDoors = pageText(stripInlineTags(hero.slice(0, hero.indexOf("hm-paydoors")))).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    ok(upToDoors.includes(plainPayLine({ cards })) && !/\b(x402|MPP|USDC|rails?|protocol|proof-of-work)\b/i.test(upToDoors) && hero.indexOf("over x402 and MPP") > hero.indexOf("hm-paydoors"), `${cards ? "credits on sale" : "credits off"}: no protocol is named before the pay doors, and both are under them`);
  }
  ok(/^500\+ ready tools, many of them free\. Pay for most of the others by card:/.test(plainPayLine({ cards: true })) && !/\bcards?\b|credits/i.test(plainPayLine({ cards: false })), "the plain line is card first, and offers no card while credits are not on sale");
  const noMpp = ledgerHomePage("https://agent402.tools", {}, {}, {}, [], { mpp: false, credits: false });
  const noMppSupport = pageText(stripInlineTags((noMpp.match(/<p class="hm-support"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || "")).trim();
  // The pay line's words stay unlinked (the hero holds few links); the page
  // still reaches the x402 walkthrough (/101) from its menus.
  ok(!/MPP/.test(noMppSupport) && noMppSupport.replace(/\s+/g, " ") === `${payLine({ cards: false, mpp: false })}` && /href="\/101"/.test(noMpp), `with MPP off the pay sentence offers x402 alone, and the page links /101 ("${noMppSupport}")`);
  ok(!/\d+\+? (ready )?tools/.test(pageText(h1)) && !/\d+\+? (ready )?tools/.test((html.match(/<title>([^<]*)<\/title>/) || [])[1] || ""), "neither the h1 nor the title leads with a tool count");
  ok(((html.match(/<title>([^<]*)<\/title>/) || [])[1] || "") === LEAD_TITLE, "the home title is the lead's");
  ok((html.match(/<h1\b/g) || []).length === 1, "the home page has one h1");
  ok(/ledgerHomePage\([^;]*mpp: mppMethodsSummary\(\)\.enabled \}\)/.test(serverSource()), "the \"/\" route passes the MPP switch to the hero");
  ok(/export function ledgerHomePage\([^\n]*\{[^\n]*\bcredits = creditsSalesEnabled\(\), connector = creditsConnectorOn\(\)(?:,[^\n]*)? \} = \{\}\) \{/.test(read("src/ledger-home.js")), "the hero's card wording defaults to the switches that sell it (creditsSalesEnabled, creditsConnectorOn)");
}

// --- machine surfaces ----------------------------------------------------------------
{
  // The short index opens with the front door's lead (src/front-door-copy.js);
  // /llms-full.txt's summary keeps the lead sentence right after it.
  const { frontDoorLead } = await import("../src/front-door-copy.js");
  const llms = llmsTxt("https://example.test", {});
  const summary = (llms.match(/^> (.*)$/m) || [])[1] || "";
  ok(summary.startsWith(frontDoorLead({ mpp: mppMethodsSummary().enabled })), "/llms.txt's summary line opens with the front door's lead (wires from their switch)");
  ok(summary.includes(SUPPORT_LINE), "/llms.txt's summary carries the supporting line");
  const full = (llmsFullTxt("https://example.test", {}).match(/^> (.*)$/m) || [])[1] || "";
  ok(full.startsWith(frontDoorLead({ mpp: mppMethodsSummary().enabled })) && full.includes(` ${leadSentence({ mpp: mppMethodsSummary().enabled, receipts: receiptsServed() })} ${SUPPORT_LINE}`), "/llms-full.txt's summary carries the front door's lead, then the lead sentence (wires and receipts from their switches) and the supporting line");
}
// The MCP copies open with the front door's lead (src/front-door-copy.js; the
// published copies name the card), then the lead sentence and the supporting line.
const { frontDoorLead: FDL } = await import("../src/front-door-copy.js");
const OPEN = `${FDL({ card: true })} ${LEAD_SENTENCE} ${SUPPORT_LINE}`;
ok(HOSTED_DESC.startsWith(OPEN) && STDIO_DESC.startsWith(OPEN), "MCP serverInfo description (hosted and stdio) opens with the front door's lead, then the lead sentence and the supporting line");
for (const [name, fn] of [["hosted", hostedInstructions], ["stdio", stdioInstructions]]) {
  ok(fn("https://example.test").split("\n")[0].startsWith(OPEN), `MCP initialize instructions (${name}) open with the front door's lead, then the lead sentence`);
}
for (const card of [true, false]) {
  const d = mcpServerDescription({ card }), first = hostedInstructions("https://example.test", { card }).split("\n")[0];
  ok(d.startsWith(FDL({ card })) && first.startsWith(FDL({ card })) && /by card/.test(d + first) === card, `hosted description and instructions name the card only with card ${card ? "on" : "off"} (the credits switch on the hosted connector)`);
}
// The hosted connector's copies follow the MPP switch; the published (stdio)
// copies keep both wires.
for (const mpp of [true, false]) {
  for (const receipts of [true, false]) {
    const d = mcpServerDescription({ mpp, receipts });
    ok(d.startsWith(`${FDL({ card: true, mpp })} ${leadSentence({ mpp, receipts })}`) && (mpp ? /x402 and MPP/.test(d) : !/MPP/.test(d)) && /signed receipt/.test(d) === receipts, `hosted serverInfo description with MPP ${mpp ? "on" : "off"}, receipts ${receipts ? "on" : "off"}: ${mpp ? "both wires" : "x402 alone"}, receipt clause ${receipts ? "present" : "absent"}`);
    const first = hostedInstructions("https://example.test", { mppOffered: mpp, receipts }).split("\n")[0];
    ok(first.startsWith(`${FDL({ card: true, mpp })} ${leadSentence({ mpp, receipts })}`) && (mpp || !/MPP/.test(first)) && /signed receipt/.test(first) === receipts, `hosted initialize instructions with MPP ${mpp ? "on" : "off"}, receipts ${receipts ? "on" : "off"} open with that lead sentence`);
  }
}
{
  // The task table rides under the lead: the first line is the lead word for
  // word with or without it (control: the table is really in the copy).
  const rows = [{ task: "turn a PDF into markdown", slug: "pdf-to-markdown", price: "$0.01" }];
  const withT = hostedInstructions("https://example.test", { tasks: rows }).split("\n"), without = hostedInstructions("https://example.test").split("\n");
  ok(withT[0] === without[0] && withT[0].startsWith(OPEN) && withT[1] === "I need to:" && !without.includes("I need to:"), "the hosted initialize task table sits under the lead and leaves the lead line unchanged");
}
ok(mcpServerDescription() === HOSTED_DESC && HOSTED_DESC === STDIO_DESC, "the default description is the published one, identical to the stdio package's");
{
  const src = read("src/mcp-http.js");
  ok(/description: (?:directory \? ownNames\(DIRECTORY_SERVER_DESCRIPTION\) : )?(?:ownNames\()?(?:plainText\()?mcpServerDescription\(\{ mpp: payWires \? Boolean\(payWires\.mpp\) : mppMethodsSummary\(\)\.enabled, receipts: receiptsServed\(\), stock: stockQuoteEnabled\(\), card: creditsSalesEnabled\(\) \}\)/.test(src), "the hosted connector's description reads the mount's pay wires (the MPP switch without them), the receipt switch and the credits switch");
  // The initialize lead names MPP from the mount's own pay wires (the boot's
  // account, src/connector-pay.js), and from the MPP switch on a mount given none.
  ok(/mppOffered: payWires \? Boolean\(payWires\.mpp\) : mppMethodsSummary\(\)\.enabled, receipts: receiptsServed\(\)(?:, tasks: taskTableRows\(catalog\))? \}/.test(src), "the hosted connector's initialize lead reads the mount's pay wires (the MPP switch without them) and the receipt switch");
  ok(/import \{ leadSentence, SUPPORT_LINE \} from "\.\/positioning\.js";/.test(src) && /positioning: `\$\{leadSentence\(\{ mpp: mppMethodsSummary\(\)\.enabled, receipts: receiptsServed\(\) \}\)\} \$\{SUPPORT_LINE\} /.test(src), "hosted server.describe positioning opens with the lead sentence for the MPP and receipt switches, then the supporting line, read from the module");
  const stdio = read("mcp/index.js");
  const lines = stdio.match(/positioning: `[^`]*`/g) || [];
  ok(lines.length >= 2 && lines.every((l) => l.startsWith(`positioning: \`${OPEN} `)), `stdio server.describe positioning (both aliases) opens with the front door's lead, the lead sentence and the supporting line (${lines.length} payloads)`);
}

// --- READMEs and package descriptions ------------------------------------------------
for (const p of ["README.md", "mcp/README.md", "client/README.md", "tollbooth/README.md", "openclaw/README.md"]) {
  const top = mdText(read(p).slice(0, 3000));
  ok(top.includes(LEAD_SENTENCE), `${p} carries the lead sentence near the top`);
  ok(!/catalog of 500\+/.test(top) && /500\+ ready tools/.test(top) && top.indexOf("500+ ready tools") > top.indexOf(LEAD_SENTENCE), `${p}: the catalog's size follows the lead sentence as a supporting line`);
}
// The front door's lead (src/front-door-copy.js) opens the first screen of the
// README, the wiki home and the buyer package READMEs, word for word, ahead of
// the lead sentence. A markdown file cannot read the credits switch: its pay
// sentence names the card, which an MPP card payment and the card reports
// offer whatever that switch says.
{
  const { frontDoorLead } = await import("../src/front-door-copy.js");
  const want = frontDoorLead({ card: true, mpp: true });
  for (const p of ["README.md", "wiki/Home.md", "mcp/README.md", "client/README.md"]) {
    const top = mdText(read(p).slice(0, 3000));
    ok(top.includes(want) && top.indexOf(want) < top.indexOf(LEAD_SENTENCE), `${p} opens with the front door's lead, ahead of the lead sentence`);
  }
}
ok(!/\d/.test(read("README.md").split("\n")[0].replace(/Agent402/g, "")), "the README H1 names no count");
for (const p of ["package.json", "mcp/package.json"]) {
  const d = JSON.parse(read(p)).description || "";
  // agent402-mcp's npm description opens with the front door's lead in short
  // form (npm cuts at 255 characters), then the lead sentence.
  const short = p === "mcp/package.json" ? "Agentic Finance MCP server: your AI acts on live pages, market data, barcodes, images and voice, paid per call by card or over x402 and MPP. " : "";
  ok(d.includes(LEAD_SENTENCE) && d.startsWith(short) && d.indexOf(LEAD_SENTENCE) < short.length + 40, `${p} description leads with ${short ? "the front door's short lead, then " : ""}the lead sentence`);
}

// The changelog says where the sentence is: the package READMEs in this
// repository; the registry pages change only with a package release.
for (const file of ["CHANGELOG.md", "src/changelog.js"]) {
  const text = read(file).replace(/\s+/g, " ");
  const entry = (text.match(/One lead sentence describes Agent402 on (.*?)\.(?=\s|"|$)/i) || [])[1] || "";
  ok(entry.includes("package READMEs in the repository") && !/package pages/.test(entry), `${file}: the lead-sentence entry names the repository READMEs, not the package pages ("${entry}")`);
  ok(/payment and trust layer for agent(?:ic)? commerce/.test(text), `${file}: an entry records the payment and trust layer lead`);
}
// The registry entry and package descriptions lead with the layer, not the count.
{
  const reg = JSON.parse(read("mcp/server.json")).description;
  ok(reg === mcpShortDescription() && /^Agentic Finance: your AI acts on live pages/.test(reg) && reg.length <= 100 && !/\d+\+? (agent |ready )?tools/.test(reg), `mcp/server.json description is the front door's short lead, no tool count, 100 characters at most (${reg.length})`);
}

// /company names the product it operates in its title and h1, and the wires in its description.
{
  const { companyPage } = await import("../src/company.js");
  const html = companyPage("https://agent402.tools");
  const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
  const h1 = pageText((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "").trim();
  const desc = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  ok(/Havok Holdings LLC/.test(title) && /Agent402/.test(title) && /Havok Holdings LLC/.test(h1) && /Agent402/.test(h1), `/company title and h1 name the company and Agent402 ("${title}" / "${h1}")`);
  ok(/payment and trust layer for agentic commerce/.test(desc), "/company description states the layer");
  // The wires follow the MPP switch, as the home h1 does.
  const keep = process.env.MPP_SECRET_KEY;
  const descOf = () => (companyPage("https://agent402.tools").match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  const sellOf = () => (companyPage("https://agent402.tools").match(/paid with [^.]*USDC over ([^.]*)\./) || [])[1] || "";
  process.env.MPP_SECRET_KEY = "test-mpp-secret";
  const on = descOf(), sellOn = sellOf();
  delete process.env.MPP_SECRET_KEY;
  const off = descOf(), sellOff = sellOf();
  if (keep === undefined) delete process.env.MPP_SECRET_KEY; else process.env.MPP_SECRET_KEY = keep;
  ok(/over x402 and MPP,/.test(on) && /over x402,/.test(off) && !/MPP/.test(off), `/company names MPP only while MPP is offered ("${off.slice(0, 120)}")`);
  ok(sellOn === "x402 and MPP" && sellOff === "x402", `/company's "What we sell" row names MPP only while MPP is offered ("${sellOn}" / "${sellOff}")`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
