// Seller reputation states measurements, never a judgment of the seller. A
// record, its labels and methods, the seller card line, the re-check answer
// and every page that describes it (the method page, llms.txt and
// llms-full.txt, openapi, the changelog entries) are read here for words that
// characterize a seller (dishonest, unreliable, bad and their kin). The price
// metric is "price matches listing": what was compared, not a verdict.
// Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { stripTags } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";
import { readChangelogMd } from "./lib/changelog-md.js"; // CHANGELOG.md and CHANGELOG-archive.md as one history

const R = await import("../src/seller-reputation.js");
const { sellerReputationLineHtml } = await import("../src/market-page.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

export const JUDGMENT = /\b(dis)?honest(y|ly)?\b|\bunreliab(le|ility)\b|\breliab(le|ility)\b|\bbad\b|\buntrust(worthy|ed)\b|\btrustworthy\b|\bscam\w*|\bfraud\w*|\bshady\b|\bpoor(ly)?\b|\bliar\b|\bcheat\w*|\bsketchy\b|\bsuspicious\b|\bgood\b|\bblacklist\w*/i;
const hits = (text) => {
  const out = [];
  const re = new RegExp(JUDGMENT.source, "gi");
  let m;
  while ((m = re.exec(String(text)))) out.push(m[0]);
  return out;
};
const check = (label, text) => { const h = hits(text); ok(h.length === 0 && String(text).length > 0, `${label}: no judgment word${h.length ? ` (found: ${[...new Set(h)].join(", ")})` : ""}`); };

ok(hits("a dishonest seller").length === 1 && hits("Unreliable").length === 1 && hits("bad price").length === 1 && hits("price honesty").length === 1 && hits("measured uptime").length === 0, "control: the pattern catches each word and leaves plain measurement words alone");

// Records over every shape a seller can have: nothing measured, every metric
// low, every metric high, issue days, a re-check scheduled and measured.
const DAY = 86_400_000, NOW = Date.UTC(2026, 10, 19, 12), today = Math.floor(NOW / DAY);
const series = (ok, n) => { const s = []; for (let i = n - 1; i >= 0; i--) s.push(today - i, i < ok ? 1 : 0, 1); return s; };
const shapes = [
  {},
  { rec: { f: NOW - 40 * DAY, lc: NOW, lp: NOW, c: series(0, 20), p: series(0, 10), l: [today, 9000, today, 9000, today, 9000, today, 9000, today, 9000], q: [10, 0, NOW] }, delivery: { d: series(0, 10) } },
  { rec: { f: NOW - 40 * DAY, lc: NOW, lp: NOW, c: series(20, 20), p: series(10, 10), l: [today, 100, today, 100, today, 100, today, 100, today, 100], q: [10, 10, NOW], rk: NOW }, delivery: { d: series(10, 10) }, recheck: { requestedAt: NOW - 1000 } },
  { rec: { f: NOW - 40 * DAY, lc: NOW, lp: NOW, c: series(5, 20), p: series(5, 10), l: [], q: [4, 1, NOW] }, ourSideDays: [today, today - 1], recheck: { requestedAt: NOW } },
];
for (const [i, sh] of shapes.entries()) check(`reputation record, shape ${i}`, JSON.stringify(R.reputationOf({ ...sh, now: NOW })));
for (const [i, sh] of shapes.entries()) check(`reputation summary, shape ${i}`, JSON.stringify(R.reputationSummaryOf(R.reputationOf({ ...sh, now: NOW }))));
check("summary legends", [R.REPUTATION_SUMMARY_LEGEND, R.TOOL_REPUTATION_SUMMARY_LEGEND].join(" | "));
{
  const { buildSellerReputationTool } = await import("../src/tools/seller-reputation-kit.js");
  const t = buildSellerReputationTool({ resolveKey: () => null, getEntry: () => null, getDetail: () => ({}), getRoutes: () => null, routeUrl: () => null, isSelf: () => false, readiness: () => ({ ready: true }) });
  check("the paid detail tool's name, description and example", [t.name, t.description, JSON.stringify(t.discovery.output.example)].join(" | "));
}
check("metric labels", Object.values(R.METRIC_LABELS).join(" | "));
check("metric methods", Object.values(R.METHODS).join(" | "));
check("legends and fixed phrases", [R.REPUTATION_LEGEND, R.TOOL_REPUTATION_LEGEND, R.DELIVERY_LABEL, R.OUR_SIDE_ISSUE].join(" | "));
for (const t of [{ price: 0.002, originDeclaredPrice: 0.001, quoteObservedAt: NOW - DAY }, { price: 0.001, originDeclaredPrice: 0.001, quoteObservedAt: NOW - DAY }, {}]) {
  check(`route row ${JSON.stringify(t).slice(0, 40)}`, JSON.stringify(R.toolReputationOf(t, { now: NOW })));
}
ok(R.METRIC_LABELS.priceMatchesListing === "price matches listing" && !Object.keys(R.METRIC_LABELS).some((k) => /honest/i.test(k)), "the price metric's field and label read price matches listing");
check("seller card line", stripTags(sellerReputationLineHtml({ origin: "https://seller.example" }, "seller.example")));

// The pages that describe it.
check("wiki/Seller-Reputation.md", read("wiki/Seller-Reputation.md"));
// A line's link (its text and target) is an address, read as one: a published
// page slug (/guides/x402-seller-reliability) is not wording about a seller.
const reputationLines = (text) => text.split("\n").filter((l) => /reputation/i.test(l)).map((l) => l.replace(/\[[^\]]*\]\([^)]*\)/g, "[link]")).join("\n");
check("llms.txt and llms-full.txt lines (src/seo.js)", reputationLines(read("src/seo.js")));
check("wiki/x402-Index-and-Router.md reputation row", reputationLines(read("wiki/x402-Index-and-Router.md")));
{
  const pages = read("src/pages.js");
  const from = pages.indexOf('paths["/api/reputation"]'), to = pages.indexOf("// Instance-wide MPP offer");
  ok(from > 0 && to > from, "found the openapi reputation paths");
  check("openapi reputation paths", pages.slice(from, to));
}
{
  const srv = serverSource();
  const from = srv.indexOf("app.post(RECHECK_PATH"), to = srv.indexOf("\n});", from);
  ok(from > 0 && to > from, "found the re-check route");
  check("the re-check route's answers", srv.slice(from, to));
}
{
  const cl = readChangelogMd();
  const from = cl.indexOf("(seller reputation)");
  ok(from > 0, "found the seller reputation changelog entry");
  check("CHANGELOG.md seller reputation entry", cl.slice(from, cl.indexOf("\n### ", from)));
  const js = read("src/changelog.js");
  check("src/changelog.js reputation items", js.split("\n").filter((l) => /\/api\/reputation/.test(l)).join("\n"));
}

