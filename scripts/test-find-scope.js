// The query-scope rules /api/find and the connector's search read
// (src/find-scope.js), with controls that hold every other query as before:
//  - a part of the task the catalog does not do (accessibility) is set aside,
//    the rest is ranked and judged as its own query, and the answer names the
//    part in `notOffered`; asked for alone it stays a miss with the same note;
//  - a real word ("contrast") is never "corrected" into a catalog word;
//  - on a website question that names no chain, payment or API word, those
//    families rank below every other row;
//  - the "website audit" synonym stands down when the query names a page check.
// Pure checks first, then a booted free-mode server with the real catalog
// (port 0, its own stores) for /api/find and catalog.search.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { notOfferedIn, notOfferedField, notOfferedHint, NOT_OFFERED_ASPECTS, NOT_TYPOS, offWebScope } from "../src/find-scope.js";
import { applySynonyms } from "../src/find-synonyms.js";
import { closestCatalogWord } from "../src/find.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- Pure: the aspect reader.
ok(Object.isFrozen(NOT_OFFERED_ASPECTS) && NOT_OFFERED_ASPECTS.every((a) => a.id && a.say && a.sayAlone && a.need), "every aspect has an id, its notes and the need it records");
{
  const a = notOfferedIn("website review audit before launch accessibility seo page speed");
  ok(a && a.aspects.map((x) => x.id).join() === "accessibility", "accessibility is read in a multi-check launch query");
  ok(a && a.rest === "website review audit before launch seo page speed" && a.restHasTask, `the rest is the other checks (${a?.rest})`);
  const b = notOfferedIn("accessibility WCAG check page color contrast broken links");
  ok(b && b.rest === "check page broken links" && b.restHasTask, `WCAG and color contrast are set aside with it (${b?.rest})`);
  for (const q of ["accessibility check my website", "WCAG 2.1 AA compliance for my site", "a11y audit", "wcag contrast ratio between two colors", "accessibility audit of color palette"]) {
    const c = notOfferedIn(q);
    ok(c !== null && !c.restHasTask, `"${q}" asks for the aspect alone (${c?.rest})`);
  }
}
// Controls: nothing here names the aspect's core word.
for (const q of ["image contrast adjustment", "compare contrast of two colors", "aria2 download manager", "website audit", "check page broken links", "accessible parking near me", "",
  "screen reader text extraction from pdf", "section 508 compliance pdf", "is my page accessible to screen readers",
  "wheelchair accessibility of venues", "accessibility of public transit stations", "accessibility"]) {
  ok(notOfferedIn(q) === null, `control "${q}" names no aspect`);
}
{
  const f = notOfferedField(notOfferedIn("accessibility seo check"), { baseUrl: "https://example.test" });
  ok(f.length === 1 && f[0].aspect === "accessibility" && /^https:\/\/example\.test\/api\/route\?q=/.test(f[0].outsideSellers), "the field links the router's outside search for the part");
  ok(!/does|sells|offers it/i.test(f[0].note), "the note claims nothing about outside sellers");
  ok(/demand\.request\.$/.test(notOfferedHint(f, "demand.request")), "the hint ends with how to ask for it");
}

// --- Pure: real words the typo fixer leaves alone.
ok(NOT_TYPOS.has("contrast"), "contrast is on the list");
ok(closestCatalogWord("contrast", new Map([["contract", 9]])) === "contract", "the fixer alone would turn contrast into contract (the reason for the list)");

// --- Pure: website scope.
const off = offWebScope("website audit before launch");
ok(typeof off === "function" && off({ slug: "x402-audit", category: "payments" }) === 1 && off({ slug: "skill-contract-audit", category: "skill-pack" }) === 1 && off({ slug: "skill-openapi-audit", category: "skill-pack" }) === 1, "a website query reads the x402, contract and openapi audits as off topic");
ok(off({ slug: "launch-check", category: "web" }) === 0 && off({ slug: "skill-seo-audit", category: "skill-pack" }) === 0 && off({ slug: "domain-audit", category: "llm" }) === 0, "the page tools stay in scope");
ok(offWebScope("A market-quality board for one exchange, computed here over a page of its markets, with the site's share of volume per market and pair, and much more text than a search query holds") === null, "control: a pasted description is not read as a website query");
ok(offWebScope("market data for the page") === null, "control: \"the page\" alone is not a website query");
for (const q of ["audit my smart contract", "check my website x402 paywall", "website for my nft collection", "audit the openapi spec of my site", "token price", "summarize this pdf"]) {
  ok(offWebScope(q) === null, `control "${q}" leaves the order as it was`);
}

// --- Pure: the synonym's unless words.
{
  const t1 = ["website", "audit"]; applySynonyms(t1);
  ok(t1.includes("domain-audit"), "website audit still adds domain-audit");
  for (const w of ["seo", "launch", "speed"]) {
    const t = ["website", "audit", w]; applySynonyms(t);
    ok(!t.includes("domain-audit"), `website audit with "${w}" does not`);
  }
  for (const w of ["links", "performance", "headers"]) {
    const t = ["website", "audit", w]; applySynonyms(t);
    ok(t.includes("domain-audit"), `control: website audit with "${w}" still adds it (it keeps those queries served)`);
  }
}

