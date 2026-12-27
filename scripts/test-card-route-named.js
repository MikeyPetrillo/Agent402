#!/usr/bin/env node
// A person with a card and no wallet can pay for most paid tools (a prepaid
// credits key, src/credits.js). So no public page or README may say, or
// imply, that a paid tool needs a wallet without naming the card route
// beside it. Offline.
//
// What is read: the READMEs (root, the MCP package, the client, every adapter,
// the model provider), the plugin and skill files, the wiki, the install
// guides, and the source of the page modules a buyer reads (start, quick
// start, how to pay, docs, home, tool pages, the skill sheet, the agent front
// door, the MCP package's own texts).
//
// The rule, per finding: a sentence that says a wallet is needed ("needs a
// wallet", "requires a funded wallet", "asks for a wallet key", "wallet
// required", "wallet-only") must have the card route (card, credits, a402_,
// a credits key variable) nearby: in the same paragraph or the one before or
// after it in markdown, within a few lines in a module's source.
//
// ALLOWED is the short reviewed list of places that are wallet-only in fact:
// each names the file, a phrase of the passage and the reason. An entry that
// no longer matches anything fails the run, so the list cannot go stale.
//
//   node scripts/test-card-route-named.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the rule ---------------------------------------------------------------
const WALLET_WORD = String.raw`(?:(?:new|own|funded|crypto|USDC|EVM|Base|Solana|x402|local|spending)\s+)*wallet(?:\s+(?:key|client|payment))?\b`;
const NEEDS = [
  new RegExp(String.raw`\b(?:requires?|required|requiring|needs?|needing|must\s+have)\s+(?:a|an|your|its|the|their)\s+${WALLET_WORD}`, "gi"),
  // "asks for a wallet" says a wallet is needed; "setup asks for the wallet key" says what a wallet command does.
  /\basks?\s+for\s+(?:a|an|your)\s+(?:(?:new|own|funded|crypto|USDC)\s+)*wallet\b(?!\s+key|\s+address|\x27s)/gi,
  /\bwallet(?:\s+key)?\s+(?:is\s+|are\s+)?(?:required|needed)\b/gi,
  /\bwallet-only\b/gi,
  /\bpaid tools? (?:are |is )?(?:paid|settled?) (?:per call )?(?:in USDC )?(?:from|with) (?:a|your) (?:crypto )?wallet\b/gi,
];
// "no wallet needed", "whether a wallet is needed", "does not need a wallet".
const NEGATED = /\b(?:no|not|never|without|neither|whether|nor|n't)\b[^.;:!?\n]{0,24}$/i;
const CARD = /\bcards?\b|\bcredits?\b|a402_|creditsKey|credits_key|CREDITS_KEY/i;

/** The wallet-needed phrases in one passage, negations left out. */
export function walletNeeds(text) {
  const found = [];
  for (const re of NEEDS) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(text));) {
      if (NEGATED.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
      found.push({ at: m.index, phrase: m[0] });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Markdown: paragraphs (blank-line blocks); a finding's window is its block and its two neighbors. */
export function findingsInMarkdown(text) {
  const blocks = text.split(/\n[ \t]*\n/);
  const out = [];
  blocks.forEach((b, i) => {
    const needs = walletNeeds(b);
    if (!needs.length) return;
    const near = [blocks[i - 1] || "", b, blocks[i + 1] || ""].join("\n");
    if (CARD.test(near)) return;
    out.push({ phrase: needs[0].phrase, passage: b.replace(/\s+/g, " ").trim() });
  });
  return out;
}

/** A module's source: line by line, comments left out; the window is SOURCE_WINDOW lines each way. */
const SOURCE_WINDOW = 4;
export function findingsInSource(text) {
  const lines = text.split("\n");
  const isComment = (l) => /^\s*(?:\/\/|\/\*|\*)/.test(l);
  const out = [];
  lines.forEach((l, i) => {
    if (isComment(l)) return;
    const needs = walletNeeds(l);
    if (!needs.length) return;
    const near = lines.slice(Math.max(0, i - SOURCE_WINDOW), i + SOURCE_WINDOW + 1).filter((x) => !isComment(x)).join("\n");
    if (CARD.test(near)) return;
    out.push({ phrase: needs[0].phrase, passage: l.replace(/\s+/g, " ").trim() });
  });
  return out;
}

// ---- controls: the rule catches a bad line and passes a good one ----------------
{
  const bad = ["Tools that reach the network or a model ask for a wallet.", "Paid tools need a funded wallet.", "This tool requires a USDC wallet.", "A wallet is required for paid tools.", "It is wallet-only.", "Paid tools are paid per call in USDC from a crypto wallet."];
  for (const b of bad) ok(findingsInMarkdown(b).length === 1 && findingsInSource(`const s = "${b}";`).length === 1, `control: caught with no card route nearby: "${b}"`);
  const good = [
    "Paid tools need a credits key bought by card, or a funded wallet.",
    "Paid tools need a funded wallet.\n\nNo wallet? Buy prepaid credits by card at /credits.",
    "The free tier needs no wallet.", "No wallet is needed.", "It says whether a wallet is needed.", "A free tool does not need a wallet.",
    "A wallet with no USDC stops at the payment.",
  ];
  for (const g of good) ok(findingsInMarkdown(g).length === 0, `control: passes: "${g.replace(/\n+/g, " / ")}"`);
  ok(findingsInMarkdown("Paid tools need a funded wallet.\n\nOther text.\n\nMore text.\n\nBuy credits by card.").length === 1, "control: a card route three paragraphs away is not nearby");
  ok(findingsInSource('// paid tools need a wallet\nconst a = 1;').length === 0, "control: a code comment is not public copy");
  ok(findingsInSource(`const a = "paid tools need a wallet";\n${"\n".repeat(SOURCE_WINDOW + 1)}const b = "by card";`).length === 1, `control: in source, a card route more than ${SOURCE_WINDOW} lines away is not nearby`);
}

// ---- what is read -------------------------------------------------------------
const mdIn = (dir) => {
  const out = [];
  const walk = (d) => { for (const f of readdirSync(join(ROOT, d))) { const p = `${d}/${f}`; if (f === "node_modules") continue; if (statSync(join(ROOT, p)).isDirectory()) walk(p); else if (f.endsWith(".md")) out.push(p); } };
  if (existsSync(join(ROOT, dir))) walk(dir);
  return out;
};
const MARKDOWN = [
  "README.md", "llms-install.md", "mcp/README.md", "client/README.md", "openclaw/README.md",
  ...readdirSync(join(ROOT, "adapters")).map((a) => `adapters/${a}/README.md`),
  ...mdIn("plugins"), ...mdIn("skills"), ...mdIn("wiki"), ...mdIn("examples"),
  "docs/base-mcp-plugin.md", "docs/cloudflare-agents.md",
].filter((f) => existsSync(join(ROOT, f)));
const SOURCES = [
  "src/start-page.js", "src/quickstart.js", "src/how-to-pay.js", "src/how-to-call.js", "src/ledger-docs.js", "src/ledger-home.js",
  "src/pages.js", "src/skill-md.js", "src/x402-101.js", "src/why.js", "src/front-door-copy.js", "src/front-door.js",
  "src/payment-guide.js", "src/no-wallet-paths.js", "src/get-a-wallet.js", "src/positioning.js", "src/aws-start-page.js",
  "src/agentic-finance.js", "src/grok-build-page.js", "src/integration-pages.js", "src/guides.js", "src/glossary.js", "src/speech-page.js",
  "src/learn.js", "src/webhooks.js", "src/connector-pay.js", "src/platform-integrations.js", "src/sell.js",
  "src/mcp-http.js", "src/mcp-flagship.js", "mcp/index.js", "mcp/init.js", "mcp/settings.js",
].filter((f) => existsSync(join(ROOT, f)));
ok(MARKDOWN.length >= 80 && SOURCES.length >= 20, `reads ${MARKDOWN.length} markdown files and ${SOURCES.length} modules`);

// ---- the reviewed list of wallet-only places ------------------------------------
// { file, has (a phrase of the passage), why }. Keep it short: a passage that
// can name the card route should name it instead of being listed here.
const ALLOWED = JSON.parse(readFileSync(join(ROOT, "scripts", "card-route-allowed.json"), "utf8"));
ok(Array.isArray(ALLOWED) && ALLOWED.every((a) => a.file && a.has && a.why && a.why.length >= 20), `the reviewed list has ${ALLOWED.length} entries, each with a file, a phrase and a reason`);
ok(ALLOWED.length <= 40, `the reviewed list is short (${ALLOWED.length}, at most 40)`);
const used = new Set();

let unlisted = 0;
for (const [files, find] of [[MARKDOWN, findingsInMarkdown], [SOURCES, findingsInSource]]) {
  for (const f of files) {
    for (const hit of find(readFileSync(join(ROOT, f), "utf8"))) {
      const i = ALLOWED.findIndex((a) => a.file === f && hit.passage.includes(a.has));
      if (i >= 0) { used.add(i); continue; }
      unlisted++;
      ok(false, `${f}: "${hit.phrase}" with no card route nearby: ${hit.passage.slice(0, 220)}`);
    }
  }
}
ok(unlisted === 0, `no page or README says a wallet is needed without the card route nearby (${unlisted} found)`);
const stale = ALLOWED.filter((_, i) => !used.has(i));
ok(stale.length === 0, `every entry of the reviewed list still matches a passage (stale: ${stale.map((a) => `${a.file}: ${a.has}`).join(" | ") || "none"})`);

console.log(`\ntest-card-route-named: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
