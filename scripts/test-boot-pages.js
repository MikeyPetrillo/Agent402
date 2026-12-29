#!/usr/bin/env node
// The site's pages answer 200 from the first request a new server takes, while
// its index warms and while its event loop is saturated.
//
//   node scripts/test-boot-pages.js      (boots its own server, port 0)
//
// After the deploy of 2026-12-28 /listed, /reports and /blog answered 503 for
// about four minutes and /x402-stats took up to 25 s. The load gate's warm-up
// ended 60 s after process start, seconds after traffic arrived, so lag shed
// every page; and the stats page waited for a category mix that sorts every
// listed tool. Three rules hold it now:
//   - the warm-up lasts five minutes (scripts/test-load-shed-warmup.js);
//   - the server reads its own pages as it starts and sends the copies while
//     its loop is saturated (src/kept-pages.js);
//   - the stats page goes out without the mix and says so until it lands.
//
// HOW: a server is booted on a production-sized synthetic index with the
// warm-up set to 0, so the gate is live. The stats are asked for at once. Then a
// preload holds the loop nine tenths of the time, and once a page nobody keeps
// is shed (the control), each kept page must answer 200 with every header its
// route sends. The server's own name is the hosted one, sent as the Host header
// over the loopback, so a copy read as 127.0.0.1 is compared with an answer to
// a visitor. A seller ad runs from the start and is paused under load: no copy
// read while it ran is sent after that.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash, generateKeyPairSync } from "node:crypto";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootPaidServer } from "./lib/paid-boot.js";
import { buildRoutePerfFixture } from "./lib/route-perf-fixture.js";
import { waitUntil } from "./lib/wait-until.js";
import { pushAll } from "./lib/spread-safe.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// ---- the pieces ----
{
  const { pathsOfSitemap } = await import("../src/kept-pages.js");
  const { inHandWithin } = await import("../src/in-hand.js");
  const xml = ["/", "/blog", "/base", "/a?b=1", "/api/find", "/blog"].map((p) => `<loc>https://x.example${p}</loc>`).join("") + "<loc>https://y.example/z</loc>";
  ok(pathsOfSitemap(xml, "https://x.example", new Set(["/base"])).join() === "/,/blog", "the pages kept are the sitemap's own, once each, without the excepted ones, an API address or a query");
  let land;
  const late = await inHandWithin(new Promise((r) => { land = r; }), 10);
  ok(late.late && late.value === null, "a reading that is not in by the wait is left out");
  land({ n: 1 }); await new Promise((r) => setTimeout(r, 10));
  ok(late.late === false && late.value.n === 1, "...and one that lands before the page is done is used, the page not marked partial");
  const quick = await inHandWithin(Promise.resolve(7), 1000);
  const broken = await inHandWithin(Promise.reject(new Error("x")), 1000);
  ok(quick.value === 7 && !quick.late && broken.value === null && !broken.late, "one that is in is used, and a failed one is left out");
}

// ---- the server ----
const dir = mkdtempSync(join(tmpdir(), "a402-boot-pages-"));
const file = join(dir, "x402-index-cache.json");
const rows = [];
const now = Date.now();
buildRoutePerfFixture({ cache: { set: (o, e) => rows.push(JSON.stringify([o, { ...e, fetchedAt: now, source: "manifest" }])) } });
writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: rows.length }), ...rows].join("\n") + "\n");

const ad = { id: "ad_0123456789ab", token: "T".repeat(43), status: "active", createdAt: new Date(now).toISOString(), seller: "example.test", url: "https://api.example.test/v1/quote", origin: "https://api.example.test", host: "api.example.test", method: "POST", name: "Json Csv Converter", text: "Converts JSON files to CSV, nested fields flattened into columns.", legalName: "Example, Inc.", country: "US", email: "pay@example.test", sessions: {}, refunds: [], paidAt: new Date(now).toISOString(), startsAt: new Date(now).toISOString(), endsAt: new Date(now + 5 * 86_400_000).toISOString(), pi: "pi_x", paidCents: 1000, check: { at: new Date(now).toISOString(), ok: true, priceUsd: 0.01, networks: ["eip155:8453"] } };
const ADS = join(dir, "ads.json"), TOKEN = "boot-pages-operator-token-0123456789";
writeFileSync(ADS, JSON.stringify({ ads: { [ad.id]: ad } }));
const HOST = "agent402.tools";

