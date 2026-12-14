#!/usr/bin/env node
// The Celo facilitator's discovery feed is the index's fourth registry row.
//
// The feed answers the {items, pagination:{limit, offset, total}} contract the
// other open registries answer, but serves at most 100 rows a page whatever
// limit is asked (read 2026-12-14). The pager ends on a page shorter than the
// size it asked for, so a source asking 1000 would read the first 100 rows of a
// longer feed and stop; the row names pageSize 100. This suite replays the
// feed's own page (scripts/fixtures/celo-discovery-resources.json: the live
// answer with every seller host, path, wallet, description and example
// replaced, so it names no seller) through the discovery fetcher's test seam
// and checks:
//   1. the row: url, paginate, synthesizeTools, strict, pageSize 100, a
//      neutral public label, and not read as the Bazaar (no curated quality);
//   2. one pass over the fixture: every origin found, tools synthesized on the
//      Celo network with their payTo, one GET asking limit=100;
//   3. a feed longer than a page is walked whole at 100 a page, and the
//      control (the same row asking 1000) stops after the first page;
//   4. strict hygiene: a Celo Sepolia-only listing and a placeholder origin
//      are dropped and counted;
//   5. a page that fails mid-walk publishes nothing.
// Offline: no request leaves the process.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.X402_INDEX_CRAWL = "off";
delete process.env.BAZAAR_PAGE_SIZE;
const dir = mkdtempSync(join(tmpdir(), "celo-feed-"));
process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");

