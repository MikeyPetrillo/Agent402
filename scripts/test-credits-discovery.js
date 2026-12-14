#!/usr/bin/env node
// A caller can tell that prepaid card credits are sold from the places it
// looks first, while they are on sale, and from none of them while they are
// not (copy that offers something reads the switch that sells it):
//
//   /          a text link beside the hero's one primary action (never a button)
//   /pricing   a link to /credits in the gateway's credits line
//   /docs      the lead names card credits beside x402 and MPP, linked
//   402 body   `cardCredits` (the /credits URL) on a route a credits key pays, never
//              on an identity-bound route (the credits gate refuses those)
//   MCP        server.describe's paidAccess names the /credits URL
//
// The header, tap menu and footer link is pinned offline in
// scripts/test-nav-primary.js. This suite boots a PAID server twice (sales on,
// then off) against a stub facilitator on port 0 and reads what it serves.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { ownStoreEnv } from "./lib/own-stores.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// A facilitator that answers /supported (the paywall's boot check) and nothing else: no payment is made here.
const facilitator = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(req.url === "/supported" ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} } : {}));
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const BASE_URL = "http://agent402.test";
const STORES = ownStoreEnv("credits-discovery");

// `cap` is CREDITS_BALANCE_MAX_USD; the daily limit is wide, so the balance cap alone decides the packs on offer.
const boot = (sales, cap) => bootServer({
  stores: false, timeoutMs: 90_000,
  env: {
    ...STORES, FREE_MODE: "", BASE_URL, CREDITS_SALES: sales ? "on" : "", CREDITS_BALANCE_MAX_USD: cap || "", CREDITS_DAILY_MAX_USD: "1000", STRIPE_SECRET_KEY: "sk_test_x",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
    FACILITATOR_URL: FAC, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    STATS_ALLOW_EPHEMERAL: "true",
  },
});

