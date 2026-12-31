// The request board beside the REAL router, through a booted server over a
// made-up index (three outside sellers, each played from inside the server's
// process by scripts/lib/request-board-seller-preload.js):
//   - the board adds no pay path: each offer's buying field is the seller's
//     own public index row and nothing else (a new seller inside the router's
//     existing allowance: the router, with the new-seller note; one priced
//     above that allowance: pay the seller directly; a proven seller: the
//     router tier its row names);
//   - a router call that pins a board tool behaves as any router call: inside
//     the allowance the seller is tried, above it or under a tier too small
//     for its price the seller is never contacted;
//   - a seller that delivers nothing is not counted for the board record, and
//     the board's stored document is not touched by any purchase;
//   - one listing's owner proof is no proof for another listing;
//   - with the board's store failing, an offer is refused whole (503, nobody
//     charged, nothing stored) and the rest of the server answers as before.
// Posting a request needs an account that has paid, which no offline boot
// holds; requests, answers and the count's rules are held on the store in
// scripts/test-request-board.js and scripts/test-request-board-hardening.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { BASE_UNPROVEN_DEFAULT_USD } from "../src/base-unproven.js";
import { EXEC_TIERS } from "../src/tools/route-execute.js";
import { digestOf, OWNER_PROOF_HEADER } from "../src/seller-owner-proof.js";
import { BOARD_FEED_PATH, BOARD_OFFERS_PATH, BOARD_REQUESTS_PATH } from "../src/request-board-switch.js";
import { PAY_SELLER_DIRECTLY, BUY_ROUTER_UNPROVEN_NOTE, NO_HELD_MONEY, ERRORS } from "../src/request-board-copy.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const dir = mkdtempSync(join(tmpdir(), "request-board-router-"));
const now = Date.now();
const NEW_IN = "https://new-inside.example", NEW_OVER = "https://new-above.example", PROVEN = "https://proven-seller.example";
const P = { [NEW_IN]: "0x1111111111111111111111111111111111111111", [NEW_OVER]: "0x2222222222222222222222222222222222222222", [PROVEN]: "0x3333333333333333333333333333333333333333" };
const SECRET = { [NEW_IN]: "a".repeat(40), [NEW_OVER]: "b".repeat(40), [PROVEN]: "c".repeat(40) };
const OVER = Math.round(BASE_UNPROVEN_DEFAULT_USD * 4 * 100) / 100;
const entry = (origin, price, route) => [origin, {
  manifest: { name: origin.replace(/^https:\/\//, ""), homepage: origin }, fetchedAt: now, source: "manifest", error: null, history: [1, 1, 1, 1, 1],
  payToByNetwork: { "eip155:8453": P[origin] }, evmDomainByNetwork: { "eip155:8453": { name: "USD Coin", version: "2" } },
  tools: [{ seller: origin, method: "POST", route, slug: route.slice(1), name: "PDF tables", description: "Extract tables from a PDF document into CSV rows", category: "data", tags: ["pdf", "documents"], price, networks: ["eip155:8453"], networksVerifiedAt: now, payToByNetwork: { "eip155:8453": P[origin] } }],
}];
writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: 3 }), JSON.stringify(entry(NEW_IN, BASE_UNPROVEN_DEFAULT_USD, "/pdf-tables")), JSON.stringify(entry(NEW_OVER, OVER, "/pdf-tables")), JSON.stringify(entry(PROVEN, 0.03, "/pdf-tables"))].join("\n") + "\n");
const lbFile = join(dir, "leaderboard-snapshot.json");
writeFileSync(lbFile, JSON.stringify({ spec: "x402-leaderboard/1", asOf: new Date(now).toISOString(), windowLabel: "7d", leaderboard: [{ rank: 1, homepage: PROVEN, origins: [PROVEN], wallet: P[PROVEN], wallets: [P[PROVEN]], callsSettled: 500, uniqueBuyers: 40 }], walletEvidence: { [P[PROVEN]]: { callsSettled: 500, uniqueBuyers: 40, origins: [PROVEN] } } }));
const BOARD_FILE = join(dir, "board.json");
const baseEnv = {
  FREE_MODE: "true", POW_SECRET: "board-router-test-secret", INDEX_CACHE_FILE: join(dir, "x402-index-cache.json"), INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off",
  LEADERBOARD_SNAPSHOT_FILE: lbFile, ROUTER_WORKERS: "0", SOR_EXTERNAL_ENABLED: "1", SOR_BASE_UNPROVEN_MAX_USD: "", X402_UPSTREAM_BUYER_KEY: `0x${randomBytes(32).toString("hex")}`, X402_ECONOMY_DB: join(dir, "econ.db"),
  REQUEST_BOARD: "on", REQUEST_BOARD_BUY: "on", REQUEST_BOARD_OFFERS: "on",
  BOARD_TEST_PROOFS: JSON.stringify(Object.fromEntries(Object.entries(SECRET).map(([o, s]) => [new URL(o).hostname, digestOf(s)]))),
};
const preload = ["--import", fileURLToPath(new URL("./lib/request-board-seller-preload.js", import.meta.url))];
const j = async (url, init) => { const r = await fetch(url, init); let json = null; try { json = await r.json(); } catch { /* none */ } return { status: r.status, json }; };
const offer = (url, origin, secret = SECRET[origin]) => j(`${url}${BOARD_OFFERS_PATH}`, { method: "POST", headers: { "content-type": "application/json", [OWNER_PROOF_HEADER]: secret }, body: JSON.stringify({ seller: new URL(origin).hostname, topic: "documents", takes: "pdf", returns: "csv", tool: { method: "POST", route: "/pdf-tables" } }) });

