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
//   4. the same for a paid catalog call to the service (catalog.call);
//   5. a server that stops while another runs (two real processes, SIGKILL
//      and a clean exit): the survivor keeps excluding the stopped server's
//      unexpired hold from the daily cap (and an outside payment's from the
//      outside caps) until it expires; two servers that start after it
//      stopped count it exactly once each; controls: a server alone and an
//      expired hold;
//   1b. a takeover books a stopped server's outside row to the outside totals
//      in the same write (once, kept after its expiry); past ROWS_MAX no
//      unexpired row is dropped and every one is counted, and a full file
//      refuses new payments;
//   6. every cap counts a held row across takeover and every rail (real
//      processes): a server that starts after an outside row exists keeps it
//      on the per-seller cap; an unconfirmed Link card charge counts toward
//      AGENT402_BUDGET, the daily, monthly and per-seller caps (and across a
//      restart, also one killed while Link pays); ROWS_MAX + 1 rows refuse new
//      payments, ROWS_MAX - 1 each count; a credits call counts another
//      server's held row against the daily cap and is kept on disk while out.
// Offline: stub seller and service on port 0, temp config folders, an
// unfunded throwaway key (signing is local); nothing is paid.
//
//   node mcp/test-held-payments.js   (also run by mcp/test.js)
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createHeldPayments, HELD_UNKNOWN_MAX_MS, ROWS_MAX } from "./held-payments.js";
import { SpendLedger, lockFile } from "./spend-ledger.js";
import { OutsideCaps, sellerKeys } from "./outside-caps.js";
import { spawn } from "node:child_process";
import { Challenge } from "mppx";
import { oneUtcDay } from "../scripts/lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(180_000);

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
  ok(Math.abs(next.othersUsd() - 0.07) < 1e-9, `a live server's row and a stopped server's unexpired row are both counted before any takeover, the expired one is not (${next.othersUsd()})`);
  const taken = next.adopt();
  ok(taken.length === 1 && taken[0].usd === 0.03, `only the stopped server's unexpired row is taken over: ${JSON.stringify(taken)}`);
  const after = spendDoc(dir).held;
  ok(after.find((r) => r.id === "stopped").pid === process.pid && after.find((r) => r.id === "live").pid === process.ppid && !after.some((r) => r.id === "expired"), "it is taken over in the file, the live row is left, the expired row is gone");
  ok(Math.abs(next.othersUsd() - 0.04) < 1e-9, "a row taken over is no longer another server's");
  // A row under this process's pid it did not add or take over (a stopped
  // server's whose pid this process now has, its start takeover missed) is
  // counted; one it added is not.
  const reused = spendDoc(dir); reused.held.push({ id: "reused", micro: 60000, until: Date.now() + 60_000, pid: process.pid });
  writeFileSync(file, JSON.stringify(reused));
  ok(Math.abs(next.othersUsd() - 0.1) < 1e-9, `a row under this pid that this process does not hold is counted (${next.othersUsd()})`);
  const mine = next.add(0.2, Date.now() + 60_000);
  ok(Math.abs(next.othersUsd() - 0.1) < 1e-9, "control: a row this process added is not counted as another's");
  next.remove(mine);
  ok(Math.abs(createHeldPayments({ file }).othersUsd() - 0.13) < 1e-9, "another process counts every unexpired row, the taken-over one included");
  const outsideRow = next.add(0.05, Date.now() + 60_000, { outside: ["payto:x", "host:y"] });
  const fresh = createHeldPayments({ file });
  ok(JSON.stringify(fresh.othersOutside()) === JSON.stringify([{ usd: 0.05, keys: ["payto:x", "host:y"] }]) && next.othersOutside().length === 0, "an outside payment's row carries its seller keys for the other servers' outside caps, never its own");
  next.remove(outsideRow);
  writeFileSync(file, "{ not json");
  let warned = 0;
  createHeldPayments({ file, warn: () => { warned++; } }).add(0.5, Date.now() + 60_000);
  ok(readFileSync(file, "utf8") === "{ not json" && warned === 1, "an unreadable spend file is never written over, and that is said once");
  console.log("held payments: the store ✓");
}

