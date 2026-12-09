// The hosted connector's limiters count a signed-in request (a connector
// grant, src/mcp-oauth.js) on its account, and every other request on its
// address (connectorLimitKey, src/mcp-http.js).
//
// What this pins, through the real /mcp handler on a port-0 server where every
// request leaves from one address:
//  - two accounts behind one address do not share a bucket, at the transport
//    and on the free-tier tool budget;
//  - an account's bucket holds exactly what one address's holds (never more);
//  - anonymous callers behind one address still share one bucket, and account
//    traffic spends none of it (control: the address figures are unchanged);
//  - with no credits loopback mounted a grant is not read (address keyed);
//  - the key rules: an IPv6 caller is its /64, an IPv4-mapped one its IPv4
//    address, a grant without an account id falls back to the address.
//
//   node scripts/test-mcp-account-limits.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
const CAP = 4; // transport requests a minute
const TOOL_BURST = 2; // free-tier tool calls a minute
process.env.AGENT402_MCP_REQ_PER_MIN = String(CAP);
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000";
process.env.AGENT402_MCP_MAX_PER_MIN = String(TOOL_BURST);
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000";
delete process.env.RATE_LIMIT_REPLICAS;

import express from "express";

const { mountMcp, connectorLimitKey } = await import("../src/mcp-http.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the key rules ----
ok(connectorLimitKey("203.0.113.7", null) === "203.0.113.7", "no grant: the address");
ok(connectorLimitKey("2001:db8:1:2::1", null) === connectorLimitKey("2001:db8:1:2:ffff::9", null), "two IPv6 addresses in one /64 are one key");
ok(connectorLimitKey("2001:db8:1:2::1", null) !== connectorLimitKey("2001:db8:1:3::1", null), "another /64 is another key");
ok(connectorLimitKey("::ffff:203.0.113.7", null) === "203.0.113.7", "an IPv4-mapped address is its IPv4 address");
ok(connectorLimitKey("203.0.113.7", { keyId: "k1" }) === "acct:k1", "a grant: its account");
ok(connectorLimitKey("198.51.100.1", { keyId: "k1" }) === connectorLimitKey("203.0.113.7", { keyId: "k1" }), "one account from two addresses is one key");
ok(connectorLimitKey("203.0.113.7", { keyId: "" }) === "203.0.113.7" && connectorLimitKey("203.0.113.7", {}) === "203.0.113.7", "a grant without an account id: the address");

const def = (slug, handler) => ({
  route: `POST /api/${slug}`, slug, name: slug, category: "test", price: "$0.001", description: `${slug} test tool`, tags: [slug],
  discovery: { inputSchema: { properties: { q: { type: "string" } } }, input: { q: "x" }, output: { example: { answer: "x" } } }, handler,
});
const CATALOG = Object.fromEntries([def("free-echo", async (i) => ({ answer: i.q ?? "x" }))].map((d) => [d.route, d]));
const GRANTS = { "Bearer a": { id: "g1", keyId: "key-a", capUsd: 1 }, "Bearer b": { id: "g2", keyId: "key-b", capUsd: 1 } };

async function boot({ withCredits }) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  // The sign-in's part (src/mcp-oauth.js): a bearer resolves to its grant.
  app.use("/mcp", (req, _res, next) => { req.mcpCreditsGrant = GRANTS[req.headers.authorization] || null; next(); });
  // Never called here: the suite calls free tools only. Present, so a grant is read.
  const creditsLoopback = withCredits ? async () => { throw new Error("not used"); } : null;
  mountMcp(app, CATALOG, { baseUrl: "https://agent402.example", isComputePayable: () => true, creditsLoopback, x402Loopback: null, mppLoopback: null });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  return server;
}

let id = 0;
const ping = (port, auth) => fetch(`http://127.0.0.1:${port}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: {} }),
}).then(async (r) => ({ status: r.status, body: await r.text() }));
const call = (port, auth) => fetch(`http://127.0.0.1:${port}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "free-echo", params: { q: "hi" } } } }),
}).then(async (r) => { const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not JSON */ } return { status: r.status, text: t, json: j }; });
const toolLimited = (r) => r.status === 200 && r.json?.result?.isError === true && /Free-tier rate limit reached/.test(r.text);
const toolServed = (r) => r.status === 200 && r.json?.result && !r.json.result.isError && /hi/.test(r.text);

// ---- transport bucket: accounts behind one address ----
{
  const server = await boot({ withCredits: true });
  const port = server.address().port;
  try {
    const a = [];
    for (let i = 0; i < CAP; i++) a.push((await ping(port, "Bearer a")).status);
    ok(a.every((s) => s === 200), `account A is served its ${CAP} requests (${a})`);
    const aOver = await ping(port, "Bearer a");
    ok(aOver.status === 429 && /signed-in account/.test(aOver.body), `account A's next request is refused, worded for the account (${aOver.status})`);
    const b = [];
    for (let i = 0; i < CAP; i++) b.push((await ping(port, "Bearer b")).status);
    ok(b.every((s) => s === 200), `account B behind the same address has its own ${CAP} (${b})`);
    ok((await ping(port, "Bearer b")).status === 429, "account B holds no more than one address's figure");
    // Control: anonymous traffic from that address spent none of its budget on the accounts.
    const anon = [];
    for (let i = 0; i < CAP; i++) anon.push((await ping(port, null)).status);
    ok(anon.every((s) => s === 200), `anonymous callers still have the address's ${CAP} (${anon})`);
    const anonOver = await ping(port, null);
    ok(anonOver.status === 429 && /from this address/.test(anonOver.body), "anonymous callers behind one address share one bucket, worded as before");
    ok((await ping(port, "Bearer zzz")).status === 429, "an unknown bearer (no grant) is counted on the address");
  } finally { server.close(); }
}

// ---- the free-tier tool budget: per account too ----
{
  GRANTS["Bearer c"] = { id: "g3", keyId: "key-c", capUsd: 1 };
  GRANTS["Bearer d"] = { id: "g4", keyId: "key-d", capUsd: 1 };
  const server = await boot({ withCredits: true });
  const port = server.address().port;
  try {
    const c = [];
    for (let i = 0; i < TOOL_BURST; i++) c.push(await call(port, "Bearer c"));
    ok(c.every(toolServed), `account C is served ${TOOL_BURST} free calls`);
    const cOver = await call(port, "Bearer c");
    ok(toolLimited(cOver) && /signed-in account/.test(cOver.text), "account C's next free call meets the free-tier limit, worded for the account");
    const d = [];
    for (let i = 0; i < TOOL_BURST; i++) d.push(await call(port, "Bearer d"));
    ok(d.every(toolServed), `account D behind the same address has its own ${TOOL_BURST} free calls`);
    ok(toolLimited(await call(port, "Bearer d")), "account D holds no more than one address's free calls");
  } finally { server.close(); }
}

// ---- no credits loopback: a grant is not read, the address is the key ----
{
  // The transport bucket of 127.0.0.1 is spent above; a mount without the
  // credits loopback counts accounts E and F on that address, so both are refused.
  GRANTS["Bearer e"] = { id: "g5", keyId: "key-e", capUsd: 1 };
  const server = await boot({ withCredits: false });
  const port = server.address().port;
  try {
    const e = await ping(port, "Bearer e");
    ok(e.status === 429 && /from this address/.test(e.body), `without the credits loopback a grant is counted on the address (${e.status})`);
  } finally { server.close(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
