// Unit tests for router alias collapse in the x402 Index.
//
// A retired bootstrap host that 308-redirects to the seller's real domain
// stays "healthy" forever (the crawler follows redirects and lands on the
// real manifest), duplicating every route row and doubling the operator's
// per-seller Sybil-cap slots. computeAliasOrigins flags such origins so
// routeQuery drops them; the subset-of-slugs test keeps genuinely distinct
// subdomain sellers ranking.
//
// Offline, no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { findRelatedSellers } from "../src/find.js";
import { indexSnapshot, routableSellerSummaries, __resetRoutableSummaryMemoForTest, warmSellerLookup, sellerLookupBlock, sellerEntry, computeAliasOrigins, routeQuery, allIndexedTools, sellerMovedTo, recordSuccession, _cacheForTests, _resetFlatCacheForTest, _resetIndexRowsForTest } from "../src/x402-index.js";

const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); };

const cache = _cacheForTests();
cache.clear();

const ctx = {
  baseUrl: "https://agent402.tools",
  catalog: {},
  prices: {},
  network: "base",
  toolCount: 0,
  walletName: "agent402.base.eth",
};

function tool(seller, slug, name = slug) {
  return { seller, method: "POST", route: `/${slug}`, slug, name, description: "url to markdown converter", category: "other", tags: [], price: 0.005 };
}
function seed(origin, homepage, slugs, { error = null } = {}) {
  cache.set(origin, {
    manifest: { name: "seller", homepage },
    tools: slugs.map((s) => tool(origin, s)),
    fetchedAt: Date.now(),
    error,
    history: [1, 1, 1, 1, 1],
  });
}

// ---- 1. redirect alias collapses; primary keeps ranking ----
seed("https://md.example", "https://md.example", ["url-to-markdown", "extract-web-data"]);
seed("https://old-host.example", "https://md.example", ["url-to-markdown", "extract-web-data"]);
{
  const aliases = computeAliasOrigins(cache);
  ok(aliases.has("https://old-host.example"), "redirect alias is flagged");
  ok(!aliases.has("https://md.example"), "self-canonical primary is not flagged");
  const r = routeQuery({ query: "url to markdown", top: 10, include: "external", ...ctx });
  const sellers = r.results.map((x) => x.seller);
  ok(sellers.includes("https://md.example"), "primary ranks");
  ok(!sellers.includes("https://old-host.example"), "alias produces no route rows");
  ok(r.sellers === 1, `alias does not count as a second seller (got ${r.sellers})`);
}

// ---- 2. subset (not just equal) tool sets still collapse ----
seed("https://old-host.example", "https://md.example", ["url-to-markdown"]);
{
  const aliases = computeAliasOrigins(cache);
  ok(aliases.has("https://old-host.example"), "stale alias with a subset of the primary's tools is flagged");
}

// ---- 3. distinct-tools subdomain is a real seller, not an alias ----
seed("https://foo.example", "https://foo.example", ["ocr-image"]);
seed("https://api.foo.example", "https://foo.example", ["translate-text"]);
{
  const aliases = computeAliasOrigins(cache);
  ok(!aliases.has("https://api.foo.example"), "subdomain with distinct tools keeps ranking");
}

// ---- 4. mutual-pointing pair collapses neither ----
seed("https://a.example", "https://b.example", ["thing"]);
seed("https://b.example", "https://a.example", ["thing"]);
{
  const aliases = computeAliasOrigins(cache);
  ok(!aliases.has("https://a.example") && !aliases.has("https://b.example"), "mutual pointers collapse neither");
}

// ---- 5. no collapse onto an errored primary ----
cache.clear();
seed("https://md.example", "https://md.example", ["url-to-markdown"], { error: "ECONNREFUSED" });
seed("https://old-host.example", "https://md.example", ["url-to-markdown"]);
{
  const aliases = computeAliasOrigins(cache);
  ok(!aliases.has("https://old-host.example"), "alias of a dead primary keeps serving buyers");
}

// ---- 6. homepage pointing at an unlisted host is not an alias ----
cache.clear();
seed("https://bar.example", "https://github.example/bar", ["thing"]);
{
  const aliases = computeAliasOrigins(cache);
  ok(aliases.size === 0, "homepage on an unlisted host never flags");
}