const idx = await import("../src/x402-index.js");
const { __setDiscoveryFetchForTest, __discoverSourceForTest, __discoveryStateForTest, __discoverySourcesForTest } = idx;
const { isBazaarDiscoveryUrl } = await import("../src/bazaar-pager.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const FEED_URL = "https://api.x402.celo.org/discovery/resources";
const CELO = "eip155:42220";
const fixture = JSON.parse(readFileSync(new URL("./fixtures/celo-discovery-resources.json", import.meta.url), "utf8"));

// A stub of the feed: serves `items` the way the live feed does (limit
// clamped to 100, offset honored, pagination echoed), recording every URL.
function feedStub(items, { failAtOffset = null } = {}) {
  const asked = [];
  const fetcher = async (url) => {
    asked.push(url);
    const u = new URL(url);
    const limit = Math.min(100, Math.max(1, parseInt(u.searchParams.get("limit") || "100", 10)));
    const offset = Math.max(0, parseInt(u.searchParams.get("offset") || "0", 10));
    if (failAtOffset != null && offset >= failAtOffset) throw new Error("stub feed: page read failed");
    return { x402Version: 2, items: items.slice(offset, offset + limit), pagination: { limit, offset, total: items.length }, disclaimer: fixture.disclaimer };
  };
  return { fetcher, asked };
}
const originsOf = (items) => new Set(items.map((i) => new URL(i.resource).origin));

// 1. The row.
const row = __discoverySourcesForTest().find((s) => s.url === FEED_URL);
ok(!!row, "the Celo facilitator feed is a discovery source");
ok(row?.paginate === true && row?.synthesizeTools === true && row?.strict === true, "it paginates, synthesizes tools and is strict, like the other open registries");
ok(row?.pageSize === 100, "it asks 100 rows a page, the most the feed serves");
ok(row?.label === "facilitator discovery registry 4", `its public label is neutral (${row?.label})`);
ok(!isBazaarDiscoveryUrl(FEED_URL), "the feed is not read as the Bazaar (no curated quality, no Bazaar-only rules)");
ok(row?.seedImmediately !== true, "it is crawl-gated like the other open registries (no immediate seed)");
ok(fixture.items.length === fixture.pagination.total && fixture.items.length > 0, `the fixture holds one whole page of the feed (${fixture.items.length} rows)`);
ok(fixture.items.every((i) => /\.example$/.test(new URL(i.resource).hostname)), "the fixture names no seller host (placeholder hosts only)");

// 2. One pass over the fixture.
{
  const { fetcher, asked } = feedStub(fixture.items);
  __setDiscoveryFetchForTest(fetcher);
  await __discoverSourceForTest(row);
  const st = __discoveryStateForTest();
  const status = st.status.get(row.name);
  const want = originsOf(fixture.items);
  ok(status && status.error === null, `the pass ends without an error (${status?.error})`);
  ok(status?.resources === fixture.items.length, `every row is read (${status?.resources})`);
  ok(status?.origins === want.size, `every origin is found (${status?.origins} of ${want.size})`);
  ok([...want].every((o) => st.discoveredSeeds.includes(o)), "every origin is seeded for the crawl");
  ok(asked.length === 1 && /[?&]limit=100&offset=0$/.test(asked[0]), `one GET, asking limit=100 (${asked.join(" ")})`);
  const tools = [...want].flatMap((o) => st.bazaarTools.get(o) || []);
  ok(tools.length === fixture.items.length, `a tool is synthesized for every row (${tools.length})`);
  ok(tools.every((t) => (t.networks || []).includes(CELO) || Object.keys(t.payToByNetwork || {}).includes(CELO)), "each tool carries the Celo network");
  const payTos = new Set(fixture.items.flatMap((i) => i.accepts.map((a) => a.payTo.toLowerCase())));
  ok(tools.every((t) => Object.values(t.payToByNetwork || {}).some((w) => payTos.has(String(w).toLowerCase()))), "each tool carries the payTo its row states");
  ok(status?.droppedTestnet === 0 && status?.droppedJunk === 0, "the live page has no testnet-only row and no placeholder origin");
}

// 3. A feed longer than one page is walked whole at 100 rows a page.
{
  const many = [];
  for (let i = 0; i < 250; i++) {
    const base = fixture.items[i % fixture.items.length];
    many.push({ ...base, resource: `https://bulk-${i % 60}.example/api/tool-${i}` });
  }
  const { fetcher, asked } = feedStub(many);
  __setDiscoveryFetchForTest(fetcher);
  await __discoverSourceForTest(row);
  const status = __discoveryStateForTest().status.get(row.name);
  ok(status?.resources === 250 && status?.origins === 60, `250 rows over 3 pages are read whole (${status?.resources} rows, ${status?.origins} origins)`);
  ok(asked.length === 3 && asked.every((u, p) => u.endsWith(`limit=100&offset=${p * 100}`)), `three GETs at 100 a page (${asked.length})`);

  // Control: the same row asking the default 1000 stops after the first page.
  const control = feedStub(many);
  __setDiscoveryFetchForTest(control.fetcher);
  const { pageSize, ...asked1000 } = row;
  await __discoverSourceForTest({ ...asked1000, name: "control-1000" });
  const cst = __discoveryStateForTest().status.get("control-1000");
  ok(cst?.resources === 100 && control.asked.length === 1, `control: asking 1000 a page reads only the first 100 rows (${cst?.resources})`);
}

// 4. Strict hygiene on this feed's networks.
{
  const base = fixture.items[0];
  const testnetOnly = { ...base, resource: "https://sepolia-only.example/api/x", accepts: base.accepts.map((a) => ({ ...a, network: "eip155:11142220" })) };
  const junk = { ...base, resource: "https://api.example.com/x" };
  const { fetcher } = feedStub([...fixture.items, testnetOnly, junk]);
  __setDiscoveryFetchForTest(fetcher);
  await __discoverSourceForTest(row);
  const st = __discoveryStateForTest();
  const status = st.status.get(row.name);
  ok(status?.droppedTestnet === 1 && status?.droppedJunk === 1, `a Celo Sepolia-only row and a placeholder origin are dropped (${status?.droppedTestnet}, ${status?.droppedJunk})`);
  ok(!st.discoveredSeeds.includes("https://sepolia-only.example") && !st.discoveredSeeds.includes("https://api.example.com"), "neither is seeded");
}

// 5. A page that fails mid-walk publishes nothing.
{
  const fresh = Array.from({ length: 150 }, (_, i) => ({ ...fixture.items[0], resource: `https://late-${i}.example/api/t` }));
  const { fetcher } = feedStub(fresh, { failAtOffset: 100 });
  __setDiscoveryFetchForTest(fetcher);
  await __discoverSourceForTest(row);
  const st = __discoveryStateForTest();
  ok(/page read failed/.test(st.status.get(row.name)?.error || ""), "the failed page is the pass's error");
  ok(!st.discoveredSeeds.some((o) => o.startsWith("https://late-")) && ![...st.bazaarTools.keys()].some((o) => o.startsWith("https://late-")), "no origin from the failed pass is seeded or published");
}

__setDiscoveryFetchForTest(null);
rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