const HOLD = `if (process.send) { let t = null; process.on("message", (m) => {
  if (m?.hold === "on" && !t) t = setInterval(() => { const until = performance.now() + 900; while (performance.now() < until); }, 1000);
  if (m?.hold === "off") { clearInterval(t); t = null; }
});
  // The settlement reading of Base answers only when the test says so.
  const inner = globalThis.fetch, go = Promise.withResolvers();
  process.on("message", (m) => { if (m?.economy) go.resolve(); });
  globalThis.fetch = async (input, init) => {
    if (!String(input?.url || input).includes("cdp.coinbase.com")) return inner(input, init);
    await go.promise;
    return new Response(JSON.stringify({ result: [{ day: "2026-12-27", settlements: 4321, payers: 21, merchants: 11, volume_units: "5000000" }] }), { headers: { "content-type": "application/json" } });
  };
}`;
const pair = generateKeyPairSync("ed25519"), jwk = pair.privateKey.export({ format: "jwk" });
const SQL_SECRET = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");
const srv = await bootPaidServer({
  label: "boot-pages", ipc: true,
  args: ["--import", "./scripts/lib/dns-refuse-preload.js", "--import", `data:text/javascript,${encodeURIComponent(HOLD)}`],
  env: { INDEX_CACHE_FILE: file, INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", KEPT_PAGES: "on", SHED_LAG_WARMUP_MS: "0", LOAD_SHED: "", BASE_URL: `https://${HOST}`, SELLER_ADS: "on", SELLER_ADS_FILE: ADS, AGENT402_OPERATOR_TOKEN: TOKEN, CDP_SQL_API_KEY_ID: "boot-pages-stub", CDP_SQL_API_KEY_SECRET: SQL_SECRET },
});
const ask = (path, { method = "GET", headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
  const { port } = new URL(srv.url), t0 = performance.now();
  const req = request({ host: "127.0.0.1", port, path, method, agent: false, timeout: 60_000, headers: { host: HOST, ...headers } }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d));
    res.on("error", reject);
    res.on("end", () => resolve({ status: res.statusCode, headers: new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), body: Buffer.concat(parts).toString("utf8"), ms: Math.round(performance.now() - t0) }));
  });
  req.on("timeout", () => req.destroy(new Error(`no answer: ${path}`)));
  req.on("error", reject);
  req.end(body);
});
const page = (path, accept = "text/html", host = HOST) => ask(path, { headers: { accept, host } });
const stats = async () => { const r = await page("/api/x402-stats", "application/json"); return { ...r, json: JSON.parse(r.body) }; };
const count = (j) => (j.categories || []).reduce((n, c) => n + c.tools, 0);
try {
  const first = await stats();
  ok(first.status === 200 && first.json.partial === true && first.json.categories === null, `asked at once, the stats answer without the category mix and say so (${first.status}, ${first.ms} ms, partial ${first.json.partial})`);
  ok(/max-age=5\b/.test(first.headers.get("cache-control") || ""), `...and no cache holds that answer past seconds (${first.headers.get("cache-control")})`);
  let full = null;
  await waitUntil(async () => { const r = await stats(); if (r.json.partial !== true) full = r; return Boolean(full); }, { stepMs: 1000, deadlineMs: 120_000 });
  ok(full && count(full.json) > 50_000, `the whole mix follows once it lands, read over the whole index (${full ? count(full.json) : "never"} tools counted)`);
  await waitUntil(() => /\[kept-pages\]/.test(srv.log()), { stepMs: 250, deadlineMs: 120_000 });
  ok(/\[kept-pages\]/.test(srv.log()), `the server read its own pages (${/\[kept-pages\][^\n]*/.exec(srv.log())?.[0]})`);

  const { pathsOfSitemap } = await import("../src/kept-pages.js");
  const STRIP = /SETTLEMENTS \u00b7 7D/;
  const thin = await page("/marketplace?sponsored=off");
  ok(thin.status === 200 && !STRIP.test(thin.body) && thin.headers.get("cache-control") === "public, max-age=5", `/marketplace without its settlement strip is held by no cache past seconds (${thin.status}, ${thin.headers.get("cache-control")})`);
  const all = pathsOfSitemap((await page("/sitemap-pages.xml", "application/xml")).body, `https://${HOST}`);
  const calm = new Map();
  for (const path of all) calm.set(path, await page(path));
  srv.child.send({ hold: "on" });
  let shed = null;
  await waitUntil(async () => { shed = await page("/no-such-page"); return shed.status === 503; }, { stepMs: 200, deadlineMs: 30_000 });
  ok(shed?.status === 503, `control: with the loop held, a page nobody keeps is shed (${shed?.status})`);
  for (const path of ["/listed", "/reports", "/blog", "/x402-stats", "/", "/pricing", "/tools", "/marketplace"]) {
    const r = await page(path);
    ok(r.status === 200 && /<\/html>/i.test(r.body) && /default-src|script-src/.test(r.headers.get("content-security-policy") || ""), `held: ${path} answers 200 with its page and its policy (${r.status}, age ${r.headers.get("age")})`);
  }
  // Every header, by name: what differs is only what belongs to one connection or one answer.
  const OWN = new Set(["age", "connection", "content-encoding", "content-length", "date", "keep-alive", "transfer-encoding", "x-request-id"]);
  const read = [];
  for (let i = 0; i < all.length; i += 25) pushAll(read, await Promise.all(all.slice(i, i + 25).map(async (path) => ({ path, r: await page(path) })))); // within a held server's connection backlog
  const copies = read.filter(({ r }) => r.status === 200 && r.headers.get("age") !== null);
  // The entity tag names the bytes sent, so a copy's is checked against its own
  // body: a page that states the minute its figures were read (/scorecard's "as
  // of", recomputed 15 s after the start) renders differently a moment later,
  // and the copy and the calm answer then carry two tags, each right.
  const tagOf = (body) => `W/"${Buffer.byteLength(body).toString(16)}-${createHash("sha1").update(body, "utf8").digest("base64").slice(0, 27)}"`;
  const sameHeader = (n, r, live) => r.headers.get(n) === live.get(n) || (n === "etag" && live.get(n) !== null && r.headers.get(n) === tagOf(r.body));
  const apart = copies.flatMap(({ path, r }) => { const live = calm.get(path).headers; return [...new Set([...r.headers.keys(), ...live.keys()])].filter((n) => !OWN.has(n) && !sameHeader(n, r, live)).map((n) => `${path} ${n}: ${r.headers.get(n)} / ${live.get(n)}${n === "etag" ? ` (its own body: ${tagOf(r.body)})` : ""}`); });
  ok(copies.length > 120 && apart.length === 0, `all ${copies.length} kept pages carry every header their route sends (${apart.length} differ) ${apart.slice(0, 6).join(" | ").slice(0, 900)}`);
  const tagged = copies.filter(({ r }) => r.headers.get("etag") === tagOf(r.body)).length;
  ok(tagged > 120, `...and the tag a kept page carries is the tag of the body sent with it (${tagged})`);
  const both = copies.find(({ path }) => path === "/how-to-pay");
  ok(both?.r.headers.get("cdn-cache-control") === "no-store" && /<\/html>/i.test(both.r.body), `a page that answers HTML or markdown keeps the CDN from storing its copy (/how-to-pay: ${both?.r.headers.get("cdn-cache-control")})`);
  ok((await page("/how-to-pay", "text/markdown")).status === 503, "...and the copy is not sent to a caller that asked for markdown");
  for (const host of [`www.${HOST}`, "service-1.up.railway.app", "other.example"]) {
    const r = await page("/listed", "text/html", host);
    ok(r.headers.get("age") === null && r.status !== 200, `held: a request sent to ${host} gets no copy (${r.status})`);
  }
  // The settlement reading lands under load: the thin copy is read again.
  const thinCopy = await page("/marketplace");
  srv.child.send({ economy: true });
  let whole = null;
  await waitUntil(async () => { const r = await page("/marketplace"); if (STRIP.test(r.body)) whole = r; return Boolean(whole); }, { stepMs: 1000, deadlineMs: 150_000 });
  ok(thinCopy.status === 200 && !STRIP.test(thinCopy.body) && whole?.status === 200 && whole.headers.get("age") !== null, `held: a thin copy is sent until the page is whole, then the whole one, the loop still held (${whole ? "strip shown" : "never whole"})`);
  // The ad is paused: a copy read while it ran is not sent again.
  const before = await page("/");
  ok(before.status === 200 && before.headers.get("age") !== null && before.headers.get("cache-control") === "private, no-cache" && !before.body.includes(ad.host), `while an ad runs the homepage's copy names no ad and no cache may keep it (${before.status}, ${before.headers.get("cache-control")})`);
  const paused = await ask("/__operator/seller-ads/pause", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-operator-token": TOKEN }, body: JSON.stringify({ id: ad.id, paused: true }) });
  const pausedAt = performance.now();
  const after = await Promise.all(["/", "/marketplace", "/listed"].map((p) => page(p)));
  ok(paused.status === 200 && after.every((r) => r.headers.get("age") === null || Number(r.headers.get("age")) <= (performance.now() - pausedAt) / 1000 + 1), `the ad paused, no copy from before it is sent (pause ${paused.status}; pages ${after.map((r) => `${r.status} age ${r.headers.get("age")}`).join(", ")})`);
  await waitUntil(async () => (await page("/")).status === 200, { stepMs: 1000, deadlineMs: 90_000 });
  const again = await page("/");
  ok(again.status === 200 && again.headers.get("age") !== null, `...and the pages are read again soon, the loop still held (${again.status}, age ${again.headers.get("age")})`);
  const still = await page("/no-such-page");
  ok(still.status === 503, `control: the gate was shedding throughout (${still.status})`);
  const agent = await page("/pricing", "application/json");
  ok(agent.status === 503, `control: a caller that asked for JSON is not sent a kept page (${agent.status})`);
  const paid = await ask("/api/hash", { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"a"}' });
  ok(paid.status === 402, `a paid route still answers its 402 (${paid.status})`);
  srv.child.send({ hold: "off" });
} catch (e) {
  ok(false, `the run ended early: ${e?.message || e}`);
} finally {
  await srv.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