// ---- 7. Sybil cap: alias no longer doubles an operator's slots ----
cache.clear();
seed("https://md.example", "https://md.example", ["url-to-markdown", "url-markdown-pro"]);
seed("https://old-host.example", "https://md.example", ["url-to-markdown", "url-markdown-pro"]);
seed("https://rival.example", "https://rival.example", ["url-to-markdown-fast"]);
{
  const r = routeQuery({ query: "url to markdown", top: 3, include: "external", ...ctx });
  const perSeller = {};
  for (const x of r.results) perSeller[x.seller] = (perSeller[x.seller] || 0) + 1;
  ok(!perSeller["https://old-host.example"], "alias takes zero shortlist slots");
  ok(perSeller["https://rival.example"] >= 1, "rival gets a slot instead of the operator's duplicate");
}

// ---- 7a. an old host that moved and has no tools left ----
// The old host answers a permanent redirect to the new home, which is listed
// with the tools; the old host's own entry holds none. Only the old host's own
// recorded redirect folds it.
{
  const OLD = "https://zantoro.old-platform.example", HOME = "https://api.zantoro.example";
  const listedHosts = () => { __resetRoutableSummaryMemoForTest(); return routableSellerSummaries().map((s) => s.origin); };
  const indexed = () => indexSnapshot(ctx).sellers.map((s) => s.origin);
  const names = (origins, origin) => origins.some((o) => o === origin); // a whole origin, never a part of one
  const related = () => { __resetRoutableSummaryMemoForTest(); return findRelatedSellers("zantoro", routableSellerSummaries()).map((s) => s.origin); };
  const lookup = async (q) => { await warmSellerLookup({ force: true }); return sellerLookupBlock(q, { baseUrl: "https://b.example" })?.matches.map((m) => m.origin) ?? null; };
  const entry = (over) => ({ manifest: { name: "seller" }, tools: [], fetchedAt: Date.now(), error: null, history: [1, 1, 1], ...over });
  const start = (over) => { cache.clear(); seed(HOME, HOME, ["invoice-parse"]); cache.set(OLD, entry(over)); };

  start({});
  ok(!computeAliasOrigins(cache).has(OLD) && names(indexed(), OLD) && names(listedHosts(), OLD) && related().length === 2, "control: with no redirect, a host with no tools stays listed");
  ok((await lookup("zantoro"))?.length === 2, "control: and the name lookup names both");
  start({ redirectedTo: HOME });
  ok(computeAliasOrigins(cache).has(OLD) && !computeAliasOrigins(cache).has(HOME), "an old host with no tools that redirects to its listed home is folded, and the home is not");
  ok(!names(indexed(), OLD) && names(indexed(), HOME), "/api/index lists the home alone");
  ok(!names(listedHosts(), OLD) && related().join() === HOME, "/api/find's relatedSellers name the home alone");
  ok((await lookup("zantoro"))?.join() === HOME, "/api/find's seller block names the home alone");
  ok((await lookup("zantoro.old-platform.example"))?.join() === OLD, "a query for the old host itself is still answered");
  ok(sellerEntry(OLD)?.origin === OLD, "and its own record is still read");

  // A payTo search: the old host's rows name one address, its home's rows
  // another, and another seller lists the first too.
  {
    const PAY = `0x${"a1".repeat(20)}`, NEW_PAY = `0x${"b2".repeat(20)}`, OTHER = "https://unrelated.example";
    const priced = (to, over) => entry({ tools: [{ slug: "invoice-parse", method: "POST", route: "/api/invoice-parse", price: "$0.01", paid: true, payToByNetwork: { "eip155:8453": to } }], ...over });
    const matches = async (q) => { await warmSellerLookup({ force: true }); return sellerLookupBlock(q, { baseUrl: "https://b.example" }); };
    cache.clear(); cache.set(OLD, priced(PAY, { redirectedTo: HOME })); cache.set(HOME, priced(NEW_PAY)); cache.set(OTHER, priced(PAY));
    const both = await matches(PAY);
    const row = (block, o) => block.matches.find((m) => m.origin === o);
    const named = (block) => block.matches.map((m) => m.origin).sort().join();
    ok(named(both) === [OLD, OTHER].sort().join(), `a payTo search names the sellers that use the address (${named(both)})`);
    ok(row(both, OLD)?.currentHome === HOME && row(both, OLD).verdict.endsWith("seller=zantoro.old-platform.example") && !("currentHome" in row(both, OTHER)), "a moved one with its current home, only there");
    ok(both.note.includes("currentHome is the listed seller the index folds a match into"), "and the block says what a current home is");
    cache.delete(OTHER);
    ok(named(await matches(PAY)) === OLD && row(await matches(PAY), OLD).currentHome === HOME, "alone, the same");
    ok(named(await matches(NEW_PAY)) === HOME && !("currentHome" in row(await matches(NEW_PAY), HOME)), "CONTROL: the home's own address names the home");
    ok(!(await matches(NEW_PAY)).note.includes("currentHome"), "CONTROL: with no moved match the block says nothing of one");
    ok(row(await matches("zantoro.old-platform.example"), OLD)?.currentHome === HOME, "the old host's own name is answered with it and its home");
    cache.set(OTHER, priced(PAY)); cache.set(HOME, priced(PAY));
    ok(named(await matches(PAY)) === [OLD, HOME, OTHER].sort().join() && (await matches(PAY)).matches.at(-1).origin === OLD, "a home that uses the address too is named before its old host");
    // The home takes its old host's place in the order, once; the answer shows
    // five rows, and no other seller loses its own.
    {
      const OLD2 = "https://older.example", others = [0, 1, 2, 3, 4].map((i) => `https://other-${i}.example`);
      const order = async (list, q = PAY) => {
        cache.clear();
        for (const o of list) cache.set(o, priced(PAY, o === OLD || o === OLD2 ? { redirectedTo: HOME } : {}));
        const b = await matches(q);
        return { rows: b.matches.map((m) => m.origin).join(), host: b.host, total: b.matched ?? b.matches.length };
      };
      const late = await order([OLD, ...others, HOME]);
      ok(late.rows === [HOME, ...others.slice(0, 4)].join() && late.host === "api.zantoro.example" && late.total === 7, `a home listed after five others is shown in its old host's place (${late.rows}; of ${late.total})`);
      ok((await order([OLD, others[0], HOME])).rows === [HOME, others[0], OLD].join(), "once, and its old host after the others");
      ok((await order([others[0], HOME, others[1], OLD])).rows === [others[0], HOME, others[1], OLD].join(), "a home already above its old host keeps its own place");
      ok((await order([HOME, ...others, OLD])).rows === [HOME, ...others.slice(0, 4)].join(), "with five others between them too");
      ok((await order([others[0], OLD, others[1], OLD2, others[2], HOME])).rows === [others[0], HOME, others[1], others[2], OLD].join(), "two old hosts with one home give it the first one's place, once");
      ok((await order([OLD, OLD2, HOME])).rows === [HOME, OLD, OLD2].join(), "and both are still named when there is room");
    }
    // A homepage field folds a seller too: the address still names its user.
    cache.clear(); cache.set(OLD, priced(PAY, { manifest: { name: "seller", homepage: HOME } })); cache.set(HOME, priced(NEW_PAY));
    ok(computeAliasOrigins(cache).has(OLD) && (await matches(PAY)).host === "zantoro.old-platform.example" && named(await matches(PAY)) === OLD, "a seller folded by its homepage is the one its address names");
    // Two moves: the last home is given.
    const LAST = "https://last.zantoro.example";
    cache.clear(); cache.set(OLD, priced(PAY, { redirectedTo: HOME })); cache.set(HOME, priced(NEW_PAY, { redirectedTo: LAST })); cache.set(LAST, priced(NEW_PAY)); cache.set(OTHER, priced(PAY));
    ok(row(await matches(PAY), OLD)?.currentHome === LAST && row(await matches(PAY), OTHER), "a home that moved on is followed to the current one");
  }

  // Two empty hosts, each on www, that redirect to each other: neither folds.
  {
    const A = "https://www.loop-a.example", B = "https://www.loop-b.example";
    cache.clear(); cache.set(A, entry({ redirectedTo: B })); cache.set(B, entry({ redirectedTo: A }));
    ok(names(indexed(), A) && names(indexed(), B) && computeAliasOrigins(cache).size === 0, `two empty hosts that redirect to each other both stay listed (${indexed()})`);
    cache.clear(); cache.set(A, entry({ redirectedTo: "https://loop-b.example" })); cache.set(B, entry({ redirectedTo: "https://loop-a.example/" }));
    ok(computeAliasOrigins(cache).size === 0, "written without www too");
  }

  // Nobody else's word folds a host.
  start({ manifest: { name: "seller", homepage: HOME } });
  ok(!computeAliasOrigins(cache).has(OLD), "a homepage field alone folds no host that has no tools");
  start({});
  cache.set(HOME, { ...cache.get(HOME), redirectedTo: OLD });
  ok(!computeAliasOrigins(cache).has(OLD), "another host's redirect to it folds nothing of its own");
  start({});
  cache.set(HOME, { ...cache.get(HOME), manifest: { name: "seller", homepage: OLD } });
  ok(!computeAliasOrigins(cache).has(OLD), "nor does another host's homepage field");
  start({ redirectedTo: "https://unlisted.example" });
  ok(!computeAliasOrigins(cache).has(OLD), "a redirect to a host we do not list folds nothing");
  start({ redirectedTo: HOME });
  cache.set(HOME, { ...cache.get(HOME), error: "HTTP 500" });
  ok(!computeAliasOrigins(cache).has(OLD), "nor does a redirect to a home in error");
  start({ redirectedTo: HOME });
  cache.set(HOME, { ...cache.get(HOME), redirectedTo: OLD });
  ok(!computeAliasOrigins(cache).has(OLD) && !computeAliasOrigins(cache).has(HOME), "two hosts that redirect to each other both stay");
  cache.clear();
  __resetRoutableSummaryMemoForTest();
}

