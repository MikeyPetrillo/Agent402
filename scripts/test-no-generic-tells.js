// The site carries none of four stock decorations: a status dot that pulses
// forever, a frosted (blurred, see-through) menu bar, a glow canvas behind the
// home headline, and a note box marked by a thick accent stripe down its left
// edge. Each was removed on purpose; this suite keeps them from coming back.
//
// What is left alone on purpose: blockquotes in the docs and the blog keep
// their left rule, and the directory table keeps the edge on our own rows
// (it marks whose rows they are).
//
// Offline: renders the shell and the pages; no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ledgerShell, ledgerFooterCompact } from "../src/ledger-chrome.js";
import { ledgerHomePage } from "../src/ledger-home.js";
import { ledgerLeaderboardPage } from "../src/ledger-leaderboard.js";
import { standingBand } from "../src/standing.js";
import { LEGAL_SUMMARY_CSS } from "../src/legal-summary.js";
import { playgroundPage } from "../src/playground.js";
import { x402101Page } from "../src/x402-101.js";
import { whatIsX402Page } from "../src/what-is-x402.js";
import { ACCOUNT_CSS } from "../src/credits-account-page.js";
import { CREDITS_CSS } from "../src/credits-page.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const BASE = "https://agent402.tools";
const catalog = {
  "POST /api/hash": { name: "Hash", slug: "hash", category: "encoding", price: "$0.001", description: "Hash text", tags: [] },
  "POST /api/search": { name: "Web search", slug: "search", category: "search", price: "$0.01", description: "Search the web", tags: [] },
};
const snapshot = { leaderboard: [{ name: "seller-one.example", totalUsd: 12.5, callsSettled: 40, uniqueBuyers: 3 }], windowLabel: "7d", totalSellers: 1 };

const shell = ledgerShell({ title: "t", description: "d", canonical: `${BASE}/p`, baseUrl: BASE, activePath: "/p", body: ledgerFooterCompact() });
const home = ledgerHomePage(BASE, catalog, {}, snapshot, []);
const board = ledgerLeaderboardPage(BASE, snapshot, {});

/** The declarations of the first CSS rule whose whole selector is `selector`
 *  (a rule that starts its line or follows another rule; not a descendant or grouped selector). */
