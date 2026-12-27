// /api/leaderboard is the public on-chain ranking surface. MCP's
// `top_x402_sellers` tool, the agent402-client SDK's `topSellers()`, the
// `/leaderboard` HTML page, and external integrations all read this same
// JSON. The MCP layer is locked (test-mcp-http.js); the upstream HTTP
// surface isn't. A regression here breaks every downstream surface at once.
//
// This test boots FREE_MODE and locks:
//
//   1. Default-args response (no query string) — the most common call path.
//      Envelope keys: spec ('x402-leaderboard/1'), asOf, scannedBlocks,
//      windowLabel, maxCallUsd, leaderboard[] (always an array — may be
//      empty during warming), cache{cachedAt, lastTriedAt, refreshIntervalMs},
//      include, sortServed, windowRequested, windowServed, totalSellers.
//   2. include default is 'all', sortServed default is 'usd'. Silent
//      default flip skews every uninformed query and the MCP `top_x402_sellers`
//      defaults piggyback on this.
//   3. Explicit include='external' is echoed.
//   4. Explicit sort='calls' is echoed as sortServed='calls'.
//   5. warming flag is a boolean (warming during cold start is OK; serving a
//      non-boolean here breaks downstream truthiness checks).
//   6. cache envelope has the documented keys (cachedAt may be null pre-warm).
//   7. When rows exist, per-row shape matches what MCP top_x402_sellers echoes:
//      { rank, name, network, wallet, callsSettled, totalUsd, uniqueBuyers }.
//      Conditional — CI may run before the first chain scan finishes.
//
//   node scripts/test-leaderboard-envelope.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// On port 0, the port read back from the child's own listening line
// (bootServer): a fixed port is answered by whatever else already holds it.
const srv = await bootServer({ stores: false, readyPath: null, env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  // Default-args call — the path agents hit first.
  const res = await fetch(`${BASE}/api/leaderboard`);
  ok(res.status === 200, `/api/leaderboard → 200 (got ${res.status})`);
  ok((res.headers.get("content-type") || "").includes("application/json"), `content-type is application/json (got ${res.headers.get("content-type")})`);
  const body = await res.json();

  // Envelope shape lock.
  ok(body.spec === "x402-leaderboard/1", `spec='x402-leaderboard/1' (got ${body.spec}) — versioned contract`);
  ok(typeof body.asOf === "string" && !isNaN(Date.parse(body.asOf)), `asOf is a parseable ISO timestamp (got ${body.asOf})`);
  ok(typeof body.scannedBlocks === "number", `scannedBlocks is a number (got ${typeof body.scannedBlocks})`);
  ok(typeof body.windowLabel === "string" && body.windowLabel.length > 0, `windowLabel is non-empty (got ${body.windowLabel})`);
  ok(typeof body.maxCallUsd === "number" && body.maxCallUsd > 0, `maxCallUsd is positive (got ${body.maxCallUsd}) — call-ceiling filter`);
  ok(Array.isArray(body.leaderboard), `leaderboard is an array (may be empty during warming)`);
  ok(body.cache && typeof body.cache === "object", "cache is an object");
  ok("cachedAt" in body.cache, `cache.cachedAt key present (value may be null pre-warm; got ${body.cache.cachedAt})`);
  // null before the first scan attempt (warming), ISO string after — same
  // pre-warm nullability as cachedAt above. This boots with
  // X402_SYNC_ON_START=false, which now also skips the boot scan, so the
  // never-tried null is the correct envelope value here.
  ok(body.cache.lastTriedAt === null || typeof body.cache.lastTriedAt === "string", `cache.lastTriedAt is string or null pre-warm (got ${typeof body.cache.lastTriedAt})`);
  ok(typeof body.cache.refreshIntervalMs === "number" && body.cache.refreshIntervalMs > 0, `cache.refreshIntervalMs is positive (got ${body.cache.refreshIntervalMs})`);
  ok(typeof body.totalSellers === "number" && body.totalSellers >= 0, `totalSellers is non-negative number (got ${body.totalSellers})`);
  ok(typeof body.warming === "boolean", `warming is boolean (got ${typeof body.warming}) — downstream checks rely on this`);

  // Defaults. These are baked into MCP top_x402_sellers' defaults too — a
  // flip here silently rotates what every uninformed agent sees.
  //
  // CHANGED 2026-09-13, and this assertion pinned the OLD value for a day: the
  // default was `all`, which ranked the HOST on its own board while /sell
  // commits in writing that we "exclude ourselves from our own leaderboard".
  // The HTML page honoured that and this JSON surface did not, and our row is
  // inflated by our own canary and volume runs - the exact criticism
  // /transparency levels at other people's counts. `external` is the default
  // now; `?include=all` still returns the full board, with the host row
  // carrying `self: true` so no consumer can build a ranking that quietly
  // includes us. Pinned here as the DISCLOSURE, not just the string.
  ok(body.include === "external", `default include is 'external' - the host is not ranked on its own board (got ${body.include})`);
  {
    const all = await (await fetch(`${BASE}/api/leaderboard?include=all`)).json();
    ok(all.include === "all", `?include=all is still served (got ${all.include})`);
    const rows = Array.isArray(all.leaderboard) ? all.leaderboard : [];
    const selfRows = rows.filter((r) => r && r.self === true);
    const hostOnDefault = (Array.isArray(body.leaderboard) ? body.leaderboard : []).filter((r) => r && r.self === true);
    ok(hostOnDefault.length === 0, "the default board carries no self row at all");
    ok(selfRows.length === rows.filter((r) => r && r.self).length,
       `every self row on ?include=all is flagged (${selfRows.length} flagged)`);
  }
  ok(body.sortServed === "usd", `default sortServed is 'usd' (got ${body.sortServed})`);
  ok(typeof body.windowServed === "string" && body.windowServed.length > 0, `windowServed is a non-empty string (got ${body.windowServed})`);
  ok(body.windowRequested === body.windowServed, `default windowRequested === windowServed (got requested=${body.windowRequested}, served=${body.windowServed})`);

  // Explicit args echoed back.
  const ext = await (await fetch(`${BASE}/api/leaderboard?include=external&sort=calls&top=3`)).json();
  ok(ext.include === "external", `?include=external is echoed (got ${ext.include})`);
  ok(ext.sortServed === "calls", `?sort=calls is echoed as sortServed='calls' (got ${ext.sortServed})`);
  ok(Array.isArray(ext.leaderboard) && ext.leaderboard.length <= 3, `?top=3 caps leaderboard length (got ${ext.leaderboard.length})`);

  // Per-row shape lock — only when rows exist. CI is allowed to run during
  // warming; when rows show up, every row carries the documented shape that
  // MCP top_x402_sellers also echoes.
  if (body.leaderboard.length > 0) {
    const row = body.leaderboard[0];
    for (const k of ["rank", "name", "network", "wallet", "callsSettled", "totalUsd", "uniqueBuyers"]) {
      ok(k in row, `row carries ${k} (got keys: ${Object.keys(row).join(",")})`);
    }
    ok(typeof row.totalUsd === "number", `row.totalUsd is a number (got ${typeof row.totalUsd})`);
    ok(typeof row.callsSettled === "number", `row.callsSettled is a number (got ${typeof row.callsSettled})`);
  } else {
    console.log("note: leaderboard empty (warming) — per-row shape lock skipped");
  }

  // ?chain=celo: the Celo board (src/evm-chain-boards.js) in the same envelope,
  // served under the same include, sort and top rules; /leaderboard renders it.
  {
    const celo = await (await fetch(`${BASE}/api/leaderboard?chain=celo&top=3&sort=calls`)).json();
    ok(celo.spec === "x402-leaderboard/1" && celo.chain === "celo" && celo.network === "eip155:42220", `?chain=celo serves the Celo board (got chain=${celo.chain}, network=${celo.network})`);
    ok(Array.isArray(celo.leaderboard) && celo.leaderboard.length <= 3 && typeof celo.warming === "boolean" && celo.include === "external" && celo.sortServed === "calls", "the Celo board takes the same include, sort and top rules");
    ok(typeof celo.windowLabel === "string" && typeof celo.maxCallUsd === "number" && celo.cache && "cachedAt" in celo.cache, "the Celo board carries the envelope's window, ceiling and cache keys");
    ok(/left out of this chain's scan/.test(celo.concentrationLegend?.selfRow || ""), "its legend says no row is ours");
    // A chain that is not ranked is refused by name, never answered the Base
    // board: an unknown value and a chain we settle on but do not rank alike.
    for (const asked of ["nope", "polygon", "POLYGON"]) {
      const r = await fetch(`${BASE}/api/leaderboard?chain=${asked}`);
      const b = await r.json();
      ok(r.status === 400 && b.error === "chain_not_ranked" && b.chain === asked.toLowerCase() && b.leaderboard === undefined && Array.isArray(b.ranked) && b.ranked.includes("base") && b.ranked.includes("celo") && /Ranked chains: /.test(b.message || ""), `?chain=${asked} answers 400 chain_not_ranked with the ranked chains (got ${r.status} ${b.error})`);
    }
    for (const asked of ["", "base", "BASE"]) {
      const r = await fetch(`${BASE}/api/leaderboard?chain=${asked}`);
      const b = await r.json();
      ok(r.status === 200 && b.spec === "x402-leaderboard/1" && b.chain === undefined && Array.isArray(b.leaderboard), `control: chain=${asked || "(empty)"} serves the Base board as before`);
    }
    const page = await (await fetch(`${BASE}/leaderboard`)).text();
    ok(/<section id="celo"/.test(page) && page.includes("/api/leaderboard?chain=celo"), "/leaderboard has the Celo section");
  }

  console.log(`\n${pass} passed (warming=${body.warming}, rows=${body.leaderboard.length})`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
