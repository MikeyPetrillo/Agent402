// test-licensed-market-data-rows - the licensed market data rule read against a
// set of listings (src/licensed-market-data.js).
//
// scripts/data/licensed-market-data-rows.json holds INVENTED listings, one
// group for each kind the rule tells apart. No row is a real seller's:
//   A  a public, government or on-chain source
//   B  a coin venue's prices or options
//   D  an exchange's stock, option, futures or currency-market quotes
//   E  a vendor's fundamentals or signals
//   F  a source the listing does not say
//   N  not market data at all
// A row carries the fields the rule reads (slug, name, seller-declared
// category) and no description.
//
//   (a) every D, E and F row is still listed only: unclear stays blocked;
//   (b) the A, B and N rows the rule now sets aside, and the ones it still
//       keeps, are pinned by count, so a pattern change shows what it moved;
//   (c) a set-aside reads the slug, the name and the category, never the
//       description or the tags;
//   (d) a listing that says both stays in: a second field that names the
//       data, a live-feed word beside a public-source word, a public-source
//       word in the category alone;
//   (e) a listing named for an exchange in a country under comprehensive
//       sanctions stays in whatever else it says, and no clearance lifts it.
//
//   node scripts/test-licensed-market-data-rows.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { oursMs } from "./lib/ours-clock.js";

const saved = process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES;
delete process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES;

const LMD = await import("../src/licensed-market-data.js");
const { handOffFamilyOf } = await import("../src/capability-gaps.js");
const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ROWS = JSON.parse(readFileSync(new URL("./data/licensed-market-data-rows.json", import.meta.url), "utf8"));
// The shape the router reads a row in (src/router-envelope.js routerRow).
const routerRowOf = (r) => ({ slug: r.slug, matchSlug: r.ownSlug ?? r.slug, name: r.name, category: r.category, route: r.path, method: r.method, url: `https://${r.host}${r.path}`, seller: `https://${r.host}` });
const blocked = (r) => handOffFamilyOf(routerRowOf(r))?.licensed === true;

// ------------------------------------------------------------------ the fixture itself
ok(ROWS.length >= 70 && ROWS.every((r) => /^seller-\d{3}\.example$/.test(r.host)), `${ROWS.length} invented rows, every host a placeholder`);
ok(ROWS.every((r) => "ABDEFN".includes(r.cls) && typeof r.slug === "string" && typeof r.name === "string" && r.description === undefined && r.tags === undefined), "every row has a class, a slug and a name, and no description or tags");

// ------------------------------------------------------------------ (a) D, E and F stay blocked
for (const cls of ["D", "E", "F"]) {
  const rows = ROWS.filter((r) => r.cls === cls);
  const freed = rows.filter((r) => !blocked(r));
  ok(rows.length > 0 && freed.length === 0, `all ${rows.length} class ${cls} rows are still listed only (${freed.map((r) => r.slug).slice(0, 5).join(", ") || "none freed"})`);
}