// ---- 1b) takeover books an outside row; no unexpired row is ever dropped ----
{
  const dir = tmp();
  const file = join(dir, "spend.json");
  const keys = ["payto:0xaaaa", "host:seller.example"];
  writeFileSync(file, JSON.stringify({ version: 1, unit: "micro-USD", held: [
    { id: "out", micro: 1500000, until: Date.now() + 60_000, pid: GONE, outside: keys },
    { id: "own-host", micro: 700000, until: Date.now() + 60_000, pid: GONE },
  ] }));
  const caps = new OutsideCaps({ file, env: { AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "2", AGENT402_OUTSIDE_MAX_PER_CALL: "off" }, externalHolds: () => createHeldPayments({ file }).othersOutside() });
  const seller = { payTo: "0xaaaa", host: "seller.example" };
  ok(/\$0\.5000 left today for this seller/.test(caps.refusal(1, seller)?.text || ""), "before the takeover the stopped server's outside row holds the per-seller cap");
  const taker = createHeldPayments({ file });
  const taken = taker.adopt();
  const doc = spendDoc(dir);
  ok(taken.length === 2 && taken.find((t) => t.usd === 1.5).outsideBooked === true && taken.find((t) => t.usd === 0.7).outsideBooked === false, `both rows are taken over, the outside one marked booked: ${JSON.stringify(taken)}`);
  ok(doc.outside.totalMicro === 1500000 && doc.outside.sellers["payto:0xaaaa"] === 1500000 && doc.outside.sellers["host:seller.example"] === 1500000, `the taken-over outside row is booked to today's outside totals in the same write: ${JSON.stringify(doc.outside)}`);
  ok(!doc.held.find((r) => r.id === "out").outside && doc.held.every((r) => r.pid === process.pid), "its seller mark is cleared, so no server counts it twice");
  ok(taker.othersOutside().length === 0 && createHeldPayments({ file }).othersOutside().length === 0, "no server counts it as a held outside row any more");
  ok(/\$0\.5000 left today for this seller/.test(caps.refusal(1, seller)?.text || ""), "after the takeover the per-seller cap still counts it (exactly once)");
  const expired = spendDoc(dir); expired.held = expired.held.map((h) => ({ ...h, until: Date.now() - 1 })); writeFileSync(file, JSON.stringify(expired));
  ok(/\$0\.5000 left today for this seller/.test(caps.refusal(1, seller)?.text || ""), "and after its row expires: its outcome is unknown, so it stays spent");
  ok(caps.refusal(0.5, { payTo: "0xbbbb", host: "other.example" }) === null, "control: another seller is not held by it");
  ok(Object.keys(doc.outside.sellers).length === 2, "control: the row with no seller mark booked nothing to the outside totals");
}
{
  const dir = tmp();
  const file = join(dir, "spend.json");
  const live = process.ppid;
  const N = ROWS_MAX + 101;
  const rows = Array.from({ length: N }, (_, i) => ({ id: `r${i}`, micro: 1000, until: Date.now() + 60_000, pid: live, ...(i % 2 ? { outside: ["payto:0xcc", "host:c.example"] } : {}) }));
  writeFileSync(file, JSON.stringify({ version: 1, unit: "micro-USD", held: rows }));
  const a = createHeldPayments({ file });
  ok(a.full(), `a file holding ${N} unexpired rows is full: new payments are refused`);
  const id = a.add(0.002, Date.now() + 60_000);
  a.remove(`r${N - 1}`);
  const after = spendDoc(dir).held;
  ok(after.length === N && after.some((r) => r.id === "r0") && after.some((r) => r.id === id), `past ROWS_MAX no unexpired row is dropped by an add or a remove (${after.length} of ${N})`);
  const b = createHeldPayments({ file });
  ok(Math.abs(b.othersUsd() - (N - 1) * 0.001 - 0.002) < 1e-9, `another server counts every one of the ${N} rows (${b.othersUsd()})`);
  ok(b.othersOutside().length === Math.floor(N / 2) - (((N - 1) % 2) ? 1 : 0), `and every outside row past ROWS_MAX (${b.othersOutside().length})`);
  const expiredDoc = spendDoc(dir); expiredDoc.held = expiredDoc.held.map((r, i) => (i < 200 ? { ...r, until: Date.now() - 1 } : r)); writeFileSync(file, JSON.stringify(expiredDoc));
  ok(!createHeldPayments({ file }).full(), "control: once rows expire below ROWS_MAX the file is not full");
  writeFileSync(file, "{ not json");
  ok(createHeldPayments({ file }).full(), "a file that cannot be read counts as full: nothing is sent it cannot count");
  console.log("held payments: takeover books outside rows, and no unexpired row is dropped ✓");
}

