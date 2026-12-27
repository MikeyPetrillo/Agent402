// The decide service against a REAL Postgres: migrations applied once even
// when two boots race, vectors written in batched statements (not one UPDATE
// per row), and a long statement cut off by the pool's statement timeout.
//
// Needs a throwaway database (it creates and drops the decide_* tables):
//   DECIDE_TEST_PG_URL=postgres://user@127.0.0.1:5433/decide_test node scripts/test-decide-pg.js
// Without it the test says so and exits 0, EXCEPT under CI, where a missing
// database is a failure (a skipped integration test is not coverage).

import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import pg from "pg";
import { migrate, MIGRATIONS } from "../services/decide/migrations.js";
import { PgToolStore } from "../services/decide/tool-store.js";
import { syncIndex } from "../services/decide/sync.js";
import { ToolIndex } from "../services/decide/tool-index.js";

const URL_ = process.env.DECIDE_TEST_PG_URL || "";
if (!URL_) {
  if (process.env.CI) { console.error("FAIL: DECIDE_TEST_PG_URL is not set under CI"); process.exit(1); }
  console.log("SKIP: set DECIDE_TEST_PG_URL to a throwaway Postgres to run this test");
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };
const mk = () => new pg.Pool({ connectionString: URL_, max: 5, statement_timeout: 1500 });

const admin = mk();
// ---- retention: decisions and feedback older than 30 days are pruned ----
{
  const pool = mk();
  await migrate(pool);
  const { PgDecisionStore } = await import("../services/decide/decision-store.js");
  const store = new PgDecisionStore(pool);
  await pool.query("INSERT INTO decide_decisions (id, created_at, task, depth, result) VALUES ('old', now() - interval '31 days', 't', 'plan', '{}'::jsonb), ('new', now(), 't', 'plan', '{}'::jsonb) ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO decide_decision_steps (decision_id, step, role, tool_id, seller, first_party) VALUES ('old', 1, 'primary', 'x', 's', true) ON CONFLICT DO NOTHING");
  await pool.query("INSERT INTO decide_feedback (decision_id, step, outcome, created_at) VALUES ('old', 1, 'ok', now() - interval '31 days'), ('new', 1, 'ok', now())");
  const r = await store.prune(30);
  const left = (await pool.query("SELECT id FROM decide_decisions ORDER BY id")).rows.map((x) => x.id);
  const steps = (await pool.query("SELECT count(*)::int AS n FROM decide_decision_steps WHERE decision_id = 'old'")).rows[0].n;
  const fb = (await pool.query("SELECT decision_id FROM decide_feedback")).rows.map((x) => x.decision_id);
  ok(r.decisions === 1 && left.includes("new") && !left.includes("old") && steps === 0 && fb.join() === "new", `prune drops decisions (and their steps) and feedback older than 30 days (${JSON.stringify(r)})`);
  await pool.end();
}

