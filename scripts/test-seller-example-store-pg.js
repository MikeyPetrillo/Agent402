#!/usr/bin/env node
// The private record of sellers' published POST examples
// (src/seller-example-store.js), across processes, against Postgres:
//   1. a process that never crawled a seller reads what another recorded, and
//      so does a restarted one;
//   2. it is on no index row and in no index answer;
//   3. it is bounded in bytes, rows and age, and goes with a removed seller;
//   4. with the store down or slow, a read is null in time and nothing throws.
import "./lib/own-stats.js";
import { requireTestPg } from "./lib/test-pg.js";
import { ownStoreEnv } from "./lib/own-stores.js";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const O = "https://api.acme-shared.dev", EX = JSON.stringify({ input: { text: "Cafe" } });
const say = (o) => console.log(`RESULT ${JSON.stringify(o)}`);
const role = process.env.EXAMPLE_ROLE;
if (role) {
  process.env.X402_INDEX_CRAWL = "off";
  const idx = await import("../src/x402-index.js");
  const store = await import("../src/seller-example-store.js");
  if (role === "crawl") {
    const accept = { scheme: "exact", network: "eip155:8453", amount: "2000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1c7f2a9e35b04dd86ef1a0cb97e3d5264f8a0b19", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
    const op = (more = {}) => ({ "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: "0.002" }, protocols: ["x402"] }, ...more });
    const docs = {
      "/.well-known/x402": { version: 1, resources: [`${O}/v1/normalize`] },
      "/openapi.json": { openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/v1/normalize": { post: op({ requestBody: { content: { "application/json": { example: JSON.parse(EX) } } } }) }, "/v1/look": { get: op({ parameters: [{ name: "q", in: "query", example: "query-example" }] }) } } },
    };
    idx.__setCrawlFetchForTest(async (url) => { const d = docs[new URL(url).pathname]; if (!d) throw Object.assign(new Error("HTTP 404"), { upstreamStatus: 404 }); return { html: JSON.stringify(d), finalUrl: url }; });
    idx.__setProbeFetchForTest(async () => new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accept] })).toString("base64") } }));
    await idx.warmStartIndexFromStateDb(); await idx.refreshRemovedOrigins();
    const reg = await idx.registerOrigin(O, {});
    await store.__sellerExamplesSettledForTest();
    const served = JSON.stringify([idx.sellerDetail(O), idx.indexSnapshot({ baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: null }), (await idx.routeQueryAsync({ query: "normalize", top: 5, include: "external", baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "eip155:8453", toolCount: 0, walletName: null }))]);
    say({ listed: reg.listed, served: served.includes("Cafe"), hasRow: served.includes("/v1/normalize") });
  } else if (role === "remove") {
    await idx.warmStartIndexFromStateDb(); await idx.refreshRemovedOrigins();
    idx.removeOrigin(O);
    await store.__sellerExamplesSettledForTest();
    say({ removed: idx.isRemovedOrigin(O) });
  } else {
    const t0 = Date.now();
    const got = await idx.routerProbeExample(O, "POST", "/v1/normalize");
    const ms = Date.now() - t0;
    if (role === "down") { store.shareSellerExamples(O, [["/v1/normalize", EX]]); }
    say({ got, ms, held: idx.__probeExampleMemoStatsForTest().origins, other: role === "read" ? [await idx.routerProbeExample(O, "POST", "/v1/none"), await idx.routerProbeExample("https://api.other-seller.dev", "POST", "/v1/normalize"), await idx.routerProbeExample(O, "GET", "/v1/look")] : null });
  }
  process.exit(0);
}

