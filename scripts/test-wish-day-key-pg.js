// The demand board on a REAL Postgres: the caller key of a day (src/wish-day-key.js)
// is shared, survives a restart, is dropped with its table once the day is over, and
// is in no backup or export; the codes an earlier permanent key made are replaced in
// the stream and the file with every count kept; a wording is removed from both.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
const { schema } = requireTestPg({ label: "test-wish-day-key-pg" });
process.env.WISH_CALLER_SALT = "a-permanent-key";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const logged = [];
for (const k of ["log", "warn", "error"]) { const real = console[k]; console[k] = (...a) => { logged.push(a.join(" ")); real(...a); }; }
const DIR = mkdtempSync(join(tmpdir(), "wish-day-key-pg-"));
const FILE = join(DIR, "wishes.jsonl");
process.env.WISH_FILE = FILE;
const DAY = 86_400_000, HOUR = 3_600_000, now = Date.now();
const old = ["a1", "b2", "c3"].map((x) => x.repeat(6));
const at = now - 200 * DAY;
const lines = [
  { type: "rollup", ts: at, before: at, clusters: {} },
  { need: "Sharpen a pencil", source: "api", ts: now - 3 * HOUR, caller: old[0] }, { need: "sharpen a pencil", source: "mcp", ts: now - 2 * HOUR, caller: old[0] },
  { need: "sharpen a pencil", source: "find-miss", ts: now - HOUR, caller: old[1] }, { need: "sharpen a knife", source: "api", ts: now - HOUR, caller: old[1], context: "zzcontext" }, { need: "sharpen a knife", source: "api", ts: now - HOUR, caller: old[2] },
  { need: "no caller here", source: "api", ts: now - HOUR }, { type: "threshold", key: "sharpen a knife", ts: now - HOUR },
];
writeFileSync(FILE, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

const sdb = await import("../src/state-db.js");
const wish = await import("../src/wish.js");
const { callerCode, tickDayKeys, __forgetDayKeysForTest } = await import("../src/wish-day-key.js");
const q = (t, p) => sdb.stateQuery(t, p);
const keySchema = `${schema}_day`;
const tables = async () => (await q("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY 1", [keySchema])).rows.map((r) => r.table_name);
const stream = async () => (await q(`SELECT body, line_key FROM ${schema}.log_lines WHERE stream = 'wishes' ORDER BY id`)).rows;
const real = Date.now;
try {
  ok(await wish.wishStoreReady(), "the board loads");
  // --- the earlier codes ---
  const rows = await stream(), text = readFileSync(FILE, "utf8");
  ok(rows.length === lines.length && !old.some((c) => JSON.stringify(rows).includes(c) || text.includes(c)), "no code the permanent key made is left in the stream or the file");
  const board = wish.getWishesAggregate({ detailed: true }).clusters;
  const of = (t) => board.find((c) => c.text === t);
  ok(of("sharpen a pencil").callers === 2 && of("sharpen a knife").callers === 2 && of("no caller here").callers === 0 && wish.asksOf(["sharpen a pencil", "sharpen a knife"]).callers === 3, "every caller count is what it was, across wordings too");
  ok(JSON.stringify(rows.map((r) => r.body.caller)) === JSON.stringify(text.split("\n").filter(Boolean).map((l) => JSON.parse(l).caller)), "the stream and the file hold the same new codes");
  await q(`INSERT INTO ${schema}.log_lines (stream, body, line_key) VALUES ('wishes', $1::jsonb, 'made-from-the-old-line')`, [JSON.stringify(lines[1])]);
  await wish.rotateWishes({ now });
  ok(!JSON.stringify(await stream()).includes(old[0]) && !JSON.stringify(await stream()).includes("made-from-the-old-line"), "a line an earlier build writes during a deploy is replaced at the next rotation, with its line key");

  // --- the key ---
  const day = (ms) => `k_${new Date(ms).toISOString().slice(0, 10).replace(/-/g, "")}`;
  const noon = Date.parse(`${new Date(now + 2 * DAY).toISOString().slice(0, 10)}T12:00:00Z`);
  Date.now = () => noon;
  const servers = await Promise.all([1, 2, 3, 4].map((i) => import(`../src/wish-day-key.js?server=${i}`)));
  await Promise.all(servers.map((s) => s.tickDayKeys()));
  const both = servers.map((s) => s.callerCode("203.0.113.9"));
  ok(new Set(both).size === 1 && both[0], "servers that meet at a new day settle on one key");
  await tickDayKeys();
  const code = callerCode("203.0.113.9");
  ok(/^[0-9a-f]{16}$/.test(code), "a code is made with the day's key");
  __forgetDayKeysForTest();
  ok(callerCode("203.0.113.9") === null, "a key not read yet gives no code, and no permanent key stands in");
  await tickDayKeys();
  ok(callerCode("203.0.113.9") === code, "another server, or a restart, reads the same key that day");
  const key = (await q(`SELECT key FROM ${keySchema}.${day(noon)}`)).rows[0].key;
  ok(/^[0-9a-f]{64}$/.test(key) && (await q("SELECT relpersistence AS p FROM pg_class WHERE oid = $1::regclass", [`${keySchema}.${day(noon)}`])).rows[0].p === "u", "the key is in an unlogged table");
  // --- in no backup and no export ---
  const { stageStateTables } = await import("../src/backup.js");
  const staged = join(DIR, "staged");
  (await import("node:fs")).mkdirSync(staged);
  const st = await stageStateTables(staged);
  const bytes = readdirSync(staged).map((f) => { const b = readFileSync(join(staged, f)); try { return gunzipSync(b).toString("utf8"); } catch { return b.toString("utf8"); } }).join("\n");
  ok(st.tables.some((t) => (t.table || t.name || t) === "log_lines") && bytes.includes("sharpen a pencil") && !bytes.includes(key) && !/\bk_\d{8}\b/.test(bytes), "the nightly backup holds the board and neither the key nor its table");
  const { exportState } = await import("./state-export.js");
  const out0 = join(DIR, "export");
  await exportState(out0);
  const all = readdirSync(out0, { recursive: true }).map((f) => { try { return readFileSync(join(out0, String(f)), "utf8"); } catch { return ""; } }).join("\n");
  ok(all.includes("sharpen a pencil") && !all.includes(key), "an export holds the board and not the key");

  // --- its end ---
  const midnight = Date.parse(`${new Date(noon + DAY).toISOString().slice(0, 10)}T00:00:00Z`);
  Date.now = () => midnight + 4 * 60_000; await tickDayKeys();
  ok((await tables()).includes(day(noon)), "the few minutes at the day change are allowed");
  Date.now = () => midnight + 6 * 60_000; await tickDayKeys();
  ok(!(await tables()).includes(day(noon)) && callerCode("203.0.113.9", noon) === null, "then the table of the day that ended is dropped, and its codes cannot be made again");
  // The key schema cannot be read: the request is kept without a code.
  await q(`ALTER SCHEMA ${keySchema} RENAME TO ${keySchema}_x`);
  await q(`CREATE SCHEMA ${keySchema}`); await q(`CREATE VIEW ${keySchema}.${day(Date.now())} AS SELECT 'not a key'::text AS key`);
  __forgetDayKeysForTest(); await tickDayKeys();
  ok(callerCode("203.0.113.9") === null, "with the day's key unreadable there is no code");
  const kept = wish.recordWish({ need: "whittle a spoon", source: "find-miss", ip: "203.0.113.9" });
  await wish.wishFlush();
  const line = (await stream()).map((r) => r.body).find((b) => b.need === "whittle a spoon");
  ok(kept.recorded === true && line && !line.caller, "and the request is recorded without one");
  await q(`DROP SCHEMA ${keySchema} CASCADE`); await q(`ALTER SCHEMA ${keySchema}_x RENAME TO ${keySchema}`);
  ok(!logged.some((l) => l.includes(key)), "no key is logged");
  Date.now = real;

  // --- a wording removed ---
  const before = wish.getWishesAggregate();
  const out = await wish.removeWording("Sharpen a  KNIFE");
  const left = JSON.stringify(await stream()) + readFileSync(FILE, "utf8");
  ok(out.removed === 3 && !/sharpen a knife|zzcontext/i.test(left) && /sharpen a pencil/i.test(left), `removal by wording deletes its lines, context and threshold mark from the stream and the file (${out.removed})`);
  const after = wish.getWishesAggregate();
  ok(after.totalWishes === before.totalWishes && after.distinctClusters === before.distinctClusters, "its counts stay under the keyed hash");
  ok(wish.recordWish({ need: "sharpen a knife", source: "api", ip: "203.0.113.9" }).recorded === true && wish.getWishesAggregate().totalWishes === after.totalWishes + 1, "sent again it is counted and answered as any other");
  wish.__testReset(); await wish.wishStoreReady(); await wish.wishFlush();
  ok(wish.wordingMark("sharpen a knife") === "gone" && !/sharpen a knife/i.test(JSON.stringify(await stream()) + readFileSync(FILE, "utf8")), "still so after a restart, and its words were not kept");
  ok(wish.getWishesAggregate().totalWishes === after.totalWishes + 1, "the count is kept across the restart");
  await wish.markWording("sharpen a pencil", "ok");
  wish.__testReset(); await wish.wishStoreReady();
  await wish.rotateWishes({ now: now + 400 * DAY });
  ok(wish.wordingMark("sharpen a pencil") === "ok" && wish.wordingMark("sharpen a knife") === "gone", "decisions survive a restart and a rotation that deletes every line");
  await q(`INSERT INTO ${schema}.log_lines (stream, body) VALUES ('wishes', $1::jsonb)`, [JSON.stringify({ type: "mark", h: wish.clusterHash("whittle a spoon"), state: "hold", ts: now })]);
  await wish.refreshMarks();
  ok(wish.wordingMark("whittle a spoon") === "hold", "a decision made on another server is read");
} finally {
  Date.now = real;
  await q(`DROP SCHEMA IF EXISTS ${keySchema} CASCADE`).catch(() => {});
  await sdb.__dropStateSchema().catch(() => {});
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`\ntest-wish-day-key-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
