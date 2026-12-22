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
import { computeAliasOrigins, routeQuery, allIndexedTools, recordSuccession, _cacheForTests, _resetFlatCacheForTest, _resetIndexRowsForTest } from "../src/x402-index.js";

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
  const sellers = routeQuery({ query: "url to markdown", top: 10, include: "external", ...ctx }).results.map((x) => x.seller);
  ok(sellers.includes("https://new.example") && !sellers.includes("https://old.example"), "and only the primary produces route rows");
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

