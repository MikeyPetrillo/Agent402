// The task store (src/mcp-tasks.js) on the state database: the directory of
// one-file-per-task records is imported once at the first boot with the
// database on, writes land in the `records` table where a second instance (a
// new container) reads them, a working record of a LIVE container is not an
// orphan while that container's lease stands and becomes one when it goes,
// and a settled 200 whose result cannot be retained still records a refund
// debt. Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-mcp-tasks-pg" });
const { records, imports, leases, __dropStateSchema, closeStateDb } = await import("../src/state-db.js");
const { createTaskStore, newTaskId } = await import("../src/mcp-tasks.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const quiet = () => {};
const TMP = mkdtempSync(join(tmpdir(), "mcp-tasks-pg-"));
const DIR = join(TMP, "mcp-tasks");
const COLLECTION = basename(DIR);
const now = Date.now();
const iso = new Date(now).toISOString();
// The orphan's paying wallet, and a sales ledger that holds no sale for it
// (the sweep reads it to word the orphan: src/mcp-tasks.js orphanSale).
const PAYER = "0x5a1ec0ffee0000000000000000000000000beef1";
const noSale = () => null;
const fileRec = (over) => ({ taskId: newTaskId(), status: "working", statusMessage: "Running research.", createdAt: iso, lastUpdatedAt: iso, createdAtMs: now, ttlMs: 3_600_000, pollIntervalMs: 5000, slug: "research", owner: "a-boot-before-the-database", pid: 1, ...over });

try {
  // ---- 0. the sweep reads the sales ledger only once it has loaded ---------
  // Another process (the container that died) books two sales in Postgres:
  // one under a run's key, one by a wallet a record from before run keys
  // names. This process has not loaded the sales ledger when its first sweep
  // finds both orphans: the mirror is empty until its first pull, and an
  // empty mirror read as "no sale" told a charged buyer "You were not
  // charged" and booked nothing (src/mcp-tasks.js salesLedgerChargeOf).
  {
    const { spawnSync } = await import("node:child_process");
    const { mkdirSync } = await import("node:fs");
    const K = "5e".repeat(16);
    const TX0 = "0x" + "5e".repeat(32);
    const P0 = "0x5a1ec0ffee0000000000000000000000000beef0";
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const l = await import(${JSON.stringify(new URL("../src/sales-ledger.js", import.meta.url).href)});
      await l.salesLedgerReady();
      l.recordSale({ slug: "s0-keyed", priceUsd: 0.5, rail: "usdc", network: "eip155:8453", payer: "0x5a1ec0ffee0000000000000000000000000beefa", tx: ${JSON.stringify(TX0)}, wire: "mpp", via: "mcp", runKey: ${JSON.stringify(K)} });
      l.recordSale({ slug: "s0-legacy", priceUsd: 0.5, rail: "usdc", network: "eip155:8453", payer: ${JSON.stringify(P0)}, tx: "0x" + "5f".repeat(32), wire: "mpp", via: "mcp" });
      await l.salesLedgerFlush();
      process.exit(0);
    `], { env: { ...process.env, SALES_LEDGER_DB: join(TMP, "s0-child-sales.db") }, encoding: "utf8", timeout: 60_000 });
    ok(child.status === 0, `0: another process booked the two sales in the database (exit ${child.status}${child.status ? `: ${String(child.stderr).slice(-300)}` : ""})`);
    const DIR0 = join(TMP, "mcp-tasks-s0");
    mkdirSync(DIR0, { recursive: true });
    const keyedOrphan = fileRec({ slug: "s0-keyed", runKey: K, owner: "a-container-that-died" });
    const legacyOrphan = fileRec({ slug: "s0-legacy", payer: P0, owner: "a-container-that-died" });
    for (const r of [keyedOrphan, legacyOrphan]) writeFileSync(join(DIR0, `${r.taskId}.json`), JSON.stringify(r));
    process.env.SALES_LEDGER_DB = join(TMP, "s0-sales.db");
    const booked0 = [];
    const s0 = createTaskStore({ dir: DIR0, bootId: "s0-boot", log: quiet, onChargedFailure: (x) => booked0.push(x) });
    await s0.ready();
    const k0 = await s0.get(keyedOrphan.taskId);
    ok(k0?.status === "failed" && /payment settled before the restart/.test(k0.statusMessage || "") && (k0.statusMessage || "").includes(TX0) && booked0.length === 1 && booked0[0].receipt?.transaction === TX0, `0: the first sweep, before this process loaded the sales ledger, words the run with its own sale charged and books it once (${String(k0?.statusMessage).slice(0, 100)}; ${booked0.length} booked)`);
    const l0 = await s0.get(legacyOrphan.taskId);
    ok(l0?.status === "failed" && !/not charged|no charge/i.test(l0.statusMessage || "") && !/settled before the restart/.test(l0.statusMessage || ""), `0: a record from before run keys with a sale of its tool on the books is never told "not charged" (${String(l0?.statusMessage).slice(0, 100)})`);
    await s0.close();

    // While the ledger has not loaded, the sweep leaves the orphan working
    // (its words are written once) and words it unread past the wait.
    const tasksMod = await import("../src/mcp-tasks.js");
    const DIRW = join(TMP, "mcp-tasks-s0w");
    mkdirSync(DIRW, { recursive: true });
    const waitOrphan = fileRec({ slug: "s0-wait", runKey: "6e".repeat(16), owner: "a-container-that-died" });
    writeFileSync(join(DIRW, `${waitOrphan.taskId}.json`), JSON.stringify(waitOrphan));
    let clock = Date.now();
    const sw = createTaskStore({ dir: DIRW, bootId: "s0w-boot", log: quiet, now: () => clock, limits: { ledgerWaitMs: 60_000 }, chargeOf: () => tasksMod.ORPHAN_LEDGER_UNLOADED });
    await sw.ready();
    ok((await sw.get(waitOrphan.taskId))?.status === "working", "0: an orphan found while the sales ledger has not loaded stays working for a later sweep");
    clock += 61_000;
    await sw.sweep();
    const w1 = await sw.get(waitOrphan.taskId);
    ok(w1?.status === "failed" && !/not charged|no charge/i.test(w1.statusMessage || "") && !/settled before the restart/.test(w1.statusMessage || ""), `0: past the wait it is worded with neither claim, never "not charged" (${String(w1?.statusMessage).slice(0, 80)})`);
    await sw.close();
  }

  // ---- 1. the directory is imported once ----------------------------------
  const orphan = fileRec({ payer: PAYER });
  const done = fileRec({ status: "completed", result: { content: [{ type: "text", text: "kept" }] } });
  const stale = fileRec({ createdAtMs: now - 7_200_000 }); // past its ttl: never imported
  rmSync(DIR, { recursive: true, force: true });
  const { mkdirSync } = await import("node:fs");
  mkdirSync(DIR, { recursive: true });
  for (const r of [orphan, done, stale]) writeFileSync(join(DIR, `${r.taskId}.json`), JSON.stringify(r));

  const s1 = createTaskStore({ dir: DIR, log: quiet, chargeOf: noSale });
  ok(s1.backend === "pg", "with STATE_DATABASE_URL set the store is on the database");
  await s1.ready();
  const mark = await imports.done(COLLECTION);
  ok(mark && mark.source === DIR, `the import is marked once under the directory's name (${COLLECTION})`);
  ok((await records.count(COLLECTION)) === 2, "both unexpired records were imported, the expired one was not");
  const swept = await s1.get(orphan.taskId);
  ok(swept?.status === "failed" && /restart/i.test(swept.statusMessage) && /no charge for it is on our books/i.test(swept.statusMessage),
    "a working record from a boot with no lease is resolved as FAILED, not charged (its run died with its process)");
  ok((await s1.get(done.taskId))?.result?.content?.[0]?.text === "kept", "a completed record and its result come through the import intact");

  // A second boot does not re-import: a row removed from the table stays removed.
  await records.del(COLLECTION, done.taskId);
  const s1b = createTaskStore({ dir: DIR, bootId: "a-second-boot", log: quiet });
  await s1b.ready();
  ok((await s1b.get(done.taskId)) === null, "a second boot does not re-import the directory (the mark holds)");
  ok(readdirSync(DIR).length === 3, "the directory is left in place");
  await s1b.close();

  // ---- 2. writes go to the table; a fresh instance reads them -------------
  const ctl = new AbortController();
  const rec = await s1.create({ slug: "research", controller: ctl });
  ok(rec && /^[0-9a-f]{48}$/.test(rec.taskId), "create() resolves the record once its row is stored");
  const row = await records.get(COLLECTION, rec.taskId);
  ok(row?.status === "working" && row.owner === s1.bootId, "the row is in the records table under this boot's owner");
  ok(s1.activeCount() === 1 && s1.atCapacity() === false, "the synchronous capacity view counts this container's live run");

  // The new container of a deploy: a different boot id over the same directory.
  const s2Charged = [];
  // The sales ledger as the next container reads it: a sale under the keys
  // of the runs that settled before the first container died.
  const PAID_KEYS = new Set(["2e".repeat(16), "3a".repeat(16)]);
  const s2 = createTaskStore({ dir: DIR, bootId: "the-next-container", log: quiet, chargeOf: ({ runKey }) => (PAID_KEYS.has(runKey) ? { tx: `0x${runKey}${runKey}`, network: "eip155:8453", priceUsd: 0.5, payer: PAYER } : null), onChargedFailure: (x) => s2Charged.push(x) });
  await s2.ready();
  const seen = await s2.get(rec.taskId);
  ok(seen?.status === "working", "a fresh instance (the other container) reads the working task from the row, NOT as an orphan: the owner's lease stands");
  ok(Boolean(await leases.holder(`${COLLECTION}:boot:${s1.bootId}`)), "the first container holds a renewed lease named after its boot");
  ok(s2.activeCount() === 0, "the other container's capacity view does not count a run it is not running");

  // The first container completes the run; the second reads the result.
  await s1.complete(rec.taskId, { content: [{ type: "text", text: "answer" }] }, { receipt: { success: true }, priceUsd: 0.5 });
  const got = await s2.get(rec.taskId);
  ok(got?.status === "completed" && got.result?.content?.[0]?.text === "answer", "the completed result is read by the other container from the row");
  ok(!ctl.signal.aborted, "a completion does not abort the run's controller");

  // ---- 3. the invariants ----------------------------------------------------
  // (a) a terminal task never transitions again, across containers.
  const c = await s1.create({ slug: "research" });
  ok((await s2.cancel(c.taskId)) === true, "the other container can cancel a task it does not run (the ack is spec'd)");
  ok((await s1.complete(c.taskId, { content: [] }, { receipt: { success: true } })) === false, "a late result cannot resurrect a cancelled task");
  ok((await s1.get(c.taskId))?.status === "cancelled", "the cancellation is what the row holds (the conditional write refused the completion)");
  // (a2) a cancel written on the other container stops the owner's live run:
  // on the run's next progress write, and on the owner's sweep.
  {
    const ctlA = new AbortController();
    const a = await s1.create({ slug: "research", controller: ctlA });
    ok((await s2.cancel(a.taskId)) === true && !ctlA.signal.aborted, "the other container cancels a run it does not hold; the owner's run is untouched until it reads the row");
    ok((await s1.update(a.taskId, { stage: "render" })) === false && ctlA.signal.aborted === true, "the run's next progress write finds the cancel and stops the run");
    const ctlB = new AbortController();
    const b = await s1.create({ slug: "research", controller: ctlB });
    await s2.cancel(b.taskId);
    const sw = await s1.sweep();
    ok(ctlB.signal.aborted === true && sw.cancelled === 1, `the owner's sweep stops a run cancelled elsewhere (${JSON.stringify(sw)})`);
    ok(s1.activeCount() === 0, `a run stopped on a cancel leaves the owner's capacity view (${s1.activeCount()} active)`);
    ok((await s1.complete(b.taskId, { content: [] }, { receipt: { success: true } })) === false && (await s1.get(b.taskId))?.status === "cancelled", "the row stays cancelled");
  }

  // (b) an orphan is one whose owner's lease is gone: close the first store.
  const live = await s1.create({ slug: "research", runKey: "1e".repeat(16) });
  // ... and one whose payment the sales ledger shows settled before the container died.
  const paidLive = await s1.create({ slug: "research", runKey: "2e".repeat(16) });
  // ... and two runs of one tool: only the run whose key the sale carries is
  // charged, whoever paid for the other.
  const sibA = await s1.create({ slug: "research", runKey: "3a".repeat(16) });
  const sibB = await s1.create({ slug: "research", runKey: "3b".repeat(16) });
  ok(paidLive.runKey === "2e".repeat(16) && (await records.get(COLLECTION, paidLive.taskId))?.runKey === "2e".repeat(16) && !("payer" in ((await records.get(COLLECTION, paidLive.taskId)) || {})), "the row keeps the run's key and no payer");
  await s1.close();
  ok((await leases.holder(`${COLLECTION}:boot:${s1.bootId}`)) === null, "closing the store releases its lease");
  const r = await s2.sweep();
  ok(r.orphaned === 4, `once the lease is gone the sweep resolves the dead container's working runs (${JSON.stringify(r)})`);
  const gA = await s2.get(sibA.taskId), gB = await s2.get(sibB.taskId);
  ok(/settled before the restart/.test(gA?.statusMessage || "") && gB?.status === "failed" && /no charge for it is on our books/i.test(gB.statusMessage || ""), `two runs of one tool: the one whose key the sale carries is charged, the other is not (${String(gB?.statusMessage).slice(0, 60)})`);
  const dead = await s2.get(live.taskId);
  ok(dead?.status === "failed" && /no charge for it is on our books/i.test(dead.statusMessage || ""), "...as failed and not charged when the sales ledger holds no sale for it");
  const paidDead = await s2.get(paidLive.taskId);
  const paidBooked = s2Charged.filter((x) => x.receipt?.transaction === `0x${"2e".repeat(32)}`);
  ok(paidDead?.status === "failed" && /payment settled before the restart/.test(paidDead.statusMessage || "") && !/not charged|no charge/i.test(paidDead.statusMessage || "") && s2Charged.length === 2 && paidBooked.length === 1 && paidBooked[0].receipt.success === true && paidBooked[0].receipt.payer === PAYER, `...and as charged, booked once to the sale's payer, when the sales ledger holds its sale (${String(paidDead?.statusMessage).slice(0, 90)}; ${s2Charged.length} booked)`);
  ok((await s2.get(rec.taskId))?.status === "completed", "a completed task survives the sweep");

  // (c) a settled 200 whose result cannot be retained records a refund debt.
  const charged = [];
  process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES = "200";
  const tiny = createTaskStore({ dir: join(TMP, "tiny"), log: quiet, onChargedFailure: (i) => charged.push(i) });
  delete process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES;
  await tiny.ready();
  const big = await tiny.create({ slug: "research" });
  await tiny.complete(big.taskId, { content: [{ type: "text", text: "x".repeat(5_000) }] }, { receipt: { success: true }, priceUsd: 1 });
  const bigRow = await records.get(basename(tiny.dir), big.taskId);
  ok(bigRow?.status === "failed" && bigRow.result === undefined, "a result too large to retain fails the task on the row rather than pretending to have delivered it");
  ok(charged.length === 1 && charged[0].slug === "research" && charged[0].receipt?.success === true && charged[0].priceUsd === 1,
    "that case reports a charged failure with the settle receipt for refund review");
  const small = await tiny.create({ slug: "research" });
  await tiny.complete(small.taskId, { content: [{ type: "text", text: "s" }] }, { receipt: { success: true } });
  ok(charged.length === 1, "an ordinary delivered result records NO debt");

  // (d) expiry: an expired row is pruned by the sweep and answers "expired" on a read.
  const old = fileRec({ owner: "the-next-container", createdAtMs: now - 7_200_000 });
  await records.put(COLLECTION, old.taskId, old);
  ok((await s2.get(old.taskId)) === "expired", "a TTL'd id reads as expired");
  ok((await records.get(COLLECTION, old.taskId)) === null, "...and its row is gone");

  // (e) a traversing or malformed id reads nothing and throws nothing.
  for (const bad of ["../planted", "", "/absolute/path", "not-hex-" + "0".repeat(40)]) {
    let threw = null, got2;
    try { got2 = await s2.get(bad); } catch (e) { threw = e; }
    ok(threw === null && got2 === null, `get(${JSON.stringify(bad.slice(0, 22))}) is a clean null`);
  }

  // ---- M11: a live run marked closed elsewhere, then completed with a charge ----
  {
    const dir = join(TMP, "m11_tasks");
    const charged = [];
    const A = createTaskStore({ dir, bootId: "m11A", log: quiet, onChargedFailure: (x) => charged.push(x) });
    await A.ready();
    const rec = await A.create({ slug: "some-paid-tool" });
    // (a) A's boot lease row is gone (a missed renew, a database blip at boot): the next renew takes it back.
    await leases.release("m11_tasks:boot:m11A", { owner: "m11A" });
    await A._renewLease();
    ok((await leases.holder("m11_tasks:boot:m11A"))?.owner === "m11A", "M11a: a renew that finds no lease row re-acquires the boot lease");
    // (b) the lease is gone again and B's sweep resolves the live run as an orphan.
    await leases.release("m11_tasks:boot:m11A", { owner: "m11A" });
    const B = createTaskStore({ dir, bootId: "m11B", log: quiet });
    await B.ready();
    ok((await B.get(rec.taskId))?.status === "failed", "M11b: another container resolved the run as failed");
    // A's run now returns its settled, paid 200.
    await A.complete(rec.taskId, { content: [{ type: "text", text: "paid result" }] }, { receipt: { success: true, transaction: "0xm11" }, priceUsd: 0.05 });
    const after = await A.get(rec.taskId);
    ok(after.status === "failed" && charged.length === 1 && charged[0].receipt?.transaction === "0xm11", `M11b: a charged result on a row closed elsewhere records the debt (status ${after.status}, onChargedFailure calls: ${charged.length})`);
    // A failure arriving on a closed row records nothing.
    const rec2 = await A.create({ slug: "some-paid-tool" });
    await B.cancel(rec2.taskId);
    await A.fail(rec2.taskId, { code: -32603, message: "x" });
    ok(charged.length === 1 && (await A.get(rec2.taskId)).status === "cancelled", "M11b: a failure on a row cancelled elsewhere records no debt and keeps the cancel");
    // a16: the conditional write. The row closes elsewhere between A's read and A's write.
    const rec3 = await A.create({ slug: "some-paid-tool" });
    const origGet = records.get;
    records.get = async (c, id) => {
      const body = await origGet.call(records, c, id);
      if (id === rec3.taskId && body?.status === "working") await records.put(c, id, { ...body, status: "cancelled", statusMessage: "closed elsewhere" });
      return body;
    };
    try { await A.complete(rec3.taskId, { content: [{ type: "text", text: "late" }] }, { receipt: { success: true, transaction: "0xm11c" }, priceUsd: 0.05 }); }
    finally { records.get = origGet; }
    ok((await A.get(rec3.taskId)).status === "cancelled" && charged.length === 2, `a16: a row closed between read and write keeps its terminal state, and the charged result is recorded (${(await A.get(rec3.taskId)).status}, ${charged.length})`);
    await A.close(); await B.close();
  }

  // ---- a generated video or image record: tens of megabytes on the table ----
  // The record holding a 10 s clip with sound, or a png upscaled to 4096 px,
  // is 30 to 90 MB (src/job-result-ceiling.js). Its write runs under the
  // large-row limit for its size, not the default statement limit, and a read
  // the default limit cut is asked once more under the large limit: a paid
  // answer is never lost to a statement limit.
  {
    const { stateDb, largeRowTimeoutMs, stateDbTimeouts } = await import("../src/state-db.js");
    const { hookStatements } = await import("./lib/pg-statement-hook.js");
    const C = await import("../src/job-result-ceiling.js");
    const DIRV = join(TMP, "mcp-tasks-media");
    const V = createTaskStore({ dir: DIRV, bootId: "media-boot", log: quiet, chargeOf: noSale, onChargedFailure: () => true });
    await V.ready();
    const seen = [];
    let cutRead = null, lastWriteBytes = 0;
    const unhook = hookStatements(await stateDb(), async (sql, values, run) => {
      seen.push(sql);
      if (/INSERT INTO .*records/.test(sql) && /RETURNING id/.test(sql)) lastWriteBytes = String(values?.[2] ?? "").length;
      if (cutRead && /^SELECT body FROM/.test(sql) && values?.[1] === cutRead && !/statement_timeout/.test(seen.at(-2) || "")) {
        cutRead = null;
        throw new Error("canceling statement due to statement timeout");
      }
      return run();
    });
    try {
      const raw = 30 * 1024 * 1024; // a 10 s clip with sound measured about 25 MB
      const rec = await V.create({ slug: "v1-videos" });
      const body = { created: 1, model: "m", data: [{ b64_json: "A".repeat(C.base64Bytes(raw)), media_type: "video/mp4" }] };
      seen.length = 0;
      await V.complete(rec.taskId, { httpStatus: 200, headers: {}, body }, { receipt: { success: true, transaction: "0x" + "c1".repeat(32) }, priceUsd: 0.75 });
      const write = seen.findIndex((q) => /INSERT INTO .*records/.test(q) && /RETURNING id/.test(q));
      const limit = Number((/statement_timeout = (\d+)/.exec(seen[write - 1] || "") || [])[1]);
      ok(write > 0 && lastWriteBytes > raw && limit === largeRowTimeoutMs(lastWriteBytes) && limit > stateDbTimeouts().statementMs,
        `the ${Math.round(C.base64Bytes(raw) / 1e6)} MB record is written under the large-row limit for its size (${limit} ms, default ${stateDbTimeouts().statementMs} ms)`);
      cutRead = rec.taskId;
      const got = await V.get(rec.taskId);
      ok(cutRead === null && got?.status === "completed" && got.result?.body?.data?.[0]?.b64_json?.length === C.base64Bytes(raw), "a read the default limit cut is asked once more under the large limit and returns the whole answer");
      const W = createTaskStore({ dir: DIRV, bootId: "media-boot-2", log: quiet, chargeOf: noSale });
      await W.ready();
      ok((await W.get(rec.taskId))?.result?.body?.data?.[0]?.b64_json?.length === C.base64Bytes(raw), "a second container reads the whole answer from the table");
      // The size a read of it holds before it loads (src/job-read-budget.js):
      // kept beside the result, so a container that did not store it (a
      // restart, the next deploy) knows it from its boot sweep, which leaves
      // the result itself out of what it reads.
      const known = V.resultBytesHint(rec.taskId);
      ok(known > C.base64Bytes(raw) && W.resultBytesHint(rec.taskId) === known, `the next container knows the result's size without reading it (${known} bytes)`);
      const live = await V.create({ slug: "v1-videos" });
      await W.sweep();
      ok(W.resultBytesHint(live.taskId) === null && V.resultBytesHint(live.taskId) === 0, "a working row another live container runs stays unknown there (it may finish there), and known small where it runs");
      ok(W.resultBytesHint("f".repeat(48)) === null, "an id the table does not hold is unknown");
      await V.fail(live.taskId, { code: -32603, message: "x" });
      // A container that has not swept the row since it finished reads its
      // size, and its state, without the result; tasks/cancel and progress
      // writes read it the same way (src/job-read-budget.js).
      const Y = createTaskStore({ dir: DIRV, bootId: "media-boot-3", log: quiet, chargeOf: noSale });
      await Y.ready();
      const r2 = await V.create({ slug: "v1-videos" });
      await V.complete(r2.taskId, { httpStatus: 200, headers: {}, body: { created: 1, data: [{ b64_json: "B".repeat(3 * 1024 * 1024) }] } }, { receipt: null, priceUsd: 0 });
      ok(Y.resultBytesHint(r2.taskId) === null, "a container that has not swept the finished row does not know its size yet");
      seen.length = 0;
      const sized = await Y.resultSizeOf(r2.taskId);
      ok(sized === V.resultBytesHint(r2.taskId) && Y.resultBytesHint(r2.taskId) === sized && !seen.some((q) => /^SELECT body FROM/.test(q)), `it reads the size without the result, and keeps it (${sized} bytes)`);
      ok((await Y.resultSizeOf("f".repeat(48))) === 0, "an id with no row reads 0");
      seen.length = 0;
      const meta = await Y.getMeta(r2.taskId);
      const cancelled = await Y.cancel(r2.taskId);
      const updated = await Y.update(r2.taskId, { stage: "x" });
      ok(meta?.status === "completed" && !("result" in meta) && cancelled === true && updated === false && !seen.some((q) => /^SELECT body FROM/.test(q)), "its state, a cancel and a progress write read the finished row without its result");
      ok((await Y.get(r2.taskId))?.status === "completed", "control: the row stays completed");
      await Y.close();
      await W.close();
      // Control: a small record keeps the default limit (no transaction of its own).
      const small = await V.create({ slug: "research-pro" });
      seen.length = 0;
      await V.complete(small.taskId, { content: [{ type: "text", text: "short" }] }, { receipt: null, priceUsd: 0 });
      const w2 = seen.findIndex((q) => /INSERT INTO .*records/.test(q) && /RETURNING id/.test(q));
      ok(w2 >= 0 && !/statement_timeout/.test(seen[w2 - 1] || ""), "control: a small record is written under the default limit");
    } finally { unhook(); }
    await V.close();
  }

  // A large result is serialized and cleaned off the event loop
  // (src/json-work.js): writing 64 MB held it 70 to 84 ms here. The row is the
  // one the in-place write makes, NUL and lone surrogate cleaned, and a result
  // past the route's ceiling is still refused and booked.
  {
    const { gapMeter, freshBound } = await import("./lib/ours-clock.js");
    const { jsonWork, jsonWorkState } = await import("../src/json-work.js");
    const L = createTaskStore({ dir: join(TMP, "large"), log: quiet, chargeOf: noSale, onChargedFailure: (i) => charged.push(i) });
    await L.ready();
    await jsonWork("result", { result: {}, cap: 10 }); // the thread is up before the timing
    const video = { httpStatus: 200, headers: {}, body: { data: [{ b64_json: "A".repeat(60 * 1024 * 1024) }] } };
    const videoBytes = Buffer.byteLength(JSON.stringify(video));
    // What is left on the loop is the copy of 60 MB to the thread, which a slow
    // host's page faults stretch on one reading (95 ms against a bound of 87 on
    // CI); writing it in place is 70 to 84 ms beside a 20 ms baseline on every
    // reading. So up to three writes are read, each beside a baseline timed
    // then, and one under its bound shows the work is off the loop.
    const reads = [];
    let whole = true, offLoop = true;
    for (let i = 0; i < 3; i++) {
      const v = await L.create({ slug: "v1-videos" });
      const maxMs = freshBound(30, 3).ms, jobs0 = jsonWorkState().done;
      const g = gapMeter(2, { lessCollector: true });
      await new Promise((r) => setTimeout(r, 5));
      await L.complete(v.taskId, video, { receipt: { success: true }, priceUsd: 1 });
      await new Promise((r) => setTimeout(r, 10));
      const { worstLessCollector: worst } = g.stop();
      offLoop &&= jsonWorkState().done === jobs0 + 1;
      const vr = await L.get(v.taskId);
      whole &&= vr?.status === "completed" && vr.result?.body?.data?.[0]?.b64_json === video.body.data[0].b64_json && vr.resultBytes === videoBytes;
      reads.push({ worst, maxMs });
      if (worst < maxMs) break;
    }
    ok(whole, "a 60 MB result is stored and read back whole, its size beside it");
    ok(offLoop && reads.some((r) => r.worst < r.maxMs), `storing it holds the event loop under its bound (${reads.map((r) => `${r.worst.toFixed(0)} of ${r.maxMs.toFixed(0)} ms`).join(", ")})`);
    const odd = (n) => ({ text: `a\u0000b \ud800 \u6f22 "q" \\u0000 ${"z".repeat(n)}` });
    const [o1, o2] = [await L.create({ slug: "research" }), await L.create({ slug: "research" })];
    await L.complete(o1.taskId, odd(2 * 1024 * 1024)); await L.complete(o2.taskId, odd(8));
    const t1 = (await L.get(o1.taskId)).result.text, t2 = (await L.get(o2.taskId)).result.text;
    ok(t1.slice(0, 22) === t2.slice(0, 22) && t1.length === t2.length + 2 * 1024 * 1024 - 8 && !t1.includes("\u0000"), `text Postgres refuses is cleaned the same either way (${JSON.stringify(t1.slice(0, 22))})`);
    const n0 = charged.length;
    const over = await L.create({ slug: "research" });
    await L.complete(over.taskId, { text: "x".repeat(9 * 1024 * 1024) }, { receipt: { success: true }, priceUsd: 1 });
    const or = await L.get(over.taskId);
    ok(or?.status === "failed" && or.result === undefined && charged.length === n0 + 1, "a large result past its ceiling is failed and booked once");
    await L.close();
  }

  await s2._reset();
  ok((await records.count(COLLECTION)) === 0, "_reset clears the collection");
  await s2.close();
  await tiny.close();
} catch (e) {
  fail++;
  console.error("FAIL - threw:", e?.stack || e);
} finally {
  await __dropStateSchema().catch(() => {});
  await closeStateDb();
  rmSync(TMP, { recursive: true, force: true });
}
console.log(`\ntest-mcp-tasks-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
