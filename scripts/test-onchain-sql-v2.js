// scripts/test-onchain-sql-v2.js
// Offline tests for onchain-sql-v2 and onchain-sql-lean-v2
// (src/tools/cdp-kit.js numberedSqlAnswer). No network, no real keys: a
// generated key and a stubbed fetch stand in for the query service, which
// sends 64-bit integer columns as JSON text and names no column types (as the
// live service answers), so the types come from a second query, the type
// read. Pins
//   - an integer-typed column (count(), UInt64, Nullable(Int64)) given as a
//     JSON number when it is a safe integer;
//   - a value past 2^53 - 1 kept as its exact text, its column named in
//     integersAsText;
//   - a column the service types as text (value, hashes) left as text, also
//     when every character is a digit;
//   - no column types for the rows: nothing read, columnTypesRead false;
//   - the type read: sent only after an answered query with integer text,
//     inside the call's budget, reading no rows; kept per query text; when
//     it fails or runs out of time the call answers 503 with Retry-After,
//     uncharged (never integers as text in place of numbers); a WITH query,
//     a query with a subquery (one level or two: the type read never runs
//     the buyer's query again) or a spent budget serve the rows as sent; the lean
//     tier sends the same one read and no more;
//   - the v1 routes' answers to the same replies unchanged, field for field;
//   - the catalog entries (onchain-sql-v2 at onchain-sql's price,
//     onchain-sql-lean-v2 at its own price for a query and a type read, wallet-only, metered,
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
ok(d2.price === d1.price && l1.price === kit.SQL_LEAN_PRICE && l2.price === kit.SQL_LEAN_V2_PRICE && l2.price !== l1.price, `onchain-sql-v2 sells at onchain-sql's price; onchain-sql-lean-v2 at its own price, not the v1 lean price (${d2.price}, ${l2.price})`);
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
// The stub answers as the live query service does (its quickstart, and the
// production answers of 2026-12-14): metadata and result only, no column
// types, a UInt64 as a JSON string. The types come from the type read, a
// second query the stub answers by its toTypeName aliases.
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
process.env.CDP_API_KEY_ID = "organizations/test/apiKeys/test";
process.env.CDP_API_KEY_SECRET = privateKey.export({ type: "pkcs8", format: "pem" });
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
kit._resetSqlPacerForTest(0);
kit._setSlowQueryGatewayMsForTest(40);
kit._setQueryHealthForTest(true);
const DATA = { metadata: { cached: false, executionTimeMs: 12, rowCount: 1 }, result: [{ txs: "123456", big: "340282366920938463463374607431768211455", value: "42" }] };
const TYPES = { txs: "UInt64", big: "UInt128", value: "String" };
// What the stub answers: `data` for the buyer's query, `types` (a name ->
// type map, or a function giving the reply) for the type read.
let data = () => J(200, DATA), types = TYPES;
let sent = [];
const isTypeRead = (q) => /\btoTypeName\(/.test(q);
globalThis.fetch = async (url, init = {}) => {
  const q = String(JSON.parse(init.body || "{}").sql || "");
  sent.push(q);
  if (!isTypeRead(q)) return data(q);
  if (typeof types === "function") return types(q, init);
  // The aliases name the keys by position, in the order the read lists them.
  const names = [...q.matchAll(/toTypeName\((?:anyLast\()?`((?:[^`]|``)*)`\)?\) AS (agent402_type_\d+)/g)].map((m) => [m[2], m[1].replace(/``/g, "`")]);
  return J(200, { metadata: { cached: false, rowCount: 1 }, result: [Object.fromEntries(names.map(([alias, k]) => [alias, types[k]]))] });
};
// Kept so a case that swaps in its own stub can put this one back.
const stubFetch = globalThis.fetch;
const fresh = () => { sent = []; kit._clearSqlTypeCacheForTest(); data = () => J(200, DATA); types = TYPES; };
const SQL = { sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" };

ok(!("schema" in DATA), "the stub sends no schema field, as the live service does not");

fresh();
const a2 = await v2(SQL);
ok(a2.rows[0].txs === 123456, `onchain-sql-v2: a count comes back a number from the service's text (${JSON.stringify(a2.rows[0].txs)})`);
ok(a2.rows[0].big === DATA.result[0].big && JSON.stringify(a2.integersAsText) === '["big"]', "onchain-sql-v2: a 128-bit value stays exact text, named in integersAsText");
ok(a2.rows[0].value === "42", "onchain-sql-v2: a column the service types String stays text, digits and all");
ok(a2.columnTypesRead === true && JSON.stringify(a2.integerColumns) === '["txs","big"]' && a2.complete === true && a2.rowCount === 1 && a2.maxRows === 1000, "onchain-sql-v2: the v1 fields are all there, and the integer columns are named");
ok(sent.length === 2 && !isTypeRead(sent[0]) && isTypeRead(sent[1]), `onchain-sql-v2: the buyer's query, then one type read (${sent.length} sent)`);
ok(/FROM \(SELECT \* FROM \(\nSELECT COUNT\(\*\) AS txs FROM base\.transactions WHERE block_number > 0 LIMIT 1\n\) LIMIT 0\)$/.test(sent[1]) && /toTypeName\(anyLast\(`txs`\)\) AS agent402_type_0/.test(sent[1]), `the type read wraps the buyer's query in LIMIT 0, so it reads no rows (${sent[1].slice(0, 90)}...)`);

// The types of one query text are kept: a polled query reads them once.
sent = [];
const again = await v2(SQL);
ok(again.rows[0].txs === 123456 && again.columnTypesRead === true && sent.length === 1, `onchain-sql-v2: the same query again reads its kept types, one query sent (${sent.length})`);
sent = [];
const leanKept = await lean2(SQL);
ok(leanKept.rows[0].txs === 123456 && leanKept.columnTypesRead === true && leanKept.maxRows === SQL_LEAN_MAX_ROWS && sent.length === 1, "onchain-sql-lean-v2: reads types kept from onchain-sql-v2's read of the same query, still one query sent");

// The lean tier sends the buyer's query once and, with no kept types, the
// same one type read as onchain-sql-v2.
fresh();
const b2 = await lean2(SQL);
ok(kit.SQL_LEAN_V2_TYPE_READS === 1 && sent.length === 2 && !isTypeRead(sent[0]) && isTypeRead(sent[1]) && b2.rows[0].txs === 123456 && b2.columnTypesRead === true && JSON.stringify(b2.integerColumns) === '["txs","big"]' && b2.maxRows === SQL_LEAN_MAX_ROWS, `onchain-sql-lean-v2: no kept types, one type read, a count as a number (${sent.length} sent, ${JSON.stringify(b2.rows[0].txs)})`);
sent = [];
const b2again = await lean2(SQL);
ok(b2again.rows[0].txs === 123456 && b2again.columnTypesRead === true && sent.length === 1, `onchain-sql-lean-v2: the same query again reads its kept types, one query sent (${sent.length})`);
// A refused type read: 503 with Retry-After, uncharged, the reason named.
const isTypeRefusal = (e) => e?.statusCode === 503 && e.columnTypesUnread === true && e.shed === true && e.charged === false && Number.isInteger(e.retryAfter) && e.retryAfter === kit.SQL_TYPE_READ_RETRY_AFTER_S && /column types could not be read/.test(e.message) && /Nothing was charged/.test(e.message);
fresh(); types = () => J(503, { errorMessage: "unavailable" });
const b2failed = await lean2(SQL).catch((x) => x);
ok(isTypeRefusal(b2failed) && sent.length === 2, `onchain-sql-lean-v2: a failed type read answers 503 with Retry-After, uncharged, and sends nothing more (${b2failed?.statusCode}, ${sent.length} sent)`);
fresh(); data = () => J(422, { errorMessage: "Syntax error" });
const b2refused = await lean2(SQL).catch((x) => x);
ok(b2refused?.statusCode === 422 && sent.length === 1, `onchain-sql-lean-v2: a refused buyer query sends no type read (${sent.length} sent)`);
// The documented exceptions sit side by side in the v2 descriptions: what
// cannot take a type read, a spent budget (onchain-sql-v2's alone: the lean
// tier always holds its one type read) and the 503 for a failed one.
{
  const full = def("onchain-sql-v2").description, lean = def("onchain-sql-lean-v2").description;
  const NEST = "a WITH query or a query with a subquery serves the rows as sent with columnTypesRead false.";
  const SPENT = "A call that uses its whole query budget, such as a solana.instructions day walk, may return integer columns as text with columnTypesRead false.";
  const REFUSED = "A failed or timed-out type read answers 503 with Retry-After and is not charged";
  ok(full.includes(`${NEST} ${REFUSED}`) && full.includes(SPENT) && full.indexOf(SPENT) > full.indexOf(REFUSED), "onchain-sql-v2's description states the WITH and nesting exception, the 503 for a failed type read, and the spent-budget exception beside them");
  ok(lean.includes(`${NEST} ${REFUSED}`) && !lean.includes(SPENT) && !/spent (?:query )?budget/.test(lean), "onchain-sql-lean-v2's description states the WITH and nesting exception and the 503, and no spent-budget exception it never meets");
}
ok(def("onchain-sql-lean-v2").description.includes("one more query inside the call's query budget") && def("onchain-sql-v2").description.includes("one more query inside the call's query budget") && !/sends no query beyond its one/.test(def("onchain-sql-lean-v2").description), "both v2 descriptions say the column types are read with one more query");

// The type read fails: the call answers 503 with Retry-After before
// settlement (uncharged), never the rows with integers as text.
for (const [label, reply] of [["refused 422", () => J(422, { errorMessage: "Unknown function toTypeName" })], ["a 503", () => J(503, { errorMessage: "unavailable" })], ["missing a column", () => J(200, { result: [{ agent402_type_0: "UInt64" }] })], ["no rows", () => J(200, { result: [] })]]) {
  fresh(); types = reply;
  const f = await v2(SQL).catch((x) => x);
  ok(isTypeRefusal(f) && sent.length === 2, `onchain-sql-v2: a type read ${label} answers 503 with Retry-After, uncharged (${f?.statusCode}, ${sent.length} sent)`);
}
{
  const { toolErrorFields } = await import("../src/tool-error-fields.js");
  fresh(); types = () => J(503, { errorMessage: "unavailable" });
  const f = await v2(SQL).catch((x) => x);
  const fields = toolErrorFields(f);
  ok(fields.reason === "column_types_unread" && fields.retryAfterSeconds === kit.SQL_TYPE_READ_RETRY_AFTER_S && fields.charged === false, `the refusal's answer names its reason, Retry-After and charged false (${JSON.stringify(fields)})`);
  const busy = toolErrorFields(Object.assign(new Error("x"), { statusCode: 503, retryAfter: 5 }));
  ok(!("reason" in busy), "control: another 503 names no column_types_unread reason");
}
fresh(); types = () => J(422, { errorMessage: "nope" });
await v2(SQL).catch(() => null); sent = []; types = TYPES;
const retried = await v2(SQL);
ok(retried.rows[0].txs === 123456 && retried.columnTypesRead === true && sent.length === 2, "a failed type read is not kept: the next call reads the types and answers numbers");

// The type read runs out of time: a reply slower than its bound, or no time
// left in the call for one. Both refuse 503, uncharged.
{
  // A reply that comes after 3 s unless the read's own signal ends it first.
  fresh(); types = (q, init) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(J(200, { result: [{ agent402_type_0: "UInt64", agent402_type_1: "UInt128", agent402_type_2: "String" }] })), 3_000);
    init?.signal?.addEventListener("abort", () => { clearTimeout(t); reject(init.signal.reason ?? new DOMException("aborted", "AbortError")); }, { once: true });
  });
  const { withBudgetCeiling, OPTIONAL_READ_FLOOR_MS } = await import("../src/upstream-deadline.js");
  // A run ceiling caps the handler's own budget: it leaves the type read
  // just over its 1 s floor, so the slow reply runs past its bound.
  const slow = await withBudgetCeiling(OPTIONAL_READ_FLOOR_MS + 1_500, () => v2(SQL)).catch((x) => x);
  ok(isTypeRefusal(slow) && sent.length === 2, `onchain-sql-v2: a type read past its time bound answers 503 with Retry-After, uncharged (${slow?.statusCode}, ${sent.length} sent)`);
  fresh();
  const noTime = await withBudgetCeiling(OPTIONAL_READ_FLOOR_MS + 200, () => v2(SQL)).catch((x) => x);
  ok(isTypeRefusal(noTime) && sent.length === 1, `onchain-sql-v2: no time left for the type read answers 503 with Retry-After, uncharged, and sends no type read (${noTime?.statusCode}, ${sent.length} sent)`);
}

