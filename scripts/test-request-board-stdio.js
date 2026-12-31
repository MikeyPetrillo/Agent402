// The request board says the same thing on every way in, and its two operator
// and discovery edges hold (src/request-board-routes.js, mcp/index.js,
// src/a2a-http.js, src/seller-ads-routes.js), against the real server:
//   - the hosted connector, the npm MCP server (agent402-mcp, run here as a
//     child) and the A2A endpoint list or answer the board's two tools with
//     the same names, descriptions, fields and lead line, and refuse a post
//     with no proof in words that name the credits key first;
//   - the lines a wallet signs are the same text in the npm server as on the
//     server, for each action, and a proof the npm server signs is taken by
//     the server as that wallet's;
//   - POST /__operator/seller-ads/board-place: a 404 without the operator, a
//     403 for a press another site forged with the session, and the same
//     answer however often it is sent;
//   - the board's block of /api/pricing follows the switches at once: no
//     shared cache may keep it, and a boot with a switch changed serves the
//     new block on its first answer.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { bootServer } from "./lib/boot-server.js";
import { BOARD_REQUESTS_PATH, BOARD_CACHE_SECONDS } from "../src/request-board-switch.js";
import { boardProofMessage, BOARD_PROOF_ACTIONS } from "../src/request-board-routes.js";
import { boardToolListing, BOARD_DATA_LEAD } from "../src/request-board-mcp.js";
import { ERRORS, MCP_NEEDS_PROOF } from "../src/request-board-copy.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const TMP = mkdtempSync(join(tmpdir(), "request-board-stdio-"));
const TOKEN = "board-stdio-operator-token-0123456789";
const GOOD = { topic: "documents", has: "pdf", wants: "csv", maxUsd: 0.05, description: "Convert scanned invoices into CSV rows with totals" };
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const call = async (url, { method = "GET", body, headers = {} } = {}) => { const r = await fetch(url, { method, redirect: "manual", headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, text, json, headers: r.headers }; };
const hostedRpc = async (url, method, params) => {
  const res = await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const text = await res.text();
  try { return JSON.parse((text.split("\n").find((l) => l.startsWith("data:")) || text).replace(/^data:\s*/, "")).result || null; } catch { return null; }
};
async function stdio(url, env, fn) {
  const c = spawn(process.execPath, [fileURLToPath(new URL("../mcp/index.js", import.meta.url))], { env: { PATH: process.env.PATH, HOME: TMP, AGENT402_URL: url, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: join(TMP, "cfg"), ...env }, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "", id = 0; const waiting = new Map();
  c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch { /* not a reply */ } } });
  const rpc = (method, params) => new Promise((r, no) => { const n = ++id; waiting.set(n, r); setTimeout(() => no(new Error(`${method}: no reply`)), 25_000).unref(); c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return await fn({ tools: async () => (await rpc("tools/list", {})).result?.tools || [], call: async (name, args) => (await rpc("tools/call", { name, arguments: args })).result });
  } finally { c.kill(); }
}
const a2a = async (url, parts) => {
  const r = await fetch(`${url}/a2a`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "ROLE_USER", parts } } }) });
  try { return (await r.json())?.result?.message || null; } catch { return null; }
};
const said = (r) => (r?.content || []).map((c) => c.text).join(" ");

