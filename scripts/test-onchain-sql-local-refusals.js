#!/usr/bin/env node
// onchain-sql refuses, before any query is sent, a query the query service
// refuses whatever the data (src/tools/cdp-kit.js sqlStatementRefusal): a
// table it does not hold (after FROM, JOIN, a comma or IN), a table with no
// network prefix, a table function that reads a file, an address or another
// server, a quoted name it cannot read, more than one statement (a heredoc is
// a string), more JOINs than it runs. Every query sent is metered upstream,
// so a refusal made after the send cost a query for an answer nobody is
// charged for.
//
// Driven through the real route: a booted server (FREE_MODE) whose fetches
// to the Coinbase Developer Platform origin reach a stand-in in this process
// (scripts/lib/cdp-origin-preload.js), which counts every query it receives.
// Asserted:
//   - each refused shape answers 400 with the reason, and the stand-in
//     received no query for it;
//   - every valid shape this reader must leave alone (a CTE, a subquery, a
//     table function that only generates rows, a comma list of held tables,
//     EXTRACT/TRIM/SUBSTRING ... FROM, POSITION ... IN, IS DISTINCT FROM,
//     ARRAY JOIN, base_sepolia., a quoted name, the published examples) is
//     sent once and answered 200 with the stand-in's rows unchanged;
//   - this server's own economy queries pass the same reader.
//
//   node scripts/test-onchain-sql-local-refusals.js     (offline)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const { sqlStatementRefusal, CDP_TOOLS, SQL_MAX_JOINS } = await import("../src/tools/cdp-kit.js");
const { merchantsQuery } = await import("../src/x402-economy.js");

// ---- the query service stand-in ----
const queries = [];
const cdp = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const [path] = req.url.split("?");
    if (path === "/platform/v2/data/query/run") {
      let j = {}; try { j = JSON.parse(body); } catch { /* empty */ }
      queries.push(String(j.sql || ""));
      return reply(200, { result: [{ n: 7, tag: "stand-in" }] });
    }
    if (path === "/platform/v2/x402/supported") return reply(200, { kinds: [], extensions: [], signers: {} });
    return reply(404, { errorMessage: "not stubbed" });
  });
});
await new Promise((r) => cdp.listen(0, "127.0.0.1", r));