// No integer-looking text in the rows: nothing to read, no second query.
fresh(); data = () => J(200, { result: [{ hash: "0xab", n: 5 }] });
const plain = await v2({ sql: "SELECT hash, n FROM base.transactions LIMIT 1" });
ok(sent.length === 1 && plain.columnTypesRead === false && plain.rows[0].n === 5 && plain.rows[0].hash === "0xab", "CONTROL: rows with no integer text send no type read");

// A refused buyer query sends no type read.
fresh(); data = () => J(422, { errorMessage: "Syntax error" });
const refused = await v2(SQL).catch((x) => x);
ok(refused?.statusCode === 422 && sent.length === 1, `a refused buyer query sends no type read (${sent.length} sent)`);

// One subquery level: no type read. The only type read that fits the
// service's two levels around it would run the buyer's query again (FROM (q)
// LIMIT 1), so a slow query would pass the read's bound and answer 503 after
// two metered queries, every time it is sent; the rows are served as sent.
fresh(); data = () => J(200, { result: [{ txs: "7" }] });
const ONE_LEVEL = "SELECT txs FROM (SELECT count() AS txs FROM base.blocks WHERE block_number > 0)";
const one = await v2({ sql: ONE_LEVEL });
ok(one.rows[0].txs === "7" && one.columnTypesRead === false && sent.length === 1, `a query nested one level sends no type read and is served as sent (${sent.length} sent: ${JSON.stringify(sent[1]?.slice(0, 60) ?? null)})`);
ok(kit.sqlTypeQuery(ONE_LEVEL, ["txs"]) === null && /\) LIMIT 0\)$/.test(kit.sqlTypeQuery("SELECT count() AS txs FROM base.blocks WHERE block_number > 0", ["txs"]) || ""), "the type query is written only in its LIMIT 0 form, for a query with no subquery (control: a plain query gets one)");
// A slow query nested one level (the engine takes past the type read's bound
// to run it): answered at once with its one query, never refused 503.
{
  fresh();
  const realData = data;
  data = () => new Promise((r) => setTimeout(() => r(J(200, { result: [{ txs: "123456" }] })), 50));
  const t0 = Date.now();
  const slow = await v2({ sql: ONE_LEVEL }).catch((x) => x);
  ok(slow?.rows?.[0]?.txs === "123456" && slow.columnTypesRead === false && sent.length === 1 && Date.now() - t0 < kit.SQL_TYPE_READ_MS, `a slow query nested one level is served with its one query, not refused after a second (${slow?.statusCode ?? 200}, ${sent.length} sent)`);
  data = realData;
}
fresh(); data = () => J(200, { result: [{ txs: "7" }] });
const two = await v2({ sql: "SELECT txs FROM (SELECT txs FROM (SELECT count() AS txs FROM base.blocks WHERE block_number > 0))" });
ok(two.rows[0].txs === "7" && two.columnTypesRead === false && sent.length === 1, "a query nested two levels deep sends no type read");
fresh(); data = () => J(200, { result: [{ txs: "7" }] });
const cte = await v2({ sql: "WITH t AS (SELECT count() AS txs FROM base.blocks WHERE block_number > 0) SELECT txs FROM t" });
ok(cte.rows[0].txs === "7" && cte.columnTypesRead === false && sent.length === 1, "a WITH query sends no type read (the grammar holds no CTE in a subquery)");

