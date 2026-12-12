// The router reads an outside row's own words back from its envelope.
// /api/route serves an outside row's visible fields as values we built (the
// method and path, an empty description, no tags, a slug made from the path);
// the seller's name, description, tags and slug ride only in sellerProvided.
// The external leg (resolveExternalSeller, src/server.js) reads them back
// through forRouter (src/router-envelope.js) before the match floor
// (routeMatchOrder, src/tools/route-execute.js), and the floor scores the
// seller's own slug as matchSlug. Here only the envelope can decide the match:
// a row whose visible fields share no word with the task is kept through
// forRouter, and dropped without it; a row whose only matching word is its own
// slug is kept only while matchSlug is carried and read.
//   node scripts/test-router-envelope-readback.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.X402_INDEX_CRAWL = "off";
import { readFileSync } from "node:fs";
import { routeQuery, _cacheForTests, _resetFlatCacheForTest, _resetIndexRowsForTest } from "../src/x402-index.js";
import { forRouter, routerRow } from "../src/router-envelope.js";
import { routeMatchOrder, lexicalScoreOf } from "../src/tools/route-execute.js";
import { serverSource } from "./lib/server-source.js";
import { handOffFamilyOf } from "../src/capability-gaps.js";
import { routeExcludedCategory, peopleAdjacent } from "../src/route-category.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const TASK = "convert pdf to markdown";
const cache = _cacheForTests();
const entry = (name, tools) => ({ manifest: { name }, tools, fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1] });
const tool = (origin, over) => ({ seller: origin, method: "POST", route: "/api/x7", price: "$0.002", category: "utility", tags: [], ...over });
cache.clear();
// Described: its own description and tags carry the task; its path does not.
cache.set("https://described.example", entry("Doc Works", [tool("https://described.example", { slug: "x7", name: "Doc Works", description: "Convert a PDF file to markdown text.", tags: ["pdf", "markdown"] })]));
// Slug only: its own slug carries the task; its description and tags do not.
cache.set("https://slugonly.example", entry("Q Labs", [tool("https://slugonly.example", { route: "/api/q9", slug: "pdf-markdown-convert", name: "Q", description: "Fast and reliable.", tags: [] })]));
// Its task words sit only in a sentence the envelope does not serve (written to
// the reader): the router and the directory search still match the whole text.
cache.set("https://trimmed.example", entry("Tm", [tool("https://trimmed.example", { route: "/api/t3", slug: "t3", name: "Tm", description: "Fast and reliable. You get markdown text from any PDF file to convert.", tags: [] })]));
// Control: nothing it wrote shares a word with the task.
cache.set("https://unrelated.example", entry("Wx", [tool("https://unrelated.example", { route: "/api/w1", slug: "forecast", name: "Wx", description: "Hourly weather forecast for a city.", tags: ["weather"] })]));
_resetFlatCacheForTest(); _resetIndexRowsForTest();

const served = routeQuery({ query: TASK, top: 60, include: "external", baseUrl: "http://127.0.0.1:1", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "" });
const rows = served.results || [];
const at = (r, host) => r.find((x) => String(x.seller || x.url || "").includes(host));
const d = at(rows, "described.example"), s = at(rows, "slugonly.example");
ok(d && s, `/api/route ranks both rows on the seller's raw words (${rows.map((r) => r.seller).join(", ")})`);
ok(d?.description === "" && JSON.stringify(d?.tags) === "[]" && d?.slug === "api-x7" && d?.sellerProvided?.description?.includes("markdown"),
  `the served row's visible fields are ours; its own words ride in sellerProvided (${JSON.stringify({ name: d?.name, slug: d?.slug, description: d?.description })})`);

