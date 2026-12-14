#!/usr/bin/env node
// The card path on the first screen of the front-door pages, read from the
// switch that sells it.
//
// First screen: the HTML inside <main> before the fold marker
// (src/positioning.js FOLD_MARKER, `<!--a402:fold-->`). Each page below writes
// it once, where its opening block ends: the home page after the hero
// (<header>), /start after the lead and the phone's first action, /pricing
// after its head section (before the two plans), a tool page after the price
// line, the meta row and the connector address (before Details). The site nav
// sits outside <main>, so a nav link never stands in for the page's own path.
//
// Two FREE_MODE boots of this tree on port 0:
//   - credits on sale with the connector sign-in on: the first screen of /,
//     /start, /pricing and /tools/render offers card (a link to /credits or the
//     credits connector, and card wording); the home page shows both doors
//     ("Pay by card", "Pay from a wallet") and names the connector sign-in;
//     the tool page's price line says card or wallet and gives the credits
//     connector address to paste.
//   - credits not on sale (control): no card wording and no credits link on any
//     of those first screens; the home page keeps the wallet door alone and the
//     tool page gives the hosted connector address.
// Offline first: the three approved sentences word for word, the card-aware
// helper on every switch pair, the home page's actions linked to listed tools,
// and the connector sign-in named only while it is on.
//
//   node scripts/test-front-door-card-path.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { pageText } from "./lib/html-text.js";
import {
  LEAD_SENTENCES, LEAD_H1, LEAD_TITLE, LEAD_ACTION_LINKS, CONNECTOR_SIGN_IN_LINE, PAY_BY_CARD_DOOR, PAY_FROM_WALLET_DOOR,
  FOLD_MARKER, leadForSurface, payLine,
} from "../src/positioning.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

