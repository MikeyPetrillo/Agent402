// Offline unit tests for the /leaderboard page renderer (src/ledger-leaderboard.js,
// Aug 2026 revamp). Fixture data only - no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ledgerLeaderboardPage } from "../src/ledger-leaderboard.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

const BASE_URL = "https://agent402.tools";
const SELF_WALLET = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";

// --- real data rendering, self-exclusion, computed columns -------------------
{
  const snapshot = {
    windowLabel: "7d",
    scannedSellers: 824,
    walletsQueried: 1040,
    bazaarTotal: 14866,
    scannedBlocks: 302400,
    maxCallUsd: 0.75,
    leaderboard: [
      // Our own row - highest volume, must be excluded from the ranked table.
      { rank: 1, name: "Agent402.Tools", wallet: SELF_WALLET.toLowerCase(), homepage: "https://agent402.tools", totalUsd: 900.5, callsSettled: 30000, uniqueBuyers: 300 },
      { rank: 2, name: "Seller-One.example", wallet: "0xbbb", homepage: "https://seller-one.example", totalUsd: 21422.22932, callsSettled: 1127246, uniqueBuyers: 166 },
      { rank: 3, name: "seller-two.example", wallet: "0xccc", homepage: "https://seller-two.example", totalUsd: 103.432, callsSettled: 9711, uniqueBuyers: 2 },
    ],
  };
  const stats = { toolCallsServed: { viaUSDC: 28200, viaProofOfWork: 7608, viaMPPWire: 69, viaUSDCByNetwork: { base: 28200 } } };
  const self = { railsWithOutside: ["Base", "Solana", "Stellar"], railsOffered: 13, mppExternal: 7 };
  const html = ledgerLeaderboardPage(BASE_URL, snapshot, { stats, walletAddress: SELF_WALLET, self });

  // The h1 names the page (DESIGN.md voice: no slogan titles).
  ok(/<h1[^>]*>The <span[^>]*>x402<\/span> seller leaderboard<\/h1>/.test(html), "hero H1 renders the page's name");
  ok(!html.slice(0, html.indexOf("Agent402, for comparison")).includes(">Agent402.Tools<"), "Agent402's own row is excluded from the ranked table (wallet-matched)");
  ok(html.includes(">Seller-One.example<") && html.includes(">seller-two.example<"), "external sellers render in the ranked table");
  // A homepage a row carries is one a seller wrote (any seller can name
  // another's wallet), so no outside row on the page links one.
  ok(!/href="https:\/\/seller-(?:one|two)\.example/.test(html), "no outside row links a seller-written homepage (chart or table)");
  // Re-ranked after exclusion: Seller-One.example (was rank 2) must now read 01.
  // A table row (class="lb-row" or "lb-row first"), not the chart above the table.
  const sellerOneRow = html.split("lb-row").find((s) => /^( first)?"/.test(s) && s.includes("Seller-One.example"));
  ok(sellerOneRow && />01</.test(sellerOneRow), "ranks are consecutive after Agent402's row is filtered out, not left with a gap");
  ok(html.includes("$21,422.23"), "real USDC settled renders with real formatting");
  // avg ticket = totalUsd / callsSettled = 21422.22932 / 1127246 = 0.0190...
  ok(/\$0\.0190/.test(html), "avg ticket is computed from real totalUsd/callsSettled");
  // organic = uniqueBuyers/callsSettled*100: Seller-One 166/1127246*100 = 0.0147 -> "0.01"; seller-two.example 2/9711*100=0.0206 -> "0.02"
  ok(html.includes("0.01"), "organic ratio for a high-volume, low-buyer seller computes correctly");
  ok(html.includes("0.02"), "organic ratio for a low-buyer seller computes correctly");
  ok(html.includes("824") && html.includes("1,040") && html.includes("14,866") && html.includes("302,400"), "snapshot meta table renders real scan figures");
  // Our own row reads the sales ledger's OUTSIDE figures, never the lifetime
  // /api/stats counters (viaUSDC 28,200 / viaMPPWire 69 include our own buys).
  ok(html.includes("7,608") && !html.includes("28,200") && !/>69</.test(html), "our own row shows no lifetime stats counter that includes our own purchases");
  ok(/data-self-rails>3 of 13</.test(html) && /rails with an outside settlement/.test(html), "rails count = rails with an outside settlement, of the rails offered");
  ok(/data-self-mpp>7</.test(html) && /outside settlements over the MPP wire/.test(html), "MPP row = outside settlements only");
  ok(!/Twelve rails/.test(html), "no hand-typed rail count");
}

// --- organic ratio: genuinely sub-0.01 case reads as "<0.01", never a
// fabricated 0.00 ------------------------------------------------------------
{
  const snapshot = { leaderboard: [{ rank: 1, name: "Whale Payer", wallet: "0xeee", totalUsd: 5, callsSettled: 10000000, uniqueBuyers: 1 }] };
  const html = ledgerLeaderboardPage(BASE_URL, snapshot, {});
  ok(html.includes("&lt;0.01"), "a genuinely sub-0.01 organic ratio reads as '<0.01' (HTML-escaped), never a fabricated 0.00");
}

// --- honest empty / warming state --------------------------------------------
{
  const html = ledgerLeaderboardPage(BASE_URL, {}, {});
  ok(html.includes("Warming up"), "empty snapshot shows the warming state, not a broken table");
  ok(!/undefined|NaN|\[object Object\]/.test(html), "no template artifacts leak into the empty-state render");
}

// --- partial-scan honesty flag survives the rewrite ---------------------------
{
  const snapshot = { leaderboard: [{ rank: 1, name: "Seller", wallet: "0xaaa", totalUsd: 10, callsSettled: 100, uniqueBuyers: 5 }], partial: true, windowNote: "24h scan, partial: 2 of 8 ranges unavailable" };
  const html = ledgerLeaderboardPage(BASE_URL, snapshot, {});
  ok(html.includes("Partial scan") && html.includes("2 of 8 ranges unavailable"), "partial-scan honesty note renders when the scan pipeline flags it");
}

// --- unbounded-roster guard: never render more than the curated cap ----------
// The pre-revamp page rendered every row unconditionally - the same shape
// fixed on /marketplace (PR #772). Lock that this page stays bounded even
// when the snapshot holds hundreds of sellers.
{
  const many = Array.from({ length: 300 }, (_, i) => ({ rank: i + 1, name: `Seller ${i}`, wallet: `0x${i}`, totalUsd: 300 - i, callsSettled: 100, uniqueBuyers: 10 }));
  // 2,212 origins scanned, 300 rows on the board: "of M" is the board.
  const html = ledgerLeaderboardPage(BASE_URL, { leaderboard: many, scannedSellers: 2212, walletsQueried: 2212 }, {});
  const rowCount = (html.match(/class="lb-row/g) || []).length;
  ok(rowCount > 0 && rowCount <= 12, `ranked table renders a bounded top N, not all 300 sellers (got ${rowCount} rows)`);
  ok(html.includes("top 12 of 300 ranked rows") && !html.includes("of 2,212"), "the cap is disclosed against the rows actually ranked, not the origins scanned");
  ok(!/sellers ranked, one wallet each/.test(html) && /sellers scanned, one wallet each/.test(html) && /rows ranked, one per seller/.test(html), "scanned origins and ranked rows are labelled as the two different counts they are");
}

// --- structured data -----------------------------------------------------------
{
  const html = ledgerLeaderboardPage(BASE_URL, {}, {});
  ok(html.includes('"@type":"Organization"'), "Organization JSON-LD present");
  ok(html.includes('"@type":"BreadcrumbList"'), "BreadcrumbList JSON-LD present");
  ok(html.includes('"@type":"Dataset"') && html.includes('"@type":"DataDownload"'), "Dataset + DataDownload JSON-LD present");
  const faqLdCount = (html.match(/"@type":"Question"/g) || []).length;
  const faqVisibleCount = (html.match(/<article data-style="padding:[^" ;]+ 0/g) || []).length;
  ok(faqLdCount === 3, `FAQPage JSON-LD carries exactly 3 questions (got ${faqLdCount})`);
  ok(faqVisibleCount === 3, `visible FAQ prose carries exactly 3 questions, matching the schema 1:1 (got ${faqVisibleCount})`);
}

// --- copy hygiene + safety -----------------------------------------------------
{
  const html = ledgerLeaderboardPage(BASE_URL, {}, {});
  ok(!html.includes("—"), "no em dashes anywhere in the page copy");
}
{
  // F23-style seller homepage href scheme guard (dormant legacy shape, same
  // check ported from the old renderer).
  const snapshot = { leaderboard: [{ rank: 1, name: "Evil Seller", wallet: "0xdead", homepage: "javascript:alert(1)", totalUsd: 1, callsSettled: 1, uniqueBuyers: 1 }] };
  const html = ledgerLeaderboardPage(BASE_URL, snapshot, {});
  ok(!/href="javascript:/i.test(html), "a javascript: seller homepage never becomes an href");
  ok(html.includes("Evil Seller"), "the seller still renders, just with no clickable link");
}


// --- the host's own entry (2026-08-28): external-only rows + a pinned unnumbered row ---
{
  const snapshot = { windowLabel: "7d", scannedSellers: 2, leaderboard: [
    { rank: 1, name: "Agent402.Tools", wallet: SELF_WALLET.toLowerCase(), homepage: "https://agent402.tools", totalUsd: 900.5, callsSettled: 30000, uniqueBuyers: 300 },
    { rank: 2, name: "Seller-One.example", wallet: "0xbbb", homepage: "https://seller-one.example", totalUsd: 21.2, callsSettled: 1127, uniqueBuyers: 16 },
  ] };
  const stats = { toolCallsServed: { viaUSDC: 28200, viaProofOfWork: 7608, viaMPPWire: 69, viaUSDCByNetwork: { base: 28200 } } };
  const HOSTF = { baseUrl: BASE_URL, toolCount: 560, recordingSince: "2026-06-15T00:00:00.000Z", external30d: { settlements: 109, buyers: 7, tools: 21 }, externalAllTime: { settlements: 3945, buyers: 250, tools: 105 } };
  const without = ledgerLeaderboardPage(BASE_URL, snapshot, { stats, walletAddress: SELF_WALLET });
  const html = ledgerLeaderboardPage(BASE_URL, snapshot, { stats, walletAddress: SELF_WALLET, host: HOSTF });
  ok(!without.includes("data-host-row") && html.includes("data-host-row"), "pinned host row renders only with host figures");
  ok(/data-host-ext-30d>109</.test(html) && /data-host-buyers-30d>7</.test(html) && /data-host-ext-all>3,945</.test(html), "disclosed panel carries external-only 30d settlements, 30d buyers and all-time settlements");
  ok(html.includes("canary and volume runs and free proof-of-work calls are left out"), "the exclusion note is stated");
  ok(/outside settlements, all time<\/th>/.test(html), "with no ledger start date the widest row reads all time");
  const dated = ledgerLeaderboardPage(BASE_URL, snapshot, { stats, walletAddress: SELF_WALLET, host: { ...HOSTF, externalAllTime: { ...HOSTF.externalAllTime, since: "2026-07-03" } } });
  ok(/outside settlements, since 2026-07-03<\/th>/.test(dated) && !/outside settlements, all time</.test(dated), "with a ledger start date the widest row is labelled since that date, never all time");
  ok(!/same public endpoint/.test(html) && /published separately in the panel below the table, read from our sales ledger/.test(html), "the FAQ (and its FAQPage JSON-LD) names the sales ledger as the source of our own figures");
  const row =html.slice(html.indexOf("data-host-row"), html.indexOf("data-host-row") + 900);
  ok(!/lb-rank/.test(row) && /NOT RANKED/.test(row), "host row carries no rank and says so");
  ok(!html.slice(0, html.indexOf("Agent402, for comparison")).includes(">Agent402.Tools<"), "ranked table still excludes the host");
}
// --- the JSON honours the commitment the HTML already honoured --------------
// /sell states: "We publish how the ranking works, and exclude ourselves from
// our own leaderboard." Until 2026-09-13 the HTML page did and the JSON did
// not: the default (include=all) ranked the host at #11, unflagged, under a
// tool name - on the very URL the homepage's Dataset JSON-LD names as its
// distribution. That row is also inflated by our own canary and volume runs,
// which is the exact criticism /transparency levels at other people's counts.
// Pinned from source, because the whole behaviour is one ternary.
{
  const { readFileSync } = await import("node:fs");
  const src = serverSource();
  ok(/const include = req\.query\.include === "all" \? "all" : "external";/.test(src),
     "the leaderboard JSON DEFAULTS to external, matching the commitment on /sell");
  ok(!/const include = req\.query\.include === "external" \? "external" : "all";/.test(src),
     "...and the old host-including default cannot come back");
  // The route decides our row by WALLET_ADDRESS (leaderboardSelfView), and
  // the full board flags it: read from the route's call and from the rule.
  ok(/leaderboardSelfView\(snap\.leaderboard \|\| \[\], \{ include, ownWallet: WALLET_ADDRESS, queryWallet \}\)/.test(src),
     "the leaderboard route decides our own row by our configured wallet");
  const { leaderboardSelfView } = await import("../src/leaderboard.js");
  const other = "0x" + "12".repeat(20);
  const full = leaderboardSelfView([{ wallet: SELF_WALLET.toLowerCase(), totalUsd: 2 }, { wallet: other, totalUsd: 1 }], { include: "all", ownWallet: SELF_WALLET, queryWallet: other });
  ok(full.length === 2 && full[0].self === true && full[1].self !== true,
     "on the full board the host's own row is flagged self:true, so no consumer can mistake it for a third party");
}

// The Solana section: Base's columns (USDC settled, calls, buyers, avg ticket,
// organic), our own payTo left out, a partial scan and a still-loading window
// said, hostile origin text escaped, a javascript: origin never linked.
{
  // inboundTransfers is the field the table reads (src/ledger-leaderboard.js); the
  // API's callsSettled alias is not.
  const w = (calls, usd, buyers) => ({ inboundTransfers: calls, totalUsd: usd, uniqueBuyers: buyers });
  const sol = {
    window: "7d", windowComplete: false, stale: false, scanned: 600, scanCandidates: 700, scanCoversAll: false,
    rows: [
      { payTo: "Bd2xS189uhhnxUeBeVF3JFXrg8zQgrvqZtpqh8hgkCEQ", origins: ["https://busy.example", "https://busy2.example"], ...w(36150, 4512.25, 13), self: false, backfilling: true },
      { payTo: "SELFSELFSELFSELFSELFSELFSELFSELFSELFSELF1111", origins: ["https://agent402.tools"], ...w(900, 1, 5), self: true },
      { payTo: "Hx9Qe1111111111111111111111111111111111111", origins: ["https://evil.example/<script>alert(1)</script>"], ...w(40, 2, 20), self: false },
      { payTo: "Js111111111111111111111111111111111111111111", origins: ["javascript:alert(1)"], ...w(3, 0.003, 3), self: false },
      { payTo: "Zero111111111111111111111111111111111111111", origins: ["https://idle.example"], ...w(0, 0, 0), self: false },
    ],
  };
  const html = ledgerLeaderboardPage(BASE_URL, { leaderboard: [], scannedSellers: 0 }, { solana: sol });
  ok(/id="solana"/.test(html) && /Solana, ranked by USDC received/.test(html), "the page carries a Solana section");
  ok(/36,150/.test(html) && /\$4,512\.25/.test(html) && /\$0\.1248/.test(html), "a busy seller shows every payment, the dollars and the average ticket (no cap)");
  ok(!/SELFSELF/.test(html), "our own Solana payTo is left out of the ranking, as on the Base table");
  ok(!/idle\.example/.test(html), "a seller with no payments in the window is not ranked");
  ok(/scanned 600 of 700 seller payTos/.test(html) && /history still loading/.test(html), "a partial scan and an incomplete window both say so");
  ok(!/<script>alert/.test(html), "seller-controlled origin text is escaped");
  ok(!/href="javascript:/i.test(html), "a non-http origin is shown, never linked");
  ok(/busy\.example<\/span> \+1/.test(html), "a seller with several origins shows the first and a count");
  ok(!/href="https:\/\/busy\.example/.test(html), "a Solana row links no origin (an origin tied to a payTo is one a seller wrote)");
  // No price filter on Solana: every inbound transfer counts, so the columns
  // say transfers, never calls, and no "same organic ratio" claim is made.
  const solHtml = html.slice(html.indexOf('id="solana"'));
  ok(/usdc received<\/span><span[^>]*>transfers<\/span><span[^>]*>buyers<\/span><span[^>]*>avg transfer<\/span><span[^>]*>organic/.test(solHtml), "the Solana table labels inbound transfers, not calls");
  ok(!/same organic ratio applies/.test(html) && /these are transfers, not calls/.test(html), "the Solana copy states it has no price filter");
  ok(!/settlements on chains other than Base/.test(html), "the method note does not say other chains are unseen while a Solana table renders");
  const empty = ledgerLeaderboardPage(BASE_URL, {}, { solana: { window: "7d", rows: [] } });
  ok(/No Solana seller has received a USDC transfer/.test(empty), "an empty board says so instead of rendering nothing");
  ok(!/id="solana"/.test(ledgerLeaderboardPage(BASE_URL, {}, {})), "no Solana snapshot, no section");
}

// railsWithOutsideSettlements: the ledger's external map, matched by rail key or CAIP-2.
{
  const { railsWithOutsideSettlements } = await import("../src/host-entry.js");
  const { RAILS } = await import("../src/rails.js");
  const r = railsWithOutsideSettlements({ base: { settlements: 4 }, "eip155:1329": { settlements: 0 }, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": { settlements: 2 }, stripe: { settlements: 9 }, tempo: { settlements: 1 } }, RAILS, [{ name: "Tempo", keys: ["tempo", "eip155:4217"] }]);
  ok(r.offered === RAILS.length + 1, "offered = the rail list plus Tempo");
  ok(r.withOutside.join(",") === "Base,Solana,Tempo", `only rails with an outside settlement count; zero rows and card do not (got ${r.withOutside.join(",")})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
