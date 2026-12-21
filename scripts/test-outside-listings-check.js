#!/usr/bin/env node
// The daily outside listings check (scripts/outside-listings-check.js and
// .github/workflows/outside-listings.yml), offline: every surface on a stubbed
// fetch, drift found and classified (money, claim, listing or copy), a healthy control read
// clean, each surface held to its request budget, an unreadable surface "not
// measured" (never a finding), the paging rule (a money finding pages on its
// second run in a row, not measured pages on the third, an acknowledged key
// never pages), the SigV4 signer against AWS's published example, and the
// workflow's triggers, secrets and issue text.
//
//   node scripts/test-outside-listings-check.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load as yamlLoad } from "js-yaml";
import {
  run, decidePaging, sigv4Headers, budgetedFetch, railsNamed, BUDGETS, SURFACES, UNMEASURED_PAGE_AFTER, AWS_READ_SECRETS,
  PAYSH_BASES, CLAWHUB_PACKAGE, PAGING_KINDS, retiredSourceFindings, RETIRED_SOURCE_NAMES, barredSourceId,
} from "./outside-listings-check.js";
import { waitingSummary } from "./lib/lag-wait.js";
import { MCP_LISTING_TOOLS } from "./lib/mcp-listings.js";
import { isHost } from "./lib/url-host.js";
import { RETIRED_RAILS, railKey } from "../src/rails.js";
import { BARRED_UPSTREAMS } from "../src/barred-upstreams.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROOT = new URL("..", import.meta.url);

// ---- fixtures: a small live catalog and an outside copy of it ---------------------
const HOST = "agent402.tools";
const T = `https://${HOST}`;
const NOW = Date.parse("2026-12-14T09:00:00Z");
const ENDPOINTS = [
  { method: "GET", path: "/api/hash", slug: "hash", price: "$0.001" },
  { method: "POST", path: "/api/extract", slug: "extract", price: "$0.002" },
  { method: "GET", path: "/api/us-macro-series", slug: "us-macro-series", price: "$0.001" },
  { method: "POST", path: "/api/image-describe", slug: "image-describe", price: "$0.01", quoted: true, quoteRange: { minUsd: 0.01, maxUsd: 0.1 } },
  ...Array.from({ length: 40 }, (_, i) => ({ method: "GET", path: `/api/t${i}`, slug: `t${i}`, price: "$0.003" })),
];
const LIVE_NETWORKS = ["base", "solana", "polygon", "arbitrum", "stellar", "algorand", "monad", "robinhood", "celo", "ink", "arc"];
const RETIRED = RETIRED_RAILS.map(railKey);
const awsDoc = (prices) => ({ openapi: "3.1.0", paths: Object.fromEntries(Object.entries(prices).map(([p, amt]) => [p, { get: { "x-payment-info": { scheme: "exact", network: "aws:base", asset: "iso4217:USD", price: { mode: "fixed", currency: "USD", amount: amt } } } }])) });
const LIVE_AWS = awsDoc({ "/hash": "0.001", "/t1": "0.003" });
const GOOD_DESC = "Paid per call in USDC on Base, Solana, Polygon, Arbitrum One, Monad, Celo, Arc, Ink, Stellar, or Algorand, or USDG on Robinhood Chain.";