// The served envelope carries the descriptive sentences only; the router
// matches the whole description (listedDescriptionFor through forRouter).
{
  const t = at(rows, "trimmed.example");
  ok(t && t.sellerProvided?.description === "Fast and reliable." && t.sellerProvided?.descriptionSentencesDropped === 1 && !JSON.stringify(t).includes("markdown"),
    `a sentence written to the reader is not served on /api/route (${JSON.stringify(t?.sellerProvided)})`);
  const tr = at(forRouter(served).results, "trimmed.example");
  ok(tr?.description?.includes("markdown") && routerRow(tr).description === tr.description,
    `the router reads the whole description, once and again (${JSON.stringify(tr?.description)})`);
  ok(routeMatchOrder(TASK, [tr]).items.length === 1, "a row matched only by a sentence the envelope leaves out is kept by the router");
  const { allIndexedTools } = await import("../src/x402-index.js");
  const found = allIndexedTools({ search: "markdown", limit: 50 });
  const hit = (found.tools || found.rows || found.results || []).find((r) => String(r.seller || "").includes("trimmed.example"));
  ok(hit && !JSON.stringify(hit).includes("markdown"), `the directory search matches the whole description and serves only the kept sentences (${hit ? "found" : "missing"})`);
}

// The legend says what why.matchedOn.slug scores, and it is true: the
// slug-only row's visible slug shares no word with the task, its own does.
ok(/why\.matchedOn\.slug scores the seller's own slug/.test(served.neutrality?.ranking || "") && s?.slug === "api-q9" && s?.why?.matchedOn?.slug > 0,
  `the ranking legend says matchedOn.slug scores the seller's own slug, as the slug-only row shows (${JSON.stringify(s?.why?.matchedOn)})`);

// Without the read-back the visible fields alone share no word with the task.
const bare = routeMatchOrder(TASK, [d, s].filter(Boolean));
ok(bare.items.length === 0, `control: the visible fields alone meet no match floor (${bare.items.length} kept)`);

const read = forRouter(served).results;
const rd = at(read, "described.example"), rs = at(read, "slugonly.example");
// The control row, as routeQuery would serve it, read back the same way.
const ru = at(read, "unrelated.example") || routerRow({ seller: "https://unrelated.example", name: "POST /api/w1", slug: "api-w1", description: "", tags: [], sellerProvided: { untrusted: true, name: "Wx", slug: "forecast", description: "Hourly weather forecast for a city.", tags: ["weather"] } });
ok(rd?.description?.includes("markdown") && rd?.slug === "api-x7" && rd?.matchSlug === "x7",
  `forRouter reads the description and slug back from the envelope; the served slug stays (${JSON.stringify({ slug: rd?.slug, matchSlug: rd?.matchSlug })})`);
const kept = routeMatchOrder(TASK, [rd, rs, ru].filter(Boolean)).items.map((r) => r.seller);
ok(kept.some((k) => k === "https://described.example"), `a row matched only by its envelope description is kept (${kept.join(", ")})`);
ok(kept.some((k) => k === "https://slugonly.example"), `a row matched only by its own slug (matchSlug) is kept (${kept.join(", ")})`);
ok(!kept.some((k) => k === "https://unrelated.example"), "control: a row whose own words share nothing with the task is still dropped");
ok(lexicalScoreOf(TASK, rs, { name: false }) >= 10 && lexicalScoreOf(TASK, { ...rs, matchSlug: undefined }, { name: false }) === 0,
  "the slug-only row scores on matchSlug and on nothing else");