// ---- the signed lines, as text ------------------------------------------------------
{
  const src = readFileSync(new URL("../mcp/index.js", import.meta.url), "utf8");
  const m = /const boardProofMessage = (\(\{[^\n]*?\}\) => `[^`\n]*`);/.exec(src);
  ok(Boolean(m), "the npm server's proof message is one expression this suite can read");
  const theirs = m ? new Function(`return ${m[1]};`)() : () => "";
  const acct = privateKeyToAccount(KEY), time = "1798600000", id = "r0123456789abcdef";
  for (const action of BOARD_PROOF_ACTIONS) {
    const want = boardProofMessage({ host: "Agent402.Tools", wallet: acct.address, time, action, id: action === "delete" ? id : null });
    const got = theirs({ host: "Agent402.Tools", wallet: acct.address, time, action, id: action === "delete" ? id : null });
    ok(want === got && want.split("\n").length === 6, `${action}: the npm server signs the very lines the server reads`);
  }
}

const running = (() => { const t = Date.now(); return { id: "ad_0123456789ab", token: "T".repeat(43), status: "active", createdAt: new Date(t).toISOString(), seller: "parcel-quotes.test", url: "https://api.parcel-quotes.test/v1/quote", origin: "https://api.parcel-quotes.test", host: "api.parcel-quotes.test", method: "POST", name: "Json Csv Converter", text: "Converts JSON files to CSV, nested fields flattened into columns.", legalName: "Parcel Quotes, Inc.", country: "US", email: "pay@parcel-quotes.test", sessions: {}, refunds: [], paidAt: new Date(t).toISOString(), startsAt: new Date(t).toISOString(), endsAt: new Date(t + 5 * 86_400_000).toISOString(), pi: "pi_x", paidCents: 1000, check: { at: new Date(t).toISOString(), ok: true, priceUsd: 0.01, networks: ["eip155:8453"] } }; })();
const ADS = join(TMP, "ads.json");
writeFileSync(ADS, JSON.stringify({ ads: { [running.id]: running } }));
const BASE_ENV = { FREE_MODE: "true", POW_SECRET: "board-stdio-test-secret", AGENT402_OPERATOR_TOKEN: TOKEN, AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", A2A_ENDPOINT: "on", SELLER_ADS: "on", SELLER_ADS_FILE: ADS, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", STRIPE_SECRET_KEY: "", SPONSORED_LISTINGS: "" };
const ALL = { REQUEST_BOARD: "on", REQUEST_BOARD_BUY: "on", REQUEST_BOARD_OFFERS: "on" };

let srv = null;
try {
  // ---- one text on three ways in ------------------------------------------------------
  srv = await bootServer({ env: { ...BASE_ENV, ...ALL }, stores: "request-board-stdio" });
  const own = boardToolListing();
  const hosted = ((await hostedRpc(srv.url, "tools/list", {}))?.tools || []).filter((t) => t.name.startsWith("board."));
  const first = await call(`${srv.url}/api/pricing`);
  const block = first.json?.requestBoard;
  ok(hosted.length === 2 && own.every((t) => { const h = hosted.find((x) => x.name === t.name); return h && h.description === t.description && JSON.stringify(h.inputSchema) === JSON.stringify(t.inputSchema); }), "the hosted connector lists both tools with the board's own words and fields");
  ok(block && JSON.stringify(block.tools) === JSON.stringify(own) && block.lead === BOARD_DATA_LEAD && block.buy === true && block.offers === true, "/api/pricing hands the npm server those same tools and the same lead line");
  await stdio(srv.url, {}, async (m) => {
    const mine = (await m.tools()).filter((t) => t.name.startsWith("board."));
    ok(mine.length === 2 && mine.every((t) => { const h = hosted.find((x) => x.name === t.name); return h && h.description === t.description && JSON.stringify(h.inputSchema) === JSON.stringify(t.inputSchema); }), "the npm server lists them with the same descriptions and fields, letter for letter");
    const read = await m.call("board.mine", { boardToken: `bt_${"a".repeat(32)}` });
    const hostedRead = await hostedRpc(srv.url, "tools/call", { name: "board.mine", arguments: { boardToken: `bt_${"a".repeat(32)}` } });
    const viaA2a = await a2a(srv.url, [{ data: { tool: "board.mine", input: { boardToken: `bt_${"a".repeat(32)}` } } }]);
    const leads = [said(read).split("\n")[0], said(hostedRead).split("\n")[0], viaA2a?.parts?.[0]?.text?.split("\n")[0]];
    ok(leads.every((l) => l === BOARD_DATA_LEAD), `all three put a read under the same line (${leads.map((l) => String(l).slice(0, 30)).join(" | ")})`);
    ok([read?.structuredContent, hostedRead?.structuredContent, viaA2a?.parts?.find((p) => p.data)?.data].every((d) => Array.isArray(d?.requests) && d.requests.length === 0 && d.charged === false && typeof d.note === "string") && new Set([read.structuredContent.note, hostedRead.structuredContent.note, viaA2a.parts.find((p) => p.data).data.note]).size === 1, "and answer an unknown token with the same empty list and the same note");
    const none = await m.call("board.post", GOOD);
    const hostedNone = await hostedRpc(srv.url, "tools/call", { name: "board.post", arguments: GOOD });
    const a2aNone = await a2a(srv.url, [{ data: { tool: "board.post", input: GOOD } }]);
    const texts = [said(none), said(hostedNone), a2aNone?.parts?.[0]?.text || ""];
    ok(none?.isError === true && hostedNone?.isError === true && a2aNone?.parts?.find((p) => p.data)?.data?.charged === false && texts.every((t) => /credits key/.test(t) && t.indexOf("credits key") < t.search(/wallet/) && !/need(?:s|ed)? a wallet|wallet is needed/i.test(t)), `a post with no proof is refused on all three, the credits key named before the wallet (${texts.map((t) => t.slice(0, 50)).join(" | ")})`);
    ok(texts[1].includes(MCP_NEEDS_PROOF) && texts[2].includes(MCP_NEEDS_PROOF), "the hosted connector and A2A refuse it in the very same sentence");
  });
  // a proof the npm server signs is read by the server as that wallet's
  await stdio(srv.url, { AGENT_KEY: KEY }, async (m) => {
    const r = await m.call("board.post", GOOD);
    const text = said(r);
    ok(r?.isError === true && text.includes(ERRORS.walletNotPaid) && !text.includes(ERRORS.walletProofBad) && !text.includes(ERRORS.walletProof), `the server recovers the npm server's wallet from its proof, then holds it to a payment (${text.slice(0, 160)})`);
  });

  // ---- the operator's board place ------------------------------------------------------
  const PLACE = `${srv.url}/__operator/seller-ads/board-place`, op = { "x-operator-token": TOKEN };
  const unknown = await call(`${srv.url}/__operator/no-such-path`, { method: "POST", body: {} });
  const noAuth = await call(PLACE, { method: "POST", body: { id: running.id } });
  const badToken = await call(PLACE, { method: "POST", body: { id: running.id }, headers: { "x-operator-token": `${TOKEN}x` } });
  ok(noAuth.status === 404 && noAuth.text === unknown.text && badToken.status === 404 && (await call(PLACE)).status === 404, `without the operator, the board place is answered as any unknown operator path (${noAuth.status}, ${badToken.status})`);
  const stored = () => JSON.parse(readFileSync(ADS, "utf8")).ads[running.id];
  ok(!stored().boardPlace, "and nothing was placed");
  const signIn = await call(`${srv.url}/__operator/login`, { method: "POST", body: { token: TOKEN } }), cookie = String(signIn.headers.get("set-cookie")).split(";")[0];
  const forged = [
    await call(PLACE, { method: "POST", body: { id: running.id }, headers: { cookie, "sec-fetch-site": "same-site", origin: "https://evil.agent402.tools" } }),
    await call(PLACE, { method: "POST", body: { id: running.id }, headers: { cookie, "sec-fetch-site": "cross-site" } }),
    await call(PLACE, { method: "POST", body: { id: running.id }, headers: { cookie } }),
    await call(PLACE, { method: "POST", body: `id=${running.id}`, headers: { cookie, "sec-fetch-site": "cross-site", "content-type": "text/plain" } }),
  ];
  ok(/^[^=]+=.+/.test(cookie) && forged.every((r) => r.status === 403) && !stored().boardPlace, `a press another site forged with the operator's session is refused and places nothing (${forged.map((r) => r.status)})`);
  const mine = { cookie, "sec-fetch-site": "same-origin" };
  const placed = await call(PLACE, { method: "POST", body: { id: running.id }, headers: mine });
  ok(placed.status === 200 && placed.json.ok === true && typeof placed.json.boardPlace === "string" && /no-store/.test(placed.headers.get("cache-control") || "") && stored().boardPlace === placed.json.boardPlace, `the operator's own press places the ad (${placed.status})`);
  const again = await Promise.all([1, 2, 3].map(() => call(PLACE, { method: "POST", body: { id: running.id }, headers: op })));
  ok(again.every((r) => r.status === 200 && r.json.boardPlace === placed.json.boardPlace) && stored().boardPlace === placed.json.boardPlace, "sent again, three at once, it answers the same and changes nothing");
  ok((await call(PLACE, { method: "POST", body: { id: "ad_nope" }, headers: op })).status === 400 && (await call(PLACE, { method: "POST", body: { id: "ad_ffffffffffff" }, headers: op })).status === 404, "an id that is no ad's is refused");
  // a placed ad on the board feed and page: marked as an ad, and the seller's words only inside the field that says they are the seller's
  {
    const withAd = await call(`${srv.url}/api/board`), row = withAd.json?.sponsored?.[0];
    ok(withAd.status === 200 && row && row.sponsored === true && row.label === "Ad" && typeof row.disclosure === "string" && row.disclosure.length > 20 && typeof withAd.json.sponsoredPolicy === "string" && /private|no-cache|no-store/.test(withAd.headers.get("cache-control") || ""), `the board feed carries the placed ad, marked as an ad with its disclosure, and no shared cache keeps it (${JSON.stringify(row || null).slice(0, 200)})`);
    const { sellerProvided, ...ours } = row || {};
    const SELLER_WORDS = /Json Csv Converter|Converts JSON files|nested fields/;
    ok(sellerProvided && sellerProvided.untrusted === true && SELLER_WORDS.test(JSON.stringify(sellerProvided)) && !SELLER_WORDS.test(JSON.stringify(ours)) && !SELLER_WORDS.test(JSON.stringify({ ...withAd.json, sponsored: null })), `the ad's own words are only inside sellerProvided, which is marked untrusted (${JSON.stringify(sellerProvided || null).slice(0, 220)})`);
    // every part of the ad its seller controls (host, address, path, words) is inside that one field: nothing of it in a plain field
    const SELLER_PARTS = /parcel-quotes|v1\/quote/i;
    ok(Boolean(sellerProvided) && sellerProvided.host === "api.parcel-quotes.test" && sellerProvided.url === "https://api.parcel-quotes.test/v1/quote" && typeof sellerProvided.method === "string" && typeof sellerProvided.note === "string" && !SELLER_PARTS.test(JSON.stringify(ours)) && !SELLER_PARTS.test(JSON.stringify({ ...withAd.json, sponsored: null })), `the ad's host and address are inside sellerProvided too, and no plain field of the ad holds them (${JSON.stringify(ours).slice(0, 400)})`);
    ok(ours.sponsored === true && ours.label === "Ad" && /paid Agent402|gave the business/.test(ours.disclosure) && /sellerProvided/.test(ours.disclosure) && typeof ours.link === "string" && ours.link.startsWith(srv.url) && Number(ours.priceUsd) > 0, "what stays plain is ours: the label, the disclosure, our own link and the price we read");
    const page = await call(`${srv.url}/marketplace/requests`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" } });
    const labelAt = page.text.search(/class="sp-ad-label">[^<]*Ad\b/), nameAt = page.text.indexOf("Json Csv Converter");
    ok(page.status === 200 && nameAt > 0 && labelAt > 0 && labelAt < nameAt && page.text.indexOf("Json Csv Converter", nameAt + 1) < 0, `on the page the ad's words stand once, under the Ad label (label at ${labelAt}, words at ${nameAt})`);
    const noOptIn = await call(`${srv.url}/api/board?sponsored=false`);
    ok(noOptIn.status === 200 && !("sponsored" in noOptIn.json), "and a reader that opts out of ads gets the feed without it");
  }
  const off = await call(PLACE, { method: "POST", body: { id: running.id, on: false }, headers: op });
  const offAgain = await call(PLACE, { method: "POST", body: { id: running.id, on: false }, headers: op });
  ok(off.status === 200 && off.json.boardPlace === null && offAgain.status === 200 && offAgain.json.boardPlace === null && !stored().boardPlace, "taking it off is the same call with on:false, and is as safe to repeat");
  const replayForged = await call(PLACE, { method: "POST", body: { id: running.id }, headers: { cookie, "sec-fetch-site": "cross-site" } });
  ok(replayForged.status === 403 && !stored().boardPlace, "a forged press sent after a good one is still refused");

  // ---- /api/pricing follows the switches ------------------------------------------------
  const cc = String(first.headers.get("cache-control") || "");
  ok(cc === `public, max-age=${BOARD_CACHE_SECONDS}`, `with the board on, /api/pricing says how long it may be kept: the board's own short time, and never stale (${cc || "no Cache-Control"})`);
  const second = await call(`${srv.url}/api/pricing`);
  ok(JSON.stringify(second.json.requestBoard) === JSON.stringify(block), "two reads of one boot carry the same block");
  await srv.stop(); srv = null;
  srv = await bootServer({ env: BASE_ENV, unset: ["REQUEST_BOARD", "REQUEST_BOARD_BUY", "REQUEST_BOARD_OFFERS"], stores: "request-board-stdio" });
  const offRead = await call(`${srv.url}/api/pricing`);
  ok(offRead.headers.get("cache-control") === null, `with the switch off /api/pricing sends what it sent before the board: no Cache-Control (${offRead.headers.get("cache-control")})`);
  ok(offRead.status === 200 && Array.isArray(offRead.json.endpoints) && !("requestBoard" in offRead.json) && !/board\.post|\/api\/board/.test(offRead.text), "a boot with the switch off, over the same stores, serves no board block on its first read");
  await stdio(srv.url, {}, async (m) => {
    ok(!(await m.tools()).some((t) => t.name.startsWith("board.")), "and an npm server started against it lists no board tool");
  });
  await srv.stop(); srv = null;
  srv = await bootServer({ env: { ...BASE_ENV, REQUEST_BOARD: "on" }, unset: ["REQUEST_BOARD_BUY", "REQUEST_BOARD_OFFERS"], stores: "request-board-stdio" });
  const oneOn = await call(`${srv.url}/api/pricing`);
  ok(oneOn.json.requestBoard?.post === BOARD_REQUESTS_PATH && oneOn.json.requestBoard.buy === false && oneOn.json.requestBoard.offers === false, "a boot with only the first switch on says so in the block at once: buy and offers false");
  // A call that never got an answer may still have reached the server: the npm server does not say "nothing was posted".
  await stdio(srv.url, {}, async (m) => {
    ok((await m.tools()).some((t) => t.name === "board.mine"), "the npm server lists board.mine against a server that runs a board");
    await srv.stop(); srv = null;
    const lost = await m.call("board.mine", { boardToken: `bt_${"a".repeat(32)}` }), text = said(lost);
    ok(lost?.isError === true && /board\.mine could not reach /.test(text) && /fetch failed\. If you were posting, check board\.mine before you try again\.$/.test(text) && !/Nothing was posted|charged/i.test(text), `a call that got no answer claims nothing about posting or charging and says to check board.mine before trying again (${text.slice(-140)})`);
  });
} catch (e) { ok(false, `the run failed: ${String(e?.stack || e).slice(0, 600)}`); } finally { if (srv) await srv.stop(); rmSync(TMP, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
