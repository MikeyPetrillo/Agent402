#!/usr/bin/env node
// In every quick start, the card route comes before the wallet route: a
// reader with a card and no wallet meets the way they can pay first. Offline.
//
// Read: the root README (from its top to "## Receipts and verification", and
// its "Run it yourself" section), the MCP package README's Quick start, the
// client README (from its top to "## When a call fails"), and the /quickstart
// and /start pages rendered with credits on sale.
//
// "The card route" is the first mention of paying by card or with a credits
// key. "The wallet route" is the first mention of a wallet as a way to pay: a
// phrase that says no wallet is needed ("no wallet", "without a wallet") is
// not one.
//
//   node scripts/test-card-route-order.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-guards-table.js"; // a complete guards table, so CREDITS_SALES decides
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const NO_WALLET = /\b(?:no|without(?: a)?|with no|needs? no|nor a|not hold a|never needs? a|instead of a)\s+(?:crypto\s+)?wallet\b|\bwallet-less\b|\bno wallet\b/gi;
const CARD = /\bby card\b|\bcard credits\b|\bcredits key\b|\bprepaid credits\b|AGENT402_CREDITS_KEY|creditsKey|a402_/i;
const WALLET = /\bwallet\b|\bAGENT_KEY\b|@x402\/fetch|\bx402Client\b|\bmppx\b/i;

/** Where each route is first named in a text; -1 when it is not. */
export function routeOrder(text) {
  const t = String(text).replace(NO_WALLET, (m) => " ".repeat(m.length));
  const card = t.search(CARD), wallet = t.search(WALLET);
  return { card, wallet, cardFirst: card >= 0 && (wallet < 0 || card < wallet) };
}
const htmlText = (html) => {
  const main = html.slice(Math.max(0, html.search(/<h1\b/i)));
  return main.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<footer[\s\S]*$/i, " ").replace(/<[^>]+>/g, " ").replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
};
const between = (text, from, to) => {
  const a = from ? text.indexOf(from) : 0;
  if (a < 0) return "";
  const b = to ? text.indexOf(to, a + (from ? from.length : 0)) : -1;
  return text.slice(a, b < 0 ? undefined : b);
};

// ---- controls ---------------------------------------------------------------
ok(routeOrder("Free, no wallet. Paid by card with a credits key. Paid from a wallet.").cardFirst, "control: free, card, wallet is card first (a no-wallet phrase is not the wallet route)");
ok(!routeOrder("Free, no wallet. Paid tools need a funded wallet. Or pay by card.").cardFirst, "control: wallet before card is caught");
ok(!routeOrder("Free, no wallet. Set AGENT_KEY to pay.").cardFirst, "control: a quick start with no card route is caught");
ok(!routeOrder("Install @x402/fetch and sign. A credits key also works.").cardFirst, "control: a wallet client named before the card is caught");

// ---- the READMEs ----------------------------------------------------------------
const check = (name, text) => {
  const o = routeOrder(text);
  ok(text.length > 200, `${name}: the section is found (${text.length} characters)`);
  ok(o.cardFirst, `${name}: the card route (at ${o.card}) comes before the wallet route (at ${o.wallet})`);
};
{
  const readme = read("README.md");
  check("README.md, the opening", between(readme, null, "## Receipts and verification"));
  check("README.md, Run it yourself", between(readme, "## Run it yourself", "## Pay per call from a wallet"));
  const mcp = read("mcp/README.md");
  const qs = mcp.match(/^## Quick ?start[^\n]*\n/im);
  ok(Boolean(qs), "mcp/README.md has a Quick start section");
  if (qs) {
    const rest = mcp.slice(qs.index + qs[0].length);
    const end = rest.search(/^## /m);
    const section = end < 0 ? rest : rest.slice(0, end);
    check("mcp/README.md, Quick start", section);
    const free = section.search(/\bfree\b/i), o = routeOrder(section);
    ok(free >= 0 && free < o.card, `mcp/README.md, Quick start: free comes first, then the card, then the wallet (free at ${free})`);
    ok(/claude mcp add[^\n]*AGENT402_CREDITS_KEY/.test(section), "mcp/README.md, Quick start: the copy-paste line for a card user is there (claude mcp add ... AGENT402_CREDITS_KEY)");
  }
  const client = read("client/README.md");
  check("client/README.md, to its failure section", between(client, null, "## When a call fails"));
  const cardAt = client.indexOf("## Paid tools with no wallet: a credits key"), walletAt = client.indexOf("## Paid tools from a wallet");
  ok(cardAt > 0 && walletAt > cardAt, "client/README.md: the card section comes before the wallet section");
}

// ---- the pages, with credits on sale ------------------------------------------------
process.env.CREDITS_SALES = "on";
{
  const { quickstartPage } = await import("../src/quickstart.js");
  const { startPage } = await import("../src/start-page.js");
  const { howToPayPage } = await import("../src/how-to-pay.js");
  const BASE = "https://agent402.tools";
  check("/quickstart", htmlText(quickstartPage(BASE)));
  for (const connector of [true, false]) check(`/start (credits connector ${connector ? "on" : "off"})`, htmlText(startPage(BASE, {}, { credits: true, connector })));
  const pay = howToPayPage(BASE, {});
  ok(pay.indexOf('id="credits"') > 0 && pay.indexOf('id="credits"') < pay.indexOf('id="x402"'), "/how-to-pay: the credits section comes before the x402 section while credits are on sale");
  check("/how-to-pay", htmlText(pay));
  delete process.env.CREDITS_SALES;
  const off = howToPayPage(BASE, {});
  ok(off.indexOf('id="x402"') > 0 && off.indexOf('id="x402"') < off.indexOf('id="credits"'), "control: with credits not on sale, /how-to-pay keeps the wallet rails first");
}

console.log(`\ntest-card-route-order: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
