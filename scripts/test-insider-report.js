#!/usr/bin/env node
// The insider report's holdings and counts (src/tools/insider-flow-kit.js),
// offline, end to end with the EDGAR reads and the synthesis call stubbed:
//   1. an insider's "direct holding after latest transaction" is the last
//      trade of the latest day in filing order (a live report read the first
//      row of a tied day), and across filings the latest trade, not the
//      latest filing (a late filing can report an older trade);
//   2. the TOTALS the model writes from name each distinct buyer and seller
//      with their count, their roles counted, and how many sellers noted a
//      10b5-1 plan, so a count in the prose has an exact figure to match.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "test-key-not-real";
const { makeInsiderHandler, latestTransaction, compareHolding, peopleSummary } = await import("../src/tools/insider-flow-kit.js");

const tx = (date, code, shares, price, after) => `<nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>${date}</value></transactionDate><transactionCoding><transactionCode>${code}</transactionCode></transactionCoding><transactionAmounts><transactionShares><value>${shares}</value></transactionShares><transactionPricePerShare><value>${price}</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts><postTransactionAmounts><sharesOwnedFollowingTransaction><value>${after}</value></sharesOwnedFollowingTransaction></postTransactionAmounts><ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature></nonDerivativeTransaction>`;
const form4 = (owner, rel, txs, footnote = "") => `<ownershipDocument><issuer><issuerCik>0000000042</issuerCik><issuerName>Example Manufacturing Corp</issuerName><issuerTradingSymbol>EXMP</issuerTradingSymbol></issuer><reportingOwner><reportingOwnerId><rptOwnerCik>77</rptOwnerCik><rptOwnerName>${owner}</rptOwnerName></reportingOwnerId><reportingOwnerRelationship>${rel}</reportingOwnerRelationship></reportingOwner><nonDerivativeTable>${txs.join("")}</nonDerivativeTable>${footnote ? `<footnotes><footnote id="F1">${footnote}</footnote></footnotes>` : ""}</ownershipDocument>`;
const OFFICER = (title) => `<isDirector>0</isDirector><isOfficer>1</isOfficer><officerTitle>${title}</officerTitle>`;
const DIRECTOR = "<isDirector>1</isDirector><isOfficer>0</isOfficer>";

// Filing order: Ann's later filing lists three sales on one day, made in that
// order; her earlier filing is on an earlier day, and a late filing (filed
// last) reports a trade older than both. Bo and Cy sell too.
const FILINGS = [
  { accessionNumber: "0000000042-26-000004", filedDate: "2026-08-13", xml: form4("Ann Example", OFFICER("Chief Executive Officer"), [tx("2026-07-30", "S", 10, 45, 1200)]) },
  { accessionNumber: "0000000042-26-000003", filedDate: "2026-08-12", xml: form4("Ann Example", OFFICER("Chief Executive Officer"), [tx("2026-08-10", "S", 100, 50, 1000), tx("2026-08-10", "S", 100, 51, 900), tx("2026-08-10", "S", 100, 52, 800)], "Sales under a Rule 10b5-1 trading plan adopted in 2025.") },
  { accessionNumber: "0000000042-26-000002", filedDate: "2026-08-05", xml: form4("Ann Example", OFFICER("Chief Executive Officer"), [tx("2026-08-03", "S", 50, 49, 1100)]) },
  { accessionNumber: "0000000042-26-000001", filedDate: "2026-08-04", xml: form4("Bo Example", OFFICER("Chief Financial Officer"), [tx("2026-08-02", "S", 10, 48, 500)]) },
  { accessionNumber: "0000000042-26-000000", filedDate: "2026-08-03", xml: form4("Cy Example", DIRECTOR, [tx("2026-08-01", "S", 20, 47, 300)]) },
].map((f) => ({ ...f, url: `https://www.sec.gov/Archives/edgar/data/42/${f.accessionNumber.replace(/-/g, "")}/form4.xml` }));