/** The first screen: inside <main>, before the fold marker; null when either is missing. */
function firstScreen(html) {
  const s = String(html);
  const main = s.search(/<main\b/i);
  if (main < 0) return null;
  const fold = s.indexOf(FOLD_MARKER, main);
  if (fold < 0) return null;
  return s.slice(main, fold);
}
/** Card wording a first screen may carry only while credits are on sale. */
const CARD_WORDS = /\bPay by card\b|\bby card\b|\bcard credits\b|\bBuy credits\b|\bcard or x402\b/i;
/** A link that sells or spends credits: the credits page or the credits connector. */
const CARD_LINK = /href="[^"]*\/credits(?:[#?"][^"]*)?"|\/mcp\/credits\b/;
const textOf = (html) => pageText(html).replace(/\s+/g, " ");

// --- offline: the approved lead and the helper -------------------------------------
{
  const APPROVED = [
    "Your AI can read about the world. Agent402 lets it act: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time.",
    "Live data comes straight from its source, with the time it was read.",
    "Pay per call by card, or from a wallet over x402 and MPP.",
  ];
  ok(LEAD_SENTENCES.length === 3 && LEAD_SENTENCES.every((s, i) => s === APPROVED[i]), "the three lead sentences are the approved ones, word for word");
  ok(LEAD_SENTENCES.every((s) => !/[—–]/.test(s)) && !/plain (English|language)/i.test(LEAD_SENTENCES.join(" ")), "no em dash and no banned phrase in the lead");
  ok(APPROVED[0].startsWith(LEAD_H1.replace(/\.$/, "")) && LEAD_TITLE.length <= 60 && /^Agent402: /.test(LEAD_TITLE), `the h1 is the first sentence's opening and the title fits 60 characters (${LEAD_TITLE.length})`);
  for (const cards of [true, false]) for (const connector of [true, false]) for (const mpp of [true, false]) {
    const l = leadForSurface({ cards, connector, mpp });
    const tag = `cards ${cards}, connector ${connector}, MPP ${mpp}`;
    ok(CARD_WORDS.test(l.text) === cards && l.card === cards, `${tag}: card wording only while credits are on sale`);
    ok(l.connector === (cards && connector) && (l.connectorLine === CONNECTOR_SIGN_IN_LINE) === (cards && connector), `${tag}: the connector sign-in is named only while credits are on sale and the sign-in is on`);
    ok(/x402/.test(l.pay) && /MPP/.test(l.pay) === mpp && l.pay === payLine({ cards, mpp }), `${tag}: the pay sentence names the wires offered (${l.pay})`);
    ok(l.sentences[0] === APPROVED[0] && l.sentences[1] === APPROVED[1], `${tag}: the first two sentences never change`);
  }
  ok(leadForSurface({ cards: true, connector: true }).pay === APPROVED[2] && leadForSurface({ cards: false }).pay === "Pay per call from a wallet over x402 and MPP.", "card on: the approved third sentence; off: the wallet wording");

  const { ledgerHomePage } = await import("../src/ledger-home.js");
  const catalog = Object.fromEntries(LEAD_ACTION_LINKS.map(({ slug }) => [`GET /api/${slug}`, { slug, name: slug, category: "data", price: "$0.01", description: slug, tags: [] }]));
  const home = (o) => firstScreen(ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { receipts: false, ...o }));
  const on = home({ credits: true, connector: true }), signOff = home({ credits: true, connector: false }), off = home({ credits: false, connector: false });
  ok(on && signOff && off, "offline: the home page writes the fold marker inside <main>");
  const acts = [...(off || "").matchAll(/<a class="hm-act" data-slug="([^"]+)" href="\/tools\/([^"]+)"/g)];
  ok(acts.length >= 2 && acts.length <= 3 && acts.every((m) => m[1] === m[2]), `the hero links two or three example actions to their tool pages, no more (${acts.map((m) => m[1]).join(", ")})`);
  ok(!/company-financials|image-ocr/.test(on + off), "the hero promotes neither company-financials nor image-ocr");
  const partial = firstScreen(ledgerHomePage("https://agent402.tools", { "GET /api/render": catalog["GET /api/render"] }, {}, {}, [], { credits: false }));
  ok((partial.match(/class="hm-act"/g) || []).length === 1 && textOf(partial).includes("decode a barcode"), "an action whose tool is not listed stays plain text");
  ok(textOf(on).includes(CONNECTOR_SIGN_IN_LINE) && !textOf(signOff).includes(CONNECTOR_SIGN_IN_LINE) && !/\/start#apps/.test(signOff) && CARD_LINK.test(signOff), "offline: credits on with the sign-in off: the card door, with no connector sign-in");
}

// --- booted: the served pages, credits on and off -----------------------------------
const PAGES = ["/", "/start", "/pricing", "/tools/render"];
const ENV = { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" };
async function readPages(label, env) {
  const srv = await bootServer({ stores: `front-door-card-${label}`, env: { ...ENV, ...env } });
  try {
    const out = {};
    for (const p of PAGES) {
      const r = await fetch(`${srv.url}${p}`);
      out[p] = { status: r.status, html: await r.text() };
    }
    return out;
  } finally { await srv.stop(); }
}

const onPages = await readPages("on", { CREDITS_SALES: "on", MCP_OAUTH: "on" });
const offPages = await readPages("off", { CREDITS_SALES: "", MCP_OAUTH: "" });
for (const p of PAGES) {
  for (const [label, pages] of [["on", onPages], ["off", offPages]]) {
    const { status, html } = pages[p];
    ok(status === 200, `${p} (credits ${label}) answers 200 (${status})`);
    ok(html.split(FOLD_MARKER).length === 2, `${p} (credits ${label}) writes the fold marker once`);
  }
  const on = firstScreen(onPages[p].html) || "", off = firstScreen(offPages[p].html) || "";
  ok(CARD_LINK.test(on) && CARD_WORDS.test(textOf(on)), `${p}: credits on sale: the first screen offers card (${(textOf(on).match(CARD_WORDS) || ["none"])[0]})`);
  ok(off.length > 0 && !CARD_LINK.test(off) && !CARD_WORDS.test(textOf(off)), `${p}: control, credits not on sale: no card wording or credits link on the first screen (${(textOf(off).match(CARD_WORDS) || ["none"])[0]})`);
}
{
  const on = textOf(firstScreen(onPages["/"].html)), off = textOf(firstScreen(offPages["/"].html));
  ok(on.includes(PAY_BY_CARD_DOOR) && on.includes(PAY_FROM_WALLET_DOOR) && on.indexOf(PAY_BY_CARD_DOOR) < on.indexOf(PAY_FROM_WALLET_DOOR), "home, credits on: the card door, then the wallet door");
  ok(on.includes(CONNECTOR_SIGN_IN_LINE), "home, credits and the sign-in on: the card door names the connector sign-in");
  ok(!off.includes(PAY_BY_CARD_DOOR) && off.includes(PAY_FROM_WALLET_DOOR) && !off.includes(CONNECTOR_SIGN_IN_LINE), "home, credits off: the wallet door alone");
  ok(on.startsWith(LEAD_H1) || on.includes(LEAD_H1), "home: the h1 is the lead");
  // The doors are marked for the card funnel's door step (assets/js/home-hero.js),
  // and the wallet door also offers the local install that pays other sellers.
  const fsOn = firstScreen(onPages["/"].html), fsOff = firstScreen(offPages["/"].html);
  ok(/data-a402-door="card"[^>]*href="\/credits"/.test(fsOn) && !/data-a402-door="card"/.test(fsOff), "home: the card door is marked for the funnel only while credits are on sale");
  ok([fsOn, fsOff].every((h) => /data-a402-door="wallet"[^>]*href="\/start"/.test(h) && /data-a402-door="local" href="\/start#local-wallet"/.test(h)), "home: the wallet door is marked and links the local install's section, credits on and off");
  ok([onPages["/start"].html, offPages["/start"].html].every((h) => /id="local-wallet"/.test(h) && /pay\.fetch/.test(h)), "/start: the local install's section is there, credits on and off");
  ok(/<title>Agent402: let your AI act on the world, one call at a time<\/title>/.test(onPages["/"].html), "home: the title is the lead's");
  const t = firstScreen(onPages["/tools/render"].html), tOff = firstScreen(offPages["/tools/render"].html);
  ok(/<a class="tp-card-path" href="\/credits"[^>]*>card<\/a> or x402/.test(t) && !/tp-card-path/.test(tOff) && /USDC via x402/.test(textOf(tOff)), "tool page: the price line offers card (linked to /credits) or a wallet over x402 only while credits are on sale; x402 stays named either way");
  // A one-address block marks its seams with <wbr> (codeBlock's urlSeams, ledger-chrome.js): read the address without them.
  const seamless = (h) => h.replace(/<wbr>/g, "");
  ok(/data-name="the connector address"[\s\S]*?<pre>[^<]*\/mcp\/credits<\/pre>/.test(seamless(t)) && /data-name="the connector address"[\s\S]*?<pre>[^<]*\/mcp<\/pre>/.test(seamless(tOff)), "tool page: the address to paste is the credits connector while the sign-in is on, else the hosted connector");
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