async function rpc(B, method, params) {
  const r = await fetch(`${B}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const t = await r.text();
  return (r.headers.get("content-type") || "").startsWith("text/event-stream") ? JSON.parse(t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("")) : JSON.parse(t);
}

async function read(B) {
  const text = (p) => fetch(`${B}${p}`).then((r) => r.text());
  const home = await text("/"), pricing = await text("/pricing"), docs = await text("/docs"), credits = await text("/credits"), x402test = await text("/x402-test");
  const unpaid = await fetch(`${B}/api/uuid`);
  const unpaidBody = await unpaid.json().catch(() => ({}));
  const scoped = await fetch(`${B}/api/my-usage`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const scopedBody = await scoped.json().catch(() => ({}));
  const describe = await rpc(B, "tools/call", { name: "server.describe", arguments: {} });
  let paidAccess = "";
  try { paidAccess = JSON.parse(describe.result.content[0].text).paidAccess || ""; } catch { /* left empty: the check below fails */ }
  return { home, pricing, docs, credits, x402test, unpaid: { status: unpaid.status, body: unpaidBody }, scoped: { status: scoped.status, body: scopedBody }, paidAccess };
}

// The hero's action row: its one primary button and any link beside it.
// The home hero's pay doors (src/ledger-home.js): the card door only while credits are on sale.
const heroActions = (html) => { const s = String(html); const a = s.indexOf('<div class="hm-paydoors"'); return a < 0 ? "" : s.slice(a, s.indexOf("</header>", a)); };
const CREDITS_URL = `${BASE_URL}/credits`;

let srv = null;
try {
  // Two on-sale boots: a balance cap of $50 (the $100 pack is not offered)
  // and of $100 (it is). The /credits description lists the packs on offer,
  // read from the same table (sellablePacks), never typed.
  for (const [sales, cap] of [[true, "50"], [true, "100"], [false, ""]]) {
    const tag = sales ? `sales on, cap $${cap}` : "sales off";
    srv = await boot(sales, cap);
    const r = await read(srv.url);
    const hero = heroActions(r.home);
    ok(hero.includes('href="/start">Add to your agent</a>'), `${tag}: control: the hero's wallet door is read (${hero.length} chars)`);
    if (r.unpaid.status !== 402) console.error(srv.log().split("\n").slice(-20).join("\n"));
    ok(r.unpaid.status === 402 && r.scoped.status === 402 && r.unpaid.body.x402Version === 2, `${tag}: control: both routes answer the mirrored 402 (${r.unpaid.status}, ${r.scoped.status})`);
    ok(/paid tools?|x402/.test(r.paidAccess), `${tag}: control: server.describe answers paidAccess`);
    // A credits key is a bearer key bought with an emailed code: "no signup, no API key" is the wallet path's, said of it alone.
    ok(!/No signup, no API key/i.test(r.paidAccess) && /Paying from a wallet needs no signup and no API key/.test(r.paidAccess), `${tag}: server.describe scopes "no signup, no API key" to paying from a wallet`);
    // The eyebrow fits one line at phone width in either state ("issued keys", never the longer "for existing keys").
    const eyebrow = (r.credits.match(/<div class="(?:[\w-]+ )*eyebrow">([^<]*)<\/div>/) || [])[1];
    ok(eyebrow === (sales ? "Prepaid credits · no wallet" : "Prepaid credits · issued keys"), `${tag}: the /credits eyebrow reads ${JSON.stringify(eyebrow)}`);
    if (sales) {
      // Attributes in any order: the doors carry their own data-a402-door mark.
      const link = (hero.match(/<a\b(?=[^>]*\sclass="btn btn-primary")(?=[^>]*\sid="hm-card-path")(?=[^>]*\shref="\/credits")[^>]*>([^<]*)<\/a>/) || [])[1];
      ok(link === "Buy credits", `${tag}: the home hero's card door links /credits as its primary action (${link})`);
      ok((hero.match(/class="btn/g) || []).length === 2 && /class="btn btn-primary" href="\/start">Add to your agent</.test(hero) && hero.indexOf('id="hm-pay-card"') < hero.indexOf('id="hm-pay-wallet"'), `${tag}: the hero's buttons are Buy credits in the card door, then Add to your agent in the wallet door`);
      ok(/<a id="pricing-credits" href="\/credits"[^>]*>Prepaid credits, bought by card<\/a>/.test(r.pricing), `${tag}: /pricing links /credits from its credits line`);
      ok(/pay per call over x402, MPP or <a id="docs-credits" href="\/credits"[^>]*>prepaid credits<\/a>\./.test(r.docs), `${tag}: the /docs lead names prepaid credits, linking /credits`);
      const card = r.unpaid.body.cardCredits;
      ok(card === CREDITS_URL,`${tag}: an unpaid 402 names the card path (${JSON.stringify(card)})`);
      ok(!("cardCredits" in r.scoped.body), `${tag}: an identity-bound route's 402 does not (a credits key cannot pay it)`);
      ok(r.paidAccess.includes(CREDITS_URL), `${tag}: server.describe paidAccess names ${CREDITS_URL}`);
      ok(/<code>cardCredits<\/code>/.test(r.x402test), `${tag}: /x402-test describes the cardCredits field`);
      // The page sells on the terms /terms and the checkout state (src/terms.js, src/credits.js).
      const lede = (r.credits.match(/<p class="(?:ml-ph-lede )?lede">([^<]*)<\/p>/) || [])[1] || "";
      ok(/^Buy credits once by card or another method the checkout offers and get a key, for business and builder use: /.test(lede), `${tag}: the /credits lede says credits are for business and builder use (${lede.slice(0, 90)})`);
      const meta = (r.credits.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
      const want = cap === "50" ? "$2 to $50" : "$2 to $100";
      ok(meta.startsWith(`Buy ${want} of credits by card or another method the checkout offers,`) && meta.length <= 155 && /\.$/.test(meta), `${tag}: the /credits description names the range of packs on offer, whole, in ${meta.length} characters ("${meta}")`);
      const sells100 = /\$100/.test(meta) || r.credits.includes('data-pack-buy="credits-100"') || r.credits.includes(">Buy $100<");
      ok(sells100 === (cap === "100"), `${tag}: the $100 pack is ${cap === "100" ? "offered" : "absent from the description and the page"}`);
    } else {
      ok(!/hm-card-path|href="\/credits"/.test(hero), `${tag}: the home hero has no credits link`);
      ok(!/pricing-credits|href="\/credits"/.test(r.pricing.slice(r.pricing.indexOf("</nav>"), r.pricing.lastIndexOf("<footer"))), `${tag}: /pricing links no /credits`);
      ok(!/docs-credits|href="\/credits"/.test(r.docs.slice(r.docs.indexOf("</nav>"), r.docs.lastIndexOf("<footer"))), `${tag}: /docs has no credits entry`);
      ok(!("cardCredits" in r.unpaid.body) && !("cardCredits" in r.scoped.body), `${tag}: no 402 names the card path`);
      ok(!r.paidAccess.includes("/credits"), `${tag}: server.describe paidAccess names no /credits URL`);
      ok(/terms<\/code> names the terms/.test(r.x402test) && !/cardCredits/.test(r.x402test), `${tag}: /x402-test does not describe cardCredits`);
    }
    await srv.stop(); srv = null;
  }
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
  if (srv) console.error(srv.log().split("\n").slice(-30).join("\n"));
} finally {
  if (srv) await srv.stop().catch(() => {});
  facilitator.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
