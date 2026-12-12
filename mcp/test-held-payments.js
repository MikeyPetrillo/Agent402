// Payments sent with no booked outcome, kept on disk (./held-payments.js): a
// restart in the middle of a hold holds it again until its authorization
// expires.
//   1. the store: rows in spend.json (mode 0600) beside the ledger's and the
//      outside caps' totals, which keep them when they write; a stopped
//      server's unexpired rows are taken over, an expired row and a live
//      server's row are not (the live one is counted instead); an unreadable
//      file is never written over;
//   2. a restart in the middle of a hold: the MCP server (spawned) pays an
//      outside seller that answers with no settlement, is killed, and the next
//      start reads the payment held against AGENT402_BUDGET; control: the same
//      file with the hold expired holds nothing;
//   3. a restart while a payment waits for its answer: the server is killed
//      with the request still open, and the next start holds it;
//   4. the same for a paid catalog call to the service (catalog.call).
// Offline: stub seller and service on port 0, temp config folders, an
// unfunded throwaway key (signing is local); nothing is paid.
//
//   node mcp/test-held-payments.js   (also run by mcp/test.js)
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createHeldPayments, HELD_UNKNOWN_MAX_MS } from "./held-payments.js";
import { SpendLedger } from "./spend-ledger.js";
import { OutsideCaps } from "./outside-caps.js";

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-held-")); dirs.push(d); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };
const spendDoc = (dir) => { try { return JSON.parse(readFileSync(join(dir, "spend.json"), "utf8")); } catch { return null; } };
const GONE = 2 ** 31 - 2;

// ---- 1) the store ------------------------------------------------------------
{
  const dir = tmp();
  const file = join(dir, "spend.json");
  const store = createHeldPayments({ file });
  const id = store.add(0.25, Date.now() + 60_000);
  const rows = spendDoc(dir).held;
  ok(rows.length === 1 && rows[0].id === id && rows[0].micro === 250000 && rows[0].pid === process.pid, `a hold is kept in spend.json: ${JSON.stringify(rows)}`);
  if (process.platform !== "win32") ok((statSync(file).mode & 0o777) === 0o600, "spend.json is mode 0600");
  const inf = store.add(0.1, Infinity);
  const infRow = spendDoc(dir).held.find((r) => r.id === inf);
  ok(infRow.until <= Date.now() + HELD_UNKNOWN_MAX_MS && infRow.until > Date.now() + HELD_UNKNOWN_MAX_MS - 5_000, "a hold with no readable expiry is kept for the longest a signed payment can stay valid");
  new SpendLedger({ file, dayCap: 100 }).record(0.01);
  new OutsideCaps({ file, env: {} })._record(10000, ["k"]);
  ok(spendDoc(dir).held.length === 2 && spendDoc(dir).days && spendDoc(dir).outside, "the ledger's and the outside caps' writes keep the held rows");
  store.remove(inf);
  ok(spendDoc(dir).held.length === 1, "a row whose outcome is booked is removed");
  // Rows another process wrote: stopped (taken over), alive (counted), expired (dropped).
  const doc = spendDoc(dir);
  doc.held = [
    { id: "stopped", micro: 30000, until: Date.now() + 60_000, pid: GONE },
    { id: "live", micro: 40000, until: Date.now() + 60_000, pid: process.ppid },
    { id: "expired", micro: 50000, until: Date.now() - 1, pid: GONE },
  ];
  writeFileSync(file, JSON.stringify(doc));
  const next = createHeldPayments({ file });
  ok(Math.abs(next.othersUsd() - 0.04) < 1e-9, `a live server's row is counted as another server's hold (${next.othersUsd()})`);
  const taken = next.adopt();
  ok(taken.length === 1 && taken[0].usd === 0.03, `only the stopped server's unexpired row is taken over: ${JSON.stringify(taken)}`);
  const after = spendDoc(dir).held;
  ok(after.find((r) => r.id === "stopped").pid === process.pid && after.find((r) => r.id === "live").pid === process.ppid && !after.some((r) => r.id === "expired"), "it is taken over in the file, the live row is left, the expired row is gone");
  ok(Math.abs(next.othersUsd() - 0.04) < 1e-9, "a row taken over is no longer another server's");
  writeFileSync(file, "{ not json");
  let warned = 0;
  createHeldPayments({ file, warn: () => { warned++; } }).add(0.5, Date.now() + 60_000);
  ok(readFileSync(file, "utf8") === "{ not json" && warned === 1, "an unreadable spend file is never written over, and that is said once");
  console.log("held payments: the store ✓");
}