// ---- plan shapes: saved with the decision, text-free, and kept past the prune ----
{
  const pool = mk();
  await migrate(pool);
  const { PgDecisionStore } = await import("../services/decide/decision-store.js");
  const { planShape } = await import("../src/decide/plan-shape.js");
  const store = new PgDecisionStore(pool);
  const tool = { id: "t1", slug: "hash", seller: "agent402", firstParty: true };
  const plan = [{ step: 1, purpose: "hash the private words", tool, fallbacks: [], dependsOn: [], score: 0.9 }];
  const shape = planShape(plan, { gaps: [], categories: ["crypto"] });
  await store.save({ decisionId: "dshape", task: "hash the private words", depth: "plan", confidence: 0.9, plan, gaps: [] }, { plannerVersion: "pv_test00000001", shape, synthetic: true });
  const got = await store.getShape("dshape");
  ok(got && got.shapeKey === shape.shapeKey && got.plannerVersion === "pv_test00000001" && got.synthetic === true && got.stepCount === 1 && got.slugs[0] === "hash", "the shape row is written with the decision");
  const row = (await pool.query("SELECT * FROM decide_plan_shapes WHERE decision_id = 'dshape'")).rows[0];
  ok(!/private words/.test(JSON.stringify(row)), "the shape row holds no task text");
  const dv = (await pool.query("SELECT planner_version, synthetic FROM decide_decisions WHERE id = 'dshape'")).rows[0];
  ok(dv.planner_version === "pv_test00000001" && dv.synthetic === true, "the decision row carries the planner version and the own-traffic flag");
  await store.save({ decisionId: "dreplan", task: "hash the words", depth: "quick", confidence: 0.9, plan, gaps: [] }, { constraints: { maxBudgetUsd: 0.05, excludeSellers: ["x.example"] }, plannerVersion: "pv_test00000001" });
  const back = await store.get("dreplan");
  ok(back?.result?.task === "hash the words" && back.result.depth === "quick" && back.constraints?.maxBudgetUsd === 0.05 && back.constraints.excludeSellers?.[0] === "x.example", "a stored decision reads back with its task, depth and constraints (what a re-plan plans from)");
  await pool.query("UPDATE decide_decisions SET created_at = now() - interval '31 days' WHERE id = 'dshape'");
  await store.prune(30);
  const gone = (await pool.query("SELECT 1 FROM decide_decisions WHERE id = 'dshape'")).rows.length;
  ok(gone === 0 && (await store.getShape("dshape"))?.shapeKey === shape.shapeKey, "the 30-day prune drops the decision (its text) and keeps its shape");
  await pool.end();
}

await admin.query("DROP TABLE IF EXISTS decide_decision_steps, decide_decisions, decide_tools, decide_feedback, decide_tool_reliability, decide_plan_shapes, decide_migrations CASCADE");

// ---- two boots racing migrate(): each migration applied exactly once ----
{
  const a = mk(), b = mk();
  const results = await Promise.allSettled([migrate(a), migrate(b)]);
  ok(results.every((r) => r.status === "fulfilled"), `two concurrent migrate() calls both succeed (${results.map((r) => r.status).join(", ")})`);
  const { rows } = await admin.query("SELECT id FROM decide_migrations ORDER BY id");
  ok(rows.map((r) => r.id).join() === MIGRATIONS.map((m) => m.id).join(), `every migration recorded once (${rows.map((r) => r.id).join()})`);
  const cols = await admin.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'decide_decisions' AND column_name = 'cost'");
  ok(cols.rows.length === 1, "migration 3 added the cost column");
  const pv = await admin.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'decide_decisions' AND column_name IN ('planner_version', 'synthetic')");
  const shp = await admin.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'decide_plan_shapes'");
  ok(pv.rows.length === 2 && shp.rows.length === 1, "migration 4 added the planner version, the flag and the shapes table");
  await a.end(); await b.end();
}

// ---- batched vector writes ----
{
  const pool = mk();
  let statements = 0;
  const counting = { query: (...args) => { statements++; return pool.query(...args); } };
  const store = new PgToolStore(counting);
  const rows = Array.from({ length: 1200 }, (_, i) => ({ id: `t${i}`, contentHash: `h${i}`, name: `t${i}` }));
  await store.upsert(rows);
  statements = 0;
  const vec = new Int8Array(512).fill(3);
  await store.setVectors(rows.map((r) => ({ id: r.id, hash: r.contentHash, vec })));
  ok(statements === 3, `1,200 vectors written in ${statements} statements (batches of 500), not 1,200`);
  const { rows: r } = await pool.query("SELECT COUNT(*)::int AS n FROM decide_tools WHERE embedded_hash = content_hash AND octet_length(embedding) = 512");
  ok(r[0].n === 1200, `every vector stored against its content hash (${r[0].n})`);
  const loaded = [];
  await store.load((row, v) => loaded.push(v));
  ok(loaded.length === 1200 && loaded.every((v) => v && v.length === 512 && v[0] === 3), "vectors read back intact");
  await pool.end();
}