// ---- 7b. a permanent redirect folds by address, whatever the tools are called ----
// The old host's rows came from a registry (named by path), the primary's from
// its OpenAPI (named by operationId): one seller, listed twice (2026-12-21).
cache.clear();
seed("https://new.example", "https://new.example", ["a", "b", "c"]);
seed("https://old.example", "https://old.example", ["a", "b"]);
for (const t of cache.get("https://new.example").tools) t.slug = `op-${t.slug}`;
{
  ok(!computeAliasOrigins(cache).has("https://old.example"), "control: with no redirect, a different name keeps the host listed");
  const old = cache.get("https://old.example");
  cache.set("https://old.example", { ...old, redirectedTo: "https://new.example" });
  const aliases = computeAliasOrigins(cache);
  ok(aliases.has("https://old.example") && !aliases.has("https://new.example"), "a redirected host whose tools sit at the primary's addresses is folded");
  const sellers = new Set(routeQuery({ query: "url to markdown", top: 10, include: "external", ...ctx }).results.map((x) => x.seller));
  ok(sellers.has("https://new.example") && !sellers.has("https://old.example"), "and only the primary produces route rows");
  // The tool directory lists each origin's rows on its own: the same proofs
  // take the old host's rows off it, and nothing weaker does.
  const listed = () => { _resetFlatCacheForTest(); _resetIndexRowsForTest(); return new Set(allIndexedTools({ ourTools: [], excludeOrigin: "http://127.0.0.1:1", limit: 50 }).results.map((x) => x.seller)); };
  ok(listed().has("https://new.example") && !listed().has("https://old.example"), "the directory lists the primary's rows and not the redirected host's");
  const primary = cache.get("https://new.example");
  cache.set("https://new.example", { ...primary, error: "HTTP 500" });
  ok(listed().has("https://old.example"), "a redirected host stays in the directory while its new home is in error");
  cache.set("https://new.example", primary);
  cache.set("https://old.example", { ...old, manifest: { name: "seller", homepage: "https://new.example" } });
  ok(listed().has("https://old.example"), "a homepage field alone takes nothing off the directory");
  cache.set("https://old.example", old);
  ok(listed().has("https://old.example"), "control: with no redirect the old host is in the directory");
  cache.set("https://old.example", { ...old, redirectedTo: "https://new.example" });
  cache.set("https://new.example", { ...primary, redirectedTo: "https://old.example" });
  ok(listed().has("https://old.example") && listed().has("https://new.example") && computeAliasOrigins(cache).size === 0, "two origins that redirect to each other: neither is folded, so neither is lost");
  cache.set("https://new.example", primary);
  cache.set("https://old.example", old);
  seed("https://was.example", "https://was.example", ["unlike-any-other"]);
  ok(listed().has("https://was.example"), "control: an origin with no succession is in the directory");
  recordSuccession("https://was.example", "https://new.example");
  ok(!listed().has("https://was.example"), "a recorded succession takes the old origin's rows off the directory");
  cache.set("https://new.example", { ...primary, redirectedTo: "https://was.example" });
  for (const t of primary.tools) cache.get("https://was.example").tools.push({ ...t, seller: "https://was.example" });
  ok(listed().has("https://new.example") && !listed().has("https://was.example") && !computeAliasOrigins(cache).has("https://new.example"), "the successor stays listed even when it redirects back to the origin it replaced");
  cache.set("https://new.example", primary);
  cache.set("https://old.example", { ...old, redirectedTo: "https://new.example", tools: [...old.tools, tool("https://old.example", "only-here")] });
  ok(!computeAliasOrigins(cache).has("https://old.example"), "a redirected host with a tool the primary lacks stays listed");
  cache.set("https://old.example", { ...old, redirectedTo: "https://new.example", tools: old.tools.map((t) => ({ ...t, method: "GET" })) });
  ok(!computeAliasOrigins(cache).has("https://old.example"), "the same path under another verb is not the same address");
  cache.set("https://old.example", { ...old, manifest: { name: "seller", homepage: "https://new.example" } });
  ok(!computeAliasOrigins(cache).has("https://old.example"), "a homepage field alone still needs the names");
}

