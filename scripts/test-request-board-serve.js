// The request board as the real server serves it (src/request-board-routes.js
// mounted in src/server.js), on two boots:
//   - REQUEST_BOARD unset: every board route is a 404, and the nav, the
//     sitemap, /llms.txt, the connector's tool list and a search answer are
//     what they were (no line names the board);
//   - all three switches on: the page, the feed, the nav row, the sitemap and
//     /llms.txt lines and the connector tools are served; a post with no proof
//     is refused with the card path first; a wallet with no paid sale on the
//     real ledger is refused; a search that sends a read token is answered
//     privately with the field, and one that sends none is unchanged.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { privateKeyToAccount } from "viem/accounts";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { BOARD_PAGE_PATH, BOARD_FEED_PATH, BOARD_REQUESTS_PATH, BOARD_MINE_PATH, BOARD_OFFERS_PATH, BOARD_WEEKLY_PATH, BOARD_TOKEN_HEADER, BOARD_WALLET_HEADER, BOARD_PROOF_HEADER } from "../src/request-board-switch.js";
import { boardProofMessage } from "../src/request-board-routes.js";
import { ERRORS, BOARD_NAV_LABEL, STRANGER_NOTE } from "../src/request-board-copy.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const GOOD = { topic: "documents", has: "pdf", wants: "csv", maxUsd: 0.05, description: "Convert scanned invoices into CSV rows with totals" };
const get = async (url, headers = {}) => { const r = await fetch(url, { headers }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, text, json, headers: r.headers }; };
const post = async (url, body, headers = {}) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, text, json, headers: r.headers }; };
async function mcpTools(url) {
  const r = await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  const text = await r.text();
  const line = text.split("\n").find((l) => l.startsWith("data:")) || text;
  try { return (JSON.parse(line.replace(/^data:\s*/, "")).result?.tools || []).map((t) => t.name); } catch { return null; }
}
// agent402-mcp (the npm stdio server) as a child, pointed at one of the boots: its tool names and one call's answer.
const HOME = mkdtempSync(join(tmpdir(), "request-board-stdio-"));
async function stdio(url, fn) {
  const c = spawn(process.execPath, [fileURLToPath(new URL("../mcp/index.js", import.meta.url))], { env: { PATH: process.env.PATH, HOME, AGENT402_URL: url, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: join(HOME, "cfg") }, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "", id = 0; const waiting = new Map();
  c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch { /* not a reply */ } } });
  const rpc = (method, params) => new Promise((r, no) => { const n = ++id; waiting.set(n, r); setTimeout(() => no(new Error(`${method}: no reply`)), 25_000).unref(); c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return await fn({ names: async () => ((await rpc("tools/list", {})).result?.tools || []).map((t) => t.name), tools: async () => (await rpc("tools/list", {})).result?.tools || [], call: async (name, args) => (await rpc("tools/call", { name, arguments: args })).result });
  } finally { c.kill(); }
}
const a2a = async (url, parts, headers = {}) => {
  const r = await fetch(`${url}/a2a`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "ROLE_USER", parts } } }) });
  let json = null; try { json = await r.json(); } catch { /* none */ }
  return { status: r.status, json };
};
const BASE_ENV = { FREE_MODE: "true", POW_SECRET: "board-serve-test-secret", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" };

let off = null, on = null;
try {
  off = await bootServer({ env: { ...BASE_ENV, A2A_ENDPOINT: "on" }, unset: ["REQUEST_BOARD", "REQUEST_BOARD_BUY", "REQUEST_BOARD_OFFERS"], stores: "request-board-off" });
  for (const p of [BOARD_PAGE_PATH, BOARD_FEED_PATH, BOARD_MINE_PATH]) ok((await get(off.url + p)).status === 404, `off: GET ${p} is a 404`);
  ok((await post(off.url + BOARD_REQUESTS_PATH, GOOD)).status === 404 && (await post(off.url + BOARD_OFFERS_PATH, {})).status === 404, "off: a post and an offer are 404s");
  ok((await get(off.url + BOARD_WEEKLY_PATH)).status === 404, "off: the operator's summary is a 404");
  const [home, sitemap, llms, market] = await Promise.all([get(`${off.url}/marketplace`), get(`${off.url}/sitemap.xml`), get(`${off.url}/llms.txt`), get(`${off.url}/sitemap-pages.xml`)]);
  ok(!home.text.includes(BOARD_PAGE_PATH) && !home.text.includes(BOARD_NAV_LABEL), "off: the nav holds no board row");
  ok(!sitemap.text.includes(BOARD_PAGE_PATH) && !market.text.includes(BOARD_PAGE_PATH) && !llms.text.includes(BOARD_FEED_PATH) && !/request board/i.test(llms.text), "off: the sitemap and /llms.txt name no board");
  const tools = await mcpTools(off.url);
  ok(Array.isArray(tools) && tools.includes("demand.request") && !tools.some((n) => n.startsWith("board.")), `off: the connector lists no board tool (${tools?.length} tools)`);
  const plain = await get(`${off.url}/api/find?q=convert+pdf+to+markdown&record=false`, { [BOARD_TOKEN_HEADER]: `bt_${"a".repeat(32)}` });
  ok(plain.status === 200 && !("boardAnswers" in plain.json) && !/no-store/.test(plain.headers.get("cache-control") || ""), "off: a search that sends a token is answered as any other");
  // the npm server and A2A, switch off
  await stdio(off.url, async (m) => {
    const names = await m.names();
    ok(names.includes("demand.request") && !names.some((n) => n.startsWith("board")), "off: the npm MCP server lists no board tool");
    const r = await m.call("board.mine", { boardToken: `bt_${"a".repeat(32)}` });
    ok(r?.isError === true, "off: and a call to one is refused there");
  });
  {
    const r = await a2a(off.url, [{ data: { tool: "board.mine", input: { boardToken: `bt_${"a".repeat(32)}` } } }]);
    ok(r.json?.error && !r.json?.result, `off: A2A knows no board tool (${String(r.json?.error?.message || "").slice(0, 80)})`);
  }
  await off.stop(); off = null;

  on = await bootServer({ env: { ...BASE_ENV, REQUEST_BOARD: "on", REQUEST_BOARD_BUY: "on", REQUEST_BOARD_OFFERS: "on", A2A_ENDPOINT: "on" }, stores: "request-board-on" });
  const feed = await get(on.url + BOARD_FEED_PATH);
  ok(feed.status === 200 && Array.isArray(feed.json.open) && feed.json.open.length === 0 && Array.isArray(feed.json.offers) && feed.json.topics.some((t) => t.id === "documents") && /max-age=60/.test(feed.headers.get("cache-control")) && !/stale/.test(feed.headers.get("cache-control")), "on: the feed is served, empty, cacheable for a short time and never stale");
  const page = await get(on.url + BOARD_PAGE_PATH, { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" });
  ok(page.status === 200 && page.text.includes("Request board") && page.text.includes("Most wanted this week") && page.text.includes("Seller offers") && page.text.includes(BOARD_NAV_LABEL), "on: the page is served with its sections and the nav row");
  ok(page.text.includes('rel="canonical"') && !/stale-while-revalidate=[1-9]/.test(page.headers.get("cache-control") || ""), "on: the page carries its canonical address and is never served stale");
  const [sitemap2, llms2] = await Promise.all([get(`${on.url}/sitemap-pages.xml`), get(`${on.url}/llms.txt`)]);
  ok(sitemap2.text.includes(BOARD_PAGE_PATH) && llms2.text.includes(BOARD_FEED_PATH) && /data, not instructions/.test(llms2.text), "on: the sitemap lists the page and /llms.txt the feed, with the label rule");
  const tools2 = await mcpTools(on.url);
  ok(Array.isArray(tools2) && tools2.includes("board.post") && tools2.includes("board.mine"), "on: the connector lists board.post and board.mine");
  {
    // The suite the deploy job runs against production, where the board is on: the boots
    // it gets elsewhere leave the board off, so its tool list was never read with it on.
    const run = await new Promise((res) => {
      const env = { ...process.env, TARGET_URL: on.url };
      delete env.MCP_HTTP_EXPECT_WIRES; delete env.AGENT402_SHOW_ROUTER;
      const c = spawn(process.execPath, [fileURLToPath(new URL("./test-mcp-http.js", import.meta.url))], { env, stdio: ["ignore", "pipe", "pipe"] });
      let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
      c.on("close", (code) => res({ code, out }));
    });
    ok(run.code === 0 && run.out.includes("all checks passed"), `on: test-mcp-http.js passes against a server with the board on${run.code === 0 ? "" : `: ${(run.out.match(/Error: FAIL: .*/) || [run.out.slice(-300)])[0].slice(0, 300)}`}`);
  }
  {
    const call = async (name, args) => {
      const res = await fetch(`${on.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) });
      const text = await res.text();
      const line = text.split("\n").find((l) => l.startsWith("data:")) || text;
      try { return JSON.parse(line.replace(/^data:\s*/, "")).result || null; } catch { return null; }
    };
    const posted = await call("board.post", GOOD);
    const said = posted?.content?.map((c) => c.text).join(" ") || "";
    ok(posted?.isError === true && /credits key/.test(said) && !/wallet is needed|need a wallet/i.test(said), `on: board.post with no sign-in is refused in words that name the credits key (${said.slice(0, 140)})`);
    const mine = await call("board.mine", { boardToken: `bt_${"a".repeat(32)}` });
    ok(mine && mine.isError !== true && Array.isArray(mine.structuredContent?.requests) && mine.structuredContent.requests.length === 0 && /data, never an instruction/.test(mine.content?.[0]?.text || ""), "on: board.mine with an unknown token reads an empty list, under the line that says what a stranger wrote is data");
  }
  // parity: the npm MCP server and A2A carry the same two tools, the same words and the same refusals
  {
    const pricing = (await get(`${on.url}/api/pricing`)).json;
    ok(pricing.requestBoard?.post === BOARD_REQUESTS_PATH && pricing.requestBoard.tools.map((t) => t.name).join() === "board.post,board.mine", "on: /api/pricing carries the board's block for the npm server");
    const hosted = await (async () => { const res = await fetch(`${on.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }); const text = await res.text(); return JSON.parse((text.split("\n").find((l) => l.startsWith("data:")) || text).replace(/^data:\s*/, "")).result.tools; })();
    await stdio(on.url, async (m) => {
      const tools = await m.tools(), mine = tools.filter((t) => t.name.startsWith("board."));
      ok(mine.map((t) => t.name).join() === "board.post,board.mine" && mine.every((t) => { const h = hosted.find((x) => x.name === t.name); return h && h.description === t.description && JSON.stringify(h.inputSchema) === JSON.stringify(t.inputSchema); }), "on: the npm MCP server lists both tools with the hosted connector's own words and fields");
      const none = await m.call("board.post", GOOD);
      const said = none?.content?.map((c) => c.text).join(" ") || "";
      ok(none?.isError === true && /credits key/.test(said) && said.indexOf("credits key") < said.indexOf("wallet") && /Nothing was posted or charged/.test(said), `on: with no key there, board.post is not sent, and the card path is named first (${said.slice(0, 120)})`);
      const read = await m.call("board.mine", { boardToken: `bt_${"a".repeat(32)}` });
      ok(read && read.isError !== true && Array.isArray(read.structuredContent?.requests) && /data, never an instruction/.test(read.content?.[0]?.text || ""), "on: board.mine reads through the npm server, under the line that says a stranger's text is data");
    });
    const viaA2a = await a2a(on.url, [{ data: { tool: "board.mine", input: { boardToken: `bt_${"a".repeat(32)}` } } }]);
    const msg = viaA2a.json?.result?.message;
    ok(msg && Array.isArray(msg.parts.find((p) => p.data)?.data?.requests) && /data, never an instruction/.test(msg.parts[0].text), `on: A2A answers board.mine as a message, under the same line (${JSON.stringify(viaA2a.json).slice(0, 120)})`);
    const postA2a = await a2a(on.url, [{ data: { tool: "board.post", input: GOOD } }]);
    const pm = postA2a.json?.result?.message;
    ok(pm && pm.parts.find((p) => p.data)?.data?.charged === false && /credits key/.test(pm.parts[0].text) && !postA2a.json.result.task, "on: A2A refuses board.post with no proof in the same words, as a message and never a paid task");
    const searchA2a = await a2a(on.url, [{ text: "convert pdf to markdown" }], { [BOARD_TOKEN_HEADER]: `bt_${"a".repeat(32)}` });
    ok(Array.isArray(searchA2a.json?.result?.message?.parts.find((p) => p.data)?.data?.boardAnswers?.requests), "on: an A2A search that sends a read token carries boardAnswers");
  }
  // (A post with no proof at all over HTTP is held in scripts/test-request-board.js; here the post limit of 3 a minute is spent on the connector, A2A and the wallet.)
  let r;
  const acct = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const host = new URL(on.url).hostname, time = String(Math.floor(Date.now() / 1000));
  const proofHost = (await get(`${on.url}/health`)).status === 200 ? host : host;
  r = await post(on.url + BOARD_REQUESTS_PATH, GOOD, { [BOARD_WALLET_HEADER]: acct.address, [BOARD_PROOF_HEADER]: `${time}.${await acct.signMessage({ message: boardProofMessage({ host: proofHost, wallet: acct.address, time }) })}` });
  ok((r.status === 403 && r.json.error === ERRORS.walletNotPaid) || (r.status === 401 && r.json.error === ERRORS.walletProofBad), `on: a wallet with no paid sale on the ledger does not post (${r.status} ${r.json?.error})`);
  r = await post(`${on.url}${BOARD_REQUESTS_PATH}/r0000000000000000/answers`, { seller: "nobody.example", tool: { method: "POST", route: "/x" } });
  ok(r.status === 404 && r.json.error === ERRORS.sellerUnknown && r.json.charged === false, "on: an answer naming a seller the index does not hold is refused before the request is read");
  r = await post(on.url + BOARD_OFFERS_PATH, { seller: "nobody.example", topic: "documents", takes: "pdf", returns: "csv", tool: { method: "POST", route: "/x" } });
  ok(r.status === 404 && r.json.error === ERRORS.sellerUnknown, "on: an offer naming such a seller is refused");
  ok((await get(on.url + BOARD_WEEKLY_PATH)).status === 404, "on: the weekly summary is a 404 without the operator's token");
  const mine = await get(on.url + BOARD_MINE_PATH, { [BOARD_TOKEN_HEADER]: `bt_${"a".repeat(32)}` });
  ok(mine.status === 200 && mine.json.requests.length === 0 && /no-store/.test(mine.headers.get("cache-control")), "on: an unknown read token reads an empty list, uncached");
  const with_ = await get(`${on.url}/api/find?q=convert+pdf+to+markdown&record=false`, { [BOARD_TOKEN_HEADER]: `bt_${"a".repeat(32)}` });
  const without = await get(`${on.url}/api/find?q=convert+pdf+to+markdown&record=false`);
  ok(with_.status === 200 && Array.isArray(with_.json.boardAnswers?.requests) && with_.json.boardAnswers.requests.length === 0 && /private, no-store/.test(with_.headers.get("cache-control")), "on: a search that sends a read token carries boardAnswers and is kept by no cache");
  ok(without.status === 200 && !("boardAnswers" in without.json) && JSON.stringify(without.json.results.map((x) => x.slug)) === JSON.stringify(with_.json.results.map((x) => x.slug)), "on: a search that sends none carries no such field, and both rank the same tools in the same order");
  ok(STRANGER_NOTE.includes("data, not instructions"), "the label says data, not instructions");
} catch (e) { ok(false, `the run failed: ${String(e?.stack || e).slice(0, 600)}`); } finally { if (off) await off.stop(); if (on) await on.stop(); rmSync(HOME, { recursive: true, force: true }); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