// ---- the boot load has a longer statement limit of its own, and nothing else does ----
{
  const pool = mk();
  // Every read of the table now takes 2 s, past this pool's 1.5 s limit.
  await admin.query("ALTER TABLE decide_tools RENAME TO decide_tools_kept");
  await admin.query("CREATE VIEW decide_tools AS SELECT * FROM decide_tools_kept WHERE (SELECT true FROM pg_sleep(2))");
  const store = new PgToolStore(pool);
  const read = async (limits) => { const ids = []; let err = null; try { await store.load((row) => ids.push(row.id), limits); } catch (e) { err = e; } return { ids, err }; };
  const plain = await read();
  ok(/statement timeout/i.test(plain.err?.message || ""), "CONTROL: under the pool's limit the slow load is cut off");
  const own = await read({ statementMs: 10_000, tries: 1, totalMs: 60_000 });
  ok(!own.err && own.ids.length === 1200 && new Set(own.ids).size === 1200, `under its own limit the same load finishes, each row once (${own.err?.message || own.ids.length})`);
  const limits = new Set();
  const held = await Promise.all(Array.from({ length: 5 }, () => pool.connect()));
  for (const c of held) { limits.add((await c.query("SHOW statement_timeout")).rows[0].statement_timeout); c.release(); }
  ok(limits.size === 1 && limits.has("1500ms"), `every pool connection keeps the pool's limit afterwards (${[...limits].join()})`);
  const cut = await read({ statementMs: 1_200, tries: 2, totalMs: 60_000 });
  ok(/statement timeout/i.test(cut.err?.message || "") && cut.ids.length === 0, "the load's own limit is enforced, and its tries end");
  await admin.query("DROP VIEW decide_tools");
  await admin.query("ALTER TABLE decide_tools_kept RENAME TO decide_tools");

  // boot() reads the index under those limits (stopped there, before it listens).
  process.env.DECIDE_DATABASE_URL = URL_;
  const { boot, state, BOOT_LOAD, BOOT_MS } = await import("../services/decide/server.js");
  const load = PgToolStore.prototype.load;
  let passed = null;
  PgToolStore.prototype.load = async (_onRow, l) => { passed = l; throw new Error("stop here"); };
  let stopped = null;
  try { await boot(); } catch (e) { stopped = e; }
  PgToolStore.prototype.load = load;
  ok(stopped?.message === "stop here" && passed?.statementMs === BOOT_LOAD.statementMs && passed.tries === BOOT_LOAD.tries && passed.totalMs === Infinity && BOOT_MS > 0, `the service boots with the load's own limits for each page and none on the whole load, and a load that fails while it is waited for fails the boot (${JSON.stringify(passed)}, total ${passed?.totalMs})`);
  ok(BOOT_LOAD.statementMs > 15_000 && BOOT_LOAD.tries > 1, "longer than the pool's 15 s, and tried again");
  ok((await state.pool.query("SHOW statement_timeout")).rows[0].statement_timeout === "15s", "the service's other statements stay at 15 s");
  await state.pool.end();
  await pool.end();
}

