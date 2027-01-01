// scripts/state-export.js: the way back to file mode. A volume-shaped
// fixture is imported by the stores, more rows land in the database only
// (the interval a rollback would otherwise lose), the database is exported to
// an empty directory, and the files are checked against it: row for row (the
// ledger checksum), count for count (the migration verifier), the money
// figures the ledgers' own file-mode readers print against their database
// readers, and a file-mode boot of every store on the exported directory.
// Requires STATE_DATABASE_URL (CI fails without it).
import { spawnSync } from "node:child_process";
import { childJson } from "./lib/child-json.js";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { requireTestPg } from "./lib/test-pg.js";
const { url, schema: S } = requireTestPg({ label: "test-state-export-pg" });
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "state-export-"));
const data = join(DIR, "data"), out = join(DIR, "out"), empty = join(DIR, "empty");
mkdirSync(empty);
const fileEnv = { ...process.env, FREE_MODE: "true" }; delete fileEnv.STATE_DATABASE_URL; delete fileEnv.STATE_DB_SCHEMA;
const dbEnv = { ...process.env, STATE_DB_SCHEMA: S, FREE_MODE: "true" };
const run = (args, env = dbEnv) => spawnSync(process.execPath, args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const c = new pg.Client({ connectionString: url });
try {
  ok(run(["scripts/lib/state-fixture.mjs", "seed", data], fileEnv).status === 0, "fixture written in file mode");
  ok(run(["scripts/lib/state-stores.mjs", "boot", data]).status === 0, "the stores import the fixture");
  await c.connect();
  // Rows only the database holds: written after the volume stopped being read.
  await c.query(`INSERT INTO ${S}.sales (ts, slug, price_usd, rail, network, payer, tx, internal) SELECT 1760000000000 + g, 'after-' || g, 0.000123456 * g, 'x402', 'base', '0xafter' || g, '0xaftertx' || g, 0 FROM generate_series(1, 5) g`);
  await c.query(`INSERT INTO ${S}.refunds (evidence, slug, network, payer, price_usd, http_status, synthetic, created_at, status, paid_tx, resolved_at) VALUES ('0xafter-r1', 'after', 'base', '0xp', 0.0042, 502, 0, 1760000000001, 'owed', NULL, NULL), ('0xafter-r2', 'after', 'base', '0xp', 0.0043, 502, 0, 1760000000002, 'paid', '0xpaidafter', 1760000000003)`);
  await c.query(`INSERT INTO ${S}.documents (name, body) VALUES ('followups.json', '{"seqs": {"a": 9007199254740993}}'::jsonb), ('email-status.json', '"bare"'::jsonb)`);
  await c.query(`INSERT INTO ${S}.records (collection, id, body) VALUES ('credits', 'k_after', '{"balanceMicro": 9007199254740993}'::jsonb)`);
  await c.query(`INSERT INTO ${S}.log_lines (stream, body) VALUES ('outbound-spend', '{"usd": 0.5, "tx": "0xafter"}'::jsonb)`);
  // A seller stored as a header and parts (src/index-parts.js): the export writes it as one assembled line.
  const PARTED = "https://parted.example", H1 = "a".repeat(40), H2 = "b".repeat(40);
  await c.query(`INSERT INTO ${S}.records (collection, id, body) VALUES ('x402-index', $1, $2::jsonb), ('x402-index-parts', $3, $4::jsonb), ('x402-index-parts', $5, $6::jsonb)`,
    [PARTED, JSON.stringify({ manifest: { name: "Parted" }, fetchedAt: 7, error: null, source: "crawl", history: [], paywall: null, discoveryPath: null, parts: { tools: 3, size: 2000, hashes: [H1, H2] }, contentHash: "x" }),
      `${PARTED}#${H1}`, JSON.stringify({ origin: PARTED, hash: H1, tools: [{ route: "/a" }, { route: "/b" }] }), `${PARTED}#${H2}`, JSON.stringify({ origin: PARTED, hash: H2, tools: [{ route: "/c" }] })]);
  // The referral book stored as a head and one row per entry (src/json-rows-document.js): exported as one whole body.
  await c.query(`INSERT INTO ${S}.documents (name, body) VALUES ('referral-settlements', '{"resolved": [], "forgiven": []}'::jsonb)`);
  await c.query(`INSERT INTO ${S}.records (collection, id, body) VALUES ('referral-settlements.rows', 'entries:k1', '{"v": 2, "b": {"key": "k1", "state": "charged-undelivered"}}'::jsonb), ('referral-settlements.rows', 'sold:k0', '{"v": 1, "b": {"tx": "0x1"}}'::jsonb)`);

  const ex = run(["scripts/state-export.js", "--out", out]);
  ok(ex.status === 0 && !/UNMAPPED/.test(ex.stdout), `the export runs with every table mapped${ex.status ? ` (${(ex.stderr || ex.stdout).slice(-400)})` : ""}`);
  // A sale's sale_uid is the database's own dedupe id (the file shape never
  // held it): listed in the store registry, so the export leaves it out quietly.
  ok(!/note: sales columns[^\n]*sale_uid/.test(ex.stdout), `the export does not report sale_uid as a dropped column (${(ex.stdout.match(/note: sales[^\n]*/) || ["no note"])[0]})`);
  const again = run(["scripts/state-export.js", "--out", out]);
  ok(again.status === 1 && /not empty/.test(again.stderr), "a non-empty --out is refused without --force");

  const cs = run(["scripts/state-ledger-checksum.js", "--data", out, "--json"]);
  let csr = []; try { csr = JSON.parse(cs.stdout); } catch { /* reported below */ }
  ok(cs.status === 0 && csr.length >= 15 && csr.every((r) => r.equal), `every money ledger in the export equals its table row for row (${csr.filter((r) => !r.equal).map((r) => r.name).join(", ") || csr.length + " compared"})`);
  ok(csr.find((r) => r.name === "sales.sales")?.rowsFile === 605 && csr.find((r) => r.name === "refunds.refunds")?.rowsFile === 262, "the rows written after the import are in the files");
  const vf = run(["scripts/state-migration-verify.js", "--data", out]);
  ok(vf.status === 0, `the migration verifier finds every store's count equal${vf.status ? `:\n${vf.stdout.split("\n").filter((l) => /\sNO\s/.test(l)).join("\n")}` : ""}`);
  ok(readFileSync(join(out, "followups.json"), "utf8").includes("9007199254740993") && JSON.parse(readFileSync(join(out, "email-status.json"), "utf8")) === "bare", "documents are written exactly, bare strings and big numbers included");
  ok(readFileSync(join(out, "credits", "k_after.json"), "utf8").includes("9007199254740993"), "a credit record keeps a balance above 2^53 exactly");
  const ndLines = readFileSync(join(out, "x402-index-cache.ndjson"), "utf8").trim().split("\n");
  ok(ndLines.length === 7, `the crawl cache has its header line and every origin (${ndLines.length} lines)`);
  const partedLine = ndLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((e) => Array.isArray(e) && e[0] === PARTED);
  ok(partedLine && partedLine[1].tools?.map((t) => t.route).join() === "/a,/b,/c" && !("parts" in partedLine[1]) && partedLine[1].manifest?.name === "Parted", "a seller stored in parts is exported as one assembled line");
  ok(!readdirSync(out).includes("x402-index-parts"), "the part rows get no directory of their own");
  const bookOut = JSON.parse(readFileSync(join(out, "referral-settlements"), "utf8"));
  ok(bookOut.entries?.k1?.state === "charged-undelivered" && bookOut.sold?.k0?.tx === "0x1" && Array.isArray(bookOut.resolved) && !readdirSync(out).includes("referral-settlements.rows"), "the referral book's rows are exported folded into its one document, with no directory of their own");

  // The money figures: file-mode readers on the export against the database,
  // both read at one instant (the children run seconds apart, and the figures
  // are windows and ages counted back from now: scripts/lib/cutover-summary.mjs).
  const AT = String(Date.now());
  const summary = (mode, at = AT) => {
    const env = mode === "file"
      ? { ...fileEnv, CUTOVER_NOW_MS: at, CUTOVER_MODE: "file", SALES_LEDGER_DB: join(out, "agent402-sales.db"), REFUND_DB_DIR: out, DECIDE_LEDGER_DB: join(out, "agent402-decide.db") }
      : { ...dbEnv, CUTOVER_NOW_MS: at, CUTOVER_MODE: "pg", CUTOVER_KEEP_SCHEMA: "1", SALES_LEDGER_DB: join(empty, "agent402-sales.db"), REFUND_DB_DIR: empty, DECIDE_LEDGER_DB: join(empty, "agent402-decide.db") };
    const r = run(["scripts/lib/cutover-summary.mjs", "with-decide"], env);
    try { const j = childJson(r.stdout); delete j.mode; return j; } catch { return { error: r.stderr.slice(-300) }; }
  };
  const fileFig = summary("file"), dbFig = summary("pg");
  ok(fileFig.at === Number(AT) && dbFig.at === Number(AT), `both modes read their figures at the one instant the test named (${fileFig.at}, ${dbFig.at})`);
  ok(!fileFig.error && fileFig.rows?.sales === 605 && fileFig.refunds?.count === 262, `file mode on the export reads every sale and refund (${JSON.stringify(fileFig.rows || fileFig.error)})`);
  ok(JSON.stringify(fileFig) === JSON.stringify(dbFig), `counts and money totals equal in both modes${JSON.stringify(fileFig) === JSON.stringify(dbFig) ? "" : `:\n  file ${JSON.stringify(fileFig).slice(0, 400)}\n  db   ${JSON.stringify(dbFig).slice(0, 400)}`}`);
  // CONTROL: the instant is part of the figures. The same export read an hour
  // later gives other figures, so two reads a moment apart could differ too.
  const laterFig = summary("file", String(Number(AT) + 3_600_000));
  delete laterFig.at;
  ok(!laterFig.error && JSON.stringify(laterFig) !== JSON.stringify({ ...fileFig, at: undefined }), "control: the same export read an hour later gives other figures (an age or a window moved), which is why both modes are read at one instant");

  // Every store boots in file mode on the export, and the boot changes no ledger row.
  const boot = run(["scripts/lib/state-stores.mjs", "boot", out], fileEnv);
  ok(boot.status === 0, `every store boots in file mode on the exported directory${boot.status ? ` (${boot.stderr.slice(-300)})` : ""}`);
  const after = run(["scripts/state-ledger-checksum.js", "--data", out]);
  ok(after.status === 0, "after the file-mode boot every ledger still equals the database");
  // A table with no file shape is never dropped silently.
  await c.query(`CREATE TABLE ${S}.unknown_store (k TEXT PRIMARY KEY)`);
  await c.query(`INSERT INTO ${S}.unknown_store VALUES ('a')`);
  await c.query(`INSERT INTO ${S}.log_lines (stream, body) VALUES ('unknown-stream', '{}'::jsonb)`);
  const un = run(["scripts/state-export.js", "--out", join(DIR, "out2")]);
  ok(un.status === 1 && /UNMAPPED: table unknown_store/.test(un.stdout) && /UNMAPPED: log stream unknown-stream/.test(un.stdout), "an unmapped table or stream is named and fails the export");
} finally {
  await c.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`).catch(() => {});
  await c.end().catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