// ---- 8 and 9. generated deployment hostnames (*.up.railway.app) ----
// A healthy, self-canonical origin whose tools are all paid on Base mainnet
// to `wallet`; each tool is the shared `tool` fixture with a price and payee.
const WALLET_A = `0x${"7a".repeat(20)}`;
const WALLET_B = `0x${"8b".repeat(20)}`;
const CUSTOM = "https://agents.example.com";
function seedHealthyOrigin(origin, slugs, wallet) {
  const tools = slugs.map((s) => Object.assign(tool(origin, s), {
    price: 0.01, networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": wallet },
  }));
  cache.set(origin, { manifest: { name: "seller", homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1, 1, 1] });
}
const SAME_TOOLS = ["url-to-markdown", "extract-web-data"];

// 8. The same service, payee and tools on a generated host: that host folds.
cache.clear();
seedHealthyOrigin("https://seller-production.up.railway.app", SAME_TOOLS, WALLET_A);
seedHealthyOrigin(CUSTOM, SAME_TOOLS, WALLET_A);
{
  const folded = computeAliasOrigins(cache);
  ok(folded.has("https://seller-production.up.railway.app"), "8: the generated host serving the custom domain's service is folded");
  ok(!folded.has(CUSTOM), "8: the custom domain itself stays listed");
  const { results } = routeQuery({ query: "url to markdown", top: 10, include: "external", ...ctx });
  ok(results.every((x) => x.seller !== "https://seller-production.up.railway.app"), "8: no route row comes from the folded host");
}

