#!/usr/bin/env node
// The request board reads ONE tool of a seller, not the seller's whole record
// (src/request-board-seller.js), and builds its feed a slice per turn
// (src/request-board.js feedSliced).
//
//   node scripts/test-seller-tool-lookup.js
//
// On a synthetic index of 100,000 tools held by 450 sellers, with a board of
// 150 requests those 450 sellers answered:
//   1. the feed, the offers, a poster's own read and the answer and purchase
//      checks are the same bytes whether a seller is read as its whole record
//      (the way the board read it before: kept here as the reference) or as
//      the one named tool;
//   2. the whole-record feed holds the loop in one turn (the reading printed
//      as "before"), and the sliced feed never holds it more than 50 ms;
//   3. what the lookup keeps is small rows, bounded by sellers and characters;
//   4. the server wires the board to the lookup and the routes to the sliced
//      feed, and a row's label reads only the seller fields the lookup gives.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oursMs, OURS_READING } from "./lib/ours-clock.js";
import { serverSource, inlinedSource } from "./lib/server-source.js";

process.env.X402_INDEX_CRAWL = "off";
const x = await import("../src/x402-index.js");
const { createRequestBoard, MIRROR_MS } = await import("../src/request-board.js");
const { createBoardSellerTool, MAX_SELLERS, MAX_ROW_CHARS, KEEP_MS } = await import("../src/request-board-seller.js");
const { dispatchEligibility } = await import("../src/dispatch-eligibility.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const DIR = mkdtempSync(join(tmpdir(), "board-seller-lookup-"));
const SELLERS = 450, TOOLS = 100_000, REQUESTS = 150, BIG = 600;
const keyOf = (i) => `https://s${i}.seller${i % 7}.example`;
const PAYEE = (i) => `0x${(i + 1).toString(16).padStart(40, "0")}`;

// ---- the synthetic index ------------------------------------------------------------
// Seller 0 holds more rows than the record serves; a few sellers are unverified
// or replaced; rows vary in method case, price, evidence, networks and shape.
const T0 = Date.now();
function rowOf(i, j) {
  const n = i * 1000 + j;
  return {
    route: j % 41 === 7 ? `/t${j}/{id}` : `/t${j}`,
    method: j % 29 === 3 ? "post" : j % 5 === 0 ? "GET" : "POST",
    slug: `t${j}`, name: `Tool ${j} of seller ${i}`, description: `Reads one thing and answers JSON, row ${n}.`, tags: ["synthetic", `tag${j % 9}`],
    price: j % 37 === 5 ? "ask the seller" : j % 3 === 0 ? "$0.002" : "$0.01",
    ...(j % 4 === 0 ? {} : { networks: ["eip155:8453"] }),
    ...(j % 6 === 0 ? {} : { payToByNetwork: { "eip155:8453": PAYEE(i) } }),
    ...(j % 11 === 2 ? {} : { liveProvenAt: T0 - j * 1000 }),
    ...(j % 23 === 4 ? { paid: false } : {}),
  };
}
const counts = Array.from({ length: SELLERS }, (_, i) => (i === 0 ? BIG : 0));
{ let left = TOOLS - BIG; const each = Math.floor(left / (SELLERS - 1)); for (let i = 1; i < SELLERS; i++) counts[i] = each; left -= each * (SELLERS - 1); for (let i = 1; left > 0; i++, left--) counts[i]++; }
const seed = [];
for (let i = 0; i < SELLERS; i++) {
  const tools = Array.from({ length: counts[i] }, (_, j) => rowOf(i, j));
  // The same method and route twice: the first with no evidence, the second with it.
  if (i % 10 === 1) { tools[1] = { ...rowOf(i, 1), liveProvenAt: undefined }; tools.push({ ...rowOf(i, 1), price: "$0.02", liveProvenAt: T0 }); tools.splice(2, 1); }
  seed.push([keyOf(i), { tools, manifest: { name: `Seller ${i}` }, fetchedAt: T0, error: null, history: [1, 1], originResponded: true, paywall: i % 50 === 9 ? { ok: false, status: 500, at: T0 } : { ok: true, status: 402, at: T0 } }]);
}
x.__testResetSubmitted();
x.__testSeedCache(seed);
const held = seed.reduce((a, [, v]) => a + v.tools.length, 0);
ok(held === TOOLS && seed.length === SELLERS, `the index holds ${held} tools of ${seed.length} sellers`);

// ---- a row's label ------------------------------------------------------------------
// The server's own (sellerToolVerdict, withDispatchFields) lives in server.js;
// this one reads the same seller fields, runs the router's own eligibility
// rule for its cost, and gives the same affordance fields, so a lookup that
// handed a row different seller fields would show in the bytes.
const settledOf = (origin) => (Number(/s(\d+)\./.exec(origin)?.[1]) % 3 ? 80 : 10);
function verdict(detail, t) {
  const networks = Array.isArray(t.networks) && t.networks.length ? t.networks : detail.networks;
  const v = dispatchEligibility({ seller: detail.origin, routable: detail.routable, networks, settled: settledOf(detail.origin), payers: 9, priceUsd: t.priceUsd > 0 ? t.priceUsd : null, urlTemplate: /\{/.test(t.route || ""), spendChains: ["base"], minSettled: 50, minPayers: 3, livePayTo: detail.payToByNetwork?.["eip155:8453"] ?? null, usdcDomain: detail.evmDomainByNetwork?.["eip155:8453"] || null });
  const unproven = !v.eligible && (t.route || "").length % 2 === 0;
  const { executeVia, executeViaCallableNow: _n, executeViaLane: _l, executeViaWhenEligible: _w, ...tool } = t;
  return {
    ...tool, routerDispatchEligible: v.eligible, routerDispatchReason: v.reason,
    ...(executeVia === undefined ? {} : v.eligible ? { executeVia, executeViaCallableNow: true } : unproven ? { executeVia, executeViaCallableNow: true, executeViaLane: "unproven" } : { executeViaWhenEligible: executeVia, executeViaCallableNow: false }),
  };
}

// ---- our catalog: 2,000 entries, the router's tiers among them -----------------------
const CATALOG = {};
for (let i = 0; i < 2000; i++) CATALOG[`POST /api/own-${i}`] = { slug: `own-${i}`, route: `POST /api/own-${i}` };
for (const slug of ["route-execute", "route-execute-plus", "route-execute-max", "route-execute-pro", "route-execute-premium"]) CATALOG[`POST /api/${slug}`] = { slug, route: `POST /api/${slug}` };
const bareSeller = (key) => key.replace(/^https?:\/\//, "");
const sellerStatusHref = (key) => `/marketplace/seller/${encodeURIComponent(bareSeller(key))}`;
const sellerRouteUrl = (key, route) => { try { return new URL(route, `${key}/`).href; } catch { return null; } };
const isUrlTemplateRoute = (route) => /\{[^}]*\}/.test(route);

// ---- the reference: a seller's whole record, as the board read it before -------------
let wholeRecords = 0;
const sellerRecord = (() => {
  const kept = new Map();
  const routeOfSlug = (slug) => { const d = Object.values(CATALOG).find((e) => e?.slug === slug); return d ? String(d.route).split(" ")[1] : null; };
  return (key) => {
    const hit = kept.get(key), t = Date.now();
    if (hit && t - hit.at < 30_000) return hit.value;
    const detail = typeof key === "string" && x.sellerEntryByKey(key) ? x.sellerDetail(key) : null;
    let value = null;
    if (detail && detail.origin === key) {
      wholeRecords++;
      const rec = x.screenSellerDetailForServe({ ...detail, tools: detail.tools.map((t) => verdict(detail, t)) });
      value = {
        key, host: bareSeller(key), statusPath: sellerStatusHref(key),
        verified: rec.paywall?.ok !== false && rec.listed !== false,
        tools: (Array.isArray(rec.tools) ? rec.tools : []).filter((r) => r && typeof r.route === "string" && typeof r.method === "string" && r.paid !== false && Boolean(r.paywallEvidence) && !isUrlTemplateRoute(r.route)).map((r) => {
          const url = sellerRouteUrl(key, r.route), via = r.executeViaCallableNow === true && r.executeVia?.tool ? routeOfSlug(r.executeVia.tool) : null;
          return url ? { method: r.method.toUpperCase(), route: r.route, url, name: typeof r.name === "string" ? r.name : "", priceUsd: r.priceKnown === false ? 0 : Number(r.priceUsd) || 0, text: `${r.name || ""} ${r.description || ""} ${(r.tags || []).join(" ")} ${r.route}`, router: via ? { route: via, callableNow: true, lane: r.executeViaLane || null } : { callableNow: false } } : null;
        }).filter(Boolean),
      };
    }
    if (kept.size > 500) kept.clear();
    kept.set(key, { at: t, value });
    return value;
  };
})();

// ---- the lookup, wired as the server wires it -----------------------------------------
let rowsBuilt = 0;
const lookupDeps = {
  sellerBase: (key) => x.sellerDetailBase(key), sellerRows: (key, method, route) => { const rows = x.sellerDetailRowsNamed(key, method, route); rowsBuilt += rows.length; return rows; },
  verdict, screenRow: (key, row) => x.screenSellerToolRowForServe(key, row),
  routeOfSlug: (() => { let bySlug = null; return (slug) => { if (!bySlug) { bySlug = new Map(); for (const d of Object.values(CATALOG)) if (d?.slug && !bySlug.has(d.slug)) bySlug.set(d.slug, String(d.route).split(" ")[1] ?? null); } return bySlug.get(slug) ?? null; }; })(),
  hostOf: bareSeller, statusPath: sellerStatusHref, routeUrl: sellerRouteUrl, isTemplate: isUrlTemplateRoute,
};
const sellerToolRecord = createBoardSellerTool(lookupDeps);

// ---- the board: 150 requests, three sellers' answers each ----------------------------
const ENV = { REQUEST_BOARD: "on", REQUEST_BOARD_BUY: "on", REQUEST_BOARD_OFFERS: "on" };
const FILE = join(DIR, "board.json"), SECRET = "seller-lookup-secret", DAY = 86_400_000;
const turns = [];
let turnStart = 0;
const slice = { until: () => { turnStart = oursMs(); return performance.now() + 6; }, next: () => { turns.push(oursMs() - turnStart); return new Promise((r) => setImmediate(r)); } };
const make = (deps) => createRequestBoard({ env: ENV, file: FILE, secret: SECRET, known: () => true, payerSince: () => T0 - 60 * DAY, slice, ...deps });
// The tool an answer names: mostly one the seller lists, and every shape that is not.
const namedBy = (i, n) => {
  const j = (n * 13 + i) % Math.min(counts[i], 520);
  const r = rowOf(i, j);
  return { method: n % 17 === 0 ? "post" : r.method.toUpperCase(), route: n % 19 === 0 ? "/not-listed" : r.route };
};
const writer = make({ sellerRecord: () => null });
{
  const body = { v: 1, requests: {}, removed: {}, offers: {}, wins: {}, bought: {}, proofs: {}, days: {}, rate: {} };
  for (let n = 0; n < REQUESTS; n++) {
    const id = `r${n.toString(16).padStart(16, "0")}`, at = T0 - n * 60_000;
    const answers = [0, 1, 2].map((k) => {
      const i = n * 3 + k, named = k === 2 && n % 25 === 0 ? { method: "POST", route: "/t1" } : namedBy(i, n);
      return { id: `a${(n * 3 + k).toString(16).padStart(16, "0")}`, at: at + 1000 + k, seller: n === 7 && k === 0 ? "https://gone.example" : keyOf(i), method: named.method, route: named.route, priceMicro: 10_000 };
    });
    body.requests[id] = { id, at, exp: at + 14 * DAY, topic: "other", has: "json", wants: "json", maxMicro: n % 9 === 0 ? 5_000 : 50_000, text: `Convert rows of batch ${n} into JSON`, poster: writer.poster("credits", `buyer${n}`), net: `n${n}`, token: `tok${n}`, kid: "k", ...(n % 2 ? { pk: "credits" } : { pk: "wallet" }), answers };
  }
  // A few requests nobody answered, and offers.
  for (let n = 0; n < 6; n++) { const id = `r${(9000 + n).toString(16).padStart(16, "0")}`; body.requests[id] = { id, at: T0 - n * 1000, exp: T0 + 14 * DAY, topic: "other", has: "text", wants: "json", maxMicro: 50_000, text: `An open request number ${n}`, poster: writer.poster("credits", `open${n}`), net: null, token: `otok${n}`, kid: "k", answers: [] }; }
  for (let n = 0; n < 40; n++) { const i = (n * 11) % SELLERS, named = namedBy(i, n + 1); const id = `o${n.toString(16).padStart(16, "0")}`; body.offers[id] = { id, at: T0 - n * 5000, exp: T0 + 14 * DAY, topic: "other", has: "json", wants: "json", seller: keyOf(i), method: named.method, route: named.route }; }
  body.wins[keyOf(3)] = { n: 6, last: new Date(T0).toISOString().slice(0, 10) };
  const r = await writer._doc.update(() => body, { fallback: body });
  ok(r?.ok === true, "the board's store holds 156 requests and 40 offers");
}
writer.stop();

const whole = make({ sellerRecord }), one = make({ sellerToolRecord });
await whole.fresh({ force: true }); await one.fresh({ force: true });
const asOfOut = (feed) => JSON.stringify({ ...feed, asOf: null });

// ---- 2a. before: every seller's whole record, in one turn ------------------------------
let t = oursMs();
const before = whole.feed();
const beforeMs = oursMs() - t;
ok(before && before.answeredTotal >= 120 && wholeRecords >= SELLERS - 2, `the reference feed read ${wholeRecords} whole records for ${before?.answeredTotal} answered requests`);

// ---- 2b. after: one tool a seller, a slice a turn ---------------------------------------
turns.length = 0;
// A gap meter beside the slices: the longest stretch the loop did not come back, on the ours clock.
let last = performance.now(), lastOurs = oursMs(), worstGap = 0;
const meter = setInterval(() => { const n = performance.now(), c = oursMs(); worstGap = Math.max(worstGap, Math.min(n - last, c - lastOurs)); last = n; lastOurs = c; }, 2);
const sliced = one.feedSliced(), again = one.feedSliced();
const after = await sliced;
clearInterval(meter);
const worstTurn = turns.reduce((a, b) => Math.max(a, b), 0);
const sum = turns.reduce((a, b) => a + b, 0);
console.log(`# before: one turn of ${beforeMs.toFixed(0)} ms (${wholeRecords} whole records). after: ${turns.length + 1} turns, the longest ${worstTurn.toFixed(1)} ms, ${sum.toFixed(0)} ms in all, the longest gap ${worstGap.toFixed(1)} ms (${OURS_READING})`);
ok(turns.length >= 5 && worstTurn <= 50 && worstGap <= 50, `the sliced feed never holds the loop more than 50 ms in one turn (longest turn ${worstTurn.toFixed(1)} ms, longest gap ${worstGap.toFixed(1)} ms, ${turns.length + 1} turns)`);
ok(beforeMs > 4 * Math.max(worstTurn, 1), `the whole-record feed held one turn ${beforeMs.toFixed(0)} ms, more than four times the sliced feed's longest (${worstTurn.toFixed(1)} ms)`);
ok(await again === after && one.feed() === after && await one.feedSliced() === after, "readers that arrive during a build get that build, and the built feed is kept");
ok(rowsBuilt <= 3 * REQUESTS + 40 + 20, `the lookup built ${rowsBuilt} rows for the feed, not ${TOOLS}`);

// ---- 1. the same bytes -------------------------------------------------------------------
ok(asOfOut(after) === asOfOut(before), `the feed is the same bytes both ways (${asOfOut(after).length} characters)`);
const shown = after.answered.flatMap((r) => r.answers), lanes = new Set(shown.map((a) => a.buy?.through)), unproven = shown.filter((a) => /small amounts only/.test(a.buy?.note || "")).length;
ok(shown.length >= 250 && lanes.has("router") && lanes.has("seller") && unproven > 0 && after.offers.length >= 20 && after.answered.some((r) => r.answers.length < 3), `the feed shows ${shown.length} answers (router and seller purchases, ${unproven} in the unproven lane), ${after.offers.length} offers, and leaves out answers it may not show`);
{
  const big = after.answered.concat(before.answered).flatMap((r) => r.answers).filter((a) => a.untrustedAddress?.url?.startsWith(`${keyOf(0)}/`));
  const beyond = sellerToolRecord(keyOf(0), { method: rowOf(0, 550).method.toUpperCase(), route: rowOf(0, 550).route }), wholeBig = sellerRecord(keyOf(0));
  ok(beyond.tools.length === 0 && !wholeBig.tools.some((r) => r.route === rowOf(0, 550).route) && wholeBig.tools.length < 500, `a row past the 500 the record serves is listed by neither (${big.length} of the large seller's answers shown)`);
  const twice = keyOf(1), a = sellerToolRecord(twice, { method: "POST", route: "/t1" }), b = sellerRecord(twice).tools.find((r) => r.method === "POST" && r.route === "/t1");
  ok(a.tools.length === 1 && JSON.stringify(a.tools[0]) === JSON.stringify(b) && a.tools[0].priceUsd === 0.02, "of two rows with one method and route, both name the first the board may show");
  let same = 0, differ = 0, listed = 0;
  for (let i = 0; i < SELLERS; i += 9) for (let j = 0; j < Math.min(counts[i], 520); j += 31) {
    const r = rowOf(i, j), named = { method: r.method.toUpperCase(), route: r.route };
    const w = sellerRecord(keyOf(i)), o = sellerToolRecord(keyOf(i), named);
    const wt = w.tools.find((q) => q.method === named.method && q.route === named.route) || null;
    if (JSON.stringify({ ...w, tools: wt ? [wt] : [] }) === JSON.stringify(o)) same++; else differ++;
    if (wt) listed++;
  }
  ok(differ === 0 && same > 300 && listed > 150, `the record of one named tool equals the whole record narrowed to it, for ${same} sampled tools (${listed} listed)`);
  ok(sellerToolRecord("https://gone.example", { method: "POST", route: "/t1" }) === null && sellerRecord("https://gone.example") === null && sellerToolRecord(keyOf(2).toUpperCase(), { method: "POST", route: "/t1" }) === null && sellerRecord(keyOf(2).toUpperCase()) === null, "a seller the index does not hold, or a key in another case, is null both ways");
  ok(sellerToolRecord(keyOf(9), { method: "POST", route: "/t1" }).verified === false && sellerRecord(keyOf(9)).verified === false, "a seller whose paywall failed our last read is unverified both ways");
}
{
  const who = { poster: whole.poster("credits", "buyer3") };
  ok(JSON.stringify(one.mineSync(who)) === JSON.stringify(whole.mineSync(who)) && one.mineSync(who).length === 1, "a poster's own read is the same bytes both ways");
  // The answer and offer checks: the same answer or refusal from both boards (each on its own copy of the store).
  const outcome = async (b, fn) => { try { return JSON.stringify(await fn(b)); } catch (e) { return `${e.statusCode} ${e.message}`; } };
  const files = [join(DIR, "w.json"), join(DIR, "o.json")];
  const pair = [createRequestBoard({ env: ENV, file: files[0], secret: SECRET, known: () => true, sellerRecord, payerSince: () => T0 - 60 * DAY }), createRequestBoard({ env: ENV, file: files[1], secret: SECRET, known: () => true, sellerToolRecord, payerSince: () => T0 - 60 * DAY })];
  const ids = [];
  for (const b of pair) ids.push((await b.post({ poster: b.poster("credits", "asker"), network: "na", input: { topic: "other", has: "json", wants: "json", maxUsd: 0.05, description: "Convert rows of a batch into JSON" } })).id);
  const cases = [
    ["a listed tool", keyOf(4), { method: "POST", route: "/t1" }],
    ["a seller the index does not hold", "https://gone.example", { method: "POST", route: "/t1" }],
    ["an unverified seller", keyOf(9), { method: "POST", route: "/t1" }],
    ["a tool it does not list", keyOf(5), { method: "POST", route: "/nope" }],
    ["a tool with no paywall evidence", keyOf(6), { method: "POST", route: "/t2" }],
    ["a tool with no price we read", keyOf(8), { method: rowOf(8, 5).method.toUpperCase(), route: "/t5" }],
  ];
  const said = [];
  for (const [name, seller, tool] of cases) {
    const [w, o] = await Promise.all(pair.map((b, k) => outcome(b, (bb) => bb.answer({ sellerKey: seller, requestId: ids[k], input: { seller: "s", tool } }))));
    const norm = (s, k) => s.replaceAll(ids[k], "ID");
    said.push(norm(w, 0) === norm(o, 1) ? null : `${name}: ${w} / ${o}`);
  }
  ok(said.every((s) => s === null), `an answer is taken or refused the same way both ways, for ${cases.length} kinds of tool${said.filter(Boolean).length ? ` (${said.filter(Boolean).join("; ")})` : ""}`);
  const target = `${keyOf(4)}/t1`;
  const counted = await Promise.all(pair.map((b) => b.noteRouterBuy({ kind: "credits", payer: "asker", seller: keyOf(4), target, network: "nb" })));
  const other = await Promise.all(pair.map((b) => b.noteRouterBuy({ kind: "credits", payer: "asker", seller: keyOf(4), target: `${keyOf(4)}/t3`, network: "nb" })));
  ok(counted[0] === counted[1] && other[0] === false && other[1] === false, `a router purchase of the answered tool is read the same way both ways (${counted.join(", ")}), and one of another tool is not counted`);
  for (const b of pair) b.stop();
}

// ---- 3. what is kept ------------------------------------------------------------------
{
  const k = sellerToolRecord.kept();
  ok(k.sellers <= MAX_SELLERS && k.chars <= MAX_ROW_CHARS && k.chars / Math.max(1, k.rows) < 400, `the lookup keeps ${k.rows} small rows of ${k.sellers} sellers (${k.chars} characters), never a whole record`);
  let clock = 1_000_000, bases = 0, built = 0;
  const small = createBoardSellerTool({ ...lookupDeps, sellerBase: (key) => { bases++; return x.sellerDetailBase(key); }, sellerRows: (key, m, r) => { built++; return x.sellerDetailRowsNamed(key, m, r); }, now: () => clock, maxSellers: 3, maxRowChars: 600 });
  const named = { method: "POST", route: "/t1" };
  small(keyOf(2), named); small(keyOf(2), named);
  ok(bases === 1 && built === 1, "a second read of the same tool inside the keep time builds nothing");
  clock += KEEP_MS;
  small(keyOf(2), named);
  ok(bases === 2 && built === 2, `after ${KEEP_MS / 1000} s the seller and the tool are read again`);
  for (let i = 10; i < 20; i++) small(keyOf(i), named);
  ok(small.kept().sellers <= 3, `past its seller bound it drops what it kept (${small.kept().sellers} sellers held)`);
  for (let j = 1; j < 40; j++) small(keyOf(2), { method: "POST", route: `/t${j}` });
  ok(small.kept().chars <= 600 && small.kept().rows < 39, `past its character bound it drops what it kept (${small.kept().chars} characters, ${small.kept().rows} rows held)`);
  ok(JSON.stringify(small(keyOf(2), named)) === JSON.stringify(sellerToolRecord(keyOf(2), named)), "and a dropped row reads the same again");
}

// ---- a copy read again during a build ---------------------------------------------------
{
  const b = make({ sellerToolRecord: createBoardSellerTool(lookupDeps), slice: { until: () => performance.now(), next: () => new Promise((r) => setImmediate(r)) } });
  await b.fresh({ force: true });
  const p = b.feedSliced();
  await new Promise((r) => setImmediate(r));
  await b.fresh({ force: true });
  const f = await p;
  ok(asOfOut(f) === asOfOut(after) && f.asOf >= after.asOf, "a feed whose copy was read again between two slices is built again from the new copy");
  b.stop();
}
whole.stop(); one.stop();
ok(MIRROR_MS === 30_000, "the feed is kept as long as the copy it was built from");

// ---- 4. the server's wiring -------------------------------------------------------------
{
  const src = serverSource(), routes = inlinedSource("src/request-board-routes.js");
  ok(/sellerToolRecord: createBoardSellerTool\(\{\s*sellerBase: \(key\) => sellerDetailBase\(key\), sellerRows: \(key, method, route\) => sellerDetailRowsNamed\(key, method, route\),\s*verdict: \(base, row\) => sellerToolVerdict\(base, row\), screenRow: \(key, row\) => screenSellerToolRowForServe\(key, row\),/.test(src), "the server gives the board the one-tool lookup, built from the index's and the router's own functions");
  ok(!/sellerRecord: \(/.test(src.slice(src.indexOf("const requestBoard = createRequestBoard("), src.indexOf("setBoardDataHeld("))) && /slice: \{ until: \(\) => backgroundSliceUntil\(\)/.test(src), "it gives it no whole-record reader, and the shared background turn for its slices");
  ok((routes.match(/await board\.feedSliced\(\)/g) || []).length === 2 && !/board\.feed\(\)/.test(routes), "the feed and the page read the sliced feed");
  const body = src.slice(src.indexOf("function sellerToolVerdict(detail, t) {"), src.indexOf("// THE ?seller= ANSWER for one sellerDetail()"));
  const read = [...new Set([...body.matchAll(/\bdetail\.(\w+)/g)].map((m) => m[1]))], given = Object.keys(x.sellerDetailBase(keyOf(1)));
  ok(read.length >= 4 && read.every((f) => given.includes(f)), `a row's label reads only seller fields the lookup gives (${read.join(", ")})`);
  ok(/return detail\.tools\.map\(\(t\) => sellerToolVerdict\(detail, t\)\);/.test(src), "and the ?seller= record labels its rows with the same function");
}

rmSync(DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