// The type query on its own: quoting and the names it will not send.
ok(/toTypeName\(anyLast\(`a``b`\)\) AS agent402_type_0/.test(kit.sqlTypeQuery("SELECT 1 AS `a``b`", ["a`b"]) || ""), "a backquote in a column name is doubled");
ok(kit.sqlTypeQuery("SELECT 1", ["a\\b"]) === null && kit.sqlTypeQuery("SELECT 1", ["agent402_type_0"]) === null && kit.sqlTypeQuery("SELECT 1", []) === null, "a backslash, an alias-like name or no columns: no type query");
ok(/toTypeName\(anyLast\(`count\(\)`\)\)/.test(kit.sqlTypeQuery("SELECT count() FROM base.blocks;", ["count()"]) || "") && !/;/.test(kit.sqlTypeQuery("SELECT count() FROM base.blocks;", ["count()"])), "an unaliased column is named as the service names it; a final ; is dropped");

control: {
  fresh();
  const a1 = await v1(SQL);
  ok(JSON.stringify(a1) === JSON.stringify({ rows: DATA.result, rowCount: 1, maxRows: 1000, returned: 1, matched: 1, complete: true, truncated: false }) && sent.length === 1, `control: onchain-sql answers the same reply exactly as before, one query (${JSON.stringify(a1).slice(0, 100)})`);
  fresh();
  const b1 = await lean1(SQL);
  ok(JSON.stringify(b1) === JSON.stringify({ rows: DATA.result, rowCount: 1, maxRows: SQL_LEAN_MAX_ROWS, returned: 1, matched: 1, complete: true, truncated: false }) && sent.length === 1, "control: onchain-sql-lean answers the same reply exactly as before, one query");
}