// ------------------------------------------------------------------ (b) A, B and N, by count
const EXPECT = { A: { freed: 5, blocked: 3 }, B: { freed: 3, blocked: 2 }, N: { freed: 8, blocked: 2 } };
for (const [cls, want] of Object.entries(EXPECT)) {
  const rows = ROWS.filter((r) => r.cls === cls);
  const freed = rows.filter((r) => !blocked(r)).length;
  ok(freed === want.freed && rows.length - freed === want.blocked, `class ${cls}: ${freed} of ${rows.length} rows are set aside and ${rows.length - freed} stay listed only (pinned ${want.freed} and ${want.blocked})`);
}
// One row of each kind the rule is meant to set aside, by what frees it.
const FREED = [
  ["demo-shop-price-and-stock", "a shop's price and stock"], ["demo-cutting-stock-1d", "a cutting-stock plan"], ["demo-guide-options-flow", "a guide for sale"],
  ["demo-options-greeks-explained", "an explainer for sale"], ["demo-stock-price-survey", "a survey"], ["demo-model-equity-curve", "a trading model's own curve"],
  ["demo-fdic-bank-stock-ratios", "a deposit insurer's bank figures"], ["demo-sec-volume-cohorts", "a securities regulator's statistics"], ["demo-treasury-fx-rates-of-exchange", "a treasury's rates of exchange"],
  ["demo-vault-share-price-history", "an on-chain vault's share price"], ["demo-pool-stock-price", "an on-chain pool's price"], ["demo-home-equity-prices", "home equity"], ["demo-okx-options-chain", "options named for a coin venue"],
];
for (const [slug, what] of FREED) {
  const rows = ROWS.filter((r) => r.slug === slug);
  ok(rows.length > 0 && rows.every((r) => !blocked(r)), `${what} is set aside (${slug})`);
}
// And the ones that stay, because their slug and name do not say what they are.
const KEPT = [
  ["demo-broker-stock-price", "a stock price with no source named"], ["demo-fx-live-board", "a live FX board"], ["demo-stock-picks-quote", "a price quote for stock picks"],
  ["demo-options-chain-{currency}", "an options chain per currency"], ["demo-share-price-badge", "a share price badge"], ["demo-fx-{base}-{quote}", "an exchange-rate path with a {quote} parameter"],
];
for (const [slug, what] of KEPT) {
  const rows = ROWS.filter((r) => r.slug === slug);
  ok(rows.length > 0 && rows.every(blocked), `${what} stays listed only (${slug})`);
}
// The verdict a seller reads agrees with the gate, on a row of each side.
{
  const PASSING = { routable: true, networks: ["eip155:8453"], settled: 500, payers: 40, priceUsd: 0.01, spendChains: ["base"] };
  const verdict = (slug) => dispatchEligibility({ ...PASSING, routeText: routerRowOf(ROWS.find((r) => r.slug === slug)) });
  const freed = verdict("demo-fdic-bank-stock-ratios"), kept = verdict("demo-fx-live-board");
  ok(freed.eligible === true && freed.detail === undefined, `a set-aside row with passing evidence is eligible (${freed.reason})`);
  ok(kept.eligible === false && kept.reason === "listed_only" && kept.detail === "licensed_market_data", `a kept row with the same evidence is listed_only / licensed_market_data (${kept.reason}/${kept.detail})`);
}

// ------------------------------------------------------------------ (c) which fields a set-aside reads
const SELLER = "https://quotes.seller-a.example";
const rowOf = (slug, name, extra = {}) => ({ slug, name, route: `/api/${slug}`, url: `${SELLER}/api/${slug}`, seller: SELLER, ...extra });
const inCategory = (slug, name, extra) => handOffFamilyOf(rowOf(slug, name, extra))?.licensed === true;
{
  // A seller cannot write its way out in free text.
  const words = "Public data from SEC EDGAR filings, the FDIC, the Treasury and an on-chain pool. A guide. Crypto tokens. A shop's price and stock, shipping included.";
  ok(inCategory("stock-quote", "Stock quote", { description: words, tags: ["sec", "pool", "crypto", "guide", "survey"] }), "a description and tags that carry every set-aside word lift nothing");
  ok(inCategory("stock-price-history", "Stock price history", { category: "sec" }) && inCategory("stock-price-history", "Stock price history", { category: "on-chain vaults and pools" }) === false, "a public-source word in the category alone lifts nothing; a coin word there still sets the listing aside, as before");
  ok(inCategory("fx-spot", "FX spot", { category: "treasury" }), "a treasury word in the category alone lifts nothing");
}

