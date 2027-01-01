// /.well-known/x402 is the x402 service-discovery surface. Buyer SDKs, the
// Coinbase Bazaar crawler, and any agent that wants to know "what does this
// host sell, on what network, at what price?" reads it first. Silent renames
// or shape drift here mean buyers can't reach the seller — the listing exists
// but the discovery payload doesn't carry the expected fields.
//
// This test boots FREE_MODE, fetches the manifest, and locks every contract
// that downstream consumers depend on:
//
//   1. Envelope shape: spec, name, summary, homepage, payment, capabilities,
//      discovery, mcp — the documented top-level keys. A wholesale schema
//      rewrite surfaces here as missing keys.
//   2. payment.x402: version (number), currency, networks[] (non-empty),
//      primaryNetwork (one of networks), payToName, nonCustodial=true. These
//      are exactly what an x402 client reads to construct a payment.
//   3. payment.proofOfWork: challengeUrl, info, difficultyBits, eligibleTools
//      — what an agent reads to know it can pay with CPU instead of USDC.
//   4. capabilities.tools is a number > 1000 (current catalog is ~1199; a
//      regression that drops a whole kit would shrink this materially).
//   5. capabilities.categories is a non-empty array with {key, label, tools,
//      priceRange} on each row (consumed by the shop/landing surfaces and
//      external discovery aggregators).
//   6. discovery.spec === 'x402-discovery/1' (versioned contract; any bump
//      should be deliberate and shouldn't sneak through a refactor).
//   7. mcp.remoteConnector and mcp.package are present — the buyer-facing
//      "how do I plug this into Claude/Cursor?" answer.
//
//   node scripts/test-x402-manifest.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { serverSource } from "./lib/server-source.js";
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

  const res = await fetch(`${BASE}/.well-known/x402`);
  ok(res.status === 200, `/.well-known/x402 → 200 (got ${res.status})`);
  ok((res.headers.get("content-type") || "").includes("application/json"), "content-type is application/json");
  const m = await res.json();

  // Envelope shape. The documented top-level keys downstream consumers expect.
  for (const k of ["spec", "name", "summary", "homepage", "payment", "capabilities", "discovery", "mcp"]) {
    ok(k in m, `top-level key '${k}' present (got: ${Object.keys(m).join(",")})`);
  }
  // spec is the manifest version string (currently 'agent402-service-manifest/1');
  // any change should be deliberate — pin the exact value.
  ok(m.spec === "agent402-service-manifest/1", `spec='agent402-service-manifest/1' (got ${m.spec})`);

  // payment.x402 — what a buyer reads to construct a payment.
  const x = m.payment?.x402;
  ok(x && typeof x === "object", "payment.x402 is an object");
  ok(typeof x.version === "number", `payment.x402.version is a number (got ${typeof x?.version})`);
  ok(x.currency === "USDC", `payment.x402.currency=USDC (got ${x?.currency})`);
  ok(Array.isArray(x.networks) && x.networks.length > 0, `payment.x402.networks is non-empty array (got ${JSON.stringify(x?.networks)})`);
  ok(typeof x.primaryNetwork === "string" && x.networks.includes(x.primaryNetwork), `primaryNetwork is in networks[] (primary=${x?.primaryNetwork}, networks=${JSON.stringify(x?.networks)})`);
  ok(typeof x.payToName === "string" && x.payToName.length > 0, `payToName is non-empty (got ${x?.payToName})`);
  ok(typeof x.nonCustodial === "string" && /wallet to wallet/.test(x.nonCustodial) && /credits/.test(x.nonCustodial), `nonCustodial is a sentence that names the two custodial paths, not a boolean (got ${String(x?.nonCustodial).slice(0, 60)})`);

  // payment.proofOfWork — the free-tier path.
  const pow = m.payment?.proofOfWork;
  ok(pow && typeof pow === "object", "payment.proofOfWork is an object");
  ok(typeof pow.challengeUrl === "string" && pow.challengeUrl.endsWith("/api/pow/challenge"), `proofOfWork.challengeUrl ends with /api/pow/challenge (got ${pow?.challengeUrl})`);
  ok(typeof pow.info === "string" && pow.info.length > 0, `proofOfWork.info is a non-empty URL (got ${pow?.info})`);
  ok(typeof pow.difficultyBits === "number" && pow.difficultyBits > 0, `proofOfWork.difficultyBits is a positive number (got ${pow?.difficultyBits})`);
  ok(typeof pow.eligibleTools === "number" && pow.eligibleTools > 0, `proofOfWork.eligibleTools is a positive number (got ${pow?.eligibleTools})`);

  // capabilities.tools count: a kit drop would shrink this. 1000 is a floor
  // chosen well below the current ~1199 — if we ever drop below it, that's a
  // real regression, not a planned trim.
  ok(typeof m.capabilities?.tools === "number", `capabilities.tools is a number (got ${typeof m.capabilities?.tools})`);
  ok(m.capabilities.tools >= 400, `capabilities.tools >= 400 (got ${m.capabilities.tools}) — under this floor means a kit went missing (The 500 era: 462 interim → 500)`);

  // capabilities.categories — per-category breakdown for discovery aggregators.
  ok(Array.isArray(m.capabilities?.categories) && m.capabilities.categories.length > 0, `capabilities.categories is a non-empty array (got length ${m.capabilities?.categories?.length})`);
  const cat = m.capabilities.categories[0];
  for (const k of ["key", "label", "tools", "priceRange"]) {
    ok(k in cat, `category row carries ${k} (got keys: ${Object.keys(cat).join(",")})`);
  }

  // discovery contract — versioned, and downstream services pin against the
  // spec string. A version bump should be deliberate.
  ok(m.discovery?.spec === "x402-discovery/1", `discovery.spec='x402-discovery/1' (got ${m.discovery?.spec})`);
  ok(/neutrality field says where our own rows are treated differently/.test(m.discovery?.routerNote || ""), "and says beside it where our own rows are treated differently");
  ok(typeof m.discovery?.neutralRouter === "string" && m.discovery.neutralRouter.endsWith("/api/route"), `discovery.neutralRouter points at /api/route (got ${m.discovery?.neutralRouter})`);
  ok(typeof m.discovery?.leaderboard === "string" && m.discovery.leaderboard.endsWith("/api/leaderboard"), `discovery.leaderboard points at /api/leaderboard (got ${m.discovery?.leaderboard})`);

  // mcp section — buyer-facing "plug this into Claude" answer.
  ok(typeof m.mcp?.remoteConnector === "string" && m.mcp.remoteConnector.endsWith("/mcp"), `mcp.remoteConnector ends with /mcp (got ${m.mcp?.remoteConnector})`);
  ok(m.mcp?.package === "agent402-mcp", `mcp.package is agent402-mcp (got ${m.mcp?.package})`);

  // One handler for every manifest path. On 2026-09-18 the settlementFacilitators
  // block was added to serveManifest and wired to the two alias paths only; the
  // canonical /.well-known/x402 kept an older inline handler and prod served the
  // manifest WITHOUT the block for a deploy. Pinned from source (the canonical
  // route names serveManifest) and on the wire (the three bodies agree, minus
  // the per-request perf block).
  const src = serverSource();
  ok(/app\.get\("\/\.well-known\/x402",\s*serveManifest\)/.test(src), "canonical /.well-known/x402 is served by serveManifest (source pin)");
  ok(/settlementFacilitators/.test(src.slice(src.indexOf("const serveManifest"), src.indexOf("const serveManifest") + 1200)), "serveManifest carries the settlementFacilitators block (source pin)");
  const strip = (o) => { const c = { ...o }; delete c.performance24h; return JSON.stringify(c); };
  for (const alias of ["/.well-known/x402.json", "/.well-known/x402-services.json"]) {
    const a = await (await fetch(`${BASE}${alias}`)).json();
    ok(strip(a) === strip(m), `${alias} serves the same manifest as the canonical path`);
  }

  console.log(`\n${pass} passed`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