let synthPrompt = "";
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!/openrouter\.ai/.test(String(url))) throw new Error(`offline: ${url}`);
  synthPrompt = JSON.parse(init.body).messages[0].content;
  return new Response(JSON.stringify({ choices: [{ message: { content: "## Snapshot\nThree insiders sold [1]." }, finish_reason: "stop" }], usage: { cost: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
};
try {
  // ---- 1. the latest transaction and the latest holding
  const day = [{ date: "2026-08-10", ownedAfter: 1000 }, { date: "2026-08-10", ownedAfter: 900 }, { date: "2026-08-09", ownedAfter: 5 }, { date: "2026-08-10", ownedAfter: 800 }];
  ok(latestTransaction(day).ownedAfter === 800, `the latest day's last row in filing order is the latest transaction (${latestTransaction(day).ownedAfter})`);
  ok(latestTransaction([]) === null && latestTransaction([{ date: "2026-01-01", ownedAfter: 1 }]).ownedAfter === 1, "control: none for no rows, the one row for one");
  ok(compareHolding({ date: "2026-08-10", filedDate: "2026-08-11" }, { date: "2026-08-09", filedDate: "2026-08-12" }) > 0 && compareHolding({ date: "2026-08-10", filedDate: "2026-08-11" }, { date: "2026-08-10", filedDate: "2026-08-12" }) < 0, "holdings order by trade date first, then filing date");

  const out = await makeInsiderHandler("insider-report")({ ticker: "EXMP" }, null, {
    probeInsiderFilings: async () => ({ cik: "0000000042", name: "Example Manufacturing Corp", days: 90, total: FILINGS.length, startDate: "2026-05-24", endDate: "2026-08-22", filings: FILINGS.map(({ xml, ...f }) => f) }),
    fetchXmlText: async (u) => FILINGS.find((f) => f.url === u).xml,
  });
  const insiders = out.tables.find((t) => t.name === "insiders");
  const holdingOf = (who) => insiders.rows.find((r) => r[0] === who)?.at(-1);
  ok(holdingOf("Ann Example") === "800", `Ann's holding is after her last sale of the latest day (${holdingOf("Ann Example")}; the first row of that day read 1000, the late filing's older trade 1200)`);
  ok(holdingOf("Bo Example") === "500" && holdingOf("Cy Example") === "300", "control: one-trade insiders read their one trade");
  ok(/direct holding after latest transaction 800 sh \(as of 2026-08-10\)/.test(synthPrompt) && !/direct holding after latest transaction 1,000 sh/.test(synthPrompt), "the model is given the same holding");

  // ---- 2. exact counts with names
  const totals = synthPrompt.slice(synthPrompt.indexOf("=== TOTALS ==="), synthPrompt.indexOf("=== PER-INSIDER TOTALS ==="));
  ok(totals.includes("distinct sellers: 3 (Ann Example; Bo Example; Cy Example); of them officers 2, directors 1, 10% owners 0"), `the totals name each distinct seller and count their roles (${totals.match(/distinct sellers: [^;]*;[^;]*/)?.[0]})`);
  ok(totals.includes("distinct buyers: 0;"), "no buyers reads 0");
  ok(totals.includes("sellers with a 10b5-1 plan noted on a sale: 1 of 3"), "the sellers with a 10b5-1 plan noted are counted against the sellers");
  ok(/count you put on a list must equal the names you then list/.test(synthPrompt), "the prompt holds a stated count to the names listed");
  ok(/never name the blocks of this prompt \(TOTALS/.test(synthPrompt), "the prompt keeps its block names out of the report (a live report wrote \"Per TOTALS\")");
  ok(out.meta.distinct_sellers === 3 && out.meta.distinct_buyers === 0, "the meta counts match");
  const ps = peopleSummary([{ insider: "A", role: "director, 10% owner" }, { insider: "B", role: "reporting person" }, { insider: "A", role: "director, 10% owner" }]);
  ok(ps.count === 2 && ps.directors.length === 1 && ps.tenPct.length === 1 && ps.officers.length === 0, "a person is counted once, in every role they hold, and a bare reporting person in none");
} finally {
  globalThis.fetch = realFetch;
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