// The gates read what the ranking reads: a listing named for a hand-off-only
// family or for people data by its own slug alone meets the gate on the
// router row, though its visible slug is built from the path.
{
  const row = (slug, route) => routerRow({ seller: "https://g.example", slug: route.slice(1).replace(/\//g, "-"), name: `POST ${route}`, route, description: "", tags: [], sellerProvided: { untrusted: true, slug, name: "Notify", description: "Deliver a short notice." } });
  const sms = row("sms-send", "/v1/notify");
  ok(sms.slug === "v1-notify" && handOffFamilyOf(sms, "")?.id === "sms" && handOffFamilyOf({ ...sms, matchSlug: undefined }, "") === null, `the hand-off gate reads the seller's own slug (${handOffFamilyOf(sms, "")?.id})`);
  const owner = row("owner-lookup", "/v1/lookup");
  ok(peopleAdjacent(owner) === true && peopleAdjacent({ ...owner, matchSlug: undefined }) === false, "the people-data judge is asked about a listing whose own slug is people-adjacent");
  const people = row("people-search", "/v1/lookup");
  ok(routeExcludedCategory(people) === "personal_data" && routeExcludedCategory({ ...people, matchSlug: undefined }) === null, "the people-data rule reads the seller's own slug");
  const plain = row("weather-forecast", "/v1/wx");
  ok(handOffFamilyOf(plain, "") === null && routeExcludedCategory(plain) === null && peopleAdjacent(plain) === false, "control: an ordinary slug meets no gate");
}

// Our own rows and rows with no envelope pass through unchanged.
const ours = { ours: true, slug: "pdf-to-markdown", name: "PDF to markdown", description: "ours", sellerProvided: { slug: "x" } };
ok(routerRow(ours) === ours && routerRow({ slug: "a" }).matchSlug === undefined, "our own row and a row with no envelope are read as served");
ok(forRouter(null) === null && forRouter({ results: null }).results === null, "a result with no rows is returned as given");

// The external leg applies it to both of its searches (the task's wording and
// a pinned endpoint's own host and path).
const src = serverSource();
const start = src.indexOf("async function resolveExternalSeller(");
const fn = src.slice(start, start + 6000);
ok(/import \{[^}]*\bforRouter\b[^}]*\} from "\.\/router-envelope\.js"/.test(src), "server.js reads the envelope through src/router-envelope.js");
ok((fn.match(/forRouter\(await routeQueryAsync\(/g) || []).length === 2 && !/= await routeQueryAsync\(/.test(fn), "both of the resolver's searches go through forRouter");
const rx = readFileSync(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
ok(/row\?\.matchSlug \?\? row\?\.slug/.test(rx), "the match floor scores the seller's own slug where the resolver kept it");

// The /api/route label (withDispatchFields -> dispatchEligibility) reads the
// row as the router does: a hand-off listing named only by its own slug is
// labelled listed_only on the served row, as the router decides on its row.
{
  const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");
  const cache = _cacheForTests();
  const O = "https://notify-shop.example";
  cache.clear();
  cache.set(O, { manifest: { name: "Notify" }, fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1],
    tools: [{ seller: O, method: "POST", route: "/v1/notify", slug: "sms-send", name: "Notify", description: "Deliver a short notice to a phone number.", category: "messaging", tags: ["notify"], price: "$0.01",
      networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0x" + "12".repeat(20) }, payToSourceByNetwork: { "eip155:8453": "live" } }] });
  _resetFlatCacheForTest(); _resetIndexRowsForTest();
  const x = (routeQuery({ query: "sms send notify phone", top: 5, include: "external" }).results || []).find((r) => r.seller === O);
  const args = { routable: true, networks: ["eip155:8453"], settled: 500, payers: 50, priceUsd: 0.01, spendChains: ["base"], seller: O };
  const served = x && dispatchEligibility({ ...args, routeText: x }), router = x && dispatchEligibility({ ...args, routeText: routerRow(x) });
  ok(x && x.slug !== "sms-send" && router?.reason === "listed_only" && served?.reason === router.reason, `the served row's label equals the router's verdict (${served?.reason} / ${router?.reason})`);
  const plain = { ...x, slug: "v1-notify", sellerProvided: { ...x.sellerProvided, slug: "notify" } };
  const plainReason = dispatchEligibility({ ...args, routeText: plain }).reason;
  ok(plainReason !== "listed_only" && plainReason === dispatchEligibility({ ...args, routeText: routerRow(plain) }).reason, `control: a row that is no hand-off gets the same label on both reads (${plainReason})`);
  cache.clear();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