// ------------------------------------------------------------------ (d) a listing that says both stays in
const BOTH = [
  // a second field names the data with no set-aside of its own
  ["stock-quote", "Shop price and stock"], ["stock-price-history", "1D cutting stock"], ["equity-eod", "Home equity scenario price history"],
  // a live-feed word beside a public-source word
  ["sec-stock-quote", "SEC stock quote"], ["x", "Pool and exchange stock quotes by ticker"], ["vault-share-price-ticks", "x"], ["x", "Treasury FX live quotes"], ["fdic-bank-stock-intraday", "x"],
  ["edgar-etf-quotes", "x"],
  // a word that only looks like one
  ["x", "Dark pool stock prices"], ["x", "15 sec stock price history"], ["treasury-etf-prices", "Treasury ETF prices"], ["x", "Federal Reserve bank stock price history"],
];
for (const [slug, name] of BOTH) ok(inCategory(slug, name), `a listing ${slug} / "${name}" says both and stays listed only`);
const ASIDE = [
  ["x", "Pool stock price"], ["sec-company-stock-history", "x"], ["x", "Vault share price history"], ["x", "Treasury FX spot rates of exchange"], ["x", "Federal Reserve FX spot rates"],
  ["x", "Grain stocks and price history"], ["x", "Stock price survey"], ["x", "Supplier stock and price history"], ["x", "How to read an options chain"], ["x", "Options flow explained"],
  ["x", "Okx options chain"], ["x", "Equity curve history of a trading model"], ["x", "Price history from caller supplied equity values"],
];
for (const [slug, name] of ASIDE) ok(!inCategory(slug, name), `CONTROL a listing ${slug} / "${name}" is set aside`);
// The seller's own slug is read beside the served one for these words.
ok(handOffFamilyOf({ slug: "v1-sec-cohorts", matchSlug: "cohortsRead", name: "Historical stock deciles", url: `${SELLER}/a` }) === null, "a public-source word in the served slug holds when the seller's own slug is read");
ok(handOffFamilyOf({ slug: "v1-sec-cohorts", matchSlug: "stockQuoteTicks", name: "Historical stock deciles", url: `${SELLER}/a` })?.licensed === true, "and a live-feed word in the seller's own slug keeps the listing in");

// ------------------------------------------------------------------ (e) a restricted venue
{
  const RESTRICTED = [
    ["moex-quote", "x"], ["x", "Moscow Exchange stock quote (delayed): price, change, volume"], ["x", "Russian stock prices"], ["tehran-stock-index-history", "x"],
    // no coin word, no public-source word and no other job lifts it
    ["moex-quote", "Quote", { category: "crypto" }], ["x", "Moscow Exchange tokenized stock pool price"], ["x", "SEC filings and Russian stock price history"], ["moex-stock-news", "Stock news and prices"],
    ["x", "Stock quote", { category: "moex" }],
  ];
  for (const [slug, name, extra] of RESTRICTED) ok(inCategory(slug, name, extra), `a listing ${slug} / "${name}"${extra ? ` ${JSON.stringify(extra)}` : ""} named for a restricted venue stays listed only`);
  for (const [slug, name] of [["x", "Weather history for Moscow"], ["x", "Iran news"], ["cuba-travel-guide", "x"], ["x", "Russian to English translation price"], ["x", "Minsk hotel prices"]]) ok(!inCategory(slug, name), `CONTROL a listing ${slug} / "${name}" is no market data`);
  ok(ROWS.filter((r) => / moex | moscow /i.test(` ${r.slug.replace(/-/g, " ")} ${r.name} `)).length >= 1 && ROWS.filter((r) => /moex|moscow/i.test(`${r.slug} ${r.name}`)).every(blocked), "the fixture's rows named for such an exchange stay listed only");
  // The seller clearance list does not lift it, and lifts the seller's other listing.
  process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES = LMD.__digestForTests("seller-a.example");
  ok(!inCategory("stock-quote", "Stock quote") && inCategory("moex-quote", "Moscow Exchange stock quote"), "a cleared seller's stock quote is bought, and its listing named for a restricted venue is not");
  delete process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES;
  ok(LMD.restrictedVenueNamed([" moex quote "]) && !LMD.restrictedVenueNamed([" stock quote "]) && !LMD.restrictedVenueNamed([null, 7]), "restrictedVenueNamed reads a list of fields and never throws");
}

// Hostile repeats of the new words stay bounded.
{
  const t0 = oursMs();
  for (const s of [`${"sec ".repeat(400)}stock price`, `${"dark pool ".repeat(300)}stock price`, `${"1 ".repeat(400)}sec stock price history`, `${"moscow ".repeat(300)}stock quote`, `fx ${"treasury ".repeat(300)}spot`]) handOffFamilyOf(rowOf(s, s, { category: s }));
  const took = oursMs() - t0;
  ok(took < 200, `hostile repeats are read in bounded time (${Math.round(took)} ms)`);
}

if (saved === undefined) delete process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES; else process.env.ROUTER_MARKET_DATA_CLEARED_SELLER_HASHES = saved;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