let srv = null, down = null;
try {
  srv = await bootServer({ stores: "request-board-router", ipc: true, args: preload, readyPath: `/api/index?seller=${encodeURIComponent(PROVEN)}`, timeoutMs: 80_000, env: { ...baseEnv, REQUEST_BOARD_FILE: BOARD_FILE } });
  const record = () => new Promise((resolve) => {
    const id = randomBytes(6).toString("hex");
    const on = (m) => { if (m?.outbound === "record" && m.id === id) { srv.child.off("message", on); resolve(m.requests); } };
    srv.child.on("message", on);
    srv.child.send({ outbound: "read", id });
  });
  const rowOf = async (origin) => ((await j(`${srv.url}/api/index?seller=${encodeURIComponent(origin)}`)).json?.tools || [])[0];
  const rows = { in: await rowOf(NEW_IN), over: await rowOf(NEW_OVER), proven: await rowOf(PROVEN) };
  ok(rows.in?.executeViaCallableNow === true && rows.in.executeViaLane === "unproven" && rows.over?.executeViaCallableNow !== true && rows.proven?.executeViaCallableNow === true && !rows.proven.executeViaLane, `the index's own rows: a new seller inside the allowance is callable in the new-seller lane, one above it is not, a proven one is (${JSON.stringify([rows.in?.executeViaLane, rows.over?.executeViaCallableNow, rows.proven?.executeViaCallableNow])})`);

  // one listing's owner proof is no proof for another
  const cross = await offer(srv.url, NEW_OVER, SECRET[NEW_IN]);
  ok(cross.status === 403 && cross.json.charged === false && !existsSync(BOARD_FILE), `one listing's owner proof posts nothing as another listing, and nothing is stored (${cross.status})`);

  const posted = [await offer(srv.url, NEW_IN), await offer(srv.url, NEW_OVER), await offer(srv.url, PROVEN)];
  ok(posted.every((r) => r.status === 201 && r.json.charged === false), `each seller posts an offer under its own proof (${posted.map((r) => `${r.status} ${r.json?.error || ""}`).join(", ")})`);
  const buyOf = (r) => r.json?.offer?.buy;
  const addressOf = (r) => r.json?.offer?.untrustedAddress?.url;
  const tierRoute = (row) => `/api/${String(row.executeVia.tool).replace(/^route-execute/, "route/execute")}`;
  ok(buyOf(posted[0])?.through === "router" && buyOf(posted[0]).note === BUY_ROUTER_UNPROVEN_NOTE && /untrustedAddress\.url/.test(buyOf(posted[0]).target) && !("target" in buyOf(posted[0]).body) && addressOf(posted[0]) === `${NEW_IN}/pdf-tables` && buyOf(posted[0]).ifDeclined === PAY_SELLER_DIRECTLY && buyOf(posted[0]).noHeldMoney === NO_HELD_MONEY, `a new seller inside the router's allowance: the router, with the new-seller note and the pay-directly fallback (${JSON.stringify(buyOf(posted[0])).slice(0, 160)})`);
  ok(buyOf(posted[1])?.through === "seller" && buyOf(posted[1]).note === PAY_SELLER_DIRECTLY && addressOf(posted[1]) === `${NEW_OVER}/pdf-tables` && !JSON.stringify(buyOf(posted[1])).includes("pdf-tables") && !("body" in buyOf(posted[1])), "a new seller priced above the allowance: pay the seller directly at its own address, and no router call is named");
  ok(buyOf(posted[2])?.through === "router" && buyOf(posted[2]).note !== BUY_ROUTER_UNPROVEN_NOTE, "a proven seller: the router, with no new-seller note");
  const named = [buyOf(posted[0]), buyOf(posted[2])].map((b) => String(b.call).replace(/^POST /, ""));
  const tiers = EXEC_TIERS.map((t) => t.slug);
  ok(named.every((route) => tiers.some((slug) => route === `/api/${slug}` || route.endsWith(slug.replace(/^route-execute/, "execute")) || route.includes(slug))), `the route each names is one of the router's existing tiers (${named.join(", ")}); the board holds no route of its own`);
  const keys = new Set(posted.flatMap((r) => Object.keys(buyOf(r))));
  ok([...keys].every((k) => ["through", "payWith", "call", "body", "target", "at", "add", "note", "ifDeclined", "noHeldMoney"].includes(k)) && posted.every((r) => buyOf(r).noHeldMoney === NO_HELD_MONEY && !Object.values(buyOf(r)).some((v) => typeof v === "number")), "a buying field names a route or an address and says we hold no money: no amount, no account of ours to pay into");

  // what the real server shows of a seller's tool: its host, our topic for it, our id, the price, and the address in the one marked field
  {
    const feed = await j(`${srv.url}/api/board`), page = await (await fetch(`${srv.url}/marketplace/requests`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" } })).text();
    const offers = feed.json?.offers || [];
    const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "untrustedAddress").map(([k, x]) => [k, strip(x)])) : v);
    const hosts = [NEW_IN, NEW_OVER, PROVEN].map((o) => o.replace(/^https:\/\//, ""));
    const worded = hosts.reduce((t, h) => t.replaceAll(h, ""), JSON.stringify(strip(offers)));
    ok(hosts.every((h) => !JSON.stringify(strip(feed.json)).includes(h)) && offers.every((o) => hosts.includes(o.untrustedAddress.host) && !("seller" in o)), "the served feed holds a seller's host only inside the untrusted address field");
    ok(offers.length === 3 && !/PDF tables|Extract tables|pdf-tables/i.test(worded) && offers.every((o) => /^t[0-9a-f]{16}$/.test(o.toolId) && o.untrustedAddress?.untrusted === true && o.untrustedAddress.url.endsWith("/pdf-tables")), `the served feed shows no name, description or path a seller wrote outside the one address field (${(worded.match(/PDF tables|Extract tables|pdf-tables/i) || [])[0] || "none"})`);
    ok(offers.every((o) => feed.json.topics.some((t) => t.id === o.toolTopic && t.label === o.toolTopicLabel) || (o.toolTopic === null && o.toolTopicLabel === "Topic not set")), `the topic shown for each tool is one of the board's own topics (${offers.map((o) => o.toolTopicLabel).join(", ")})`);
    const pageWords = hosts.reduce((t, h) => t.replaceAll(h, ""), page);
    ok(hosts.every((h) => page.includes(h)) && !/PDF tables|Extract tables|pdf-tables/i.test(pageWords) && offers.every((o) => page.includes(o.toolTopicLabel)) && /title="seller listing"><code class="rb-addr">/.test(page), "the served page shows each seller by host, our topic and a link to its listing here, and no tool name, description or address");
  }

  // the router, called as the buying field says
  const stored = () => readFileSync(BOARD_FILE, "utf8");
  const before = stored();
  const run = async (route, target) => {
    const sent0 = (await record()).length;
    const r = await fetch(`${srv.url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "extract tables from a pdf into csv rows", include: "external", target, params: { url: "https://files.example/a.pdf" } }) });
    const text = await r.text();
    const sent = (await record()).slice(sent0);
    return { status: r.status, text, toSeller: sent.filter((x) => `https://${x.host}` === new URL(target).origin && x.path === "/pdf-tables") };
  };
  const inside = await run(named[0], `${NEW_IN}/pdf-tables`);
  ok(inside.toSeller.length >= 1, `inside the allowance the router tries the pinned new seller, as it does for any call (${inside.status}, ${inside.toSeller.length} requests)`);
  ok(!/"delivered":\s*true/.test(inside.text) || inside.status >= 400, `that seller delivered nothing, and the answer does not say it did (${inside.status})`);
  const above = await run(named[0], `${NEW_OVER}/pdf-tables`);
  ok(above.toSeller.length === 0 && /"error"/.test(above.text) && !/Cannot POST/.test(above.text), `above the allowance the router never contacts the pinned new seller (${above.status}, ${above.toSeller.length} requests: ${above.text.slice(0, 110)})`);
  const small = EXEC_TIERS.find((t) => t.underlyingMaxUsd < 0.03);
  const tooSmall = await run(named[1].replace(/execute[^/]*$/, small.slug.replace(/^route-/, "")).replace(/route-execute[^/]*$/, small.slug), `${PROVEN}/pdf-tables`);
  ok(tooSmall.toSeller.length === 0 && /"error"/.test(tooSmall.text) && !/Cannot POST/.test(tooSmall.text), `under a tier whose ceiling is below the tool's price the router never contacts the seller (${tooSmall.status} on ${small.slug}: ${tooSmall.text.slice(0, 110)})`);
  const feed = (await j(`${srv.url}${BOARD_FEED_PATH}`)).json;
  ok(stored() === before && feed.offers.length === 3 && feed.offers.every((o) => o.boardAnswersBought === "none"), "no purchase attempt wrote to the board, and no seller's count moved: an undelivered answer is not counted");
  ok((await j(`${srv.url}${BOARD_REQUESTS_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ topic: "documents", has: "pdf", wants: "csv", maxUsd: 0.05, description: "Convert scanned invoices into CSV rows with totals" }) })).status === 401, "a post with no proof of an earlier payment is refused on this boot too");
  await srv.stop(); srv = null;

  // ---- the board's store failing ---------------------------------------------------
  const blocked = join(dir, "a-file");
  writeFileSync(blocked, "x");
  down = await bootServer({ stores: "request-board-router-down", args: preload, readyPath: `/api/index?seller=${encodeURIComponent(PROVEN)}`, timeoutMs: 80_000, env: { ...baseEnv, REQUEST_BOARD_FILE: join(blocked, "under-a-file", "board.json") } });
  const refused = await offer(down.url, PROVEN);
  ok(refused.status === 503 && refused.json.charged === false && refused.json.error === ERRORS.storeDown && !existsSync(join(blocked, "under-a-file")), `with the store failing an offer is refused whole: 503, nobody charged, nothing written (${refused.status} ${refused.json?.error})`);
  const f2 = await j(`${down.url}${BOARD_FEED_PATH}`);
  ok((f2.status === 200 && f2.json.offers.length === 0 && f2.json.open.length === 0) || f2.status === 503, `the feed serves an empty board or says it cannot be read, never a half-written row (${f2.status})`);
  const find = await j(`${down.url}/api/find?q=convert+pdf+to+markdown&record=false`);
  const health = await j(`${down.url}/health`);
  ok(find.status === 200 && Array.isArray(find.json.results) && health.status === 200, "search and the rest of the server answer as before");
} catch (e) { ok(false, `the run failed: ${String(e?.stack || e).slice(0, 900)}`); } finally { if (srv) await srv.stop(); if (down) await down.stop(); rmSync(dir, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
