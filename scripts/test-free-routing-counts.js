// How often the free routing surfaces answer (src/stats.js
// recordFreeRoutingAnswer, read on /__operator/free-routing.json): each of
// /api/route, /api/find, /.well-known/search and the connector's
// catalog.find, catalog.search and a resolved catalog.call bumps its own
// per-day counter once per answered call. Our own traffic (a verified
// heartbeat token, the operator's token) and a refused call bump nothing,
// and the operator route refuses without the token. Counts only: the answer
// names no query, caller or match. Booted free-mode server, port 0, its own
// stores.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHmac } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const TOKEN = "free-routing-test-token-0123456789";
const POW_SECRET = "free-routing-test-pow-secret-0123456789abcdef";
const heartbeat = () => ({ "X-Heartbeat-Token": createHmac("sha256", POW_SECRET).update(`heartbeat:${Math.floor(Date.now() / 60_000)}`).digest("base64url").slice(0, 32) });
const srv = await bootServer({ stores: "free-routing-counts", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, POW_SECRET, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" } });
const base = srv.url;
const usage = async () => (await (await fetch(`${base}/__operator/free-routing.json`, { headers: { "X-Operator-Token": TOKEN } })).json());
const counts = async () => Object.fromEntries(Object.entries((await usage()).surfaces || {}).map(([k, v]) => [k, v.day1]));
const mcp = async (name, args, headers = {}) => {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  try { return JSON.parse(line ? line.slice(5) : text).result || null; } catch { return null; }
};
// Each step: what it sends, and the one surface it must bump (null: none).
let n = 0;
const fresh = () => `convert miles to kilometers ${++n}`;
try {
  const before = await counts();
  const SURFACES = ["api-route", "api-find", "well-known-search", "mcp-catalog-find", "mcp-catalog-search", "mcp-catalog-call"];
  ok(SURFACES.every((s) => before[s] === 0), `every surface starts at zero (${JSON.stringify(before)})`);
  const step = async (label, send, want) => {
    const was = await counts();
    const status = await send();
    const now = await counts();
    const moved = SURFACES.filter((s) => now[s] !== was[s]);
    const exact = want ? moved.length === 1 && moved[0] === want && now[want] === was[want] + 1 : moved.length === 0;
    ok(exact, `${label}: ${want ? `bumps ${want} once` : "bumps nothing"} (status ${status}, moved ${JSON.stringify(moved.map((s) => [s, now[s] - was[s]]))})`);
  };
  // Answered calls, one per surface.
  await step("GET /api/find", async () => (await fetch(`${base}/api/find?q=${encodeURIComponent(fresh())}`)).status, "api-find");
  await step("POST /api/find", async () => (await fetch(`${base}/api/find`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: fresh() }) })).status, "api-find");
  const repeated = fresh();
  await step("GET /api/find, a new query", async () => (await fetch(`${base}/api/find?q=${encodeURIComponent(repeated)}`)).status, "api-find");
  await step("the same query again is an answer too (a cache hit counts the same way)", async () => { const r = await fetch(`${base}/api/find?q=${encodeURIComponent(repeated)}`); return `${r.status} ${r.headers.get("x-cache")}`; }, "api-find");
  await step("GET /api/route", async () => (await fetch(`${base}/api/route?q=${encodeURIComponent(fresh())}`)).status, "api-route");
  await step("POST /api/route", async () => (await fetch(`${base}/api/route`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: fresh() }) })).status, "api-route");
  await step("GET /.well-known/search", async () => (await fetch(`${base}/.well-known/search?q=${encodeURIComponent(fresh())}`)).status, "well-known-search");
  let callWith = null;
  await step("catalog.find", async () => { const r = await mcp("catalog.find", { task: "sha256 hash of a string" }); callWith = r?.structuredContent?.results?.[0]?.callWith?.arguments || JSON.parse(r?.content?.[0]?.text || "{}").results?.[0]?.callWith?.arguments; return r && !r.isError ? "ok" : "error"; }, "mcp-catalog-find");
  await step("catalog.search", async () => { const r = await mcp("catalog.search", { query: "hash" }); return r && !r.isError ? "ok" : "error"; }, "mcp-catalog-search");
  ok(callWith && typeof callWith.slug === "string", `catalog.find hands back a call (${JSON.stringify(callWith)?.slice(0, 80)})`);
  await step("catalog.call on a resolved slug", async () => { const r = await mcp("catalog.call", callWith); return r && !r.isError ? "ok" : `error ${JSON.stringify(r)?.slice(0, 120)}`; }, "mcp-catalog-call");

  // Our own traffic: a verified heartbeat token, the operator's token.
  await step("/api/find with a heartbeat token", async () => (await fetch(`${base}/api/find?q=${encodeURIComponent(fresh())}`, { headers: heartbeat() })).status, null);
  await step("/api/route with the operator token", async () => (await fetch(`${base}/api/route?q=${encodeURIComponent(fresh())}`, { headers: { "X-Operator-Token": TOKEN } })).status, null);
  await step("catalog.find with a heartbeat token", async () => { await mcp("catalog.find", { task: fresh() }, heartbeat()); return "sent"; }, null);
  await step("catalog.search with the operator token", async () => { await mcp("catalog.search", { query: "hash" }, { "X-Operator-Token": TOKEN }); return "sent"; }, null);
  // Control: a heartbeat-shaped header that does not verify is an outside caller.
  await step("/api/find with a wrong heartbeat token", async () => (await fetch(`${base}/api/find?q=${encodeURIComponent(fresh())}`, { headers: { "X-Heartbeat-Token": "x".repeat(32) } })).status, "api-find");

  // Refused calls.
  await step("POST /api/find with a body that is not JSON", async () => (await fetch(`${base}/api/find`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" })).status, null);
  await step("POST /api/route with a body that is not JSON", async () => (await fetch(`${base}/api/route`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" })).status, null);
  await step("/.well-known/search with no query", async () => (await fetch(`${base}/.well-known/search`)).status, null);
  await step("/.well-known/search with a method it refuses", async () => (await fetch(`${base}/.well-known/search`, { method: "DELETE" })).status, null);
  await step("catalog.call on an unknown slug", async () => { const r = await mcp("catalog.call", { slug: "no-such-tool-zz", params: {} }); return r?.isError ? "isError" : "answered"; }, null);
  await step("an unknown MCP tool", async () => { await mcp("catalog.nothing", {}); return "sent"; }, null);

  // The operator route.
  const anon = await fetch(`${base}/__operator/free-routing.json`);
  ok(anon.status === 404, `the operator route refuses without the token (${anon.status})`);
  const wrong = await fetch(`${base}/__operator/free-routing.json`, { headers: { "X-Operator-Token": "not-the-token" } });
  ok(wrong.status === 404, `and with a wrong token (${wrong.status})`);
  const u = await usage();
  const text = JSON.stringify(u);
  ok(SURFACES.every((s) => ["day1", "day7", "day30", "allTime"].every((w) => Number.isInteger(u.surfaces?.[s]?.[w]))) && u.surfaces["api-find"].allTime >= u.surfaces["api-find"].day7 && u.surfaces["api-find"].day7 >= u.surfaces["api-find"].day1, "each surface has today, 7-day, 30-day and all-time totals");
  ok(Array.isArray(u.last30Days) && u.last30Days.length === 1, "the last 30 days are listed by day");
  ok(!/miles|kilometers|sha256|hash|127\.0\.0\.1|no-such-tool/.test(text), "the answer carries no query, caller or match");
} finally {
  await srv.stop();
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
