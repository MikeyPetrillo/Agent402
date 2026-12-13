// scripts/test-onchain-sql-v2.js
// Offline tests for onchain-sql-v2 and onchain-sql-lean-v2
// (src/tools/cdp-kit.js numberedSqlAnswer). No network, no real keys: a
// generated key and a stubbed fetch stand in for the query service, which
// sends 64-bit integer columns as JSON text and names each column's type in
// schema.columns. Pins
//   - an integer-typed column (count(), UInt64, Nullable(Int64)) given as a
//     JSON number when it is a safe integer;
//   - a value past 2^53 - 1 kept as its exact text, its column named in
//     integersAsText;
//   - a column the service types as text (value, hashes) left as text, also
//     when every character is a digit;
//   - no column types for the rows: nothing read, columnTypesRead false;
//   - the v1 routes' answers to the same replies unchanged, field for field;
//   - the catalog entries (prices equal to v1, wallet-only, metered,
//     repeat-use, the unread share under their own slug).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import { runAsRouteCall } from "../src/not-charged.js";

delete process.env.CDP_API_KEY_ID;
delete process.env.CDP_API_KEY_SECRET;
const kit = await import("../src/tools/cdp-kit.js");
const { CDP_TOOLS, numberedSqlAnswer, SQL_LEAN_MAX_ROWS } = kit;
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
const { METERED_SLUGS } = await import("../src/metered-slugs.js");
const { isRepeatUseSlug } = await import("../src/repeat-use-tools.js");
const { unreadClassOf } = await import("../src/tools/crawl-large-price.js");
const { isComputePayable } = await import("../src/pow.js");

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const def = (slug) => CDP_TOOLS.find((t) => t.slug === slug);
const tool = (slug) => (input) => runAsRouteCall(() => def(slug).handler(input));
const v1 = tool("onchain-sql"), v2 = tool("onchain-sql-v2"), lean1 = tool("onchain-sql-lean"), lean2 = tool("onchain-sql-lean-v2");

// ---------------------------------------------------------------- catalog
const d1 = def("onchain-sql"), d2 = def("onchain-sql-v2"), l1 = def("onchain-sql-lean"), l2 = def("onchain-sql-lean-v2");
ok(d2?.route === "POST /api/onchain-sql-v2" && l2?.route === "POST /api/onchain-sql-lean-v2", "the v2 routes are served beside the v1 routes");
ok(d1?.route === "POST /api/onchain-sql" && l1?.route === "POST /api/onchain-sql-lean", "control: the v1 routes are where they were");
ok(d2.price === d1.price && l2.price === l1.price, `v2 sells at the v1 prices (${d2.price}, ${l2.price})`);
for (const s of ["onchain-sql-v2", "onchain-sql-lean-v2"]) {
  ok(WALLET_ONLY_SLUGS.has(s) && METERED_SLUGS.has(s) && isRepeatUseSlug(s) && !isComputePayable(def(s)), `${s}: wallet-only, kept out of the keyless sweeps, a repeat-use tool, no proof-of-work tier`);
}
ok(unreadClassOf("onchain-sql-v2") === "onchain-sql-v2-unread" && unreadClassOf("onchain-sql") === "onchain-sql-unread" && unreadClassOf("onchain-sql-lean-v2") === null, "a v2 walk's unread share books under its own slug; the lean tier walks no days");
ok(JSON.stringify(d1.discovery.output.example) === JSON.stringify({ rows: [{ txs: "123456" }], rowCount: 1, maxRows: 1000, returned: 1, matched: 1, complete: true, truncated: false }) && l1.discovery.output.example.rows[0].txs === "123456", "the v1 examples show a count as the JSON string the service sends");
ok(/Integer columns .* come back as JSON strings.*onchain-sql-v2 gives them as JSON numbers/.test(d1.description) && /come back as JSON strings.*onchain-sql-lean-v2 gives them as JSON numbers/.test(l1.description), "the v1 descriptions say integer columns are strings and name the v2 route for numbers");
ok(d2.discovery.output.example.rows[0].txs === 123456 && Array.isArray(d2.discovery.output.example.integerColumns), "the v2 example shows a count as a number and names the integer columns");