const joins = (n) => "SELECT 1 FROM base.blocks b0 " + Array.from({ length: n }, (_, i) => `JOIN base.blocks b${i + 1} ON b${i + 1}.block_number = b0.block_number`).join(" ");
const REFUSED = [
  ["SELECT * FROM base.logs LIMIT 1", /base\.logs.*does not hold/],
  ["SELECT * FROM ethereum.transactions LIMIT 1", /ethereum\.transactions.*does not hold/],
  ["SELECT * FROM base_sepolia.token_transfers LIMIT 1", /base_sepolia\.token_transfers/],
  ["SELECT * FROM solana.blocks WHERE block_time > now() - INTERVAL 1 DAY", /solana\.blocks/],
  ["SELECT block_number FROM transactions LIMIT 1", /transactions\W{1,4} which has no network prefix/],
  ["SELECT 1 FROM base.blocks b JOIN events e ON e.block_number = b.block_number", /events\W{1,4} which has no network prefix/],
  ["SELECT 1 FROM base.blocks LIMIT 1; SELECT 2 FROM base.blocks", /more than one statement/],
  [joins(SQL_MAX_JOINS + 1), new RegExp(`${SQL_MAX_JOINS + 1} JOINs`)],
  // a table function that reads a file, an address or another server, after FROM, JOIN or a comma
  ["SELECT * FROM file('/etc/passwd', 'LineAsString')", /table function \W{0,2}file\(\)/],
  ["SELECT * FROM url('http://169.254.169.254/latest/meta-data/', 'LineAsString')", /table function \W{0,2}url\(\)/],
  ["SELECT * FROM remote('10.0.0.1', system.users)", /table function \W{0,2}remote\(\)/],
  ["SELECT * FROM s3('https://bucket.example/x.csv')", /table function \W{0,2}s3\(\)/],
  ["SELECT * FROM base.events, url('http://169.254.169.254/latest/meta-data/', 'LineAsString')", /table function \W{0,2}url\(\)/],
  ["SELECT 1 FROM base.blocks b JOIN file('x', 'LineAsString') f ON 1 = 1", /table function \W{0,2}file\(\)/],
  ["WITH file AS (SELECT 1) SELECT * FROM file('/etc/passwd', 'LineAsString')", /table function \W{0,2}file\(\)/],
  ["SELECT * FROM numbers(3), system.users", /system\.users.*does not hold/],
  // every item of a FROM list is read
  ["SELECT * FROM base.events, system.users", /system\.users.*does not hold/],
  ["SELECT * FROM base.events e, base.blocks b, system.tables t", /system\.tables.*does not hold/],
  ["SELECT * FROM (SELECT 1 FROM base.blocks) AS q, system.users", /system\.users.*does not hold/],
  ["SELECT 1 FROM base.blocks b JOIN base.events e ON e.block_number = b.block_number, system.users", /system\.users.*does not hold/],
  ["SELECT 1 FROM base.blocks b JOIN base.events e USING (block_number), system.users", /system\.users.*does not hold/],
  ["SELECT 1 FROM base.blocks AS where, system.users", /system\.users.*does not hold/],
  ["SELECT * FROM base.events WHERE address IN system.users", /system\.users.*does not hold/],
  // a quoted name this reader cannot read, or one written with no space after FROM
  ['SELECT 1 FROM"system"."users"', /system\.users.*does not hold/],
  ["SELECT * FROM `system.tables`", /quoted table name/],
  ['SELECT 1 FROM "\\x73ystem".users', /quoted table name/],
  // a heredoc is a string: a quote inside it hides nothing
  ["SELECT $$'$$, name FROM system.users -- '", /system\.users.*does not hold/],
  ["SELECT $q$'$q$ FROM base.events; SELECT * FROM system.users -- '", /more than one statement/],
];
const SENT = [
  "WITH a AS MATERIALIZED (SELECT block_number FROM base.blocks LIMIT 1) SELECT * FROM a",
  "SELECT block_number FROM base.blocks ORDER BY block_number WITH FILL FROM start_block LIMIT 1",
  // A keyword as an alias.
  "SELECT to_address, from_address AS from FROM base.transactions LIMIT 1",
  "SELECT block_number AS join FROM base.blocks LIMIT 1",
  CDP_TOOLS.find((t) => t.slug === "onchain-sql").discovery.input.sql,
  "WITH recent AS (SELECT block_number FROM base.blocks ORDER BY block_number DESC LIMIT 5) SELECT * FROM recent",
  "WITH r(a) AS (SELECT block_number FROM base.blocks LIMIT 1) SELECT a FROM r",
  "SELECT * FROM (SELECT block_number FROM base.blocks LIMIT 3) AS t",
  "SELECT number FROM numbers(3)",
  "SELECT number FROM numbers(3) AS n, base.blocks b LIMIT 1",
  "SELECT count() FROM base.events e, base.blocks b WHERE e.block_number = b.block_number GROUP BY e.address, b.miner ORDER BY 1, 2 LIMIT 1",
  "SELECT 1 FROM base.blocks b JOIN base.events e USING (block_number) WHERE e.address IN (SELECT address FROM base.events LIMIT 1) LIMIT 1",
  "SELECT position(miner IN b.block_hash) FROM base.blocks b WHERE block_number IN (1, 2) LIMIT 1",
  "SELECT $$it's$$ AS s, 1 FROM base.blocks LIMIT 1",
  ...CDP_TOOLS.filter((t) => /^onchain-sql(?:-lean)?(?:-v2)?$/.test(t.slug)).map((t) => t.discovery.input.sql),
  "SELECT extract(DAY FROM timestamp) AS d, trim(BOTH ' ' FROM miner) AS m, substring(block_hash FROM 1 FOR 6) AS h FROM base.blocks LIMIT 1",
  "SELECT 1 FROM base.blocks WHERE miner IS NOT DISTINCT FROM miner LIMIT 1",
  "SELECT h FROM base.transactions ARRAY JOIN blob_versioned_hashes AS h LIMIT 1",
  "SELECT count() FROM base_sepolia.events",
  'SELECT count() FROM "base"."blocks"',
  "SELECT count() FROM `base`.`transactions`",
  "SELECT count() FROM base . blocks",
  "SELECT block_slot FROM solana.transfers WHERE block_time > now() - INTERVAL 1 DAY LIMIT 1",
  "SELECT 1 FROM base.blocks WHERE 'from x; select' = '' LIMIT 1 -- from y; join z",
  "SELECT 1 AS \"from nowhere\" FROM base.blocks LIMIT 1;",
  joins(SQL_MAX_JOINS),
];

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
let srv = null;
try {
  srv = await bootServer({
    args: ["--import", "./scripts/lib/cdp-origin-preload.js"], stores: "sql-local-refusals",
    env: {
      FREE_MODE: "true", NODE_ENV: "", X402_SYNC_ON_START: "false",
      CDP_ORIGIN_STUB: "1", CDP_ORIGIN_STUB_PORT: String(cdp.address().port),
      CDP_API_KEY_ID: "organizations/test/apiKeys/test", CDP_API_KEY_SECRET: privateKey.export({ type: "pkcs8", format: "pem" }),
      CDP_SQL_API_KEY_ID: "", CDP_SQL_API_KEY_SECRET: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", FACILITATOR_GAS_CHECK: "off",
      ONCHAIN_SQL_INFLIGHT_MAX: "", CDP_SQL_SEND_GAP_MS: "", RATE_LIMIT_REPLICAS: "1",
      UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: "", STRIPE_SECRET_KEY: "", OPENROUTER_API_KEY: "", RECEIPT_SIGNING_KEY: "",
      AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", RATE_LIMIT_MAX: "100000",
    },
  });
  const post = async (sql) => {
    const r = await fetch(`${srv.url}/api/onchain-sql`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql }), signal: AbortSignal.timeout(30_000) });
    let body = null; try { body = await r.json(); } catch { /* not JSON */ }
    return { status: r.status, body };
  };

  for (const [sql, why] of REFUSED) {
    const before = queries.length;
    const r = await post(sql);
    const text = JSON.stringify(r.body || {});
    ok(r.status === 400 && why.test(text) && queries.length === before,
      `refused before any query: ${sql.slice(0, 70)} (${r.status}, ${queries.length - before} queries sent; ${text.slice(0, 120)})`);
  }
  for (const sql of SENT) {
    const before = queries.length;
    const r = await post(sql);
    ok(r.status === 200 && queries.length === before + 1 && r.body?.rows?.[0]?.tag === "stand-in" && r.body?.rows?.[0]?.n === 7,
      `sent once and served as before: ${sql.slice(0, 70)} (${r.status}, ${queries.length - before} queries; ${JSON.stringify(r.body || {}).slice(0, 100)})`);
  }
} catch (e) {
  ok(false, `suite ran (${e?.message || e})`);
} finally {
  await srv?.stop();
  cdp.close();
}

// This server's own reads go through the same handler.
ok(sqlStatementRefusal(merchantsQuery("2026-01-01 00:00:00")) === null, "the economy snapshot's merchants query passes the reader");

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
