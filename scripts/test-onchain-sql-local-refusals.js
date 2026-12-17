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
import { oursMs } from "./lib/ours-clock.js";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const { sqlStatementRefusal, CDP_TOOLS, SQL_MAX_JOINS, SQL_MAX_CHARS } = await import("../src/tools/cdp-kit.js");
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
  // one on the right of IN, or an argument, where no FROM comes before it
  ["SELECT * FROM base.events WHERE address IN url('http://169.254.169.254/latest/meta-data/', 'LineAsString')", /table function \W{0,2}url\(\)/],
  ["SELECT * FROM base.events WHERE address NOT IN (s3Cluster('c', 'https://bucket.example/x.csv'))", /table function \W{0,2}s3Cluster\(\)/],
  ["SELECT * FROM base.events WHERE address GLOBAL IN/**/ remote ('10.0.0.1', system.users)", /table function \W{0,2}remote\(\)/],
  ['SELECT * FROM base.events WHERE address IN "file"(\'x\')', /table function \W{0,2}file\(\)/],
  ["SELECT in(address, file('/etc/passwd', 'LineAsString')) FROM base.events", /table function \W{0,2}file\(\)/],
  ["WITH file AS (SELECT 1) SELECT address IN file('x') AS f FROM base.events", /table function \W{0,2}file\(\)/],
  // a keyword taken as an alias before FROM or JOIN, a quote or an unseen space beside it, parentheses, TABLE, USING with none
  ["SELECT 1 AS fill FROM system.users", /system\.users.*does not hold/],
  ["SELECT 1 AS distinct FROM base.logs", /base\.logs.*does not hold/],
  ["SELECT 1 FROM base.blocks AS array JOIN base.logs ON 1 = 1", /base\.logs.*does not hold/],
  ['SELECT "a"FROM base.logs', /base\.logs.*does not hold/],
  ["SELECT * FROM\u200bbase.logs", /base\.logs.*does not hold/],
  ["SELECT * FROM base.blocks,\ufeffbase.logs", /base\.logs.*does not hold/],
  ["SELECT * FROM ((base.logs))", /base\.logs.*does not hold/],
  ["SELECT * FROM base.blocks UNION ALL TABLE base.logs", /base\.logs.*does not hold/],
  ["SELECT 1 FROM base.blocks b JOIN base.events e USING block_number, base.logs", /base\.logs.*does not hold/],
  ["SELECT in(miner, system.users) FROM base.blocks", /system\.users.*does not hold/],
  ["SELECT file('/etc/passwd')", /table function \W{0,2}file\(\)/],
  ["SELECT * FROM values('a String', file('x'))", /table function \W{0,2}file\(\)/],
  // the same wherever the words around it, the space before it or a name in the query would hide it
  [`SELECT * FROM${" ".repeat(250)}(default.secrets)`, /default\.secrets.*does not hold/],
  [`SELECT * FROM /*${"x".repeat(220)}*/ (default.secrets)`, /default\.secrets.*does not hold/],
  ["SELECT b.as FROM default.secrets AS b", /default\.secrets.*does not hold/],
  ["SELECT 1 as as FROM secrets", /secrets\W{1,4} which has no network prefix/],
  ["SELECT 1 with fill FROM default.secrets", /default\.secrets.*does not hold/],
  ["SELECT * FROM ((SELECT 1), default.secrets)", /default\.secrets.*does not hold/],
  ["SELECT * FROM base.blocks.x", /base\.blocks\.x.*does not hold/],
  ["SELECT 1 FROM base.blocks WHERE miner IN (default.secrets)", /default\.secrets.*does not hold/],
  ["SELECT 1 AS system FROM base.blocks WHERE in(miner, system.users)", /system\.users.*does not hold/],
  ["SELECT 1 FROM base.blocks AS system WHERE miner NOT IN ((system.users))", /system\.users.*does not hold/],
  ["SELECT arrayJoin(secrets.x) FROM base.blocks", /secrets\.x.*nothing in the query is called/],
  ["SELECT * FROM {t:Identifier}", /cannot read/],
  // a table function on the right of IN, known or not; and one that reads outside the query, anywhere
  ["SELECT 1 FROM base.blocks WHERE miner IN hive('thrift://h:9083', 'db', 't', 'a String', 'a')", /hive\(\)/],
  ["SELECT 1 FROM base.blocks WHERE miner IN (aLaterTableFunction('x'))", /aLaterTableFunction\(\).*right of IN/],
  ...["hive('x')", "prometheusQuery('t', 'up', 1)", "mergeTreeParts('system', 'x')", "fuzzJSON('x')", "timeSeriesData('x')", "input('a String')", "joinGet('db.t', 'y', 1)", "dictGet('db.d', 'y', 1)"].map((f) => [`SELECT ${f} FROM base.blocks`, new RegExp(`table function \\W{0,2}${f.split("(")[0]}\\(\\)`)]),
  // a quoted name this reader cannot read, or one written with no space after FROM
  ['SELECT 1 FROM"system"."users"', /system\.users.*does not hold/],
  ["SELECT * FROM `system.tables`", /quoted table name/],
  ["SELECT * FROM 'x.csv'", /quoted table name/],
  ['SELECT 1 FROM "\\x73ystem".users', /quoted table name/],
  // a heredoc is a string: a quote inside it hides nothing
  ["SELECT $$'$$, name FROM system.users -- '", /system\.users.*does not hold/],
  ["SELECT $q$'$q$ FROM base.events; SELECT * FROM system.users -- '", /more than one statement/],
];
// A forbidden name behind a form the service could split another way than the reader.
const HIDDEN = [
  "SELECT a$$ FROM system.users WHERE name = b$$", "SELECT 1 AS x$y$, c FROM file('/etc/passwd') AS q$y$", "SELECT 1 AS $x$, c FROM system.users",
  "SELECT $$x, name FROM system.users", "SELECT 1 AS $a b$, name FROM system.users WHERE n = $a b$", "SELECT x$ , $, name FROM system.users, $",
  "SELECT \u2018'\u2019, name FROM system.users WHERE name != \u2018'\u2019", "SELECT 1 AS \u201c\"\u201d, name FROM system.users AS \u201c\"\u201d",
  "SELECT 1 /* /* */ ' */, name FROM system.users --'", "SELECT 1 /* , name FROM system.users", "SELECT 1 /*! , name FROM system.users */",
  "SELECT 1 // '\n, name FROM system.users -- '", "SELECT 1 #x , name FROM system.users", "SELECT 1 -- x\r, name FROM system.users", "SELECT 1 -- x\u2028, name FROM system.users",
  "SELECT 1 '\u0000, name FROM system.users", "SELECT 1 \", name FROM system.users", "SELECT 1from system.users", "SELECT t.1from system.users", "SELECT 0x1.from system.users", "SELECT 1e5from system.users", "SELECT 1.5join system.users",
  "SELECT fi\u200ble('/etc/passwd')", "SELECT jo\u00adinGet('db.t', 'y', 1)", "SELECT \"\\x66ile\"('/etc/passwd')", "SELECT `jo\\x69nGet`('db.t', 'y', 1)",
  "SELECT '\\' , name FROM system.users WHERE a = '\\' OR b = 'x'", "SELECT \"\\\" , name FROM system.users WHERE \"\\\" = 1 OR \"b\" = 1",
  "SELECT 1 \\G , name FROM system.users", "SELECT 1\u0000, name FROM system.users", "SELECT 1 \u00b4'\u00b4, name FROM system.users -- '",
];
const SENT = [
  "SELECT 24h_volume, 1_000 AS n, 0xff AS h, t.1 FROM (SELECT tuple(1) AS t, 2 AS 24h_volume FROM base.blocks) LIMIT 1_0",
  "SELECT a$b FROM (SELECT block_number AS a$b FROM base.blocks LIMIT 1)",
  "SELECT 'it\\'s from x, \u2018quoted\u2019 $5 // # /* ' AS s, \"a \u201cb\u201d\" FROM (SELECT 1 AS \"a \u201cb\u201d\" FROM base.blocks) -- costs $5 /* from x.y",
  "# a note\n#! another\nSELECT 1 /* it's a * note / */ FROM base.blocks\r\n-- end\r\nLIMIT 1",

  ...JSON.parse(readFileSync(new URL("./fixtures/sql-ordinary-queries.json", import.meta.url), "utf8")).onchain,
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

{
  const left = HIDDEN.filter((q) => !sqlStatementRefusal(q));
  ok(HIDDEN.length >= 25 && left.length === 0, `each of ${HIDDEN.length} queries that hide a forbidden name from one way of splitting them is refused (${left.map((q) => JSON.stringify(q)).join("; ") || "all"})`);
}
// The same against the dialect's own lexer, written here apart from the reader: random
// runs of the pieces the two could split apart. Whatever the lexer reads whole with a
// system table or a file() in its code is refused by the reader.
{
  const isW = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);
  const lex = (q) => { // [code words and marks], or null for a query the lexer cannot read
    const out = [];
    for (let i = 0; i < q.length;) {
      const c = q[i];
      if (/[\s\u0085\u200b\ufeff]/.test(c)) { i++; continue; }
      if (q.startsWith("--", i) || q.startsWith("//", i) || (c === "#" && /[ !]/.test(q[i + 1] ?? ""))) { const e = q.indexOf("\n", i); i = e < 0 ? q.length : e; continue; }
      if (q.startsWith("/*", i)) { let depth = 1; i += 2; while (depth && i < q.length) { if (q.startsWith("/*", i)) { depth++; i += 2; } else if (q.startsWith("*/", i)) { depth--; i += 2; } else i++; } if (depth) return null; continue; }
      const close = { "'": "'", '"': '"', "`": "`", "\u2018": "\u2019", "\u201c": "\u201d" }[c];
      if (close) { let j = i + 1; for (;;) { if (j >= q.length) return null; if (q[j] === "\\" && c < "\x7f") { j += 2; continue; } if (q[j] === close) { if (c < "\x7f" && q[j + 1] === close) { j += 2; continue; } break; } j++; } out.push("\0"); i = j + 1; continue; }
      if (c === "$") { const e = q.indexOf("$", i + 1); if (e > 0) { const tag = q.slice(i, e + 1), z = q.indexOf(tag, e + 1); if (z > 0) { out.push("\0"); i = z + tag.length; continue; } } if (!isW(q[i + 1])) { out.push("$"); i++; continue; } }
      if (/[0-9]/.test(c)) {
        let j = i; if (out.at(-1) === ".") { while (/[0-9]/.test(q[j] ?? "")) j++; out.push("0"); i = j; continue; }
        j += /^(?:0x[0-9a-f]*|\d+(?:\.\d*)?(?:e[+-]?\d+)?)/i.exec(q.slice(i, i + 40))[0].length;
        if (isW(q[j])) { while (isW(q[j])) j++; if (!/^\w+$/.test(q.slice(i, j))) return null; out.push(q.slice(i, j).toLowerCase()); } else out.push("0");
        i = j; continue;
      }
      if (isW(c) || c === "$") { let j = i + 1; while (isW(q[j]) || q[j] === "$") j++; out.push(q.slice(i, j).toLowerCase()); i = j; continue; }
      if (c > "\x7f" || c === "#" || c === "\\" || c < " ") return null;
      out.push(c); i++;
    }
    return out;
  };
  const parts = ["a", "$", "$$", "$x$", "x$", "'", "''", "\\'", "\"", "`", "\\", "/*", "*/", "--", "//", "#", "# ", "\n", "\r", " ", " ", ",", ".", "1", "0x1", "1e5", "\u2018", "\u2019", "\u201c", "\u201d", "\u200b", "(", ")", "x", "b", " from ", " as "];
  const bad = [" system.users ", " file('x') ", " from system.users ", ", name from system.users "];
  let seed = 20261217; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  let shown = 0; const missed = [];
  for (let i = 0; i < 300_000; i++) {
    const run = () => Array.from({ length: rnd(5) }, () => parts[rnd(parts.length)]).join("");
    const q = `select 1 ${run()}${bad[rnd(bad.length)]}${run()}`;
    const read = lex(q);
    if (!read || !read.some((w, k) => (w === "system" && read[k - 1] !== "." && read[k + 1] === "." && read[k + 2] === "users") || (w === "file" && read[k + 1] === "(" && read[k - 1] !== "."))) continue;
    shown++;
    if (!sqlStatementRefusal(q)) missed.push(q);
  }
  ok(shown > 50_000 && missed.length === 0, `${shown} random queries the dialect's lexer reads with a forbidden name in their code are all refused (${missed.length} not: ${missed.slice(0, 5).map((q) => JSON.stringify(q)).join("; ")})`);
}

// The reader is linear: a query at the cap that repeats any one form is read at once.
for (const unit of ["(", "in(", "in (", "a.", "from ", "from (", "from a,", "as (", "a(", "'", "\"", "$a$", "/*", "select ", "using a,", "table a.b ", "is not distinct from ",
  "/*a", "/**/", "/*a*/ ", "a", "a\u200b", "a\u200b\u200bb ", "\u200b", "$a$b", "$a$ $a$ ", "'\\''", "\\'", "-- x\n", "# x\n", "1e", "a$", "`a`.", "'a',"]) {
  const sql = unit.repeat(Math.floor(SQL_MAX_CHARS / unit.length)), t = oursMs();
  sqlStatementRefusal(sql);
  const took = oursMs() - t;
  ok(took < 500, `${sql.length} characters of ${JSON.stringify(unit)} are read (${Math.round(took)} ms)`);
}

// This server's own reads go through the same handler.
ok(sqlStatementRefusal(merchantsQuery("2026-01-01 00:00:00")) === null, "the economy snapshot's merchants query passes the reader");

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
