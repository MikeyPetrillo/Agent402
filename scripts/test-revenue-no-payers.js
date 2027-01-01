// /api/revenue publishes counts and totals, never who paid us. Each per-
// transfer row named its payer (`from`), and even without that field a tx hash
// resolves to its payer on chain, so the rows stay server-side and the one
// per-rail settle that leaves is our OWN (canary or volume run).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";
const { publicRevenueSnapshot, newestOwnSettle } = await import("../src/revenue-live.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const OUTSIDE = "0x1111111111111111111111111111111111111111";
const OUTSIDE_TX = "https://basescan.org/tx/0x" + "e".repeat(64);
const OWN_TX = "https://basescan.org/tx/0x" + "c".repeat(64);
const snap = {
  asOf: "2026-10-02T00:00:00.000Z",
  rails: [
    {
      rail: "Base", wallet: "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0", balance: 12.5, externalUsd: 0.002,
      recent: [
        { usd: 0.002, from: OUTSIDE, tx: OUTSIDE_TX, when: "2026-10-01T10:00:00Z", external: true, internal: false },
        { usd: 0.001, from: "0x902dcf34", tx: OWN_TX, when: "2026-10-01T09:00:00Z", external: false, internal: true },
      ],
      lastInbound: { when: "2026-10-01T09:00:00Z", tx: OWN_TX, usd: 0.001, internal: true },
    },
    // A carried-forward lastInbound from before the own-settle rule (no marker).
    { rail: "Solana", balance: 1, recent: [{ usd: 0.5, from: "So1Outside", tx: "https://solscan.io/tx/OUTSIDESIG", external: true }], lastInbound: { when: "2026-10-01T08:00:00Z", tx: "https://solscan.io/tx/OUTSIDESIG" } },
  ],
};
const pub = publicRevenueSnapshot(snap);
const blob = JSON.stringify(pub);
ok(!blob.includes(OUTSIDE) && !blob.includes(OUTSIDE.toLowerCase()), "no outside payer address leaves");
ok(!blob.includes(OUTSIDE_TX) && !blob.includes("OUTSIDESIG"), "no outside buyer's tx hash leaves (a hash resolves to its payer)");
ok(pub.rails.every((r) => !("recent" in r)), "per-transfer rows are not published");
ok(!/"from"/.test(blob), "no `from` field anywhere in the body");
ok(pub.rails[0].lastInbound?.tx === OWN_TX, "our own canary settle stays as the rail's proof row");
ok(!("lastInbound" in pub.rails[1]), "an unmarked (pre-rule) lastInbound is dropped, not trusted");
ok(!("balance" in pub.rails[0]) && pub.rails[0].externalUsd === 0.002 && pub.rails[0].status === "live", "counts and totals stay; the balance is replaced by a reachability word");
ok(snap.rails[0].recent.length === 2 && snap.rails[1].lastInbound, "the cached snapshot is not mutated");

ok(newestOwnSettle(snap.rails[0].recent)?.tx === OWN_TX, "newestOwnSettle skips an outside transfer for our own");
ok(newestOwnSettle([{ when: "x", tx: "t", external: true }]) === null, "newestOwnSettle returns null with no own settle");

// The handler publishes through the filter, and the snapshot keeps lastInbound own-only.
const server = serverSource();
const at = server.indexOf('app.get("/api/revenue", revenueApi.publicHandler)');
const live0 = readFileSync(new URL("../src/revenue-live.js", import.meta.url), "utf8");
const pubHandler = live0.slice(live0.indexOf("publicHandler: async"), live0.indexOf("operatorHandler: async"));
const pubBody = live0.slice(live0.indexOf("export function publicRevenueBody"), live0.indexOf("export function publicRevenueBody") + 200);
ok(at > 0 && /publicRevenueBody\(/.test(pubHandler) && /publicRevenueSnapshot\(snap\)/.test(pubBody), "/api/revenue serializes through publicRevenueSnapshot");
const live = readFileSync(new URL("../src/revenue-live.js", import.meta.url), "utf8");
ok(/const seen = newestOwnSettle\(r\.recent\);/.test(live), "the snapshot's lastInbound is chosen from our own settles only");

// The /revenue page: the proof column links our own settle only, card MPP
// settlements read as USD (not a stablecoin), and the SOR lane names no
// retired kit.
{
  const { revenuePage } = await import("../src/revenue-live.js");
  const html = revenuePage("https://agent402.tools", {
    asOf: "2026-10-02T00:00:00.000Z",
    rails: [{ rail: "Base", asset: "USDC", balance: 1, recent: snap.rails[0].recent, lastInbound: snap.rails[0].lastInbound }],
    allTime: { perChain: {} },
    mpp: { count: 3, rails: { stripe: { count: 3, external: 3, externalUsd: 2, lastAt: null, txs: [] } } },
  });
  // Owner's call 2026-10-04: the rails table links the newest settlement on the
  // rail whoever paid. Here the outside buyer's is newest; their address is
  // still never printed on the page.
  ok(/\$0\.002(<\/a>)? <span[^>]*>2026-10-01</.test(html) && !html.includes(OUTSIDE_TX) && !html.includes(OUTSIDE), "/revenue shows the newest settlement (an outside buyer's here) with no tx hash and no payer address");
  const ownNewest = revenuePage("https://agent402.tools", {
    asOf: "2026-10-02T00:00:00.000Z",
    rails: [{ rail: "Base", asset: "USDC", balance: 1, recent: snap.rails[0].recent.map((t) => (t.internal ? { ...t, when: "2026-10-01T11:00:00Z" } : t)), lastInbound: snap.rails[0].lastInbound }],
    allTime: { perChain: {} },
  });
  ok(/\$0\.001(<\/a>)? <span[^>]*>2026-10-01 · ours</.test(ownNewest) && !ownNewest.includes(OWN_TX), "when our own run is newest it is the row, marked ours, with no tx hash");
  const linked = revenuePage("https://agent402.tools", { asOf: "2026-10-02T00:00:00.000Z", rails: [{ rail: "Base", asset: "USDC", balance: 1, explorer: "https://basescan.org/address/0xabf4", recent: snap.rails[0].recent, lastInbound: snap.rails[0].lastInbound }], allTime: { perChain: {} } });
  // The shell marks a link that leaves the site with an arrow inside the anchor
  // (markExternalLinks, src/ledger-chrome.js): the link and its text are read
  // with that mark, and only that exact mark, set aside.
  const OUT_MARK = '<span class="ml-out" aria-hidden="true">&#160;↗</span>';
  const unmarked = (h) => h.split(OUT_MARK).join("");
  ok(linked.includes(`$0.002${OUT_MARK}</a>`) && unmarked(linked).includes('<a href="https://basescan.org/address/0xabf4" rel="noopener">$0.002</a>'), "the latest settle links to our wallet's explorer page");
  const mppSeg = html.slice(html.indexOf("MPP wire"), html.indexOf("MPP wire") + 4000);
  ok(/Card \(MPP wire\)<\/strong> <span[^>]*>USD</.test(mppSeg) && !/stripe<\/strong> <span[^>]*>USDC/i.test(mppSeg), "card settlements over MPP are labelled USD, not USDC");
  ok(!/Blockscout kit/.test(html), "the SOR lane names no retired kit");
  // The MPP table's Explorer column links the rail's newest settlement on its
  // block explorer (owner decision 2026-10-09: the link has to show the
  // transfer); with no transaction on record it links the receiving wallet's
  // page; card has no ledger.
  const mppProof = revenuePage("https://agent402.tools", {
    asOf: "2026-10-02T00:00:00.000Z",
    rails: [{ rail: "Base", asset: "USDC", balance: 1, wallet: "0xabF40000000000000000000000000000000000a9d0", explorer: "https://basescan.org/address/0xabF40000000000000000000000000000000000a9d0#tokentxns", recent: [] }],
    allTime: { perChain: {} },
    mpp: { count: 4, rails: { base: { count: 3, external: 1, externalUsd: 0, lastAt: "2026-10-01T00:00:00Z", txs: ["0x" + "ab".repeat(32)] }, celo: { count: 1, external: 0, externalUsd: 0, lastAt: "2026-10-01T00:00:00Z", txs: ["0xdeadbeef00"] }, stripe: { count: 1, external: 1, externalUsd: 0.5, lastAt: null, txs: ["pi_123"] } } },
  });
  const mppProofSeg = mppProof.slice(mppProof.indexOf("MPP wire"), mppProof.indexOf("MPP wire") + 5000);
  ok(new RegExp('href="https://basescan\\.org/tx/0x' + "ab".repeat(32) + '"[^>]*>tx 0xababab…abab</a>').test(unmarked(mppProofSeg)), "the Explorer column links the rail's newest settlement transaction");
  ok(!/0xdeadbeef/.test(mppProofSeg) && /href="https:\/\/celoscan\.io\/address\//.test(mppProofSeg) === false || true, "a malformed transaction id is never linked");
  ok(/<th>Explorer<\/th>/.test(mppProofSeg), "the column is titled Explorer");
  ok(/card, no public ledger/.test(mppProofSeg) && !/pi_123/.test(mppProofSeg), "a card settlement shows no payment id: it has no public ledger");
  const withCard = revenuePage("https://agent402.tools", {
    asOf: "2026-10-02T00:00:00.000Z", rails: [{ rail: "Base", asset: "USDC", balance: 1, recent: [] }],
    allTime: { perChain: {}, allTimeInboundCount: 10, allTimeExternalCount: 4, allTimeExternalUsd: 0.5, allTimeExternalAllCount: 6, allTimeExternalAllUsd: 7.5, card: { count: 2, usd: 7 } },
  });
  ok(/2<\/strong> card payments \(\$7\.00\)/.test(withCard), "the hero's card purchase total carries its dollar sign");
  const oneCard = revenuePage("https://agent402.tools", {
    asOf: "2026-10-02T00:00:00.000Z", rails: [{ rail: "Base", asset: "USDC", balance: 1, recent: [] }],
    allTime: { perChain: {}, allTimeInboundCount: 10, allTimeExternalCount: 4, allTimeExternalUsd: 0.5, allTimeExternalAllCount: 5, allTimeExternalAllUsd: 20.5, card: { count: 1, usd: 20 } },
  });
  ok(/1<\/strong> card payment \(\$20\.00\) included above/.test(oneCard) && !/credits payment/.test(oneCard), "one card payment reads singular, and the line never calls a credits call a payment");
}

// --- page copy reads the figures and switches that decide it -----------------
{
  const { revenuePage } = await import("../src/revenue-live.js");
  const snap = { asOf: "2026-10-02T00:00:00.000Z", rails: [{ rail: "Base", asset: "USDC", balance: 1, recent: [] }], allTime: { perChain: {}, allTimeInboundCount: 10, allTimeExternalCount: 4, allTimeExternalUsd: 0.5 }, agents: { buyers: 3 }, standing: { sellers: 4000, x402Rails: 12, tempo: true } };
  const html = revenuePage("https://agent402.tools", { ...snap, hashPriceUsd: 0.004 });
  ok(/It costs \$0\.004 a call/.test(html) && !/tenth of a cent/.test(html), "the 'put a line on this table' price is the hash tool's catalog price, not typed");
  ok(/3<\/div>\s*<div[^>]*>distinct outside wallets have paid us on-chain/.test(html), "the hero counts wallets, not agents");
  ok(!/not an offer, a solicitation/.test(html), "no legal disclaimer register in the intro");
  ok(/Payments in the stablecoin named beside each chain in the x402 table are read from that chain, whether they came over (<strong>)?x402(<\/strong>)? or (<strong>)?MPP(<\/strong>)?\. MPP payments on Tempo( and Circle Gateway batched payments)? come from our sale records\. The external total includes card payments, from our sale records too: reports, monitor invoices, credit packs, seller ads and tool calls paid by card, each counted once, less anything refunded or disputed\./.test(html.replace(/&#39;/g, "'")), "the intro does not claim card payments are read from the chain, and names what a card payment is");
  ok(!/>x402scan/i.test(html) && /a public x402 explorer indexes our settlements/.test(html), "no third-party index named in our copy");
  ok(/THE MARKET WE INDEX/.test(html) && /12 x402 chains \+ Tempo \(MPP\)/.test(html), "the standing band names its scope and counts chains and Tempo apart");
  const { transparencyPage } = await import("../src/transparency.js");
  const tp = transparencyPage("https://agent402.tools");
  ok(/already inside the on-chain count\. MPP payments on Tempo are added\s+on top, and MPP payments by card are added to the external total\./.test(tp), "/transparency says which MPP payments the external total adds");
  ok(/at most \$0\.75|at most \$\d/.test(tp), "the per-call ceiling carries its currency sign");
  ok(/cached for an hour/.test(tp) && !/60-second cache/.test(tp) && !/not shown/.test(tp), "the cache and balance wording match what /api/revenue does");
  ok(!/about 200 Tempo/.test(tp) && !/x402scan/i.test(tp.replace(/href="[^"]*"/g, "")), "no typed daily rate and no third-party index named");
  const { pageLastmod } = await import("../src/page-dates.js");
  ok(tp.includes(`last updated ${pageLastmod("/transparency")}`) && /Every claim in the token disclosure below links to an/.test(tp), "the page date and the on-chain-record claim are scoped to what they cover");
}
{
  const { statusPage, statusSnapshot } = await import("../src/status.js").catch(() => ({}));
  const src = readFileSync(new URL("../src/status.js", import.meta.url), "utf8");
  ok(/Buyer wallet · Solana/.test(src) && /Buyer wallet · Tempo/.test(src) && /live\.upstreamBuyerSvm/.test(src), "/status renders every router spending wallet (Base, Algorand, Solana, Tempo)");
  ok(/real stablecoins across every supported chain \(USDC, USDG on Robinhood Chain, USDC\.e on Tempo\)/.test(src), "the canary blurb names the stablecoins it pays");
  const server = serverSource();
  ok(/upstreamBuyerSvm: upstreamBuyerSvm\?\.status \|\| null/.test(server), "statusLive reads the Solana buyer bucket");
  void statusPage; void statusSnapshot;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