function outside({ drift = false } = {}) {
  const resources = ENDPOINTS.map((e) => ({ resource: `${T}${e.path}`, method: e.method, metadata: e.quoteRange ? { price: "0.01-0.1 USD", pricingMode: "dynamic" } : { price: `${e.price.slice(1)} USD`, pricingMode: "fixed" }, deprecatedAt: null }));
  const index = ENDPOINTS.filter((e) => !e.quoteRange).map((e) => ({ url: `${T}${e.path}`, http_method: e.method, price_usd: Number(e.price.slice(1)), payment_network: "Base" }));
  index.push({ url: "https://other.example/api/hash", http_method: "GET", price_usd: 9, payment_network: "Avalanche" });
  index.push({ url: `${T}/mcp#macro.series`, http_method: "POST", price_usd: 0.001, payment_network: "Base" });
  let desc = GOOD_DESC, aws = awsDoc({ "/hash": "0.001", "/t1": "0.003" }), mcpVersion = null, npmLag = false, presenceSeen = Object.values(MCP_LISTING_TOOLS);
  // The pay skills listing: two operations at their live prices, PAY.md naming Solana.
  const payOp = (price) => ({ "x-price": price, description: `Hashes a string.\n\nPrice: ${price} per call, over x402.` });
  const paysh = { merged: false, openapi: { paths: { "/api/hash": { get: payOp("$0.001") }, "/api/t1": { get: payOp("$0.003") } } }, payMd: "---\nname: tools\n---\nEach route answers with an x402 challenge in USDC on Solana mainnet. Source data from the publishers." };
  const clawhub = { package: { name: "agent402-model-provider", latestVersion: repoVersion("openclaw/package.json"), scanStatus: "clean", summary: "Agent402 model provider." }, owner: null };
  if (drift) {
    resources[0].metadata.price = "0.002 USD"; // hash, money
    resources.push({ resource: `${T}/api/code-run`, method: "POST", metadata: { price: "0.01 USD", pricingMode: "fixed" }, deprecatedAt: null }); // retired, copy
    index[1].price_usd = 0.005; // extract, money
    index.push({ url: `${T}/api/code-run-pro`, http_method: "POST", price_usd: 0.05, payment_network: "Base" }); // retired, copy
    index.push({ url: `${T}/api/t2`, http_method: "GET", price_usd: 0.003, payment_network: "Sei" }); // retired network, money
    desc = `${GOOD_DESC.replace("Arc, Ink, ", "")} Also Avalanche and Optimism.`; // retired named (money), Arc and Ink missing (copy)
    aws = awsDoc({ "/hash": "0.002", "/t1": "0.003", "/gone": "0.001" }); // price money, path copy
    mcpVersion = "0.0.1";
    npmLag = true;
    presenceSeen = presenceSeen.filter((t) => t !== "macro.series");
    desc = `${desc} Macro series from FRED.`; // a retired data source named: claim
    paysh.openapi.paths["/api/t1"].get = payOp("$0.004"); // money (x-price and the description's price, one key)
    paysh.openapi.paths["/api/gone"] = { get: payOp("$0.001") }; // copy
    paysh.payMd += " Also on Avalanche. Rates from DefiLlama."; // money (network) and claim (source)
    clawhub.package = { ...clawhub.package, scanStatus: "suspicious", latestVersion: "0.0.1" }; // listing, copy
  }
  return {
    x402scan: { result: { data: { json: [{ origin: T, description: drift ? desc : "Let your AI act on the world.", resources }] } } },
    mppscan: { result: { data: { json: { total: 2, origins: [{ url: "https://someone.example", description: "x" }, { url: T, name: "Agent402", description: desc, resourceCount: drift ? 200 : ENDPOINTS.length }] } } } },
    index,
    aws,
    mcpVersion,
    npmLag,
    presence: { mcpSeen: presenceSeen, mcpMissing: [], stale: { "GET /api/hash": { cls: "scheme" } } },
    paysh,
    clawhub,
  };
}

const official = JSON.parse(readFileSync(new URL("src/generated/official-packages.json", ROOT), "utf8"));
const repoVersion = (rel) => JSON.parse(readFileSync(new URL(rel, ROOT), "utf8")).version;
const npmPkgs = official.packages.filter((p) => p.registry === "npm" && !p.renamedTo);

/** A stubbed fetch: answers every surface from `o`, counts requests by surface;
 *  `over` maps a surface to a status, "timeout", "garbage" or "endless". */