// ---- 1c) a lock another server holds, on a long path --------------------------
// The warning keeps the first 160 characters of the reason, so the reason says
// what to do before it names the path: on a long macOS path (a home folder
// under /Users plus a nested config folder) the instruction is still read.
{
  const base = tmp();
  // Deep enough past the 160 kept whatever the temp folder's own length (CI's is short).
  let dir = join(base, "Library", "Application Support", "agent402-mcp-config-folder-with-a-long-name", "profiles");
  while (join(dir, "spend.json").length <= 200) dir = join(dir, "work-account-with-a-long-name");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "spend.json");
  ok(file.length > 160, `control: the path is longer than the warning keeps (${file.length} characters)`);
  const warnings = [];
  const store = createHeldPayments({ file, warn: (m) => warnings.push(m), alive: () => true });
  const hold = lockFile(file);
  ok(typeof hold === "function", "control: the test holds the file's lock");
  try {
    ok(Array.isArray(store.adopt()) && warnings.length === 1, `a takeover that cannot take the lock warns once (${warnings.length})`);
    const reason = /\((.*)\); they are held in this process only$/.exec(warnings[0] || "")?.[1] || "";
    ok(/^locked by another server; if no other copy is running, delete /.test(reason), `the kept reason says what to do before the path (${reason.slice(0, 80)})`);
    ok(warnings[0].includes(file), "the warning names the file whole");
  } finally { hold(); }
  // Control: the same store with the lock free writes and warns nothing more.
  ok(store.add(0.01, Date.now() + 60_000) && warnings.length === 1, "control: with the lock free the row is written and nothing more is warned");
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
  if (path === "/card") { res.writeHead(402, { "www-authenticate": Challenge.serialize(Challenge.from({ realm: "seller.test", expires: new Date(Date.now() + 60_000), secretKey: "s", method: "stripe", intent: "charge", request: { amount: "25", currency: "usd", decimals: 2, methodDetails: { networkId: "profile_test123" } } })), "content-type": "application/problem+json" }); return res.end("{}"); }
  const url = `http://127.0.0.1:${seller.address().port}${path}`;
  const priced = /^\/price\/([0-9]+)$/.exec(path); // /price/<micro-USD>
  const pr = { x402Version: 2, resource: { url, description: "", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: priced ? priced[1] : "10000", asset: USDC, payTo: PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
  res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(pr)).toString("base64") });
  res.end("{}");
});
const service = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (u.pathname === "/api/pricing") return json(200, { endpoints: [{ method: "POST", path: "/api/hang-tool", slug: "hang-tool", price: "$0.02", category: "test", description: "A paid stub that never answers a paid call." }, { method: "POST", path: "/api/ok-tool", slug: "ok-tool", price: "$0.02", category: "test", description: "A paid stub that answers a credits call." }], payment: { network: "base" } });
  if (u.pathname === "/api/hang-tool" || u.pathname === "/api/ok-tool") {
    if (req.headers["payment-signature"] || req.headers["x-payment"] || /^Bearer /.test(req.headers.authorization || "")) {
      if (u.pathname === "/api/ok-tool") return json(200, { ok: true });
      hanging.add(res); return;
    }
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

const connect = async (dir, extra = {}) => {
  const c = new Client({ name: "agent402-mcp-heldtest", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(HERE, "index.js")], cwd: tmp(),
    env: { ...process.env, AGENT402_URL: SERVICE, AGENT_KEY: KEY, SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "1", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: dir, AGENT402_KEY_STORE: "off", AGENT402_TELEMETRY: "off", AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_OUTSIDE_SESSIONS: "off", ...extra },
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

  // ---- 5) a server that stops while another runs ------------------------------
  // Two real processes share one config folder: the survivor (the MCP server,
  // spawned) is already running when the holder (a second node process using
  // the same store) keeps a $4 hold against the $5 daily cap, and the holder
  // then stops (SIGKILL, or a clean exit). The survivor's allowance, read from
  // its refusal of a $9 payment, keeps excluding the hold until it expires.
  {
    const DAY = { AGENT402_BUDGET: "100", AGENT402_MAX_USD_PER_DAY: "5", AGENT402_OUTSIDE_MAX_PER_CALL: "off", AGENT402_OUTSIDE_MAX_PER_DAY: "off", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "off", AGENT402_OUTSIDE_AUTO_USD: "100" };
    const HELD_URL = new URL("./held-payments.js", import.meta.url).href;
    // The holder: adds one row (an outside seller's keys when given), says
    // "ready", then waits; "exit" on stdin ends it cleanly.
    const holder = (dir, usd, untilMs, outside = null) => new Promise((resolve, reject) => {
      const src = `import { createHeldPayments } from ${JSON.stringify(HELD_URL)};
        const h = createHeldPayments({ file: ${JSON.stringify(join(dir, "spend.json"))} });
        h.add(${usd}, ${untilMs}, { outside: ${JSON.stringify(outside)} });
        process.stdout.write("ready\\n");
        process.stdin.on("data", (b) => { if (String(b).includes("exit")) process.exit(0); });
        setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["pipe", "pipe", "inherit"] });
      child.stdout.on("data", (b) => { if (String(b).includes("ready")) resolve(child); });
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`holder exited early (${code})`)));
    });
    const stopHolder = async (child, how) => {
      const pid = child.pid;
      child.removeAllListeners("exit");
      if (how === "SIGKILL") process.kill(pid, "SIGKILL"); else child.stdin.write("exit\n");
      ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), `the holder stopped (${how})`);
    };
    // The allowance a server still gives: the amount its refusal of a $9
    // payment names ("above the $X this package's caps still allow").
    const allowance = async (c) => {
      const r = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/price/9000000` } })));
      const m = /above the \$([0-9.]+) this package's caps still allow/.exec(r.message || "");
      if (r.status !== "refused" || !m) fail(`expected a package-cap refusal: ${JSON.stringify(r).slice(0, 300)}`);
      return Number(m[1]);
    };
    const expireAll = (dir) => { const doc = spendDoc(dir); doc.held = doc.held.map((h) => ({ ...h, until: Date.now() - 1 })); writeFileSync(join(dir, "spend.json"), JSON.stringify(doc)); };

    for (const how of ["SIGKILL", "clean exit"]) {
      const dir = tmp();
      const survivor = await connect(dir, DAY);
      try {
        ok(await allowance(survivor.c) === 5, `${how}: control: the survivor alone has the whole $5 daily cap`);
        const child = await holder(dir, 4, Date.now() + 120_000);
        ok(await allowance(survivor.c) === 1, `${how}: a running holder's $4 hold leaves the survivor $1`);
        await stopHolder(child, how);
        ok((spendDoc(dir).held || []).length === 1, `${how}: the stopped holder's row is still in the file`);
        ok(await allowance(survivor.c) === 1, `${how}: after the holder stopped, the survivor still excludes its unexpired $4 hold`);
        ok(await allowance(survivor.c) === 1, `${how}: and again on the next payment`);
        expireAll(dir);
        ok(await allowance(survivor.c) === 5, `${how}: control: once the hold expires the whole cap is free again`);
      } finally { await survivor.c.close().catch(() => {}); }
    }

    // Two servers start after the holder stopped and both try to take its row
    // over: one does, and each counts it exactly once (in its memory, or as
    // another server's row), as does a server that was running all along.
    {
      const dir = tmp();
      const running = await connect(dir, DAY);
      try {
        const child = await holder(dir, 4, Date.now() + 120_000);
        await stopHolder(child, "SIGKILL");
        const [a, b] = await Promise.all([connect(dir, DAY), connect(dir, DAY)]);
        try {
          const pids = new Set((spendDoc(dir).held || []).map((h) => h.pid));
          ok(pids.size === 1 && (pids.has(a.transport.pid) || pids.has(b.transport.pid)), `exactly one of the two new servers took the row over: ${[...pids]} vs ${a.transport.pid}, ${b.transport.pid}`);
          const ca = await controls(a.c), cb = await controls(b.c);
          ok([ca.heldThisSessionUsd, cb.heldThisSessionUsd].sort().join() === "0,4", `one holds it in its memory, the other does not: ${ca.heldThisSessionUsd}, ${cb.heldThisSessionUsd}`);
          ok(await allowance(a.c) === 1 && await allowance(b.c) === 1, "each of the two counts the $4 exactly once (neither $5 nor $0 left)");
          ok(await allowance(running.c) === 1, "the server running all along counts it once too");
          const [taker, rest] = pids.has(a.transport.pid) ? [a, b] : [b, a];
          await kill(taker.transport);
          ok(await allowance(rest.c) === 1 && await allowance(running.c) === 1, "and when the server that took it over stops, the others still count it");
        } finally { await a.c.close().catch(() => {}); await b.c.close().catch(() => {}); }
      } finally { await running.c.close().catch(() => {}); }
    }

    // Control: one server alone, with a hold of its own, counts it once.
    {
      const dir = tmp();
      const one = await connect(dir, DAY);
      try {
        const r = JSON.parse(text(await one.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/price/4000000` } })));
        ok(r.status === "unconfirmed", `control: a $4 payment with no settlement is held: ${r.status} ${r.message}`);
        ok(await allowance(one.c) === 1, "control: a server's own hold is counted once ($1 left, not $0)");
      } finally { await one.c.close().catch(() => {}); }
    }

    // The outside caps: a stopped holder's outside payment still waiting for
    // its answer counts against the per-seller day cap.
    {
      const dir = tmp();
      const survivor = await connect(dir, { ...DAY, AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "2" });
      try {
        const host = new URL(SELLER).host.toLowerCase();
        const child = await holder(dir, 1.5, Date.now() + 120_000, sellerKeys({ payTo: PAYTO, host }));
        await stopHolder(child, "SIGKILL");
        const r = JSON.parse(text(await survivor.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/price/1000000` } })));
        ok(r.status === "refused" && /\$0\.5000 left today for this seller/.test(r.message || ""), `the stopped holder's $1.50 outside payment holds the per-seller cap: ${r.message}`);
        expireAll(dir);
        const r2 = JSON.parse(text(await survivor.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/price/1000000` } })));
        ok(r2.status === "unconfirmed", `control: once it expires the same payment is sent: ${r2.status} ${r2.message}`);
      } finally { await survivor.c.close().catch(() => {}); }
    }
    console.log("held payments: a server that stops while another runs leaves its holds counted ✓");
  }

  // ---- 6) every cap counts a held row across takeover and every rail ---------
  {
    const DAY = { AGENT402_BUDGET: "100", AGENT402_MAX_USD_PER_DAY: "5", AGENT402_OUTSIDE_MAX_PER_CALL: "off", AGENT402_OUTSIDE_MAX_PER_DAY: "off", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "off", AGENT402_OUTSIDE_AUTO_USD: "100" };
    const host = new URL(SELLER).host.toLowerCase();
    const expireAll = (dir) => { const doc = spendDoc(dir); doc.held = doc.held.map((h) => ({ ...h, until: Date.now() - 1 })); writeFileSync(join(dir, "spend.json"), JSON.stringify(doc)); };
    const payOne = async (c) => JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/price/1000000` } })));
    const HELD_URL = new URL("./held-payments.js", import.meta.url).href;
    // A server that wrote an outside row and stopped, before the next one started.
    const leaveRow = (dir, usd, outside) => new Promise((resolve, reject) => {
      const src = `import { createHeldPayments } from ${JSON.stringify(HELD_URL)};
        createHeldPayments({ file: ${JSON.stringify(join(dir, "spend.json"))} }).add(${usd}, Date.now() + 120_000, { outside: ${JSON.stringify(outside)} });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", src], { stdio: ["ignore", "inherit", "inherit"] });
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`row writer exited ${code}`))));
    });
    // a) a server that starts after the row exists takes it over and keeps it on the outside caps.
    for (const marked of [true, false]) {
      const dir = tmp();
      await leaveRow(dir, 1.5, marked ? sellerKeys({ payTo: PAYTO, host }) : null);
      const next = await connect(dir, { ...DAY, AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "2" });
      try {
        ok((spendDoc(dir).held || []).every((h) => h.pid === next.transport.pid), `${marked ? "outside" : "control"}: the new server took the stopped server's row over`);
        const r = await payOne(next.c);
        if (marked) {
          ok(r.status === "refused" && /\$0\.5000 left today for this seller/.test(r.message || ""), `a row taken over at start still holds the per-seller cap: ${r.message}`);
          expireAll(dir);
          const r2 = await payOne(next.c);
          ok(r2.status === "refused" && /\$0\.5000 left today for this seller/.test(r2.message || ""), `and still once it expires (booked as spent, its outcome unknown): ${r2.message}`);
        } else {
          ok(r.status === "unconfirmed", `control: a taken-over row with no seller mark leaves the outside caps alone: ${r.status} ${r.message}`);
        }
      } finally { await next.c.close().catch(() => {}); }
    }
    console.log("held payments: a row taken over at restart keeps the outside caps ✓");

    // b) the card rail: an unconfirmed charge counts toward every cap.
    const cliDir = tmp();
    const cliState = join(cliDir, "state.json");
    const cli = join(cliDir, "link-cli.mjs");
    writeFileSync(cli, `import { readFileSync } from "node:fs";
const a = process.argv.slice(2);
const st = JSON.parse(readFileSync(${JSON.stringify(cliState)}, "utf8"));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (a[0] === "spend-request" && a[1] === "create") out({ ok: true, data: { id: "lsrq_" + Math.random().toString(36).slice(2), status: "pending_approval" } });
else if (a[0] === "spend-request" && a[1] === "retrieve") out([{ id: a[2], status: "approved" }]);
else if (a[0] === "mpp" && a[1] === "pay") { if (st.mode === "hang") await new Promise((r) => setTimeout(r, 20_000)); /* outlives the server it is killed with, then ends */ out({ status: 200, headers: { "content-type": "application/json" }, body: "{}" }); }
else process.exitCode = 2;
`);
    const cliMode = (mode) => writeFileSync(cliState, JSON.stringify({ mode }));
    cliMode("unconfirmed");
    const CARD = { AGENT_KEY: "", AGENT402_LINK_PAY: "on", AGENT402_LINK_CLI: cli, AGENT402_OUTSIDE_MAX_PER_CALL: "off", AGENT402_OUTSIDE_MAX_PER_DAY: "off", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "off" };
    const card = async (c) => {
      const first = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/card` } })));
      if (first.status !== "awaiting-approval") return first;
      return JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/card`, linkSpendRequestId: first.linkSpendRequestId } })));
    };
    for (const [label, env, refusedBy] of [
      ["AGENT402_BUDGET", { AGENT402_BUDGET: "0.3" }, /this package's caps still allow/],
      ["AGENT402_MAX_USD_PER_DAY", { AGENT402_BUDGET: "off", AGENT402_MAX_USD_PER_DAY: "0.3" }, /this package's caps still allow/],
      ["AGENT402_MAX_USD_PER_MONTH", { AGENT402_BUDGET: "off", AGENT402_MAX_USD_PER_MONTH: "0.3" }, /this package's caps still allow/],
      ["AGENT402_OUTSIDE_MAX_PER_SELLER_DAY", { AGENT402_BUDGET: "off", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "0.3" }, /per-seller daily cap/],
    ]) {
      const dir = tmp();
      const s1 = await connect(dir, { ...CARD, ...env });
      try {
        const one = await card(s1.c);
        ok(one.status === "unconfirmed" && one.method === "card", `${label}: control: the first $0.25 card charge is made, unconfirmed: ${one.status} ${one.message}`);
        const two = await card(s1.c);
        ok(two.status === "refused" && refusedBy.test(two.message || ""), `${label}: the unconfirmed charge counts, so a second one is refused: ${two.status} ${two.message}`);
        ok(!(spendDoc(dir)?.held || []).length, `${label}: the in-flight row is gone once the charge is booked`);
      } finally { await s1.c.close().catch(() => {}); }
      if (label !== "AGENT402_BUDGET") {
        const s2 = await connect(dir, { ...CARD, ...env });
        try {
          const three = await card(s2.c);
          ok(three.status === "refused" && refusedBy.test(three.message || ""), `${label}: and after a restart: ${three.status} ${three.message}`);
        } finally { await s2.c.close().catch(() => {}); }
      }
    }
    // A restart while Link is paying: the row the charge left is held again.
    {
      cliMode("hang");
      const dir = tmp();
      const s1 = await connect(dir, { ...CARD, AGENT402_BUDGET: "1", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "0.3" });
      const first = JSON.parse(text(await s1.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/card` } })));
      const pending = s1.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/card`, linkSpendRequestId: first.linkSpendRequestId } }).catch(() => null);
      ok(await until(() => (spendDoc(dir)?.held || []).some((h) => h.micro === 250000 && Array.isArray(h.outside))), "a card charge in flight is kept on disk with its seller mark");
      await kill(s1.transport);
      void pending;
      cliMode("unconfirmed");
      // Each restart takes over or counts the row: AGENT402_BUDGET (taken
      // over into its memory), then the outside caps (booked at takeover).
      const s2 = await connect(dir, { ...CARD, AGENT402_BUDGET: "0.3" });
      try {
        const r = await card(s2.c);
        ok(r.status === "refused" && /above the \$0\.0500 this package's caps still allow/.test(r.message || ""), `the next start holds the charge against AGENT402_BUDGET: ${r.status} ${r.message}`);
      } finally { await s2.c.close().catch(() => {}); }
      const s3 = await connect(dir, { ...CARD, AGENT402_BUDGET: "off", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "0.3" });
      try {
        const r = await card(s3.c);
        ok(r.status === "refused" && /per-seller daily cap/.test(r.message || ""), `and the outside caps count it: ${r.status} ${r.message}`);
      } finally { await s3.c.close().catch(() => {}); }
    }
    console.log("held payments: an unconfirmed card charge counts toward every cap ✓");

    // c) more than ROWS_MAX unexpired rows: every one counts, and a server refuses new payments.
    for (const n of [ROWS_MAX + 1, ROWS_MAX - 1]) {
      const dir = tmp();
      const rows = Array.from({ length: n }, (_, i) => ({ id: `r${i}`, micro: 1000, until: Date.now() + 120_000, pid: process.pid }));
      writeFileSync(join(dir, "spend.json"), JSON.stringify({ version: 1, unit: "micro-USD", held: rows }));
      const srv = await connect(dir, DAY);
      try {
        const r = JSON.parse(text(await srv.c.callTool({ name: "pay.fetch", arguments: { url: `${SELLER}/price/9000000` } })));
        const m = /above the \$([0-9.]+) this package's caps still allow/.exec(r.message || "");
        if (n > ROWS_MAX) ok(r.status === "refused" && Number(m?.[1]) === 0 && /holds the most payments with no booked outcome/.test(r.message), `${n} unexpired rows: new payments are refused, saying why: ${r.message}`);
        else ok(r.status === "refused" && Math.abs(Number(m?.[1]) - (5 - n * 0.001)) < 1e-6, `control: ${n} rows each count against the $5 day (${m?.[1]} left)`);
        ok((spendDoc(dir).held || []).length === n, `${n} rows: none is dropped`);
      } finally { await srv.c.close().catch(() => {}); }
    }
    console.log("held payments: past ROWS_MAX every row counts and new payments are refused ✓");

    // d) the credits rail: another server's held row counts against the daily
    // cap, and a call out is kept on disk while it waits.
    {
      const CREDITS = { AGENT_KEY: "", AGENT402_CREDITS_KEY: `a402_${"t".repeat(40)}`, AGENT402_BUDGET: "off", AGENT402_MAX_USD_PER_DAY: "5" };
      const call = async (c, slug) => text(await c.callTool({ name: "catalog.call", arguments: { slug, input: {} } }));
      const dir = tmp();
      const srv = await connect(dir, CREDITS);
      try {
        const okr = await call(srv.c, "ok-tool");
        ok(/"ok":\s*true/.test(okr) && !/Refused/.test(okr), `control: a credits call under the daily cap is made: ${okr.slice(0, 160)}`);
        const rows = [{ id: "other", micro: 4_990_000, until: Date.now() + 120_000, pid: process.pid }];
        const doc = spendDoc(dir) || {}; doc.held = rows; writeFileSync(join(dir, "spend.json"), JSON.stringify(doc));
        const r = await call(srv.c, "ok-tool");
        ok(/Refused/.test(r) && /AGENT402_MAX_USD_PER_DAY|today/.test(r), `another server's $4.99 held row counts against the credits call's daily cap: ${r.slice(0, 200)}`);
      } finally { await srv.c.close().catch(() => {}); }
      const dir2 = tmp();
      const n = hanging.size;
      const first = await connect(dir2, { ...CREDITS, AGENT402_BUDGET: "1", AGENT402_MAX_USD_PER_DAY: "" });
      const pending = first.c.callTool({ name: "catalog.call", arguments: { slug: "hang-tool", input: {} } }).catch(() => null);
      ok(await until(() => hanging.size > n && (spendDoc(dir2)?.held || []).some((h) => h.micro === 20000)), "a credits call out is kept on disk while it waits");
      await kill(first.transport);
      void pending;
      const second = await connect(dir2, { ...CREDITS, AGENT402_BUDGET: "1", AGENT402_MAX_USD_PER_DAY: "" });
      try {
        const after = await controls(second.c);
        ok(after?.heldThisSessionUsd === 0.02, `the next start holds the credits call against AGENT402_BUDGET: ${JSON.stringify(after)}`);
      } finally { await second.c.close().catch(() => {}); }
      console.log("held payments: credits calls count other servers' rows and are kept while out ✓");
    }
  }
} finally {
  for (const r of hanging) { try { r.destroy(); } catch { /* gone */ } }
  seller.close(); service.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`agent402-mcp held payments: ${pass} checks passed`);