{
  // The guide describes the free summary as it is served: one word per metric
  // and a verdict, never a score, sample size or method; those are named as
  // the paid tool's.
  const { guidePage } = await import("../src/guides.js");
  const html = String(guidePage("https://agent402.tools", "x402-seller-reliability") || "");
  ok(html.includes("<h1"), "rendered the x402-seller-reliability guide");
  const md = stripTags(html.replace(/<code>/g, "`").replace(/<\/code>/g, "`")).replace(/\s+/g, " ");
  const free = md.slice(0, md.indexOf("seller-reputation"));
  ok(!/scored from 0 to 1|overall score|carries\s+its\s+method|low `delivery` score/i.test(md), "the guide never says the free record carries a score, method or sample size");
  ok(/`high`/.test(md) && /`medium`/.test(md) && /`low`/.test(md) && /`not-enough-data`/.test(md), "the guide names the four words");
  ok(md.includes(`${R.LEVEL_BANDS.high} or more`) && md.includes(`${R.LEVEL_BANDS.medium} or more`), "the guide's thresholds are the served bands");
  ok(/GET \/api\/seller-reputation/.test(md) && /scores, sample sizes, methods/.test(md), "the guide puts scores, sample sizes and methods in the paid tool");
  ok(free.length > 0, "the guide describes the free answer before naming the paid tool");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