function stub(o, over = {}) {
  const counts = {};
  const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const surface = u.host === HOST ? "live" : u.host === "www.x402scan.com" ? "x402scan" : u.host === "www.mppscan.com" ? "mppscan" : u.host === "402index.io" ? "index402"
      : u.host === "registry.modelcontextprotocol.io" ? "registry" : u.host === "registry.npmjs.org" ? "npm" : /amazonaws\.com$/.test(u.host) ? "aws"
      : u.host === "raw.githubusercontent.com" ? "paysh" : u.host === "clawhub.ai" ? "clawhub" : "other";
    counts[surface] = (counts[surface] || 0) + 1;
    const o2 = over[surface];
    if (o2 === "timeout") return new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
    if (o2 === "garbage") return new Response("<html>not json</html>", { status: 200 });
    if (typeof o2 === "number") return new Response("{}", { status: o2 });
    if (surface === "live") {
      if (u.pathname === "/api/pricing") return json({ endpoints: ENDPOINTS });
      if (u.pathname === "/.well-known/x402") return json({ payment: { x402: { networks: LIVE_NETWORKS } } });
      if (u.pathname === "/aws/openapi.json") return json(LIVE_AWS);
    }
    if (surface === "x402scan") return json(o.x402scan);
    if (surface === "mppscan") return json(o.mppscan);
    if (surface === "index402") {
      const off = Number(u.searchParams.get("offset")), lim = Number(u.searchParams.get("limit"));
      if (o2 === "endless") return json({ services: Array.from({ length: lim }, (_, i) => ({ url: `https://x.example/${off + i}` })), total: 1e9 });
      return json({ services: o.index.slice(off, off + lim), total: o.index.length, limit: lim, offset: off });
    }
    if (surface === "registry") return json({ servers: [{ server: { name: official.mcpRegistryName, version: o.mcpVersion || repoVersion("mcp/server.json") }, _meta: { "io.modelcontextprotocol.registry/official": { isLatest: true } } }] });
    if (surface === "npm") {
      const name = decodeURIComponent(u.pathname.split("/")[1]);
      const p = npmPkgs.find((x) => x.name === name);
      const v = repoVersion(`${p.path}/package.json`);
      return json({ name, version: o.npmLag && name === npmPkgs[0].name ? "0.0.1" : v });
    }
    if (surface === "paysh") {
      const base = PAYSH_BASES.find((b) => String(url).startsWith(`${b}/`));
      if (!base || (base === PAYSH_BASES[0] && !o.paysh.merged) || (base === PAYSH_BASES[1] && o.paysh.merged)) return new Response("404: Not Found", { status: 404 });
      if (u.pathname.endsWith("/openapi.json")) return json(o.paysh.openapi);
      if (u.pathname.endsWith("/PAY.md")) return new Response(o.paysh.payMd, { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (surface === "clawhub") {
      ok(u.pathname === "/api/v1/packages/%40mikeypetrillo%2Fagent402-model-provider" && !init.headers?.authorization, `the ClawHub read is the package's public record by its publisher-scoped name, URL-encoded, with no token (${u.pathname})`);
      return json(o.clawhub);
    }
    if (surface === "aws") {
      if (u.host.startsWith("catalog.")) {
        ok(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\//.test(init.headers?.authorization || "") && !String(url).includes("AKIDTEST") && !String(url).includes("secret-test"), "the catalog read is signed in a header; the key is not in the URL");
        return json({ DetailsDocument: { Versions: [{ DeliveryOptions: [{ Details: { Endpoints: [{ Schemas: [{ Type: "OPEN_API", SchemaUrl: "https://bucket.s3.amazonaws.com/p/schema.json" }] }] } }] }] } });
      }
      return json(o.aws);
    }
    return new Response("{}", { status: 404 });
  };
  return { fetchImpl, counts };
}

const tmp = mkdtempSync(join(tmpdir(), "outside-listings-"));
const presenceFile = (state, now) => { if (!state.at) state = { ...state, at: new Date(now - 3600_000).toISOString() }; const f = join(tmp, `p${Math.random().toString(36).slice(2)}.json`); writeFileSync(f, JSON.stringify(state)); return f; };
const ENV = (o, extra = {}, now = NOW) => ({ OUTSIDE_LISTINGS_TARGET: T, AWS_MARKETPLACE_READ_KEY_ID: "AKIDTEST", AWS_MARKETPLACE_READ_KEY_SECRET: "secret-test", AWS_MARKETPLACE_PRODUCT_ID: "prod-test", OUTSIDE_LISTINGS_PRESENCE_STATE: presenceFile(o.presence, now), OUTSIDE_LISTINGS_TIMEOUT_MS: "200", ...extra });
const surf = (summary, s) => summary.surfaces.find((x) => x.surface === s);
const keys = (summary, s, kind) => surf(summary, s).findings.filter((f) => !kind || f.kind === kind).map((f) => f.key).sort();

// ---- 1. healthy control: nothing flagged -------------------------------------------
{
  const o = outside();
  const { fetchImpl, counts } = stub(o);
  const { summary, state } = await run({ env: ENV(o), fetchImpl, now: NOW });
  ok(SURFACES.every((s) => surf(summary, s).status === "measured"), `every surface is measured on the healthy control (${summary.surfaces.map((s) => `${s.surface}:${s.status}${s.reason ? `(${s.reason})` : ""}`).join(", ")})`);
  const all = summary.surfaces.flatMap((s) => s.findings);
  ok(all.length === 0, `the healthy control has no finding (${all.map((f) => f.key).join(", ") || "none"})`);
  ok(summary.action === "close" && Object.keys(state.money).length === 0, `a clean run closes (${summary.action})`);
  ok(SURFACES.every((s) => (counts[s] || 0) <= BUDGETS[s]) && counts.live === 3, `each surface stays inside its budget (${JSON.stringify(counts)})`);
  ok(JSON.stringify(surf(summary, "bazaar").staleCardsFromPresenceCheck) === JSON.stringify({ scheme: 1 }) && !counts.bazaar, "the route cards are referenced from the presence check's state, with no request");
}

// ---- 2. drift found, classified ---------------------------------------------------
let driftSummary, driftState;
{
  const o = outside({ drift: true });
  const { fetchImpl, counts } = stub(o);
  ({ summary: driftSummary, state: driftState } = await run({ env: ENV(o), fetchImpl, now: NOW }));
  const s = driftSummary;
  ok(keys(s, "aws", "money").join() === "aws:price:GET /hash" && keys(s, "aws", "copy").join() === "aws:not-live:GET /gone", `aws: the uploaded schema's price is money, an operation live lacks is copy (${keys(s, "aws").join(", ")})`);
  ok(keys(s, "x402scan", "money").join() === ["x402scan:network-not-offered:avalanche", "x402scan:network-not-offered:optimism", "x402scan:price:GET /api/hash"].join(), `x402scan: a price and each retired network named are money (${keys(s, "x402scan", "money").join(", ")})`);
  ok(keys(s, "x402scan", "copy").join() === ["x402scan:network-missing:arc", "x402scan:network-missing:ink", "x402scan:retired-listed:/api/code-run"].join(), `x402scan: a retired route listed and a live chain left out are copy (${keys(s, "x402scan", "copy").join(", ")})`);
  ok(keys(s, "mppscan", "money").join() === "mppscan:network-not-offered:avalanche,mppscan:network-not-offered:optimism" && keys(s, "mppscan", "copy").join() === "mppscan:count,mppscan:network-missing:arc,mppscan:network-missing:ink", `mppscan: retired networks money; count and missing rails copy (${keys(s, "mppscan").join(", ")})`);
  ok(keys(s, "index402", "money").join() === "index402:network-not-offered:sei,index402:price:POST /api/extract" && keys(s, "index402", "copy").join() === "index402:retired-listed:/api/code-run-pro", `index402: a price and a retired network are money, a retired route copy, another host's entry ignored (${keys(s, "index402").join(", ")})`);
  ok(keys(s, "registry").join() === `registry:version:${official.mcpRegistryName}` && keys(s, "registry", "money").length === 0, "registry: a version lag is copy");
  ok(keys(s, "npm").join() === `npm:version:${npmPkgs[0].name}` && keys(s, "npm", "money").length === 0 && counts.npm === npmPkgs.length, `npm: one read per published package, a lag is copy (${counts.npm} reads)`);
  ok(keys(s, "bazaar").join() === "bazaar:mcp-absent:macro.series" && keys(s, "bazaar", "money").length === 0, "bazaar: an MCP tool listing absent from the feed is copy");
  ok(keys(s, "paysh", "money").join() === "paysh:network-not-offered:avalanche,paysh:price:GET /api/t1" && keys(s, "paysh", "copy").join() === "paysh:not-live:/api/gone" && surf(s, "paysh").readFrom === "pull-request",
    `paysh: a price (stated twice, one finding) and a network live does not offer are money, a route live lacks is copy, read from the pull request while it is open (${keys(s, "paysh").join(", ")})`);
  ok(keys(s, "clawhub", "listing").join() === "clawhub:scan:suspicious" && keys(s, "clawhub", "copy").join() === `clawhub:version:${CLAWHUB_PACKAGE}`, `clawhub: a suspicious scan holds the listing (listing kind), a served version behind the repository is copy (${keys(s, "clawhub").join(", ")})`);
  ok(keys(s, "x402scan", "claim").join() === "x402scan:retired-source:fred" && keys(s, "mppscan", "claim").join() === "mppscan:retired-source:fred" && keys(s, "paysh", "claim").join() === "paysh:retired-source:defillama",
    "a data source we no longer read, named in a listing, is a claim finding on each surface that names it");
  ok(s.action === "hold", `money read for the first time holds; it does not page yet (${s.action})`);
  // Each class's count is the findings of that kind across the surfaces read.
  const ofKind = (k) => s.surfaces.flatMap((x) => x.findings).filter((f) => f.kind === k).length;
  const classes = ["money", "claim", "listing", "copy"];
  ok(classes.every((k) => ofKind(k) > 0 && s.counts[k] === ofKind(k)), `the summary counts each class (${JSON.stringify(s.counts)}; findings ${classes.map((k) => `${k} ${ofKind(k)}`).join(", ")})`);
  const log = JSON.stringify(s);
  ok(!log.includes("secret-test") && !log.includes("AKIDTEST") && !log.includes("prod-test"), "the summary carries no key and no product id");
}

// ---- 3. the paging rule -------------------------------------------------------------
{
  const o = outside({ drift: true });
  const second = await run({ env: ENV(o, {}, NOW + 86400_000), fetchImpl: stub(o).fetchImpl, now: NOW + 86400_000, prev: driftState });
  const all14 = driftSummary.surfaces.flatMap((x) => x.findings).filter((f) => PAGING_KINDS.has(f.kind));
  const lags = all14.filter((f) => f.lag).map((f) => f.key).sort();
  ok(all14.length === 14 && lags.join() === "index402:price:POST /api/extract,paysh:price:GET /api/t1,x402scan:price:GET /api/hash", `a price listed above live only lags; every other paging finding does not (${lags.join(", ")})`);
  ok(second.summary.action === "page" && second.summary.paging.repeatMoney.length === 11 && !second.summary.paging.repeatMoney.some((k) => lags.includes(k)), `the same money, claim and listing findings on the next run page, except a price listed above live (${second.summary.action}, ${second.summary.paging.repeatMoney.length})`);
  const week = await run({ env: ENV(o, {}, NOW + 7 * 86400_000), fetchImpl: stub(o).fetchImpl, now: NOW + 7 * 86400_000, prev: second.state });
  ok(week.summary.paging.repeatMoney.length === 14 && week.summary.paging.waiting.length === 0, `after 7 days all of them page (${week.summary.paging.repeatMoney.length})`);
  const acked = await run({ env: ENV(o, { OUTSIDE_LISTINGS_ACK: driftSummary.surfaces.flatMap((x) => x.findings).filter((f) => PAGING_KINDS.has(f.kind)).map((f) => f.key).join(",") }, NOW + 86400_000), fetchImpl: stub(o).fetchImpl, now: NOW + 86400_000, prev: driftState });
  ok(acked.summary.action === "close" && acked.summary.counts.acknowledged === 14, `acknowledged keys never page (${acked.summary.action})`);
  for (const kind of ["claim", "listing"]) {
    const a = decidePaging([{ surface: "paysh", status: "measured", findings: [{ kind, key: `k-${kind}` }] }], null, { now: NOW });
    const b = decidePaging([{ surface: "paysh", status: "measured", findings: [{ kind, key: `k-${kind}` }] }], a.state, { now: NOW });
    ok(a.action === "hold" && b.action === "page", `a ${kind} finding holds on its first run and pages on its second (${a.action}, ${b.action})`);
  }
  // Copy findings alone, on any number of runs, never page.
  const c = decidePaging([{ surface: "npm", status: "measured", findings: [{ kind: "copy", key: "npm:version:x" }] }], { money: { npm: ["npm:version:x"] } }, { now: NOW });
  ok(c.action === "close", "copy findings read twice never page");
  // A healthy run after drift closes.
  const healed = await run({ env: ENV(outside(), {}, NOW + 86400_000), fetchImpl: stub(outside()).fetchImpl, now: NOW + 86400_000, prev: driftState });
  ok(healed.summary.action === "close", "a clean run after drift closes");
  // A different money finding on the next run is new: it holds.
  const other = decidePaging([{ surface: "aws", status: "measured", findings: [{ kind: "money", key: "aws:price:GET /other" }] }], { money: { aws: ["aws:price:GET /hash"] } }, { now: NOW });
  ok(other.action === "hold" && other.paging.repeatMoney.length === 0, "a money finding the run before did not read holds, not pages");
  // Found, then unreadable, then found: the unreadable run keeps the record.
  const r1 = decidePaging([{ surface: "aws", status: "measured", findings: [{ kind: "money", key: "k" }] }], null, { now: NOW });
  const r2 = decidePaging([{ surface: "aws", status: "not-measured", findings: [] }], r1.state, { now: NOW });
  const r3 = decidePaging([{ surface: "aws", status: "measured", findings: [{ kind: "money", key: "k" }] }], r2.state, { now: NOW });
  ok(r1.action === "hold" && r2.action === "hold" && r3.action === "page", `found, unreadable, found pages on the third run (${r1.action}, ${r2.action}, ${r3.action})`);
  // A lost state (no previous run) never pages a money finding.
  const lost = await run({ env: ENV(o), fetchImpl: stub(o).fetchImpl, now: NOW, prev: null });
  ok(lost.summary.action === "hold", "with no previous state a money finding waits a run");
}

// ---- 3b. a lagging price alone: held 7 days, named meanwhile, never lost for good ------
{
  const D = 86400_000;
  const lag = { surface: "x402scan", status: "measured", findings: [{ kind: "money", lag: true, key: "x402scan:price:GET /a", detail: "GET /a listed at $0.007; live $0.006" }] };
  const at = (prev, day, r = lag) => decidePaging([r], prev, { now: NOW + day * D });
  let d = at(null, 0);
  const seen = [d.action];
  for (let day = 1; day <= 7; day++) { d = at(d.state, day); seen.push(d.action); }
  ok(seen.join() === "hold,hold,hold,hold,hold,hold,hold,page", `a price listed above live holds six days and pages on the seventh (${seen.join()})`);
  const first = at(null, 0);
  ok(/listed at \$0\.007/.test(waitingSummary(first.paging.waiting)) && waitingSummary([]) === "", "what waits is named for the run summary");
  // Lost on day 3: the wait starts again and ends 7 days later, no later.
  const lost = at(null, 3);
  ok(at(lost.state, 9).action === "hold" && at(lost.state, 10).action === "page", "a lost state costs one more 7-day wait and no more");
  for (const bad of [{ lagSince: "x" }, { lagSince: { "x402scan:price:GET /a": "not a date" } }, { lagSince: { "x402scan:price:GET /a": new Date(NOW + 99 * D).toISOString() } }, { lagSince: [1] }]) {
    ok(at(at(bad, 0).state, 7).action === "page", `a damaged state starts one new wait (${JSON.stringify(bad).slice(0, 60)})`);
  }
  // Unreadable in between keeps the clock; settled in between ends it.
  const blind = at(first.state, 5, { surface: "x402scan", status: "not-measured", findings: [] });
  ok(at(blind.state, 7).action === "page", "a day the surface could not be read does not restart the wait");
  const clean = at(first.state, 5, { surface: "x402scan", status: "measured", findings: [] });
  ok(clean.action === "close" && at(clean.state, 7).action === "hold", "a price corrected in between ends the wait");
  // The other direction overcharges the buyer against the listing: unchanged.
  const o = outside();
  o.x402scan.result.data.json[0].resources.find((x) => /\/api\/hash$/.test(x.resource)).metadata.price = "0.0001";
  const r1 = await run({ env: ENV(o), fetchImpl: stub(o).fetchImpl, now: NOW });
  const r2 = await run({ env: ENV(o, {}, NOW + D), fetchImpl: stub(o).fetchImpl, now: NOW + D, prev: r1.state });
  ok(r2.summary.action === "page" && r2.summary.paging.repeatMoney.join() === "x402scan:price:GET /api/hash", `a price listed below live pages on its second read (${r2.summary.action})`);
}

// ---- 4. unreadable is not measured; three in a row pages -----------------------------
{
  const o = outside({ drift: true });
  const cases = { x402scan: 500, mppscan: "garbage", index402: "timeout", registry: 404, npm: 503, aws: "timeout", paysh: 503, clawhub: "garbage" };
  const { fetchImpl } = stub(o, cases);
  let prev = null;
  const actions = [];
  let last;
  for (let i = 0; i < UNMEASURED_PAGE_AFTER; i++) {
    last = await run({ env: ENV(o, {}, NOW + i * 86400_000), fetchImpl, now: NOW + i * 86400_000, prev });
    prev = last.state;
    actions.push(last.summary.action);
  }
  const bad = Object.keys(cases);
  ok(bad.every((s) => surf(last.summary, s).status === "not-measured" && surf(last.summary, s).findings.length === 0), `an unreadable surface is not measured, with no finding (${bad.map((s) => `${s}:${surf(last.summary, s).reason}`).join(", ")})`);
  ok(surf(last.summary, "index402").reason === "timeout" && surf(last.summary, "mppscan").reason === "unparsable" && surf(last.summary, "x402scan").reason === "http-500", "each reason class is named");
  ok(actions.join() === "hold,hold,page" && last.summary.paging.unmeasuredStreaks.length === bad.length, `not measured holds twice and pages on the third run in a row (${actions.join()})`);
  ok(keys(last.summary, "bazaar").length === 1, "a readable surface is still read beside the unreadable ones");
  // Live production unreadable: every surface not measured, nothing read outside.
  const down = stub(o, { live: 502 });
  const d = await run({ env: ENV(o), fetchImpl: down.fetchImpl, now: NOW });
  ok(d.summary.surfaces.every((s) => s.status === "not-measured") && Object.keys(down.counts).join() === "live" && d.summary.action === "hold", `with live unreadable nothing outside is read and nothing is a finding (${JSON.stringify(down.counts)})`);
  // The presence check's state missing or old: bazaar not measured.
  const oldState = { ...o.presence, at: new Date(NOW - 2 * 86400_000).toISOString() };
  const b = await run({ env: ENV({ presence: oldState }), fetchImpl: stub(o).fetchImpl, now: NOW });
  ok(surf(b.summary, "bazaar").status === "not-measured" && surf(b.summary, "bazaar").reason === "stale-state", "an old presence state is not read as current");
}

// ---- 5. budgets ------------------------------------------------------------------------
{
  const o = outside();
  const { fetchImpl, counts } = stub(o, { index402: "endless" });
  const { summary } = await run({ env: ENV(o), fetchImpl, now: NOW });
  ok(counts.index402 === BUDGETS.index402 && surf(summary, "index402").status === "not-measured" && surf(summary, "index402").reason === "budget", `an index that never ends is read up to its budget and not measured (${counts.index402} of ${BUDGETS.index402})`);
  const f = budgetedFetch({ max: 1, fetchImpl: async () => new Response("x".repeat(2000), { status: 200 }), maxBytes: 1000 });
  let reason = null;
  try { await f.get("https://x.example/", { as: "text" }); } catch (e) { reason = e.reason; }
  ok(reason === "too-large", "a body over the byte cap is refused");
  let second = null;
  try { await f.get("https://x.example/"); } catch (e) { second = e.reason; }
  ok(second === "budget" && f.used() === 1, "a request past the count is never started");
  const sum = Object.entries(BUDGETS).reduce((n, [, v]) => n + v, 0);
  ok(sum <= 45, `one run makes at most ${sum} requests in all`);
}

// ---- 6. AWS: skipped without the read-only key; SigV4 on AWS's own example -------------
{
  const o = outside();
  const { fetchImpl, counts } = stub(o);
  const env = ENV(o);
  for (const k of AWS_READ_SECRETS) delete env[k];
  const { summary } = await run({ env, fetchImpl, now: NOW });
  const a = surf(summary, "aws");
  ok(a.status === "skipped" && !counts.aws && AWS_READ_SECRETS.every((k) => a.reason.includes(k)), `without the key the AWS surface is skipped and names the secrets to add (${a.reason})`);
  let prev = null;
  for (let i = 0; i < 4; i++) prev = decidePaging([a], prev, { now: NOW }).state;
  ok(decidePaging([a], prev, { now: NOW }).action === "close", "a skipped surface never pages");
  // The example in AWS's SigV4 documentation (IAM ListUsers, 2015-08-30T12:36:00Z).
  const sig = sigv4Headers({ host: "iam.amazonaws.com", path: "/", query: { Action: "ListUsers", Version: "2010-05-08" }, region: "us-east-1", service: "iam", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", now: Date.parse("2015-08-30T12:36:00Z"), extraHeaders: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" } });
  ok(sig.signature === "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7", `the signer reproduces AWS's published signature (${sig.signature.slice(0, 12)})`);
}

// ---- 7. network names in prose ---------------------------------------------------------
ok(railsNamed("USDC on Base, Solana, OP Mainnet and Avalanche C-Chain").sort().join() === ["avalanche", "base", "optimism", "solana"].sort().join(), "rail names and their aliases are read");
ok(railsNamed("ink on paper, an arc of work, sei whale").length === 0, "lower-case words that spell a chain are not chains");
ok(RETIRED.length >= 3 && RETIRED.every((k) => !LIVE_NETWORKS.includes(k)), "the fixture's live networks leave out every retired rail");

// ---- 7b. retired data sources, the pay skills listing once merged, ClawHub states ----------
{
  // The barred sources come from src/barred-upstreams.js (never typed here).
  const barredKeys = BARRED_UPSTREAMS.map((u) => `x:retired-source:${barredSourceId(u.name)}`);
  ok(BARRED_UPSTREAMS.length >= 1 && RETIRED_SOURCE_NAMES.length >= 4 + BARRED_UPSTREAMS.length && retiredSourceFindings("x", "Series from FRED and the St. Louis Fed", "exa.ai search", "Blockscout", ...BARRED_UPSTREAMS.map((u) => u.name), "DefiLlama").map((f) => f.key).join() === ["x:retired-source:fred", "x:retired-source:exa", "x:retired-source:blockscout", ...barredKeys, "x:retired-source:defillama"].join(),
    "each retired data source is found by its name or host");
  ok(BARRED_UPSTREAMS.every((u, i) => retiredSourceFindings("x", `https://api.${u.hosts[0]}/v1`).map((f) => f.key).join() === barredKeys[i]), "each barred source is found by its host alone");
  ok(retiredSourceFindings("x", "Freddie Mac rates, FRED_API_KEY unset, exa-search retired, an example, Exactly, goplusone, us-macro-series from BLS, BEA and the Treasury").length === 0,
    "control: words that only share letters with a retired source are not read as it");
  const o = outside();
  o.paysh.merged = true;
  const { fetchImpl, counts } = stub(o);
  const { summary } = await run({ env: ENV(o), fetchImpl, now: NOW });
  ok(surf(summary, "paysh").status === "measured" && surf(summary, "paysh").readFrom === "registry" && counts.paysh === 2 && surf(summary, "paysh").findings.length === 0, `once merged the listing is read from the registry's main branch, two requests (${counts.paysh})`);
  for (const state of ["pending", "not-run"]) {
    const o2 = outside();
    o2.clawhub.package.scanStatus = state;
    const r = await run({ env: ENV(o2), fetchImpl: stub(o2).fetchImpl, now: NOW });
    ok(keys(r.summary, "clawhub").join() === `clawhub:scan:${state}` && keys(r.summary, "clawhub", "listing").length === 0, `a ${state} scan is copy: logged, never paged`);
  }
  const o3 = outside();
  o3.clawhub = { package: null, owner: null };
  const r3 = await run({ env: ENV(o3), fetchImpl: stub(o3).fetchImpl, now: NOW });
  ok(keys(r3.summary, "clawhub", "listing").join() === "clawhub:absent", "no ClawHub record is a listing finding (a ClawHub install fails)");
  // ClawHub answers 404 for a hidden or deleted package (#2148): measured, absent, paged like any listing finding.
  const o3b = outside();
  const gone = stub(o3b, { clawhub: 404 });
  const r3b = await run({ env: ENV(o3b), fetchImpl: gone.fetchImpl, now: NOW });
  ok(surf(r3b.summary, "clawhub").status === "measured" && keys(r3b.summary, "clawhub", "listing").join() === "clawhub:absent", `ClawHub's 404 is a measured absent listing, not an unreadable surface (${surf(r3b.summary, "clawhub").status}: ${keys(r3b.summary, "clawhub").join()})`);
  const r3c = await run({ env: ENV(o3b), fetchImpl: gone.fetchImpl, now: NOW + 86400_000, prev: r3b.state });
  ok(r3c.summary.action === "page", `an absent ClawHub listing read two runs in a row pages (${r3c.summary.action})`);
  const r3d = await run({ env: ENV(o3b), fetchImpl: stub(o3b, { clawhub: 500 }).fetchImpl, now: NOW });
  ok(surf(r3d.summary, "clawhub").status === "not-measured", "control: ClawHub's 500 stays not measured");
  const o4 = outside();
  o4.paysh = { merged: false, openapi: null, payMd: "" };
  const none = stub(o4, {});
  const realFetch = none.fetchImpl;
  const r4 = await run({ env: ENV(o4), fetchImpl: async (url, init) => (isHost(url, "raw.githubusercontent.com") ? new Response("404: Not Found", { status: 404 }) : realFetch(url, init)), now: NOW });
  ok(keys(r4.summary, "paysh").join() === "paysh:absent" && surf(r4.summary, "paysh").status === "measured", "a listing on neither branch is copy (the pull request closed unmerged), not an unreadable surface");
}

// ---- 8. the workflow -------------------------------------------------------------------
{
  const text = readFileSync(new URL(".github/workflows/outside-listings.yml", ROOT), "utf8");
  const wf = yamlLoad(text);
  ok(Object.keys(wf.on).sort().join() === "schedule,workflow_dispatch" && wf.on.schedule.length === 1, "schedule and dispatch only, never a push");
  const jobs = Object.values(wf.jobs);
  ok(jobs.length === 1 && jobs[0]["timeout-minutes"] <= 15, "one job, bounded in time");
  const secrets = [...text.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).sort();
  ok(secrets.join() === [...AWS_READ_SECRETS].sort().join(), `the only secrets are the AWS read-only key's (${secrets.join(", ")})`);
  const steps = jobs[0].steps;
  const holders = steps.filter((s) => /secrets\./.test(JSON.stringify(s.env || {})));
  ok(holders.length === 1 && /outside-listings-check\.js/.test(holders[0].run), "the key reaches the check step alone");
  ok(!/npm (ci|install)|npx /.test(text), "the job installs nothing");
  ok(jobs[0].env.TITLE === "Scheduled check needs review: outside-listings" && /node scripts\/check-issue\.js --title "\$TITLE"/.test(text), "the one fixed title, filed through the one opener");
  ok(steps.some((s) => s.with?.path === ".bazaar-presence" && s.with?.["restore-keys"] === "bazaar-presence-" && /cache\/restore@/.test(s.uses)) && !steps.some((s) => s.with?.path === ".bazaar-presence" && /cache\/save@/.test(s.uses || "")), "the presence check's state is restored and never saved over");
  ok(/cat out\/waiting\.md >> "\$GITHUB_STEP_SUMMARY"/.test(text), "what waits goes to the run summary");
  ok(steps.some((s) => s.with?.path === ".outside-listings" && /cache\/save@/.test(s.uses || "")), "this check's state is saved for the next run");
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\noutside listings check: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