// 9. Sharing only the wallet, or only the tools, folds nothing.
cache.clear();
seedHealthyOrigin(CUSTOM, SAME_TOOLS, WALLET_A);
const loneMatches = {
  "https://other-production.up.railway.app": [["url-to-markdown", "summarize-page"], WALLET_A, "same wallet, other tools"],
  "https://third-production.up.railway.app": [SAME_TOOLS, WALLET_B, "same tools, other wallet"],
};
for (const [origin, [slugs, wallet]] of Object.entries(loneMatches)) seedHealthyOrigin(origin, slugs, wallet);
{
  const folded = computeAliasOrigins(cache);
  for (const [origin, [, , why]] of Object.entries(loneMatches)) ok(!folded.has(origin), `9: ${why} is not a deployment alias`);
}

cache.clear();
console.log("router-alias tests passed");

// A manifest served from another origin by permanent redirect makes the
// asking origin an alias of the target (2026-09-10: a seller's retired Sepolia
// hostname 308'd its manifest to the mainnet one and stayed listed beside it
// with its old chain, because the manifest carried no homepage field).
{
  const { redirectedOriginOf, indexSnapshot, routableSellerSummaries } = await import("../src/x402-index.js");
  ok(redirectedOriginOf("https://old.example", "https://new.example/.well-known/x402") === "https://new.example", "redirectedOriginOf names the target origin of a cross-origin redirect");
  ok(redirectedOriginOf("https://old.example", "https://old.example/.well-known/x402") === null && redirectedOriginOf("https://old.example", null) === null, "same-origin or absent final URL is not a redirect");
  cache.clear();
  seed("https://svc-mainnet.example", undefined, ["brief", "signal"]);
  cache.set("https://svc-test.example", { manifest: { name: "seller" }, tools: ["brief", "signal"].map((s) => tool("https://svc-test.example", s)), fetchedAt: Date.now(), error: null, history: [1, 1, 1], redirectedTo: "https://svc-mainnet.example" });
  const a = computeAliasOrigins(cache);
  ok(a.has("https://svc-test.example") && !a.has("https://svc-mainnet.example"), "an origin whose manifest was redirected to a listed seller is that seller's alias (no homepage field needed)");
  const sellers = new Set(routableSellerSummaries().map((s) => s.origin));
  ok(sellers.has("https://svc-mainnet.example") && !sellers.has("https://svc-test.example"), "the alias is hidden from the seller summaries the index and rosters render");
  const snap = indexSnapshot({ ...ctx });
  ok(!(snap.sellers || []).some((s) => s.origin === "https://svc-test.example") && (snap.sellers || []).some((s) => s.origin === "https://svc-mainnet.example"), "and from the index snapshot, while the target stays listed");
  cache.set("https://svc-test.example", { ...cache.get("https://svc-test.example"), redirectedTo: "https://elsewhere.example" });
  ok(!computeAliasOrigins(cache).has("https://svc-test.example"), "a redirect to an origin we do not list folds nothing (the seller must exist in the cache)");
  cache.clear();
}

