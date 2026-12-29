#!/usr/bin/env node
// The links a tool page has room for, over every /tools/<slug> page.
//
// The guides that use a tool and its related tools are fitted inside the
// page's word budget (TOOL_BODY_MAX_WORDS, src/pages.js), so a longer rule or
// a new control on the template takes links off hundreds of pages at once and
// no page looks wrong. This counts them all and holds the totals, with the
// wallet button on and off, credits, the connector sign-in, A2A and MPP on in
// both. One floor for both: the button must not cost a page its links, and
// every page links at least one related tool.
//
// Only what is shown at first counts against the budget. The button carries
// some 110 words of payment steps that stay hidden until it is pressed, and
// counting those once left 411 pages without a related tool or a guide, for
// words no arriving reader could see. So the template (shownAtFirst,
// src/pages.js) and the counter of the budget tests (scripts/lib/page-words.js)
// both leave out an element that carries `hidden`, and here the pages with the
// button are read by that counter too: test-tool-page-words boots without it.
// A template change that lands under the floor shortens its words, it does not
// lower the floor.
//
//   node scripts/test-tool-page-links.js     (boots its own server twice, offline)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // the purchase checks a server selling credits asks for
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { toolPageWords, toolProseWordList, TOOL_BODY_MAX, TOOL_LEAD_MAX } from "./lib/page-words.js";
import { shownAtFirst } from "../src/pages.js";

const FLOOR = { guidePages: 66, guideLinks: 71, relatedPages: 650, relatedLinks: 3640 };
// The pages whose own rules fill the budget carry the button's few visible
// words too, so a handful of them fit a link less with it: never more than this.
const BUTTON_MAX_COST = { guidePages: 6, guideLinks: 6, relatedPages: 0, relatedLinks: 40 };
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const linksUnder = (html, title, dir) => {
  const list = (html.match(new RegExp(`<h2 class="tp-h2">${title}</h2>\\s*<ul class="tp-links">([\\s\\S]*?)</ul>`)) || [])[1] || "";
  return list.split(`href="/${dir}/`).length - 1;
};
const count = (pages) => {
  const t = { guidePages: 0, guideLinks: 0, relatedPages: 0, relatedLinks: 0 };
  for (const html of pages) {
    const g = linksUnder(html, "Guides that use this tool", "guides"), r = linksUnder(html, "Related tools", "tools");
    t.guideLinks += g; t.relatedLinks += r; t.guidePages += g > 0; t.relatedPages += r > 0;
  }
  return t;
};
const short = (got, floor) => Object.keys(floor).filter((k) => got[k] < floor[k]).map((k) => `${k} ${got[k]} of ${floor[k]}`);
{
  const page = (g, r) => `<h2 class="tp-h2">Guides that use this tool</h2>\n  <ul class="tp-links">${'<li><a href="/guides/x">x</a></li>'.repeat(g)}</ul><a href="/guides/y">y</a><h2 class="tp-h2">Related tools</h2>\n  <ul class="tp-links">${'<li><a href="/tools/x">x</a></li>'.repeat(r)}</ul>`;
  const c = count([page(2, 3), page(0, 1), "<p>none</p>"]);
  ok(c.guidePages === 1 && c.guideLinks === 2 && c.relatedPages === 2 && c.relatedLinks === 4, `control: links are counted in their own list only (${JSON.stringify(c)})`);
  ok(short(c, { guidePages: 1, guideLinks: 3, relatedPages: 2, relatedLinks: 4 }).join() === "guideLinks 2 of 3", "control: one link under a floor is reported");
}

looseCreditsChecks();
const dir = mkdtempSync(join(tmpdir(), "tool-page-links-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
{
  const control = '<section class="wp" hidden><h2>Pay here</h2><p data-x="a hidden b" aria-hidden="true">one two</p><div hidden>x <div>y</div> z</div><details hidden><summary>s</summary>t</details><p>three</p></section>';
  const words = (h) => toolProseWordList(h).join(" ");
  ok(words(control) === "Pay here one two three" && words(shownAtFirst(control)) === words(control) && !/[xyzst] ?</.test(shownAtFirst(control).replace(/data-x="[^"]*"/, "")), `control: a control's own section is read, what it hides until a press is not, nested or not (${words(control)})`);
}
const seenOf = {};
for (const wallet of ["on", ""]) {
  const floor = FLOOR;
  const srv = await bootServer({
    stores: "tool-page-links", timeoutMs: 90_000, args: ["--import", "./scripts/lib/loopback-only-preload.js"],
    env: {
      FREE_MODE: "", NODE_ENV: "test", BASE_URL: "https://agent402.tools", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", FACILITATOR_URL: "http://127.0.0.1:9",
      CREDITS_SALES: "on", STRIPE_SECRET_KEY: "sk_test_stub", CREDITS_DIR: join(dir, wallet || "off"), MCP_OAUTH: "on", A2A_ENDPOINT: "on", WALLET_PAY_BUTTON: wallet,
      MPP_SECRET_KEY: "test-tool-page-links-secret", TEMPO_API_KEY: "test", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", REDIS_URL: "",
    },
  });
  try {
    const name = `wallet button ${wallet || "off"}`;
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const slugs = (pricing.tools || pricing.endpoints || []).map((t) => t.slug).filter(Boolean);
    const pages = [];
    for (const s of slugs) { const r = await fetch(`${srv.url}/tools/${s}`); if (r.status === 200) pages.push(await r.text()); }
    ok(pages.length >= 600 && pages.length === slugs.length, `${name}: every tool page is read (${pages.length} of ${slugs.length})`);
    const cards = pages.filter((h) => h.includes('id="run-with-credits"')).length, wallets = pages.filter((h) => h.includes('id="pay-here"')).length;
    ok(cards > 300 && (wallet ? wallets > 300 : wallets === 0), `${name}: the pages carry the controls this server offers (credits ${cards}, wallet ${wallets})`);
    const got = count(pages), low = short(got, floor);
    ok(low.length === 0, `${name}: ${got.guideLinks} guide links on ${got.guidePages} pages and ${got.relatedLinks} related tools on ${got.relatedPages}${low.length ? ` - under the floor: ${low.join(", ")}. Shorten the template's words (src/pages.js, src/credits-run.js, src/wallet-pay.js)` : ""}`);
    seenOf[wallet || "off"] = got;
    // A page whose own rules run long says them shorter (`tighter`, src/pages.js) until related tools fit.
    const bare = slugs.filter((_, i) => linksUnder(pages[i], "Related tools", "tools") === 0);
    ok(bare.length === 0, `${name}: every tool page links a related tool (${bare.length} without${bare.length ? `: ${bare.slice(0, 8).join(", ")}` : ""})`);
    const over = pages.map((h, i) => [slugs[i], toolPageWords(h)]).filter(([, c]) => !c || c.body > TOOL_BODY_MAX || c.lead > TOOL_LEAD_MAX);
    ok(over.length === 0, `${name}: the template and the budget tests count alike: no page is taken past ${TOOL_BODY_MAX} words by its links (${over.length}${over.length ? `: ${over.slice(0, 6).map(([s, c]) => `${s} ${c?.lead}/${c?.body}`).join(", ")}` : ""})`);
  } finally { await srv.stop(); }
}
const least = Object.fromEntries(Object.entries(seenOf.off).map(([k, v]) => [k, v - BUTTON_MAX_COST[k]]));
ok(short(seenOf.on, least).length === 0, `the button costs no page its related tools and at most a few links in all (${short(seenOf.on, seenOf.off).join(", ") || "on = off"})`);
console.log(`\ntest-tool-page-links: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