const rule = (css, selector) => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|[}\\n])[ \\t]*${esc}\\s*\\{([^}]*)\\}`).exec(css);
  return m ? m[1] : null;
};
/** Every inline style and CSS rule body in `html` that draws a round dot. */
const dots = (html) => [
  ...[...html.matchAll(/style="([^"]*)"/g)].map((m) => m[1]),
  ...[...html.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]),
].filter((s) => /border-radius:\s*50%/.test(s) && /(?:^|[;\s])width:\s*[0-9.]+px/.test(s) && parseFloat(/(?:^|[;\s])width:\s*([0-9.]+)px/.exec(s)[1]) <= 10);
const STRIPE = /border-left:\s*[2-9](?:\.\d+)?px/;

// --- 1. status dots stand still ----------------------------------------------
{
  const live = rule(shell, ".ml-live-dot");
  ok(live !== null, "the shell styles the menu's live dot");
  ok(live !== null && !/animation/.test(live), "the menu's live dot has no animation");
  ok(/class="ml-live-dot"/.test(shell), "the menu still draws its live dot");
  for (const [name, html] of [["the shell", shell], ["the home page", home], ["the leaderboard", board]]) {
    const found = dots(html);
    ok(found.length > 0, `${name} draws at least one small round dot (the check has something to read)`);
    const moving = found.filter((s) => /animation\s*:/.test(s) && !/animation\s*:\s*none/.test(s));
    ok(moving.length === 0, `${name}: no small round dot is animated${moving.length ? ` (found: ${moving[0].slice(0, 140)})` : ""}`);
  }
  for (const [name, html] of [["the shell", shell], ["the home page", home], ["the leaderboard", board]]) {
    ok(!/ml-pulse/.test(html), `${name} names no pulse keyframes`);
  }
}

// --- 2. the menu bar is solid -------------------------------------------------
{
  const nav = rule(shell, ".mlc-nav");
  ok(nav !== null, "the shell styles the menu bar");
  ok(nav !== null && !/backdrop-filter/.test(nav), "the menu bar has no backdrop-filter");
  ok(nav !== null && /background:\s*var\(--paper\)/.test(nav), "the menu bar is painted with the page ground token");
  // The page ground is an opaque color in both themes.
  const papers = [...shell.matchAll(/--paper:\s*([^;]+);/g)].map((m) => m[1].trim());
  ok(papers.length >= 2 && papers.every((v) => /^#[0-9a-fA-F]{6}$/.test(v)), `the page ground is an opaque hex color in every theme (${papers.join(", ")})`);
  ok(/position:\s*sticky/.test(nav || ""), "the menu bar still sticks to the top");
}

// --- 3. no glow behind the home headline ---------------------------------------
{
  ok(!/hm-aura/.test(home), "the home page has no hm-aura canvas or rule");
  ok(!/hero-aura/.test(home), "the home page loads no hero-aura script");
  ok(!/<canvas\b/.test(home), "the home page draws no canvas");
  ok(!/hm-aura/.test(shell), "the shell styles no hm-aura");
  ok(!existsSync(join(ROOT, "assets", "js", "hero-aura.js")), "assets/js/hero-aura.js is gone");
  ok(/<h1\b/.test(home), "the home page still has its headline");
}

// --- 4. note boxes have a plain border ----------------------------------------
{
  const band = standingBand({ sellers: 5000, listings: 9000, settled: 400 });
  ok(/border:\s*1px solid var\(--hairline\)/.test(band), "the standing band is a bordered box");
  ok(!STRIPE.test(band), "the standing band has no thick left edge");

  const summary = rule(LEGAL_SUMMARY_CSS, ".lg-summary");
  ok(summary !== null && /border:\s*1px solid var\(--hairline\)/.test(summary), "the legal summary is a bordered box");
  ok(summary !== null && !/border-left/.test(summary), "the legal summary has no left edge of its own");

  const pg = playgroundPage(BASE, catalog, {});
  const note = rule(pg, ".pg-note");
  ok(note !== null && /border:\s*1px solid var\(--hairline\)/.test(note), "the playground note is a bordered box");
  ok(note !== null && !/border-left/.test(note), "the playground note has no left edge of its own");

  const deck = x402101Page(BASE, {});
  const analogy = rule(deck, ".s101-analogy");
  ok(/class="s101-analogy"/.test(deck), "the 101 page still shows its callouts");
  ok(analogy !== null && /border:\s*1px solid var\(--hairline\)/.test(analogy), "the 101 callout is a bordered box");
  ok(analogy !== null && !/border-left/.test(analogy), "the 101 callout has no left edge of its own");

  const what = whatIsX402Page(BASE, {});
  const inline = [...what.matchAll(/style="([^"]*)"/g)].map((m) => m[1]);
  const striped = inline.filter((s) => /border-left:\s*[0-9.]+px solid var\(--accent\)/.test(s));
  ok(striped.length === 0, `the x402 explainer has no accent left edge${striped.length ? ` (found: ${striped[0].slice(0, 120)})` : ""}`);
  ok(/The practical test of an agentic payment/.test(what), "the x402 explainer keeps its callout text");

  // The credits pages: the account note and the canceled-checkout line. Each
  // says what it is in its own words, so neither needs an edge to mark it.
  for (const [name, css, selector] of [["the credits account note", ACCOUNT_CSS, ".acct-note"], ["the canceled-checkout line", CREDITS_CSS, ".cr-canceled"]]) {
    const r = rule(css, selector);
    ok(r !== null && /border:\s*1px solid var\(--hairline\)/.test(r), `${name} is a bordered box`);
    ok(r !== null && !/border-left/.test(r), `${name} has no left edge of its own`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