// A lookup of a seller that moved by permanent redirect is answered from the
// origin it moved to (sellerMovedTo; GET /api/index?seller= and the status page).
{
  const OLD = "https://old-host.example", HOME = "https://new-host.example", LAST = "https://last-host.example";
  const entry = (extra = {}, tools = [tool(HOME, "run")]) => ({ tools, fetchedAt: Date.now(), error: null, ...extra });
  const moved = (h = "old-host.example") => { const m = sellerMovedTo(h); return m ? `${m.from} > ${m.to}` : null; };
  cache.clear(); cache.set(OLD, entry({ redirectedTo: HOME }, [])); cache.set(HOME, entry());
  ok(moved() === `${OLD} > ${HOME}` && moved(OLD) === `${OLD} > ${HOME}`, `an old host with no tools left is answered from its new origin (${moved()})`);
  ok(moved("new-host.example") === null, "the new origin answers for itself");
  cache.set(OLD, entry({ redirectedTo: HOME }));
  ok(moved() === `${OLD} > ${HOME}`, "and so is one whose tools the new origin lists");
  cache.set(OLD, entry({ redirectedTo: HOME }, [tool(OLD, "only-here")]));
  ok(moved() === null, "one that still holds a tool the new origin does not list answers for itself");
  cache.set(OLD, entry({ redirectedTo: HOME }, [])); cache.set(HOME, { ...entry(), error: "HTTP 500" });
  ok(moved() === null, "nor while the new origin is in error");
  cache.delete(HOME);
  ok(moved() === null, "nor when we do not list the new origin");
  cache.set(HOME, entry({ redirectedTo: LAST })); cache.set(LAST, entry());
  ok(moved() === `${OLD} > ${LAST}`, "a second move is followed to the end");
  cache.set(LAST, entry({ redirectedTo: OLD }));
  ok(moved() === null, "a loop folds nothing");
  cache.clear();
}
console.log("ok - router alias: moved sellers are answered from their new origin");