// ---------------------------------------------------------------- the rule, on its own
const SCHEMA = [{ name: "txs", type: "UInt64" }, { name: "neg", type: "Nullable(Int64)" }, { name: "big", type: "UInt256" }, { name: "value", type: "String" }, { name: "hash", type: "String" }, { name: "avg", type: "Float64" }];
const ROW = { txs: "123456", neg: "-42", big: "18446744073709551615", value: "1000000000000000000", hash: "123", avg: 1.5 };
const ans = numberedSqlAnswer({ rows: [ROW], rowCount: 1 }, [SCHEMA]);
ok(ans.rows[0].txs === 123456 && ans.rows[0].neg === -42, `a safe integer in an integer column is a JSON number (${JSON.stringify(ans.rows[0].txs)}, ${JSON.stringify(ans.rows[0].neg)})`);
ok(ans.rows[0].big === "18446744073709551615" && JSON.stringify(ans.integersAsText) === '["big"]', `a value past 2^53 - 1 stays exact text and its column is named (${JSON.stringify(ans.integersAsText)})`);
ok(ans.rows[0].value === "1000000000000000000" && ans.rows[0].hash === "123", "all-digit text columns (value, a hash) stay text");
ok(ans.rows[0].avg === 1.5 && ans.columnTypesRead === true && JSON.stringify(ans.integerColumns) === '["txs","neg","big"]', "a float is left as sent; integerColumns names the integer columns");
ok(ROW.txs === "123456", "the source row is not changed in place");
const edge = numberedSqlAnswer({ rows: [{ txs: "9007199254740991" }, { txs: "9007199254740992" }] }, [[{ name: "txs", type: "UInt64" }]]);
ok(edge.rows[0].txs === "9007199254740991" && edge.rows[1].txs === "9007199254740992" && JSON.stringify(edge.integersAsText) === '["txs"]', `a column crossing 2^53 - 1 comes back whole as text, never mixed (${JSON.stringify(edge.rows)})`);
const mixed = numberedSqlAnswer({ rows: [{ txs: 5, n: "3" }, { txs: "9999999999999999999", n: "4" }] }, [[{ name: "txs", type: "UInt64" }, { name: "n", type: "UInt64" }]]);
ok(mixed.rows[0].txs === "5" && mixed.rows[1].txs === "9999999999999999999" && mixed.rows.every((r) => typeof r.txs === "string"), `a value the service sent as a number joins its column's text when another row is past 2^53 - 1 (${JSON.stringify(mixed.rows)})`);
ok(mixed.rows[0].n === 3 && mixed.rows[1].n === 4 && JSON.stringify(mixed.integersAsText) === '["txs"]', "CONTROL: another integer column of the same rows, all safe, stays numbers and is not named");
const safe = numberedSqlAnswer({ rows: [{ txs: "9007199254740991" }, { txs: "-9007199254740991" }] }, [[{ name: "txs", type: "Int64" }]]);
ok(safe.rows[0].txs === 9007199254740991 && safe.rows[1].txs === -9007199254740991 && safe.integersAsText.length === 0, "CONTROL: a column at 2^53 - 1 either side is all numbers");
const none = numberedSqlAnswer({ rows: [{ txs: "5" }] }, undefined);
ok(none.rows[0].txs === "5" && none.columnTypesRead === false && none.integerColumns.length === 0, "no column types: nothing read, columnTypesRead false");
// A recovery's measure query (its own columns) came last: the schema that
// names the buyer's rows is the one read.
const measured = numberedSqlAnswer({ rows: [{ txs: "7" }] }, [[{ name: "txs", type: "UInt64" }], [{ name: "n", type: "UInt64" }, { name: "big", type: "UInt64" }]]);
ok(measured.rows[0].txs === 7, "the latest schema that names every row key is read, not a measure query's");
const stray = numberedSqlAnswer({ rows: [{ txs: "7" }] }, [[{ name: "n", type: "UInt64" }]]);
ok(stray.rows[0].txs === "7" && stray.columnTypesRead === false, "a schema that does not name the rows is not read");