// ---- the whole process listens or fails inside its bound; a slow load is waited for, then loaded behind a listening service ----
{
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:net");
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(new URL("../services/decide/server.js", import.meta.url), "utf8");
  const { BOOT_MS, LISTEN_BEFORE_END_MS, BOOT_LOAD } = await import("../services/decide/server.js");
  const wait = 90_000; // the service's own health timeout on Railway
  ok(wait - BOOT_MS >= 10_000, `the boot's bound (${BOOT_MS} ms) ends at least 10 s inside the health wait (${wait} ms)`);
  ok(/start\(\{ endAt: Date\.now\(\) - Math\.round\(process\.uptime\(\) \* 1000\) \+ BOOT_MS \}\)/.test(src), "and counts from the process's start");
  const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
  // The service in a process of its own. DECIDE_TEST_FULL_BOOT=1 runs it as
  // production does, under the full bound; otherwise under one of 12 s.
  const full = process.env.DECIDE_TEST_FULL_BOOT === "1";
  const bound = full ? BOOT_MS : 12_000;
  // When the boot stops waiting for the load, and each page's limits: the
  // service's own under the full bound, shorter ones (same shape) otherwise.
  const listenAt = bound - LISTEN_BEFORE_END_MS;
  const pageLimits = full ? BOOT_LOAD : { statementMs: 4_000, tries: 3, pageRows: 1000 };
  const loadEnds = pageLimits.statementMs * pageLimits.tries + 3_000; // its tries, and the pauses between them
  const path = fileURLToPath(new URL("../services/decide/server.js", import.meta.url));
  // `follow`: what is waited for after the service listens ("exit" or "ready").
  const runBoot = async (releaseAfter, follow = null) => {
    const port = await freePort();
    // Another session holds the table, so the load's reads wait.
    const holder = await admin.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE decide_tools IN ACCESS EXCLUSIVE MODE");
    const code = `const { start } = await import(${JSON.stringify(path)}); const t = Date.now() - Math.round(process.uptime() * 1000); start({ endAt: t + ${bound}, listenAt: t + ${listenAt}, loadLimits: ${JSON.stringify(pageLimits)} });`;
    const t0 = Date.now();
    const child = spawn(process.execPath, full ? [path] : ["--input-type=module", "-e", code], { env: { ...process.env, PORT: String(port), DECIDE_DATABASE_URL: URL_, DECIDE_SOURCE_URL: "", DECIDE_INTERNAL_TOKEN: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", exit = null;
    child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
    child.on("exit", (c) => { exit = c ?? "signal"; });
    let held = true, early = false, upAt = null, ready = false, notReady = null;
    const end = bound + loadEnds + 15_000;
    const release = async () => { if (held) { held = false; await holder.query("ROLLBACK"); holder.release(); } };
    try {
      while (exit === null && Date.now() - t0 < end && (upAt === null || (follow === "ready" && !ready) || follow === "exit")) {
        if (held && releaseAfter !== null && Date.now() - t0 >= releaseAfter) await release();
        const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.status === 200, () => false);
        if (up && upAt === null) { upAt = Date.now() - t0; early = held; }
        if (up && follow) {
          const r = await fetch(`http://127.0.0.1:${port}/health?ready=1`, { signal: AbortSignal.timeout(1_000) }).then((x) => x.status, () => null);
          if (r === 503) notReady ??= true;
          if (r === 200) ready = true;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { ms: upAt ?? Date.now() - t0, endMs: Date.now() - t0, exit, up: upAt !== null, early, ready, notReady, out };
    } finally { await release(); if (exit === null) { child.kill(); await new Promise((r) => child.once("exit", r)); } }
  };
  const slow = await runBoot(Math.round(bound * 0.5));
  ok(slow.up && !slow.early && slow.ms < listenAt + 1_000 && /loaded 1200 rows/.test(slow.out) && !/while the index loads/.test(slow.out), `a slow load that finishes in time listens, and only then (${slow.ms} ms of ${bound})`);
  // The recorded failure: a load still running when the boot's time is nearly
  // gone. The service listens inside its bound and says it is loading, the
  // load goes on past the bound, and the service is ready when it has ended.
  const late = await runBoot(listenAt + 2_000, "ready");
  ok(late.up && late.early && late.ms < bound && late.exit === null && /while the index loads/.test(late.out), `a load still running near the boot's end no longer fails it: the service listens inside its bound (${late.ms} ms of ${bound})`);
  ok(late.notReady === true && late.ready && late.endMs > listenAt && /loaded 1200 rows/.test(late.out), `it reads not ready while it loads, and ready once the load has finished (${late.endMs} ms)`);
  // A load that cannot finish: each page is cut off and tried again, then the
  // load fails and the process ends with why. It is not waited for forever.
  const never = await runBoot(null, "exit");
  ok(never.exit === 1 && never.up && never.early && !never.ready && never.notReady === true && /the index load failed, so the service stops/.test(never.out) && /statement timeout/.test(never.out), `a load whose pages never answer ends the process with its reason, and the service never read ready (exit ${never.exit}, ${never.endMs} ms: ${never.out.match(/the index load failed[^\n]*/)?.[0]})`);
}

// ---- a database that drops connections while the service sets it up ----
{
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const { fileURLToPath } = await import("node:url");
  const target = new URL(URL_);
  // Between the service and the database: `cut(n, chunk)` true ends connection n;
  // "answer" passes the chunk on and drops the database's answer to it.
  const proxied = async (cut) => {
    let n = 0;
    const open = new Set();
    const server = net.createServer((a) => {
      const id = ++n;
      const b = net.connect(Number(target.port || 5432), target.hostname);
      for (const s of [a, b]) { open.add(s); s.on("error", () => {}); s.on("close", () => { open.delete(s); a.destroy(); b.destroy(); }); }
      let mute = false;
      a.on("data", (d) => {
        const c = cut(id, d.toString("latin1"));
        if (c === "answer") { mute = true; b.write(d); } else if (c) { a.destroy(); b.destroy(); } else b.write(d);
      });
      b.on("data", (d) => { if (mute) a.destroy(); else a.write(d); });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = new URL(URL_); url.hostname = "127.0.0.1"; url.port = String(server.address().port);
    return { url: url.href, seen: () => n, close: () => { server.close(); for (const s of open) s.destroy(); } };
  };
  const path = fileURLToPath(new URL("../services/decide/server.js", import.meta.url));
  const bootOver = async (url, bound = 15_000) => {
    const code = `const { boot } = await import(${JSON.stringify(path)}); boot({ endAt: Date.now() + ${bound} }).then(() => { console.log("LISTENING"); process.exit(0); }, (e) => { console.error("boot failed:", e.code || "", e.message); process.exit(1); });`;
    const t0 = Date.now();
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, PORT: "0", DECIDE_DATABASE_URL: url, DECIDE_SOURCE_URL: "", DECIDE_INTERNAL_TOKEN: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
    const exit = await new Promise((r) => child.once("exit", r));
    return { exit, out, ms: Date.now() - t0 };
  };
  const first = await proxied((id) => id <= 2);
  const r1 = await bootOver(first.url); first.close();
  ok(r1.exit === 0 && /LISTENING/.test(r1.out), `connections dropped at the start are tried again and the service listens (exit ${r1.exit}, ${first.seen()} connections)`);
  const down = await bootOver("postgres://decide@127.0.0.1:1/none");
  ok(down.exit === 1 && down.ms < 20_000 && /ECONNREFUSED/.test(down.out), `a database that stays unreachable ends the boot inside its bound, with why (${down.ms} ms)`);
  const missing = new URL(URL_); missing.pathname = "/decide_no_such_database";
  const wrong = await bootOver(missing.href);
  ok(wrong.exit === 1 && !/database setup failed/.test(wrong.out) && /3D000/.test(wrong.out), "an answer from the database that is not a connection failure is not tried again");

  // A first boot: a schema with no table in it, behind a database that answers
  // only once most of the boot's time is gone (the setup's tries are at 0, 1,
  // 3, 6 and 10 s; the bound leaves the load less than its margin after the
  // last). The load still gets its read, so the service listens.
  await admin.query("DROP SCHEMA IF EXISTS decide_first CASCADE"); await admin.query("CREATE SCHEMA decide_first");
  const opensAt = Date.now() + 8_000;
  const late = await proxied(() => Date.now() < opensAt);
  const lateUrl = new URL(late.url); lateUrl.searchParams.set("options", "-c search_path=decide_first");
  const r3 = await bootOver(lateUrl.href, 12_500); late.close();
  const made = (await admin.query("SELECT count(*)::int AS n FROM decide_first.decide_migrations")).rows[0].n;
  ok(r3.exit === 0 && /loaded 0 rows/.test(r3.out) && /LISTENING/.test(r3.out) && made === MIGRATIONS.length, `a first boot on an empty store whose database answers late still loads and listens (exit ${r3.exit}, ${r3.ms} ms: ${r3.out.match(/boot failed:[^\n]*/)?.[0] || "listening"})`);
  await admin.query("DROP SCHEMA decide_first CASCADE");

  // Cut in the middle of a migration, and at its commit: each is applied once.
  const { whileConnecting } = await import("../services/decide/migrations.js");
  for (const [at, how, word] of [["INSERT INTO decide_migrations", true, "before its record"], ["COMMIT", "answer", "after its commit, before the answer,"]]) {
    await admin.query("DROP SCHEMA IF EXISTS decide_retry CASCADE"); await admin.query("CREATE SCHEMA decide_retry");
    let cuts = 0;
    const p = await proxied((_id, text) => (text.includes(at) && cuts < 2 && ++cuts > 0 ? how : false));
    const pool = new pg.Pool({ connectionString: p.url, max: 5, statement_timeout: 15_000, options: "-c search_path=decide_retry" });
    pool.on("error", () => {});
    let err = null;
    try { await whileConnecting(() => migrate(pool), Date.now() + 15_000); } catch (e) { err = e; }
    const { rows } = await admin.query("SELECT id FROM decide_retry.decide_migrations ORDER BY id");
    ok(!err && cuts === 2 && rows.length === MIGRATIONS.length, `a migration cut off ${word} is applied and recorded once (${err?.message || `${rows.length} of ${MIGRATIONS.length}`})`);
    await pool.end(); p.close();
  }
  await admin.query("DROP SCHEMA decide_retry CASCADE");
}

// ---- a stream that repeats an id syncs (Postgres refuses to upsert one row twice in a batch) ----
{
  const pool = mk();
  const store = new PgToolStore(pool);
  const row = (id, h) => ({ id, contentHash: h, name: id, description: "d", slug: id, inputSchema: { properties: {} }, rails: ["x402"], priceUsd: 0.001, lastLiveAt: Date.now() });
  const body = [row("dup1", "a"), row("dup1", "b"), row("solo", "c")].map((r) => JSON.stringify(r)).join("\n") + "\n" + JSON.stringify({ __end: true, rows: 3 }) + "\n";
  const res = await syncIndex({ index: new ToolIndex(), store, source: async () => body, embed: async () => { throw new Error("no embed here"); } });
  ok(res.complete && res.duplicates === 1 && res.rows === 2, `a repeated id is skipped and the sync completes (${JSON.stringify({ complete: res.complete, duplicates: res.duplicates, rows: res.rows })})`);
  const { rows } = await pool.query("SELECT content_hash FROM decide_tools WHERE id = 'dup1'");
  ok(rows.length === 1 && rows[0].content_hash === "a", "the first row for an id wins");
  await pool.end();
}

// ---- statement timeout ----
{
  const pool = mk();
  let err = null;
  try { await pool.query("SELECT pg_sleep(3)"); } catch (e) { err = e; }
  ok(err && /statement timeout/i.test(err.message), `a long statement is cut off by the pool's statement_timeout (${err?.message?.slice(0, 60)})`);
  await pool.end();
}

await admin.query("DROP TABLE IF EXISTS decide_decision_steps, decide_decisions, decide_tools, decide_feedback, decide_tool_reliability, decide_plan_shapes, decide_migrations CASCADE");
await admin.end();
console.log(`\ntest-decide-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