const { url } = requireTestPg({ label: "seller-example-store-pg" });
let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`ok - ${m}`); };
const child = (r, env = {}) => new Promise((res, rej) => execFile(process.execPath, [fileURLToPath(import.meta.url)], { timeout: 90_000, env: { ...process.env, ...ownStoreEnv(`example-store-${r}`), STATE_DATABASE_URL: url, STATE_DB_SCHEMA: process.env.STATE_DB_SCHEMA, REMOVED_ORIGINS_FILE: join(mkdtempSync(join(tmpdir(), "exs-")), "r.json"), ...env, EXAMPLE_ROLE: r } }, (e, out, err) => {
  const line = String(out).split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) return rej(new Error(`${r}: ${e?.message}\n${String(out).slice(-800)}${String(err).slice(-800)}`));
  res(JSON.parse(line.slice(7)));
}));
const db = await import("../src/state-db.js");
const store = await import("../src/seller-example-store.js");
const T = `${db.stateDbSchema()}.records`;
const rows = async () => (await db.stateQuery(`SELECT id, body FROM ${T} WHERE collection = $1 ORDER BY id`, [store.COLLECTION])).rows;
await db.stateDb();
try {
  // 1 and 2
  let r = await child("read");
  ok(r.got === null, "control: before any crawl there is nothing to read");
  const w = await child("crawl");
  ok(w.listed && w.hasRow && !w.served, "one process crawls the seller; no index row, listing or route answer carries the example");
  let held = await rows();
  ok(held.length === 1 && /^[0-9a-f]{64}$/.test(held[0].id) && JSON.stringify(held[0].body) === JSON.stringify({ o: O, ex: { "/v1/normalize": EX } }), "it is one record of its own, the paid POST route's example alone");
  r = await child("read");
  ok(r.got === EX && r.held === 0, "a process that never crawled the seller reads it: another container, or one just restarted");
  ok(r.other.every((x) => x === null), "and nothing for another route, seller or verb");

  // 3
  await db.stateQuery(`UPDATE ${T} SET updated_at = now() - interval '31 days' WHERE collection = $1`, [store.COLLECTION]);
  ok(await store.sharedSellerExample(O, "/v1/normalize") === null, "a record not refreshed for 30 days is not read");
  store.shareSellerExamples("https://api.acme-two.dev", [["/a", EX]]);
  await store.__sellerExamplesSettledForTest();
  held = await rows();
  ok(held.length === 1 && held[0].body.o === "https://api.acme-two.dev", "and is deleted at the next write");
  store.shareSellerExamples(O, [["/v1/normalize", EX]]);
  await store.__sellerExamplesSettledForTest();
  ok(await store.sharedSellerExample(O, "/v1/normalize") === EX, "control: the seller is on record again");
  r = await child("remove");
  ok(r.removed && !(await rows()).some((x) => x.body.o === O), "a seller another process removes from the index leaves the record too");
  const big = JSON.stringify({ a: "x".repeat(3000) });
  const row = store.boundedRow(O, [["/1", big], ["/2", big], ["/3", big], ["/4", EX]]);
  ok(Object.keys(row.ex).join() === "/1,/2,/4" && Buffer.byteLength(JSON.stringify(row)) <= store.MAX_ROW_BYTES, "a seller's record holds the routes that fit 8 KB");
  store.__setSellerExampleLimitsForTest({ rows: 3, bytes: 1e6 });
  for (let i = 0; i < 6; i++) store.shareSellerExamples(`https://s${i}.acme-many.dev`, [["/a", EX]]);
  await store.__sellerExamplesSettledForTest();
  ok((await rows()).length === 3, "past the row bound a new seller is not kept, and no other is pushed out");
  store.shareSellerExamples("https://api.acme-two.dev", [["/a", JSON.stringify({ changed: 1 })]]);
  await store.__sellerExamplesSettledForTest();
  ok(await store.sharedSellerExample("https://api.acme-two.dev", "/a") === JSON.stringify({ changed: 1 }), "while one already kept is still updated");
  store.__setSellerExampleLimitsForTest({ rows: 100, bytes: 300 });
  store.shareSellerExamples("https://api.acme-late.dev", [["/a", big]]);
  await store.__sellerExamplesSettledForTest();
  ok((await rows()).length === 3, "the same past the bound on the whole");
  // Kept rows that grow: 40 small ones, each then updated to about 8 KB.
  const total = async () => Number((await db.stateQuery(`SELECT coalesce(sum(octet_length(body::text)), 0) AS b FROM ${T} WHERE collection = $1`, [store.COLLECTION])).rows[0].b);
  const LIMIT = 100_000, grown = (i) => `https://g${i}.acme-grow.dev`, wide = JSON.stringify({ a: "y".repeat(7900) });
  store.__setSellerExampleLimitsForTest({ rows: 100, bytes: LIMIT });
  for (let i = 0; i < 40; i++) store.shareSellerExamples(grown(i), [["/a", EX]]);
  await store.__sellerExamplesSettledForTest();
  ok((await rows()).length === 43 && await total() < LIMIT / 10, "control: 40 small records are kept, far inside the bound on the whole");
  for (let i = 0; i < 40; i++) store.shareSellerExamples(grown(i), [["/a", wide]]);
  await store.__sellerExamplesSettledForTest();
  const after = await total(), texts = await Promise.all(Array.from({ length: 40 }, (_, i) => store.sharedSellerExample(grown(i), "/a")));
  const big8 = texts.filter((t) => t === wide).length;
  ok(after <= LIMIT, `records updated to 8 KB each stay inside the bound on the whole (${after} of ${LIMIT} bytes)`);
  ok(big8 >= 10 && texts.filter((t) => t === EX).length === 40 - big8, `${big8} grew to the bound, and the rest keep their old copy`);
  // Shrinking is always allowed, and gives its room back within the same count.
  store.shareSellerExamples(grown(0), [["/a", EX]]); store.shareSellerExamples(grown(39), [["/a", wide]]);
  await store.__sellerExamplesSettledForTest();
  ok(await store.sharedSellerExample(grown(0), "/a") === EX && await store.sharedSellerExample(grown(39), "/a") === wide && await total() <= LIMIT, "one that shrinks makes room for another to grow");
  await db.stateQuery(`DELETE FROM ${T} WHERE collection = $1 AND starts_with(body->>'o', 'https://g')`, [store.COLLECTION]);
  store.__setSellerExampleLimitsForTest(null);
  store.shareSellerExamples("https://api.acme-two.dev/app", [["/a", EX]]); store.shareSellerExamples("https://api.acme-two.dev.evil.dev", [["/a", EX]]);
  store.dropSellerExamples("https://api.acme-two.dev");
  await store.__sellerExamplesSettledForTest();
  const left = (await rows()).map((x) => x.body.o);
  ok(!left.includes("https://api.acme-two.dev") && !left.includes("https://api.acme-two.dev/app") && left.includes("https://api.acme-two.dev.evil.dev"), "a removed seller's record goes, with those under it and no other");
  await db.stateQuery(`UPDATE ${T} SET body = jsonb_set(body, '{ex,/a}', '"{\\"apiKey\\":\\"x\\"}"') WHERE collection = $1`, [store.COLLECTION]);
  ok(await store.sharedSellerExample("https://api.acme-two.dev.evil.dev", "/a") === null, "what is read back is held to the example bounds again");

  // 4
  r = await child("down", { STATE_DATABASE_URL: "postgres://postgres@127.0.0.1:1/none?sslmode=disable" });
  ok(r.got === null && r.ms < 1500, `with the store down a read is null in ${r.ms} ms, and a write throws nothing`);
  const mute = createServer(() => {}); await new Promise((d) => mute.listen(0, "127.0.0.1", d));
  r = await child("slow", { STATE_DATABASE_URL: `postgres://postgres@127.0.0.1:${mute.address().port}/none?sslmode=disable` });
  mute.close();
  ok(r.got === null && r.ms >= 400 && r.ms < 1500, `with a store that never answers it is null in ${r.ms} ms`);
} finally { await db.__dropStateSchema(); await db.closeStateDb(); }
const { openAtSeller } = await import("../src/router-probe.js");
const sent = [];
const res = await openAtSeller({ example: () => null, ask: async (b) => { sent.push(b); return new Response("{}", { status: 400 }); } });
ok(res.status === 400 && sent.join() === "{}", "and the router then has `{}` alone, as before");
console.log(`\n${n} checks passed`);
process.exit(0);