// ---------------------------------------------------------------- through the handlers (stubbed service)
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
process.env.CDP_API_KEY_ID = "organizations/test/apiKeys/test";
process.env.CDP_API_KEY_SECRET = privateKey.export({ type: "pkcs8", format: "pem" });
let reply = null;
globalThis.fetch = async () => reply();
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
kit._resetSqlPacerForTest(0);
kit._setSlowQueryGatewayMsForTest(40);
kit._setQueryHealthForTest(true);
const SERVICE = { result: [{ txs: "123456", big: "340282366920938463463374607431768211455", value: "42" }], schema: { columns: [{ name: "txs", type: "UInt64" }, { name: "big", type: "UInt128" }, { name: "value", type: "String" }] }, metadata: { cached: false, rowCount: 1 } };
const SQL = { sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" };

reply = () => J(200, SERVICE);
const a2 = await v2(SQL);
ok(a2.rows[0].txs === 123456, `onchain-sql-v2: a count comes back a number (${JSON.stringify(a2.rows[0].txs)})`);
ok(a2.rows[0].big === SERVICE.result[0].big && JSON.stringify(a2.integersAsText) === '["big"]', "onchain-sql-v2: a 128-bit value stays exact text, named in integersAsText");
ok(a2.rows[0].value === "42", "onchain-sql-v2: a text column of digits stays text");
ok(a2.columnTypesRead === true && a2.complete === true && a2.rowCount === 1 && a2.maxRows === 1000, "onchain-sql-v2: the v1 fields are all there");

reply = () => J(200, SERVICE);
const a1 = await v1(SQL);
ok(JSON.stringify(a1) === JSON.stringify({ rows: SERVICE.result, rowCount: 1, maxRows: 1000, returned: 1, matched: 1, complete: true, truncated: false }), `control: onchain-sql answers the same reply exactly as before (${JSON.stringify(a1).slice(0, 120)})`);

reply = () => J(200, SERVICE);
const b2 = await lean2(SQL);
ok(b2.rows[0].txs === 123456 && b2.maxRows === SQL_LEAN_MAX_ROWS && JSON.stringify(b2.integersAsText) === '["big"]' && b2.rows[0].value === "42", "onchain-sql-lean-v2: the same reading at the lean cap");
reply = () => J(200, SERVICE);
const b1 = await lean1(SQL);
ok(JSON.stringify(b1) === JSON.stringify({ rows: SERVICE.result, rowCount: 1, maxRows: SQL_LEAN_MAX_ROWS, returned: 1, matched: 1, complete: true, truncated: false }), "control: onchain-sql-lean answers the same reply exactly as before");

// A reply with no schema (an older answer form): served, nothing read.
reply = () => J(200, { result: [{ txs: "9" }] });
const c2 = await v2(SQL);
ok(c2.rows[0].txs === "9" && c2.columnTypesRead === false, "onchain-sql-v2: a reply with no column types is served as sent, marked columnTypesRead false");

// A solana.instructions range read a day at a time: every day's rows are
// read by the column types that came with them.
const DAY_SCHEMA = { columns: [{ name: "block_time", type: "DateTime" }, { name: "stack_height", type: "UInt64" }, { name: "tx_id", type: "String" }] };
globalThis.fetch = async (url, init = {}) => {
  const q = String(JSON.parse(init.body || "{}").sql || "");
  if (!/toDateTime\(/.test(q)) return new Promise((r) => setTimeout(() => r(J(502, { errorMessage: "Bad Gateway" })), 60));
  return J(200, { result: [{ block_time: "2026-12-10 01:00:00", stack_height: "2", tx_id: "111" }], schema: DAY_SCHEMA });
};
const WALK = { sql: "SELECT block_time, stack_height, tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 2 DAY AND executing_account = 'x'" };
const w2 = await v2(WALK);
ok(w2.windowed?.by === "day" && w2.rows.length >= 2 && w2.rows.every((r) => r.stack_height === 2 && r.tx_id === "111"), `onchain-sql-v2: a day walk's rows read integers as numbers and leave text (${w2.rows.length} rows, ${JSON.stringify(w2.rows[0])})`);
const w1 = await v1(WALK);
ok(w1.windowed?.by === "day" && w1.rows.every((r) => r.stack_height === "2") && !("integerColumns" in w1), "control: onchain-sql's day walk answers as before");
globalThis.fetch = async () => reply();

// A result too large to send: the row-size measure runs (its own columns:
// n, big, maxRow) and finds no row over the limit, then the small re-run
// answers no rows. With no row to match, the measure's column types must not
// be read as the buyer's: they are never kept on the call.
const MEASURE = { result: [{ n: "0", big: "0", maxRow: "10" }], schema: { columns: [{ name: "n", type: "UInt64" }, { name: "big", type: "UInt64" }, { name: "maxRow", type: "UInt64" }] } };
const tooLargeThen = (rerun) => { const sent = []; globalThis.fetch = async (url, init = {}) => {
  const q = String(JSON.parse(init.body || "{}").sql || ""); sent.push(q);
  if (/countIf\(/.test(q)) return J(200, MEASURE);
  return sent.length === 1 ? J(500, { errorMessage: "internal" }) : J(200, rerun);
}; return sent; };
const ROWSQL = { sql: "SELECT block_number FROM base.blocks WHERE block_number < 0" };
let sentQ = tooLargeThen({ result: [] });
const empty = await v2(ROWSQL);
ok(sentQ.some((q) => /countIf\(/.test(q)), `setup: the row-size measure ran (${sentQ.length} queries)`);
ok(Array.isArray(empty.rows) && empty.rows.length === 0 && empty.integerColumns.length === 0 && empty.columnTypesRead === false, `zero rows after a measure: the measure's columns are not read as the buyer's (${JSON.stringify(empty.integerColumns)})`);
sentQ = tooLargeThen({ result: [], schema: { columns: [{ name: "block_number", type: "UInt64" }] } });
const emptyTyped = await v2(ROWSQL);
ok(sentQ.some((q) => /countIf\(/.test(q)) && emptyTyped.rows.length === 0 && JSON.stringify(emptyTyped.integerColumns) === '["block_number"]' && emptyTyped.columnTypesRead === true, `CONTROL: zero rows with the buyer's own column types reads those (${JSON.stringify(emptyTyped.integerColumns)})`);
globalThis.fetch = async () => reply();

// The lean v2 refusal points at the v2 routes; v1's still at v1's.
reply = () => J(500, { errorMessage: "internal" });
const e2 = await lean2({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e2?.statusCode === 422 && /onchain-sql-lean-v2 sends one query/.test(e2.message) && /send it to onchain-sql-v2,/.test(e2.message), "onchain-sql-lean-v2: its refusal names itself and onchain-sql-v2");
reply = () => J(500, { errorMessage: "internal" });
const e1 = await lean1({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e1?.statusCode === 422 && /onchain-sql-lean sends one query/.test(e1.message) && /send it to onchain-sql,/.test(e1.message), "control: onchain-sql-lean's refusal is worded as before");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
