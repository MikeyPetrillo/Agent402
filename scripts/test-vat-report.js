// The operator's EU and UK VAT report (src/vat-report.js, /__operator/vat.json):
// card and wallet sales by buyer country and calendar quarter, the tax inside
// a tax-included gross at the country's standard rate; credits, packs,
// marketplace sales, other countries and rows with no country are left out.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { vatReport, quarterOf, quarterBounds, VAT_STANDARD_RATES, VAT_COUNTRIES } from "../src/vat-report.js";
import { serverSource } from "./lib/server-source.js";

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

ok(VAT_COUNTRIES.length === 28 && VAT_COUNTRIES.includes("GB") && VAT_COUNTRIES.every((c) => VAT_STANDARD_RATES[c] > 0.1 && VAT_STANDARD_RATES[c] < 0.3), "27 member states and the UK, each with a standard rate");
ok(quarterOf(Date.parse("2026-11-30T23:59:59Z")) === "2026-Q4" && quarterOf(Date.parse("2027-01-01T00:00:00Z")) === "2027-Q1", "quarters are UTC calendar quarters");
const [s, e] = quarterBounds("2026-Q4");
ok(s === Date.UTC(2026, 9, 1) && e === Date.UTC(2027, 0, 1) && quarterBounds("2026-Q5") === null, "quarter bounds");

const q4 = Date.parse("2026-11-10T12:00:00Z"), q1 = Date.parse("2027-02-01T12:00:00Z");
const rows = [
  { ts: q4, priceUsd: 1.19, rail: "card", buyerCountry: "DE" },    // counts: card, DE
  { ts: q4, priceUsd: 0.119, rail: "usdc", buyerCountry: "de" },   // counts: wallet, DE
  { ts: q4, priceUsd: 1.2, rail: "card", buyerCountry: "GB" },     // counts: UK
  { ts: q4, priceUsd: 5, rail: "credits", buyerCountry: "FR", taxStatus: "reverse-charge" }, // credits, verified business: out
  { ts: q4, priceUsd: 0.6, rail: "credits", buyerCountry: "NL", taxStatus: "consumer" },      // credits, consumer: counts
  { ts: q4, priceUsd: 0.4, rail: "credits", buyerCountry: "NL", taxStatus: "consumer-unverified" }, // credits, unverified: counts
  { ts: q4, priceUsd: 20, rail: "card-prepaid", buyerCountry: "FR" }, // the pack: out
  { ts: q4, priceUsd: 1, rail: "referral", buyerCountry: "FR" },   // marketplace: out
  { ts: q4, priceUsd: 1, rail: "usdc", buyerCountry: "US" },       // outside: out
  { ts: q4, priceUsd: 1, rail: "usdc", buyerCountry: null },       // unproven: out
  { ts: q1, priceUsd: 1.23, rail: "usdc", buyerCountry: "IE" },    // counts: next quarter
];
const r = vatReport(rows);
const de = r.quarters["2026-Q4"]?.eu?.DE;
ok(de && de.calls === 2 && Math.abs(de.grossUsd - 1.309) < 1e-9 && de.card.calls === 1 && de.wallet.calls === 1, `card and wallet sales to Germany are counted and told apart (${JSON.stringify(de)})`);
ok(Math.abs(de.taxUsd - 1.309 * 0.19 / 1.19) < 1e-6, "the tax is the part of the tax-included gross at the standard rate");
ok(r.quarters["2026-Q4"].uk?.calls === 1 && Math.abs(r.quarters["2026-Q4"].uk.taxUsd - 0.2) < 1e-9, "UK sales are their own line");
ok(r.quarters["2026-Q4"].eu.NL?.credits.calls === 2 && Math.abs(r.quarters["2026-Q4"].eu.NL.grossUsd - 1) < 1e-9, "credits calls by a consumer key (no VAT number, or one not yet verified) count");
ok(!r.quarters["2026-Q4"].eu.FR && Object.keys(r.quarters["2026-Q4"].eu).join() === "DE,NL", "a verified business's credits, the pack, marketplace sales, other countries and unproven rows are left out");
ok(r.quarters["2027-Q1"]?.eu?.IE?.calls === 1, "sales are grouped by quarter");

const server = serverSource();
ok(/app\.get\("\/__operator\/vat\.json", \(req, res\) => \{\s*if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(server), "/__operator/vat.json is a token-authed route on the app");
ok(/vatReport\(salesForBuyerCountries\(VAT_COUNTRIES, since, until\)\)/.test(server), "it is built from the ledger's buyer country column");

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