// ---- stubs for the spawned server ------------------------------------------
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYTO = "0x1111111111111111111111111111111111111111";
const KEY = "0x" + "4c".repeat(32);
const hanging = new Set();
const seller = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  const pay = req.headers["payment-signature"] || req.headers["x-payment"];
  if (pay) {
    if (path === "/hang") { hanging.add(res); return; } // never answers
    res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); // no settlement header
  }
  const url = `http://127.0.0.1:${seller.address().port}${path}`;
  const pr = { x402Version: 2, resource: { url, description: "", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: USDC, payTo: PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
  res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") });
  res.end("{}");
});
const service = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (u.pathname === "/api/pricing") return json(200, { endpoints: [{ method: "POST", path: "/api/hang-tool", slug: "hang-tool", price: "$0.02", category: "test", description: "A paid stub that never answers a paid call." }], payment: { network: "base" } });
  if (u.pathname === "/api/hang-tool") {
    if (req.headers["payment-signature"] || req.headers["x-payment"]) { hanging.add(res); return; }
    const pr = { x402Version: 2, resource: { url: `${SERVICE}/api/hang-tool`, description: "", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "20000", asset: USDC, payTo: PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
    res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") });
    return res.end("{}");
  }
  if (u.pathname === "/openapi.json") return json(200, { paths: {} });
  if (u.pathname === "/api/skill-packs.json") return json(200, { packs: [] });
  if (u.pathname === "/api/index") return json(200, { seller: u.searchParams.get("seller"), tools: [] });
  if (u.pathname === "/api/reputation") return json(200, { reputation: { verdict: "high" } });
  if (u.pathname === "/api/payee-screen") return json(200, { address: u.searchParams.get("address"), listed: false, list: "OFAC SDN", loaded: true });
  json(404, {});
});
await new Promise((r) => seller.listen(0, "127.0.0.1", r));
await new Promise((r) => service.listen(0, "127.0.0.1", r));
const SELLER = `http://127.0.0.1:${seller.address().port}`;
const SERVICE = `http://127.0.0.1:${service.address().port}`;
const text = (r) => r.content?.map((c) => (c.type === "text" ? c.text : "")).join("\n") ?? "";

const connect = async (dir) => {
  const c = new Client({ name: "agent402-mcp-heldtest", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(HERE, "index.js")], cwd: tmp(),
    env: { ...process.env, AGENT402_URL: SERVICE, AGENT_KEY: KEY, SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "1", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: dir, AGENT402_KEY_STORE: "off", AGENT402_TELEMETRY: "off", AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_OUTSIDE_SESSIONS: "off" },
  });
  await c.connect(transport);
  return { c, transport };
};
const controls = async (c) => {
  const info = JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} })));
  const find = (o) => { if (!o || typeof o !== "object") return null; if ("heldThisSessionUsd" in o) return o; for (const v of Object.values(o)) { const f = find(v); if (f) return f; } return null; };
  return find(info);
};
const kill = async (transport) => {
  const pid = transport.pid;
  process.kill(pid, "SIGKILL");
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
};

try {
  // ---- 2) a restart in the middle of a hold ----------------------------------
  {
    const dir = tmp();
    const first = await connect(dir);
    const r = JSON.parse(text(await first.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/nohdr` } })));
    ok(r.status === "unconfirmed", `the seller answers with no settlement, so the payment is unconfirmed: ${r.status} ${r.message}`);
    const before = await controls(first.c);
    ok(before.heldThisSessionUsd === 0.01 && before.remainingUsd === 0.99, `held in the first process: ${JSON.stringify(before)}`);
    const rows = spendDoc(dir).held;
    ok(rows.length === 1 && rows[0].micro === 10000 && rows[0].until > Date.now(), `one hold is kept on disk, and the in-flight row is gone: ${JSON.stringify(rows)}`);
    await kill(first.transport);
    const second = await connect(dir);
    try {
      const after = await controls(second.c);
      ok(after.heldThisSessionUsd === 0.01 && after.remainingUsd === 0.99, `the next start holds it against AGENT402_BUDGET until it expires: ${JSON.stringify(after)}`);
    } finally { await second.c.close().catch(() => {}); }
    // Control: the same file with the hold expired holds nothing.
    const doc = spendDoc(dir);
    doc.held = doc.held.map((h) => ({ ...h, until: Date.now() - 1 }));
    writeFileSync(join(dir, "spend.json"), JSON.stringify(doc));
    const third = await connect(dir);
    try {
      const c3 = await controls(third.c);
      ok(c3.heldThisSessionUsd === 0 && c3.remainingUsd === 1, `control: an expired hold is not held after a restart: ${JSON.stringify(c3)}`);
    } finally { await third.c.close().catch(() => {}); }
    console.log("held payments: a restart in the middle of a hold keeps it held ✓");
  }

  // ---- 3) a restart while a payment waits for its answer ---------------------
  {
    const dir = tmp();
    const first = await connect(dir);
    const pending = first.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/hang` } }).catch(() => null);
    ok(await until(() => hanging.size > 0 && (spendDoc(dir)?.held || []).length === 1), "the payment left with the request, and is kept on disk while it waits");
    await kill(first.transport);
    void pending;
    const second = await connect(dir);
    try {
      const after = await controls(second.c);
      ok(after.heldThisSessionUsd === 0.01 && after.remainingUsd === 0.99, `the next start holds the payment whose answer never came: ${JSON.stringify(after)}`);
    } finally { await second.c.close().catch(() => {}); }
    console.log("held payments: a restart while a payment waits keeps it held ✓");
  }

  // ---- 4) the same for a catalog call to the service (catalog.call) ----------
  {
    const dir = tmp();
    const n = hanging.size;
    const first = await connect(dir);
    const pending = first.c.callTool({ name: "catalog.call", arguments: { slug: "hang-tool", input: {} } }).catch(() => null);
    ok(await until(() => hanging.size > n && (spendDoc(dir)?.held || []).some((h) => h.micro === 20000)), "the catalog call's payment left, and is kept on disk while it waits");
    await kill(first.transport);
    void pending;
    const second = await connect(dir);
    try {
      const after = await controls(second.c);
      ok(after.heldThisSessionUsd === 0.02 && after.remainingUsd === 0.98, `the next start holds the catalog call's payment: ${JSON.stringify(after)}`);
    } finally { await second.c.close().catch(() => {}); }
    console.log("held payments: a restart while a catalog call waits keeps it held ✓");
  }
} finally {
  for (const r of hanging) { try { r.destroy(); } catch { /* gone */ } }
  seller.close(); service.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`agent402-mcp held payments: ${pass} checks passed`);