// --- Booted: /api/find and catalog.search.
const srv = await bootServer({
  stores: "find-scope",
  env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" },
});
const find = async (q, k = 8) => (await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}&k=${k}`)).json();
const rpc = async (method, params, id) => {
  const r = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const t = await r.text();
  const line = t.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : t);
};
const search = async (q) => JSON.parse((await rpc("tools/call", { name: "catalog.search", arguments: { query: q, limit: 8 } }, 2)).result.content[0].text);
try {
  const LAUNCH = "website review audit before launch accessibility seo page speed";
  const a = await find(LAUNCH);
  ok(["skill-launch-pack", "launch-check"].includes(a.results[0]?.slug), `the launch query leads with a launch tool (${a.results[0]?.slug})`);
  ok(a.rarestTermCovered === true && !a.weakMatches && a.results.every((r) => !r.weak), "and reads as served, no row weak");
  ok(["skill-seo-audit", "page-speed"].every((s) => a.results.slice(0, 6).some((r) => r.slug === s)), "the SEO and page-speed tools are in its first six");
  ok(a.notOffered?.[0]?.aspect === "accessibility" && /accessibility/i.test(a.hint || "") && /\/api\/wish/.test(a.hint || ""), `the answer names the missing part and how to ask (${a.hint})`);
  ok(a.query === LAUNCH, "the answer echoes the query as asked");
  ok(!a.results.some((r) => ["x402-audit", "skill-contract-audit", "skill-openapi-audit"].includes(r.slug)), "no blockchain or API-spec audit in its rows");

  const b = await find("accessibility WCAG check page color contrast broken links");
  ok(b.results[0]?.slug === "html-links" && b.rarestTermCovered === true && !b.weakMatches, `the WCAG query's broken-link part leads (${b.results[0]?.slug})`);
  ok(!b.results.slice(0, 5).some((r) => r.slug === "html-frames"), "the animation-frames tool is not in its first five");

  for (const q of ["accessibility check my website", "wcag contrast ratio between two colors", "a11y audit"]) {
    const c = await find(q);
    ok(c.capabilityGap === "accessibility" && c.capabilityGapCovered === false && c.rarestTermCovered === false && (c.count === 0 || c.weakMatches === true), `asked for alone, "${q}" is the accessibility gap, a miss`);
    ok(c.notOffered?.[0]?.note === NOT_OFFERED_ASPECTS[0].sayAlone, `"${q}" carries the plain note that no checker is here`);
  }
  // Served on main, served here: the controls the scope rules must not turn into misses.
  for (const q of ["website audit broken links", "audit website links", "website performance audit", "wcag audit for my website and broken links", "website security headers audit",
    "screen reader text extraction from pdf", "section 508 compliance pdf", "website uptime check", "check ssl certificate of my website", "audit the openapi spec of my site"]) {
    const r = await find(q);
    ok(r.rarestTermCovered === true && !r.weakMatches, `control "${q}" stays served (${r.results[0]?.slug})`);
  }
  for (const q of ["screen reader text extraction from pdf", "section 508 compliance pdf"]) ok(!("notOffered" in (await find(q))), `control "${q}" carries no notOffered note`);
  // A clear web word wins over a place word beside it.
  for (const q of ["accessibility audit of our office website", "hotel website accessibility check"]) {
    const r = await find(q);
    ok(r.capabilityGap === "accessibility" && r.rarestTermCovered === false && r.notOffered?.[0]?.aspect === "accessibility", `"${q}" is the accessibility gap (${r.capabilityGap})`);
  }
  // A query in a capability gap as written keeps the gap beside the aspect:
  // its rest, in normalized words, loses the IP literal that put it there.
  for (const q of ["where is 8.8.8.8 located? accessibility and dns", "which country is 1.1.1.1 in, accessibility and ssl", "where is 8.8.8.8 located? wcag and dns", "which country is 1.1.1.1 in, wcag and ssl"]) {
    const r = await find(q);
    ok(r.capabilityGap === "ip-geolocation" && r.capabilityGapCovered === false && r.rarestTermCovered === false, `"${q}" keeps the ip-geolocation gap (${r.capabilityGap})`);
    if (/wcag/.test(q)) ok(r.notOffered?.[0]?.aspect === "accessibility", `"${q}" still names the accessibility part`);
  }

  const d = await find("page color contrast broken links");
  ok(!d.corrected?.contrast, `contrast is not corrected (${JSON.stringify(d.corrected)})`);

  const e = await find("website audit");
  ok(e.results[0]?.slug === "domain-audit", `control: website audit still leads with domain-audit (${e.results[0]?.slug})`);
  const firstOff = e.results.findIndex((r) => ["x402-audit", "audit-report", "skill-wallet-audit", "skill-contract-audit"].includes(r.slug));
  ok(firstOff === -1 || e.results.slice(firstOff).every((r) => ["x402-audit", "audit-report", "skill-wallet-audit", "skill-contract-audit", "skill-openapi-audit"].includes(r.slug) || r.category === "crypto" || r.category === "payments"), "the payment and contract audits rank below the website rows");

  const f = await find("audit my smart contract");
  ok(f.results[0]?.slug === "skill-contract-audit", `control: a contract audit still leads for a contract query (${f.results[0]?.slug})`);
  const g = await find("check my website x402 paywall");
  ok(g.results.slice(0, 3).every((r) => r.category === "x402" || r.category === "payments"), "control: a website query that names x402 keeps the x402 tools first");

  // The connector's search reads the same ranking and carries the same note.
  const s = await search(LAUNCH);
  ok(!s.weakMatches && s.results.every((r) => !r.weak), "catalog.search marks no row weak for the launch query");
  ok(s.notOffered?.[0]?.aspect === "accessibility" && /demand\.request/.test(s.hint || ""), `catalog.search names the part and demand.request (${s.hint})`);
  const s2 = await search("accessibility check my website");
  ok(s2.weakMatches === true && s2.notOffered?.[0]?.aspect === "accessibility", "catalog.search keeps the accessibility-only query weak, with the note");
  const s3 = await search("convert miles to kilometers");
  ok(!("notOffered" in s3) && s3.results[0]?.slug === "unit-convert", "control: an ordinary search carries no notOffered field");
} finally {
  await srv.close?.();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