// A reply that does name its column types (schema.columns) is read as it is,
// with no type read.
fresh(); data = () => J(200, { ...DATA, schema: { columns: [{ name: "txs", type: "UInt64" }, { name: "big", type: "UInt128" }, { name: "value", type: "String" }] } });
const named = await v2(SQL);
ok(named.rows[0].txs === 123456 && named.columnTypesRead === true && sent.length === 1, "a reply that names its column types is read with no type read");

// A solana.instructions range read a day at a time spends the call's
// budget: no type read is left, and the rows are served as sent.
fresh();
data = (q) => (!/toDateTime\(/.test(q) ? new Promise((r) => setTimeout(() => r(J(502, { errorMessage: "Bad Gateway" })), 60)) : J(200, { result: [{ block_time: "2026-12-10 01:00:00", stack_height: "2", tx_id: "111" }] }));
const WALK = { sql: "SELECT block_time, stack_height, tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 2 DAY AND executing_account = 'x'" };
const w2 = await v2(WALK);
ok(w2.windowed?.by === "day" && w2.rows.length >= 2 && w2.columnTypesRead === false && w2.rows.every((r) => r.stack_height === "2") && sent.length === kit.SQL_QUERY_BUDGET && !sent.some(isTypeRead), `onchain-sql-v2: a day walk that spent the budget sends no type read (${sent.length} sent, ${JSON.stringify(w2.rows[0])})`);
sent = [];
const w1 = await v1(WALK);
ok(w1.windowed?.by === "day" && w1.rows.every((r) => r.stack_height === "2") && !("integerColumns" in w1), "control: onchain-sql's day walk answers as before");

// A result too large to send: the row-size measure runs (its own columns:
// n, big, maxRow) and finds no row over the limit, then the small re-run
// answers no rows. With no row to match, the measure's column types must not
// be read as the buyer's: they are never kept on the call.
const MEASURE = { result: [{ n: "0", big: "0", maxRow: "10" }], schema: { columns: [{ name: "n", type: "UInt64" }, { name: "big", type: "UInt64" }, { name: "maxRow", type: "UInt64" }] } };
// stubFetch (kept above) is put back after the measure checks below.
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
globalThis.fetch = stubFetch;

// The lean v2 refusal points at the v2 routes; v1's still at v1's.
fresh(); data = () => J(500, { errorMessage: "internal" });
const e2 = await lean2({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e2?.statusCode === 422 && /onchain-sql-lean-v2 sends one query/.test(e2.message) && /send it to onchain-sql-v2,/.test(e2.message), "onchain-sql-lean-v2: its refusal names itself and onchain-sql-v2");
fresh(); data = () => J(500, { errorMessage: "internal" });
const e1 = await lean1({ sql: "SELECT block_number FROM base.blocks" }).catch((x) => x);
ok(e1?.statusCode === 422 && /onchain-sql-lean sends one query/.test(e1.message) && /send it to onchain-sql,/.test(e1.message), "control: onchain-sql-lean's refusal is worded as before");

// A batch due to be charged after its first input times that input whole: its
// query and the type read behind it, and not what it waited for our pace.
{
  const batch = await import("../src/tools/batch-kit.js");
  const { armSettleFirst, markSettledFirst } = await import("../src/settle-first.js");
  const { requestTimingMiddleware } = await import("../src/request-timing.js");
  const { EventEmitter } = await import("node:events");
  const run = (slug, ceilingMs) => {
    batch.configureBatch({ catalog: { one: def(slug) } });
    let charged = 0;
    const headers = { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { network: "eip155:8453", maxTimeoutSeconds: 300 }, payload: { authorization: { validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300) } } })).toString("base64") };
    const req = { headers, get(n) { return headers[String(n).toLowerCase()]; }, header(n) { return this.get(n); } };
    armSettleFirst(req, { run: async () => { charged++; markSettledFirst(req, { result: {}, at: Date.now() }); } });
    const inputs = Array.from({ length: 20 }, (_, k) => ({ sql: `SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > ${k} LIMIT 1` }));
    return new Promise((done) => requestTimingMiddleware(() => "k")({ headers: {} }, new EventEmitter(), () => {
      batch.makeBatchHandler({ enabled: () => true, ceilingMs })({ slug, inputs }, req).then((x) => done({ x, charged }), (e) => done({ e, charged, ours: batch.batchRefusedByUs(req), counted: batch.batchInputsFailed(req) }));
    }));
  };
  globalThis.fetch = stubFetch; fresh(); kit._resetSqlPacerForTest(5, 1);
  data = async () => { await new Promise((r) => setTimeout(r, 900)); return J(200, DATA); };
  const slow = await run("onchain-sql-lean-v2", 7_000);
  ok(slow.charged === 0 && slow.e?.statusCode === 422 && /^The first input took (0\.9|1(\.\d)?) s/.test(slow.e.message), `a slow query with a quick type read behind it is not taken for a quick input (${slow.e?.statusCode}, charged ${slow.charged}: ${String(slow.e?.message).slice(0, 40)})`);
  // Two queries an input: what cannot be sent in time is refused before any charge, whether or not the pace was known.
  for (const known of [false, true]) {
    fresh(); kit._resetSqlPacerForTest(250, 1);
    if (known) await run("onchain-sql-lean", 9_000);
    const two = await run("onchain-sql-lean-v2", 9_000), n2 = sent.length;
    ok(two.charged === 0 && two.counted && !two.ours && two.e?.statusCode === 422 && /^These 20 inputs do not fit the time/.test(two.e.message), `an input that takes two queries is planned for as two (${two.e?.statusCode}, charged ${two.charged}, ${n2} sent)`);
  }
  // Control: one query an input at that rate is served.
  fresh(); kit._resetSqlPacerForTest(250, 1);
  const one = await run("onchain-sql-lean", 9_000);
  ok(one.charged === 1 && one.x?.complete === true, `control: the same batch at one query an input is served (${one.x ? "served" : one.e?.message})`);
  // Its slot comes 1.5 s on.
  fresh(); kit._resetSqlPacerForTest(1_500, 1); await kit.takeQuerySlot(1_000);
  const slot = await run("onchain-sql-lean", 6_000);
  ok(slot.charged === 0 && slot.e?.statusCode === 503 && /^This server was busy/.test(slot.e.message), `what it waited for its slot is ours (${slot.e?.statusCode}: ${String(slot.e?.message).slice(0, 40)})`);
  // Every place is taken for 1.5 s: before the query, then before its type read.
  const takeAll = async () => { const held = []; for (let p; (p = await kit.takeBuyerPlace(0));) held.push(p); return held; };
  const giveBack = (held) => setTimeout(() => held.forEach((p) => kit.releaseBuyerPlace(p)), 1_500);
  for (const slug of ["onchain-sql-lean", "onchain-sql-lean-v2"]) {
    fresh(); kit._resetSqlPacerForTest(5, 1);
    let held = [];
    if (slug === "onchain-sql-lean") giveBack(held = await takeAll());
    else data = async () => {
      if (!held.length) {
        held = await takeAll();
        kit.takeBuyerPlace(1_000).then((p) => p && held.push(p)); // the query's own place, when it is done
        giveBack(held);
      }
      return J(200, DATA);
    };
    const placed = await run(slug, 6_000);
    ok(held.length > 0 && placed.charged === 0 && placed.e?.statusCode === 503 && /^This server was busy/.test(placed.e.message), `and so is what ${slug} waited for a place (${placed.e?.statusCode}: ${String(placed.e?.message).slice(0, 40)})`);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
