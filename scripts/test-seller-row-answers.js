#!/usr/bin/env node
// What GET /api/index?seller=<host> answers, on a real boot with a seeded
// index (made-up hosts):
//   * every route row carries priceUsd, the price as a number of US dollars,
//     whatever text the seller listed it with, and the row says what the two
//     price fields mean;
//   * a priced route with no 402 read from it (paywallEvidence null) is not
//     marked callable now: it reads paywall_unverified, its tier moves to
//     executeViaWhenEligible, and the legend explains the reason; the same
//     route with a live 402 is callable as before, on the seller's own row
//     and on its /api/route row;
//   * a seller with no paywall probe whose route answered a live 402 is the
//     crawl's business (scripts/test-seller-data-states.js covers the fields a
//     failed or stale row carries); here a stale row and a registry-only row
//     are read through the route as served;
//   * a host the index does not hold answers 404 with listed false, its
//     state and how to get listed.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { LISTING_STALE_AFTER_MS } from "../src/crawl-cadence.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const now = Date.now();
const SELLER = "https://rows.example", STALE = "https://unread.example", REGISTRY = "https://registry-row.example";
const row = (origin, route, extra) => ({ seller: origin, method: "GET", route, slug: route.slice(1).replace(/\//g, "-"), name: route, description: "Validate a product catalog feed for duplicate ids and GTIN checksum errors", category: "data", tags: [], networks: ["eip155:8453"], declared: true, ...extra });
const base8453 = { payToByNetwork: { "eip155:8453": "0x3D7718d5D868AF1Daae41D757244DE73DF72FB53" }, evmDomainByNetwork: { "eip155:8453": { name: "USD Coin", version: "2" } } };
const entries = [
  [SELLER, {
    manifest: { name: "Rows", homepage: SELLER }, fetchedAt: now, source: "manifest", discoveryPath: "/.well-known/x402", error: null, history: [1, 1, 1, 1, 1], paywall: null, ...base8453,
    tools: [
      row(SELLER, "/v1/read-402", { price: "$0.05", networksVerifiedAt: now - 60_000 }),
      row(SELLER, "/v1/never-read", { price: "$0.05" }),
      row(SELLER, "/v1/padded", { price: "$0.005000", networksVerifiedAt: now - 60_000 }),
      row(SELLER, "/v1/number", { price: 0.02, networksVerifiedAt: now - 60_000 }),
      row(SELLER, "/v1/unpriced", { price: null }),
    ],
  }],
  [STALE, { manifest: { name: "Unread", homepage: STALE }, fetchedAt: now - LISTING_STALE_AFTER_MS - 3_600_000, source: "manifest", discoveryPath: "/.well-known/x402", error: null, history: [1, 1, 1, 1, 1], paywall: null, ...base8453, tools: [row(STALE, "/v1/old", { price: "$0.01", networksVerifiedAt: now - LISTING_STALE_AFTER_MS - 3_600_000 })] }],
  [REGISTRY, { manifest: { name: "Registry row", homepage: REGISTRY, synthesized: true }, fetchedAt: now - 60_000, source: "bazaar-fallback", discoveryPath: null, error: null, history: [0, 0, 0], originResponded: false, readError: "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON", paywall: null, tools: [row(REGISTRY, "/v1/listed", { price: "$0.01", declared: false, provenance: "bazaar" })] }],
];
const dir = mkdtempSync(join(tmpdir(), "a402-seller-rows-"));
const file = join(dir, "x402-index-cache.json");
writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: entries.length }), ...entries.map((e) => JSON.stringify(e))].join("\n") + "\n");
const srv = await bootServer({
  stores: "seller-rows",
  env: { FREE_MODE: "true", INDEX_CACHE_FILE: file, INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", STATE_DATABASE_URL: "", X402_ECONOMY_DB: join(dir, "econ.db"), ROUTER_WORKERS: "0", LOAD_SHED: "off", SOR_BASE_UNPROVEN_MAX_USD: "" },
});
try {
  const base = srv.url;
  const get = async (p) => { const r = await fetch(`${base}${p}`); let json = null; try { json = await r.json(); } catch { /* not JSON */ } return { status: r.status, json }; };
  let detail = null;
  await waitUntil(async () => { const r = await get(`/api/index?seller=${encodeURIComponent(SELLER)}`).catch(() => null); if (r?.status === 200) { detail = r.json; return true; } return false; }, { stepMs: 500 });
  ok(detail && detail.origin === SELLER, "the seeded seller is in the index inside the 60 s deadline");
  const by = (route) => (detail?.tools || []).find((t) => t.route === route) || {};

  // ---- the numeric price
  ok(by("/v1/read-402").priceUsd === 0.05 && by("/v1/padded").priceUsd === 0.005 && by("/v1/number").priceUsd === 0.02, `every priced row carries priceUsd as a number of dollars, whatever text it was listed with (${["/v1/read-402", "/v1/padded", "/v1/number"].map((r) => `${JSON.stringify(by(r).price)} -> ${by(r).priceUsd}`).join(", ")})`);
  ok((detail.tools || []).every((t) => typeof t.priceUsd === "number") && by("/v1/unpriced").priceUsd === 0 && by("/v1/unpriced").priceKnown === false, "a row with no readable price reads priceUsd 0 with priceKnown false: the field is on every row");
  ok("price" in by("/v1/padded") && typeof detail.priceLegend === "string" && /US dollars per call/.test(detail.priceLegend), "the listed text stays for older clients, and the row says what each field means");

  // ---- callable now needs a 402 from the route
  const read = by("/v1/read-402"), never = by("/v1/never-read");
  ok(read.paywallEvidence === "live-402" && typeof read.live402At === "string" && read.executeVia && read.executeViaCallableNow === true, `a priced route that answered a live 402 is callable now (${JSON.stringify({ ev: read.paywallEvidence, now: read.executeViaCallableNow, lane: read.executeViaLane })})`);
  ok(never.paywallEvidence === null && never.live402At === undefined, "the same seller's route with no 402 read says so (paywallEvidence null)");
  ok(never.executeViaCallableNow === false && never.executeVia === undefined && never.executeViaWhenEligible && never.executeViaLane === undefined, `and is NOT marked callable now: its tier moves to executeViaWhenEligible (${JSON.stringify({ now: never.executeViaCallableNow, when: !!never.executeViaWhenEligible })})`);
  ok(never.routerDispatchEligible === false && never.routerDispatchReason === "paywall_unverified" && never.routerDispatchByChain?.base?.reason === "paywall_unverified" && never.routerDispatchByChain.base.unprovenTier === undefined, "its verdict reads paywall_unverified, with no tier on any chain");
  ok(read.routerDispatchReason !== "paywall_unverified" && typeof detail.legend?.routerDispatchReason?.paywall_unverified === "string" && typeof detail.paywallEvidenceLegend === "string", "the verified row keeps its own verdict, and the legend explains the reason and the field");
  ok(by("/v1/unpriced").routerDispatchReason !== "paywall_unverified", "a row with no price is judged as before (this rule is about priced routes)");
  const rt = await get(`/api/route?q=${encodeURIComponent("validate product catalog feed GTIN")}&include=external&top=20`);
  const rtRow = (r) => (rt.json?.results || []).find((x) => x.seller === SELLER && x.route === r) || {};
  ok(rtRow("/v1/read-402").executeViaCallableNow === true && rtRow("/v1/never-read").executeViaCallableNow === false && rtRow("/v1/never-read").routerDispatchReason === "paywall_unverified", `the /api/route rows say the same (${JSON.stringify({ read: rtRow("/v1/read-402").executeViaCallableNow, never: rtRow("/v1/never-read").executeViaCallableNow })})`);
  ok(typeof rt.json?.dispatchLegend?.routerDispatchReason?.paywall_unverified === "string", "and the route answer's legend carries the reason");

  // ---- a stale row, as served
  const stale = (await get(`/api/index?seller=${encodeURIComponent(STALE)}`)).json;
  ok(stale?.stale === true && stale.health === 0 && stale.routable === false && typeof stale.staleNote === "string", `a listing not re-read within the bound is served stale: health 0, not routable (${stale?.staleNote})`);
  ok(stale?.tools?.[0]?.executeViaCallableNow === false && detail.stale === false && detail.routable === true, "its route is not callable, and the seller read now is untouched");

  // ---- a registry-only row never reads routable false with no error
  const reg = (await get(`/api/index?seller=${encodeURIComponent(REGISTRY)}`)).json;
  ok(reg?.routable === false && reg.error === "the manifest URL returned an HTML page, not JSON" && reg.errorCause === "returned-html" && /Unexpected token/.test(reg.errorDetail || "") && reg.errorKind === "seller-answer", `a registry-only row says what its own read found, in plain words (${reg?.error})`);
  const page = (await get(`/api/index?limit=50`)).json;
  const listed = (page?.sellers || []).find((s) => s.origin === REGISTRY);
  ok(listed && listed.routable === false && typeof listed.error === "string" && listed.errorCause === "returned-html", "and so does its row on the index page");
  ok((page?.sellers || []).find((s) => s.origin === STALE)?.stale === true, "the page's rows carry stale too");

  // ---- a host the index does not hold
  const miss = await get(`/api/index?seller=nobody-here.example`);
  ok(miss.status === 404 && miss.json?.listed === false && miss.json.state === "not-listed" && miss.json.error === "seller not found in the index", `an unknown host is a 404 that says listed false and its state (${miss.json?.state})`);
  ok(miss.json?.howToGetListed?.register?.method === "POST" && /\/api\/index\/register$/.test(miss.json.howToGetListed.register.url) && /\/sell$/.test(miss.json.howToGetListed.page) && typeof miss.json.howToGetListed.needs === "string" && typeof miss.json.stateNote === "string", "with how to get listed: the registration call, the page and what a read needs");
  const withScheme = await get(`/api/index?seller=${encodeURIComponent("https://nobody-here.example/")}`);
  ok(withScheme.status === 404 && withScheme.json?.state === "not-listed", "an origin form of the same host answers the same");
} finally { await srv.stop(); rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
