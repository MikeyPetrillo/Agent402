// scripts/test-onchain-sql-lean.js
// Offline tests for onchain-sql-lean (src/tools/cdp-kit.js). No network, no
// real keys: a generated key and a stubbed fetch stand in for the query
// service. Pins
//   - the catalog entry (price constant, wallet-only, metered for the sweeps);
//   - the same input refusals as onchain-sql (one shared check, before a send);
//   - one query sent at most: a result over the row cap is cut at
//     SQL_LEAN_MAX_ROWS, the query carries the lean LIMIT, and a result the
//     service cannot send, a range past its window, or a 503 are answered
//     after ONE send (onchain-sql, the control, sends more on the same reply);
//   - onchain-sql's own answers are unchanged by the shared check.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import { runAsRouteCall } from "../src/not-charged.js";

delete process.env.CDP_API_KEY_ID;
delete process.env.CDP_API_KEY_SECRET;
const kit = await import("../src/tools/cdp-kit.js");
const { CDP_TOOLS, SQL_LEAN_MAX_ROWS, SQL_LEAN_PRICE, SQL_MAX_ROWS } = kit;
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
const { METERED_SLUGS } = await import("../src/metered-slugs.js");

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const tool = (slug) => { const t = CDP_TOOLS.find((x) => x.slug === slug); return (input) => runAsRouteCall(() => t.handler(input)); };
const lean = tool("onchain-sql-lean");
const full = tool("onchain-sql");
const statusOf = async (p) => { try { await p; return 200; } catch (e) { return e.statusCode ?? 500; } };

// ---------------------------------------------------------------- catalog
const def = CDP_TOOLS.find((t) => t.slug === "onchain-sql-lean");
ok(def && def.route === "POST /api/onchain-sql-lean" && def.price === SQL_LEAN_PRICE && def.quote === undefined, "a fixed-price route at the lean price constant");
ok(Number(SQL_LEAN_PRICE.slice(1)) < Number(CDP_TOOLS.find((t) => t.slug === "onchain-sql").price.slice(1)), "priced under onchain-sql");
ok(WALLET_ONLY_SLUGS.has("onchain-sql-lean") && METERED_SLUGS.has("onchain-sql-lean"), "wallet-only, and kept out of the keyless sweeps like onchain-sql");
ok(def.discovery.output.example.maxRows === SQL_LEAN_MAX_ROWS && SQL_LEAN_MAX_ROWS < SQL_MAX_ROWS, "the example states the lean row cap");

// ---------------------------------------------------------------- shared input checks (no keys: the env gate answers a valid query 503)
const inputs = [
  {}, { sql: "" }, { sql: "DROP TABLE base.events" }, { sql: "SELECT " + "x,".repeat(31000) + "y FROM base.events" },
  { sql: "SELECT * FROM solana.instructions" }, { sql: "SELECT 1" }, { sql: "WITH t AS (SELECT 1) SELECT * FROM t" },
];
for (const i of inputs) {
  const a = await statusOf(lean(i)), b = await statusOf(full(i));
  ok(a === b, `${JSON.stringify(i).slice(0, 50)}: lean answers as onchain-sql does (${a} vs ${b})`);
}

// ---------------------------------------------------------------- stubbed query service
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
process.env.CDP_API_KEY_ID = "organizations/test/apiKeys/test";
process.env.CDP_API_KEY_SECRET = privateKey.export({ type: "pkcs8", format: "pem" });
let sent = [];
let reply = null;
globalThis.fetch = async (url, init = {}) => { sent.push(init.body ? JSON.parse(init.body).sql : null); return reply(sent.length); };
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
kit._resetSqlPacerForTest(0);
kit._setSlowQueryGatewayMsForTest(40);
kit._setQueryHealthForTest(true);
const rows = (n) => Array.from({ length: n }, (_, k) => ({ k }));

sent = []; reply = () => J(200, { result: rows(SQL_LEAN_MAX_ROWS + 1) });
const cut = await lean({ sql: "SELECT block_number AS k FROM base.blocks" });
ok(sent.length === 1 && new RegExp(`LIMIT ${SQL_LEAN_MAX_ROWS + 1}\\s*$`).test(sent[0]), `one query sent, carrying LIMIT ${SQL_LEAN_MAX_ROWS + 1}`);
ok(cut.rows.length === SQL_LEAN_MAX_ROWS && cut.maxRows === SQL_LEAN_MAX_ROWS && cut.truncated === true && cut.complete === false && /onchain-sql/.test(cut.note), "a larger result is cut at the lean cap and says so");
sent = []; reply = () => J(200, { result: rows(3) });
const small = await lean({ sql: "SELECT block_number AS k FROM base.blocks LIMIT 3" });
ok(small.rows.length === 3 && small.complete === true && sent.length === 1, "a small result is whole");

// A result the service cannot send (an instant 500): lean answers after one send.
sent = []; reply = () => J(500, { errorMessage: "internal" });
let e = await lean({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e?.statusCode === 422 && e.leanLimit === true && e.charged === false && sent.length === 1 && /Nothing was charged/.test(e.message), `a result too large: one send, 422 naming onchain-sql, uncharged (${e?.statusCode}, sends ${sent.length})`);
sent = []; reply = () => J(500, { errorMessage: "internal" });
await full({ sql: "SELECT block_number FROM base.blocks" }).catch(() => {});
ok(sent.length > 1, `control: onchain-sql recovers the same reply with more sends (${sent.length})`);

// A query past the service's window (a slow 502): one send, 422.
sent = []; reply = () => new Promise((r) => setTimeout(() => r(J(502, { errorMessage: "Bad Gateway" })), 60));
e = await lean({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e?.statusCode === 422 && e.leanLimit === true && sent.length === 1, `past the window: one send, 422 (${e?.statusCode}, sends ${sent.length})`);

// The service unavailable (503): not resent on the lean route.
sent = []; reply = () => J(503, {});
e = await lean({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e?.statusCode === 502 && sent.length === 1, `a 503 is one send, an upstream error to retry (${e?.statusCode}, sends ${sent.length})`);
sent = []; reply = () => J(503, {});
await full({ sql: "SELECT block_number FROM base.blocks" }).catch(() => {});
ok(sent.length > 1, `control: onchain-sql retries the same 503 (${sent.length})`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
