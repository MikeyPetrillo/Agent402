// The config folder's files are read and appended to only when each is a
// plain file this user owns (./staged-write.js readOwnFile, appendOwnFile),
// and the spend file is written only under its lock (./spend-ledger.js):
//   1. a link, a FIFO or a folder planted at each file the package reads
//      (spend.json through the daily caps, the outside-seller caps and the held
//      payments; sessions.json; install-id; receipts.jsonl) is refused at once,
//      never followed and never waited on; a plain file reads as before
//      (control);
//   2. the receipt log appends through its descriptor: a link at its name is
//      not written through, a FIFO or a folder is refused, the call's line is
//      still returned; a plain file gains the line at 0600 (control);
//   3. lockFile never hands back a release that holds nothing: a lock held
//      past its wait is null; a confirmed record made while another server
//      holds the lock is counted in this process at once and lands once the
//      lock is free, never written without it; a lock is taken over only
//      from a holder that is not alive (a paused one keeps it), or one naming
//      no holder that is old or dated in the future; a hold taken over writes
//      nothing and its release leaves the new lock; a folder at the lock's
//      name is refused at the wait's end; a hard link is refused like a link;
//   4. two processes each recording 300 confirmed payments into one spend
//      file, five times over, lose none;
//   5. a config folder other users can write to, or another user owns, keeps
//      nothing: the caps refuse to pay rather than read it, and no writer
//      (held payments, install id, receipts, the key file) keeps a file there.
// Offline: temp folders only.
//
//   node mcp/test-config-files.js   (also run by mcp/test.js)
import { KEY_FILE_NAME, keyFileProblem, storeKey } from "./key-store.js";
import { configDirProblem, ensureConfigDir, CONFIG_DIR_SHARED } from "./config-dir.js";
const keyFile = (dir) => join(dir, KEY_FILE_NAME);
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, symlinkSync, linkSync, chmodSync, mkdirSync, utimesSync, existsSync, readdirSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOwnFile, appendOwnFile, lockBeside } from "./staged-write.js";
import { SpendLedger, lockFile, lockStartOf, pendingChanges, flushSpendFile, updateSpendFile, dayKey } from "./spend-ledger.js";
import { OutsideCaps } from "./outside-caps.js";
import { createHeldPayments } from "./held-payments.js";
import { otherServersHeld, createSessionStore, SESSIONS_FILE } from "./mpp-session-pay.js";
import { installId } from "./install-id.js";
import { appendReceipt, readReceipts, RECEIPTS_FILE } from "./receipt-log.js";
import { oursMs, gapMeter } from "../scripts/lib/ours-clock.js";
import { waitUntil } from "../scripts/lib/wait-until.js";

const SELF = fileURLToPath(import.meta.url);
const RACE_N = 300;
if (process.argv[2] === "racer") {
  const l = new SpendLedger({ file: process.argv[3], dayCap: 1e9, now: () => Number(process.argv[4]) });
  for (let i = 0; i < RACE_N; i++) l.record(0.01);
  process.exit(0); // records still waiting for the lock are written at exit
}

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };

if (process.platform === "win32") {
  console.log("agent402-mcp config files: link and FIFO checks are POSIX only (skipped on Windows)");
} else {
  const dirs = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-cfg-")); chmodSync(d, 0o700); dirs.push(d); return d; };
  const mode = (p) => statSync(p).mode & 0o777;
  const victimOf = (text = "victim\n") => { const v = join(tmp(), "victim.txt"); writeFileSync(v, text); chmodSync(v, 0o644); return v; };
  const untouched = (v, text = "victim\n") => readFileSync(v, "utf8") === text && mode(v) === 0o644;
  // `ms` is the time that was ours (scripts/lib/ours-clock.js), for "never
  // waits on it" bounds a loaded host would stretch; `wall` is the clock the
  // lock's own wait is counted on.
  const timed = (fn) => { const t = Date.now(), o = oursMs(); let r, e = null; try { r = fn(); } catch (x) { e = x; } return { r, e, ms: Math.round(oursMs() - o), wall: Date.now() - t }; };
  // One instant for every ledger here: a run that crosses UTC midnight books
  // and reads the same day (a record belongs to the UTC day of its own time).
  const T = Date.now();
  const SPEND_DOC = JSON.stringify({ version: 1, unit: "micro-USD", days: { [dayKey(T)]: 4_000_000 }, months: {}, held: [{ id: "h1", micro: 30000, until: Date.now() + 600_000, pid: 1 }] }) + "\n";

  // Each kind of planted entry at a file's name, and the plain-file control.
  const plant = {
    link: (f) => { const v = victimOf(readFileSync(f, "utf8")); rmSync(f); symlinkSync(v, f); },
    fifo: (f) => { rmSync(f); execFileSync("mkfifo", [f]); },
    dir: (f) => { rmSync(f); mkdirSync(f); },
  };
  // 1. Every reader of a config-folder file.
  const readers = [
    { name: "daily caps (spend.json)", file: "spend.json", body: SPEND_DOC,
      read: (d) => new SpendLedger({ file: join(d, "spend.json"), dayCap: 5, now: () => T }).refusal(2, "x"),
      plain: (r) => r && /\$1\.0000 left today/.test(r), refused: (r) => /cannot be read/.test(String(r)) },
    { name: "outside-seller caps (spend.json)", file: "spend.json", body: JSON.stringify({ outside: { day: dayKey(T), totalMicro: 70000, sellers: {} } }),
      read: (d) => new OutsideCaps({ file: join(d, "spend.json"), env: {}, now: () => T }).status(),
      plain: (r) => r?.perDay?.spentTodayUsd === 0.07, refused: (r) => /cannot be read/.test(String(r?.error)) },
    { name: "held payments (spend.json)", file: "spend.json", body: SPEND_DOC,
      read: (d) => createHeldPayments({ file: join(d, "spend.json"), alive: () => true }).othersUsd(),
      plain: (r) => r === 0.03, refused: (r) => r === 0 },
    { name: "open sessions (sessions.json)", file: SESSIONS_FILE, body: JSON.stringify({ version: 1, channels: [{ key: "k", pid: 1, payer: "0x" + "ab".repeat(20), own: false, url: "https://s.example/x", recipient: "0x" + "cd".repeat(20), escrow: "0x" + "ef".repeat(20), priceRaw: "10000", depositRaw: "500000", signedRaw: "0", servedRaw: "0", heldRaw: "500000" }] }),
      read: (d) => otherServersHeld({ dir: d, alive: () => true }),
      plain: (r) => Array.isArray(r) && r.length === 1, refused: (r) => Array.isArray(r) && r.length === 0 },
    { name: "install id", file: "install-id", body: "0123456789abcdef0123456789abcdef\n",
      read: (d) => installId({ dir: d, env: {} }),
      plain: (r) => r === "0123456789abcdef0123456789abcdef", refused: (r) => r !== "0123456789abcdef0123456789abcdef" },
    { name: "receipts (receipts.jsonl)", file: RECEIPTS_FILE, body: JSON.stringify({ host: "a.example", verdict: "paid" }) + "\n",
      read: (d) => readReceipts(d),
      plain: (r) => r?.length === 1 && r[0].host === "a.example", refused: (r, e) => e?.code === "ENOTOWNFILE" },
  ];
  for (const rd of readers) {
    const c = tmp();
    writeFileSync(join(c, rd.file), rd.body, { mode: 0o600 });
    const ctrl = timed(() => rd.read(c));
    ok(!ctrl.e && rd.plain(ctrl.r), `control: the ${rd.name} reader reads a plain file (${JSON.stringify(ctrl.r)?.slice(0, 160)} ${ctrl.e?.message || ""})`);
    for (const [kind, put] of Object.entries(plant)) {
      const d = tmp(), f = join(d, rd.file);
      writeFileSync(f, rd.body, { mode: 0o600 });
      put(f);
      const got = timed(() => rd.read(d));
      ok(got.ms < 2_000 && rd.refused(got.r, got.e), `the ${rd.name} reader refuses a ${kind} at ${rd.file} at once (${got.ms} ms; ${JSON.stringify(got.r)?.slice(0, 160)} ${got.e?.message || ""})`);
    }
  }
  // The helper itself: a FIFO, a link and a folder are refused with
  // ENOTOWNFILE before any read; a missing file is ENOENT.
  {
    const d = tmp();
    execFileSync("mkfifo", [join(d, "fifo")]);
    symlinkSync(victimOf(), join(d, "link"));
    mkdirSync(join(d, "dir"));
    for (const n of ["fifo", "link", "dir"]) {
      const got = timed(() => readOwnFile(join(d, n)));
      ok(got.e?.code === "ENOTOWNFILE" && got.ms < 2_000, `readOwnFile refuses a ${n} with ENOTOWNFILE (${got.e?.code} in ${got.ms} ms)`);
    }
    ok(timed(() => readOwnFile(join(d, "none"))).e?.code === "ENOENT", "readOwnFile: a missing file is ENOENT");
    const other = timed(() => { writeFileSync(join(d, "mine"), "x"); return readOwnFile(join(d, "mine"), { uid: process.getuid() + 1 }); });
    ok(other.e?.code === "ENOTOWNFILE" && /another user/.test(other.e.message), "readOwnFile refuses a file another user owns");
    ok(readOwnFile(join(d, "mine")) === "x", "control: readOwnFile reads this user's plain file");
  }

  // 2. The receipt log's append.
  {
    const line = { host: "seller.example", path: "/x", payTo: "0x" + "ab".repeat(20), network: "eip155:8453", amount: "1000", usd: 0.001, transaction: "0x" + "de".repeat(32), status: 200, verdict: "paid" };
    const c = tmp();
    appendReceipt(c, line, { warn: () => fail("control append warned") });
    const cf = join(c, RECEIPTS_FILE);
    ok(mode(cf) === 0o600 && readFileSync(cf, "utf8").split("\n").filter(Boolean).length === 1, "control: a receipt is appended to a new 0600 plain file");
    chmodSync(cf, 0o644);
    appendReceipt(c, line, { warn: () => fail("control append warned") });
    ok(mode(cf) === 0o600 && readFileSync(cf, "utf8").split("\n").filter(Boolean).length === 2, "control: a second receipt is appended and the file is set to 0600 through its descriptor");
    const d = tmp(), v = victimOf("export PATH=/usr/bin\n");
    symlinkSync(v, join(d, RECEIPTS_FILE));
    const warned = [];
    const back = appendReceipt(d, line, { warn: (m) => warned.push(m) });
    ok(untouched(v, "export PATH=/usr/bin\n") && back.transaction === line.transaction && /is a link/.test(warned[0] || ""), `a link at receipts.jsonl is never written through or chmodded; the line is still returned and the refusal named (${warned[0]})`);
    for (const kind of ["fifo", "dir"]) {
      const e = tmp(), f = join(e, RECEIPTS_FILE);
      if (kind === "fifo") execFileSync("mkfifo", [f]); else mkdirSync(f);
      const w = [];
      const got = timed(() => appendReceipt(e, line, { warn: (m) => w.push(m) }));
      ok(!got.e && got.ms < 2_000 && got.r.verdict === "paid" && /not a plain file/.test(w[0] || ""), `a ${kind} at receipts.jsonl is refused at once and named (${w[0]})`);
    }
    const a = tmp();
    let code = null;
    try { appendOwnFile(join(a, "x"), "1\n", { uid: process.getuid() + 1 }); } catch (e) { code = e?.code; }
    ok(code === "ENOTOWNFILE", "appendOwnFile refuses a file another user owns");
    // A hard link (a plain file this user owns, with a second name): refused, its target untouched.
    const h = tmp(), outside = join(tmp(), "profile.sh");
    writeFileSync(outside, "export PATH=/usr/bin\n"); chmodSync(outside, 0o644);
    linkSync(outside, join(h, RECEIPTS_FILE));
    const hw = [];
    appendReceipt(h, line, { warn: (m) => hw.push(m) });
    ok(readFileSync(outside, "utf8") === "export PATH=/usr/bin\n" && (statSync(outside).mode & 0o777) === 0o644 && /hard link/.test(hw[0] || ""), `a hard link at receipts.jsonl is refused: its target keeps its content and mode (${hw[0]})`);
    let hcode = null;
    linkSync(outside, join(h, "spend.json"));
    try { readOwnFile(join(h, "spend.json")); } catch (e) { hcode = e?.code; }
    ok(hcode === "ENOTOWNFILE", "a hard link at spend.json is refused on read");
    // The wallet key file: a second name (a hard link) is refused like a link; a key with one name is read.
    const kd = tmp(), kOutside = join(tmp(), "other-key");
    writeFileSync(kOutside, "0x" + "11".repeat(32) + "\n"); chmodSync(kOutside, 0o600);
    linkSync(kOutside, keyFile(kd));
    ok(/hard link/.test(keyFileProblem(kd) || ""), `a hard link at the wallet key file is refused (${keyFileProblem(kd)})`);
    const kp = tmp(); writeFileSync(keyFile(kp), "0x" + "22".repeat(32) + "\n"); chmodSync(keyFile(kp), 0o600);
    ok(keyFileProblem(kp) === null, "control: a wallet key file with one name passes the check");
    const plain = tmp(); appendOwnFile(join(plain, "x"), "1\n");
    ok(readFileSync(join(plain, "x"), "utf8") === "1\n", "control: a plain file with one name is appended to");
  }

  // 3. The lock.
  {
    const d = tmp(), f = join(d, "spend.json");
    const hold = lockFile(f);
    ok(typeof hold === "function" && existsSync(`${f}.lock`), "control: a free lock is taken");
    const second = timed(() => lockFile(f, { waitMs: 200 }));
    ok(second.r === null && second.wall >= 200 && second.ms < 1_500, `a lock held past the wait is null, never a release that holds nothing (${second.wall} ms)`);
    // A confirmed record while another server holds the lock: kept, counted, not written.
    const l = new SpendLedger({ file: f, dayCap: 1, now: () => T });
    const late = timed(() => l.record(0.4)), landed = late.r;
    ok(landed === false && pendingChanges(f) === 1 && late.ms < 1_500, "a record made while the lock is held waits a short while, then is kept in this process");
    ok(!existsSync(f), "nothing is written without the lock");
    ok(/\$0\.6000 left today/.test(l.refusal(0.7, "x") || ""), "the waiting record is counted by this process's caps at once");
    ok(createHeldPayments({ file: f }).add(0.05, Date.now() + 60_000) && pendingChanges(f) === 2, "a held-payment row made while the lock is held waits beside it");
    ok(new OutsideCaps({ file: f, env: {} })._record(20000, ["host:s"]) === undefined && pendingChanges(f) === 3, "an outside-seller total made while the lock is held waits beside them");
    // Session rows (async) wait for the lock, without holding the event loop.
    const store = createSessionStore({ dir: d, lock: lockFile });
    const sessionLock = lockFile(join(d, SESSIONS_FILE));
    const gaps = gapMeter();
    const put = store.remove("none");
    await new Promise((r) => setTimeout(r, 300));
    const held = gaps.stop();
    ok(!existsSync(join(d, SESSIONS_FILE)) && held.worst < 150, `a sessions write waits for the lock while the event loop runs (longest turn ${Math.round(held.worst)} ms)`);
    sessionLock();
    await put;
    ok(JSON.parse(readFileSync(join(d, SESSIONS_FILE), "utf8")).channels.length === 0, "the sessions write lands once the lock is free");
    hold();
    // The retry lands the waiting changes in one locked write.
    await waitUntil(() => !pendingChanges(f));
    const doc = JSON.parse(readFileSync(f, "utf8"));
    ok(pendingChanges(f) === 0 && doc.days[dayKey(T)] === 400000 && doc.held?.length === 1 && doc.outside?.totalMicro === 20000, `the waiting changes land once the lock is free (${JSON.stringify(doc).slice(0, 200)})`);
    ok(!existsSync(`${f}.lock`), "the lock is released after the retry");
    ok(flushSpendFile(f) === "written", "control: nothing more waits");
    // A stale lock (a writer that stopped) is taken over.
    writeFileSync(`${f}.lock`, "");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(`${f}.lock`, old, old);
    ok(l.record(0.1) === true && JSON.parse(readFileSync(f, "utf8")).days[dayKey(T)] === 500000, "a stale lock is taken over and the record is written");
    // The holder decides, never the age: a lock naming a live holder is kept
    // however long it is held (a paused server), one naming a stopped holder
    // is taken over at once, and the paused holder's own release and held()
    // see that it lost a lock it no longer holds.
    {
      const pd = tmp(), pf = join(pd, "spend.json");
      const holderSrc = `import { lockFile } from ${JSON.stringify(new URL("./spend-ledger.js", import.meta.url).href)};
        const r = lockFile(${JSON.stringify(pf)}); process.stdout.write(r ? "locked\\n" : "no\\n"); setInterval(() => {}, 1000);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", holderSrc], { stdio: ["ignore", "pipe", "ignore"] });
      // A failed check exits at once: the paused holder never outlives this run.
      const reap = () => { try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ } };
      process.on("exit", reap);
      await new Promise((r) => child.stdout.on("data", (b) => { if (String(b).includes("locked")) r(); }));
      process.kill(child.pid, "SIGSTOP");
      const heldBy = JSON.parse(readFileSync(`${pf}.lock`, "utf8"));
      ok(heldBy.pid === child.pid && heldBy.start === lockStartOf(child.pid) && typeof heldBy.start === "string", `the lock names its holder's pid and start time (${heldBy.start})`);
      // Dated eleven minutes back, past the ten-minute bound an earlier build
      // applied to a live holder, and judged by a waiter whose clock reads
      // eleven minutes on: a live holder's lock is never taken over by age.
      const old2 = (Date.now() - 11 * 60_000) / 1000;
      utimesSync(`${pf}.lock`, old2, old2);
      const paused = timed(() => lockFile(pf, { waitMs: 300, staleMs: 100 }));
      ok(paused.r === null && readFileSync(`${pf}.lock`, "utf8") === JSON.stringify(heldBy), "a lock whose holder is alive but paused for over ten minutes is kept: never taken over");
      const later = timed(() => lockFile(pf, { waitMs: 300, staleMs: 100, now: () => Date.now() + 11 * 60_000 }));
      ok(later.r === null && readFileSync(`${pf}.lock`, "utf8") === JSON.stringify(heldBy), "and kept when the waiter's clock reads eleven minutes on");
      // A start time that cannot be read now: the live pid may be a later
      // process given a stopped holder's pid, so the lock is kept for ten
      // minutes (no hold lasts that long) and taken over past them.
      utimesSync(`${pf}.lock`, Date.now() / 1000, Date.now() / 1000);
      const blind = timed(() => lockBeside(pf, { waitMs: 300, staleMs: 100, startOf: () => null }));
      ok(blind.r === null && readFileSync(`${pf}.lock`, "utf8") === JSON.stringify(heldBy), "a live holder whose start time cannot be read now keeps a lock under ten minutes old");
      utimesSync(`${pf}.lock`, old2, old2);
      const blindOld = lockBeside(pf, { waitMs: 300, staleMs: 100, startOf: () => null });
      ok(typeof blindOld === "function" && blindOld.held() && JSON.parse(readFileSync(`${pf}.lock`, "utf8")).pid === process.pid, "and its lock is taken over once it is past ten minutes old");
      blindOld();
      writeFileSync(`${pf}.lock`, JSON.stringify(heldBy));
      // The same live pid named with another start time: a reused pid, taken over.
      writeFileSync(`${pf}.lock`, JSON.stringify({ ...heldBy, start: `${heldBy.start}-earlier`, token: "reused" }));
      const reused = lockFile(pf, { waitMs: 300 });
      ok(typeof reused === "function" && reused.held() && JSON.parse(readFileSync(`${pf}.lock`, "utf8")).pid === process.pid, "a lock naming a live pid with another start time (the pid was reused) is taken over");
      reused();
      // Judging the holder took longer than the whole wait (a busy host reads
      // start times slowly): the stale lock is still taken over, once.
      for (const waitMs of [0, 50]) {
        writeFileSync(`${pf}.lock`, JSON.stringify({ ...heldBy, start: `${heldBy.start}-earlier`, token: `slow${waitMs}` }));
        let clock = Date.now();
        const slow = lockBeside(pf, { waitMs, now: () => clock, startOf: (pid) => { clock += 5_000; return lockStartOf(pid); } });
        ok(typeof slow === "function" && slow.held(), `a stale lock judged after the ${waitMs} ms wait is over is still taken over`);
        slow();
      }
      // Control: the same pid with its own start time is the live holder, kept.
      writeFileSync(`${pf}.lock`, JSON.stringify({ ...heldBy, token: "live" }));
      ok(lockFile(pf, { waitMs: 200 }) === null && JSON.parse(readFileSync(`${pf}.lock`, "utf8")).token === "live", "control: the same live pid with its own start time keeps the lock");
      // A lock naming a live pid and no start time (an earlier version's, or
      // written where none could be read): kept under ten minutes old, taken
      // over past them, so a reused pid never holds it for good.
      writeFileSync(`${pf}.lock`, JSON.stringify({ pid: child.pid, run: "r", token: "nostart" }));
      ok(lockFile(pf, { waitMs: 200 }) === null && JSON.parse(readFileSync(`${pf}.lock`, "utf8")).token === "nostart", "a lock naming a live pid with no start time is kept while under ten minutes old");
      utimesSync(`${pf}.lock`, old2, old2);
      const noStart = lockFile(pf, { waitMs: 200 });
      ok(typeof noStart === "function" && noStart.held() && JSON.parse(readFileSync(`${pf}.lock`, "utf8")).pid === process.pid, "and taken over once it is past ten minutes old");
      noStart();
      // Control: the paused holder with its own start time, eleven minutes old, is still kept.
      writeFileSync(`${pf}.lock`, JSON.stringify(heldBy));
      utimesSync(`${pf}.lock`, old2, old2);
      ok(lockFile(pf, { waitMs: 200 }) === null && readFileSync(`${pf}.lock`, "utf8") === JSON.stringify(heldBy), "control: a live holder whose start time matches keeps a lock eleven minutes old");
      writeFileSync(`${pf}.lock`, JSON.stringify(heldBy));
      const pl = new SpendLedger({ file: pf, dayCap: 10, now: () => T });
      ok(pl.record(0.2) === false && pendingChanges(pf) === 1, "a record waits for the paused holder's lock (kept in this process)");
      process.kill(child.pid, "SIGKILL");
      await new Promise((r) => child.on("exit", r));
      ok(flushSpendFile(pf) === "written" && JSON.parse(readFileSync(pf, "utf8")).days[dayKey(T)] === 200000, "once the holder is gone its lock is taken over at once and the record lands");
      // A lock naming a stopped pid, and one naming no holder dated in the future.
      writeFileSync(`${pf}.lock`, JSON.stringify({ pid: 2 ** 31 - 2, run: "x", token: "y" }));
      ok(pl.record(0.1) === true, "a lock naming a stopped holder is taken over at once");
      writeFileSync(`${pf}.lock`, "");
      const future = (Date.now() + 60_000) / 1000;
      utimesSync(`${pf}.lock`, future, future);
      ok(pl.record(0.1) === true, "a lock naming no holder dated in the future (a clock stepped back) is taken over");
      writeFileSync(`${pf}.lock`, "");
      const fresh = timed(() => lockFile(pf, { waitMs: 200 }));
      ok(fresh.r === null, "control: a fresh lock naming no holder (an earlier version's) is waited for");
      rmSync(`${pf}.lock`);
      // A hold another took over: held() says so, and its release leaves the new lock.
      const mine = lockFile(pf);
      const theirs = JSON.stringify({ pid: process.ppid, run: "other", token: "t" });
      writeFileSync(`${pf}.lock`, theirs);
      ok(mine.held() === false, "a hold whose lock was taken over knows it (held() is false), so it writes nothing");
      mine();
      ok(readFileSync(`${pf}.lock`, "utf8") === theirs, "and its release leaves the other holder's lock in place");
      rmSync(`${pf}.lock`);
      // A write whose lock another server took over while it ran writes nothing; it waits and lands later.
      const beforeTk = readFileSync(pf, "utf8");
      let once = true;
      const tk = updateSpendFile(pf, (doc) => { if (once) { once = false; writeFileSync(`${pf}.lock`, theirs); } return { ...doc, takenOver: true }; });
      ok(tk === "pending" && readFileSync(pf, "utf8") === beforeTk && readFileSync(`${pf}.lock`, "utf8") === theirs, "a write whose lock was taken over mid-write writes nothing and keeps the change");
      rmSync(`${pf}.lock`);
      ok(flushSpendFile(pf) === "written" && JSON.parse(readFileSync(pf, "utf8")).takenOver === true, "control: the kept change lands once the lock is free");
      // A FIFO at the lock's name (another local user's plant) is never
      // opened for a blocking read: the wait ends at its deadline with a
      // refusal. Run in a child with a time bound, so a read that blocks
      // fails this check instead of holding the suite.
      execFileSync("mkfifo", [`${pf}.lock`]);
      const fifoRun = spawnSync(process.execPath, ["--input-type=module", "-e", `import { lockBeside } from ${JSON.stringify(new URL("./staged-write.js", import.meta.url).href)};
        import { oursMs } from ${JSON.stringify(new URL("../scripts/lib/ours-clock.js", import.meta.url).href)};
        const t = oursMs(); const r = lockBeside(${JSON.stringify(pf)}, { waitMs: 200 }); process.stdout.write(JSON.stringify({ r: r === null ? null : "taken", ms: Math.round(oursMs() - t) }));`], { timeout: 10_000, encoding: "utf8" });
      const fifoOut = (() => { try { return JSON.parse(fifoRun.stdout); } catch { return null; } })();
      ok(fifoRun.status === 0 && fifoOut && fifoOut.r === null && fifoOut.ms < 1_500, `a FIFO at the lock's name is refused at the wait's end, never waited on (${fifoRun.signal || fifoRun.status}, ${fifoRun.stdout})`);
      rmSync(`${pf}.lock`);
      // A hold whose lock was replaced by a FIFO after it was taken: held()
      // and the release read the holder at once (no hold named), never wait.
      const heldRun = spawnSync(process.execPath, ["--input-type=module", "-e", `import { lockBeside } from ${JSON.stringify(new URL("./staged-write.js", import.meta.url).href)};
        import { rmSync } from "node:fs"; import { execFileSync } from "node:child_process";
        const r = lockBeside(${JSON.stringify(pf)}, { waitMs: 200 }); rmSync(${JSON.stringify(`${pf}.lock`)}); execFileSync("mkfifo", [${JSON.stringify(`${pf}.lock`)}]);
        const h = r.held(); r(); process.stdout.write(JSON.stringify({ taken: typeof r === "function", held: h }));`], { timeout: 10_000, encoding: "utf8" });
      const heldOut = (() => { try { return JSON.parse(heldRun.stdout); } catch { return null; } })();
      ok(heldRun.status === 0 && heldOut?.taken === true && heldOut.held === false, `a hold whose lock became a FIFO reads as not held, at once (${heldRun.signal || heldRun.status}, ${heldRun.stdout})`);
      rmSync(`${pf}.lock`);
      // Control: the same child with a plain lock naming a stopped holder takes it.
      writeFileSync(`${pf}.lock`, JSON.stringify({ pid: 2 ** 31 - 2, run: "x", token: "y" }));
      const plainRun = spawnSync(process.execPath, ["--input-type=module", "-e", `import { lockBeside } from ${JSON.stringify(new URL("./staged-write.js", import.meta.url).href)};
        const r = lockBeside(${JSON.stringify(pf)}, { waitMs: 200 }); if (r) r(); process.stdout.write(r ? "taken" : "refused");`], { timeout: 10_000, encoding: "utf8" });
      ok(plainRun.status === 0 && plainRun.stdout === "taken", `control: the same child takes a plain lock naming a stopped holder (${plainRun.stdout})`);
      // Anything at the lock's name that is not a plain file: refused at the deadline, never a spin.
      mkdirSync(`${pf}.lock`);
      const dirLock = timed(() => lockFile(pf, { waitMs: 200 }));
      ok(dirLock.r === null && dirLock.ms < 1_500, `a folder at the lock's name is refused at the wait's end (${dirLock.ms} ms)`);
      const adoptTimed = timed(() => createHeldPayments({ file: pf }).adopt());
      ok(adoptTimed.ms < 5_000 && Array.isArray(adoptTimed.r), `held-payment takeover at start ends too (${adoptTimed.ms} ms)`);
      rmSync(`${pf}.lock`, { recursive: true, force: true });
    }
    // A spend file that cannot be read is never written over.
    const u = tmp(), uf = join(u, "spend.json");
    writeFileSync(uf, "not json", { mode: 0o600 });
    new SpendLedger({ file: uf, dayCap: 1 }).record(0.1);
    ok(readFileSync(uf, "utf8") === "not json" && pendingChanges(uf) === 0, "control: an unreadable spend file is left as it is");
  }

  // 4. Two processes, one spend file.
  for (let run = 0; run < 5; run++) {
    const d = tmp(), f = join(d, "spend.json");
    const racer = () => new Promise((r) => spawn(process.execPath, [SELF, "racer", f, String(T)], { stdio: "inherit" }).on("exit", r));
    const codes = await Promise.all([racer(), racer()]);
    const v = JSON.parse(readFileSync(f, "utf8")).days[dayKey(T)];
    ok(codes.every((c) => c === 0) && v === 2 * RACE_N * 10000 && !existsSync(`${f}.lock`), `run ${run}: two processes recording ${RACE_N} confirmed $0.01 payments each lose none (${v / 1e6} USD of ${2 * RACE_N * 0.01})`);
  }

  // 5. A config folder other users can write to (group or other write bit,
  // sticky or not) or that another user owns keeps nothing: in it, another
  // user could remove the spend file (read as nothing spent) or plant a file
  // under a name about to be used. Every writer refuses it, the caps refuse to
  // pay rather than read it, and a private folder is the control.
  {
    const uid = process.getuid();
    const own = tmp();
    ok(configDirProblem(own) === null && configDirProblem(join(own, "not-yet")) === null, "control: a private folder of this user, and one not made yet, are fine");
    const shared = tmp(); chmodSync(shared, 0o777);
    const sticky = tmp(); chmodSync(sticky, 0o1777);
    const group = tmp(); chmodSync(group, 0o770);
    for (const [name, d] of [["world-writable", shared], ["world-writable with the sticky bit", sticky], ["group-writable", group]]) {
      ok(/other users can write to the config folder/.test(configDirProblem(d) || ""), `a ${name} folder is refused (${configDirProblem(d)})`);
    }
    ok(/belongs to another user/.test(configDirProblem(own, { uid: uid + 1 }) || ""), "a folder another user owns is refused");
    ok(configDirProblem(shared, { platform: "win32" }) === null, "control: Windows folders are not read by mode");
    const filePlanted = join(own, "a-file"); writeFileSync(filePlanted, "x", { mode: 0o600 });
    ok(/is not a folder/.test(configDirProblem(filePlanted) || ""), "a file where the folder should be is refused");

    let thrown = null;
    try { ensureConfigDir(shared); } catch (e) { thrown = e; }
    ok(thrown?.code === CONFIG_DIR_SHARED && /keeps nothing there/.test(thrown.message) && /AGENT402_CONFIG_DIR/.test(thrown.message), `ensureConfigDir refuses a shared folder and says what to do (${thrown?.message})`);
    const fresh = join(own, "made", "agent402");
    ok(ensureConfigDir(fresh) === fresh && mode(fresh) === 0o700, "control: a folder ensureConfigDir makes is private and accepted");

    // The daily and monthly caps refuse to pay rather than read a spend file
    // another user could remove; the same ledger in a private folder pays.
    const sharedLedger = new SpendLedger({ file: join(shared, "spend.json"), dayCap: 5 });
    const r = sharedLedger.refusal(0.01, "weather");
    ok(/^Refused without paying: the spend ledger at .* is not trusted, so the daily and monthly caps cannot be checked: other users can write to the config folder/.test(r || ""), `the caps refuse in a shared folder, naming why (${r})`);
    ok(sharedLedger.leftUsd !== undefined && (() => { try { sharedLedger.leftUsd(); return false; } catch { return true; } })(), "the ledger's left amount is not read there either");
    ok(new SpendLedger({ file: join(own, "spend.json"), dayCap: 5 }).refusal(0.01, "weather") === null, "control: the same ledger in a private folder pays");
    ok(new SpendLedger({ file: join(shared, "spend.json") }).refusal(0.01, "weather") === null, "control: with no cap set nothing is read, as before");
    const outsideShared = new OutsideCaps({ file: join(shared, "spend.json"), env: { AGENT402_OUTSIDE_MAX_PER_DAY: "5" } });
    const or = outsideShared.refusal(0.01, { payTo: "0x" + "ab".repeat(20), host: "seller.example" });
    ok(/^Refused without paying: the spend ledger at .* is not trusted, so the outside-seller caps cannot be checked/.test(or?.text || ""), `the outside-seller caps refuse in a shared folder (${or?.text})`);
    ok(new OutsideCaps({ file: join(own, "spend.json"), env: { AGENT402_OUTSIDE_MAX_PER_DAY: "5" } }).refusal(0.01, { payTo: "0x" + "ab".repeat(20), host: "seller.example" }) === null, "control: the outside-seller caps pay from a private folder");

    // The other writers keep nothing in it.
    const warned = [];
    const held = createHeldPayments({ file: join(shared, "spend.json"), warn: (m) => warned.push(m) });
    held.add(0.5, Date.now() + 60_000);
    ok(!existsSync(join(shared, "spend.json")) && /held in this process only/.test(warned[0] || ""), `a held payment is kept in this process only, not written to a shared folder (${warned[0]})`);
    ok(installId({ dir: shared, env: {} }) === null && !existsSync(join(shared, "install-id")), "no install id is made in a shared folder");
    const rw = [];
    const line = appendReceipt(shared, { host: "seller.example", network: "eip155:8453", verdict: "confirmed", transaction: "0x" + "be".repeat(32) }, { warn: (m) => rw.push(m) });
    ok(line?.transaction === "0x" + "be".repeat(32) && !existsSync(join(shared, RECEIPTS_FILE)) && /keeps nothing there/.test(rw[0] || ""), `a receipt is not written to a shared folder; the line is still returned (${rw[0]})`);
    const ks = storeKey("0x" + "33".repeat(32), { kind: "file", dir: shared });
    ok(ks.stored === false && /other users can write to the config folder/.test(ks.reason) && !existsSync(keyFile(shared)), `the key store keeps its own refusal text (${ks.reason})`);
    ok(readdirSync(shared).length === 0 && readdirSync(sticky).length === 0, "nothing at all was written to the shared folders");
    const ownHeld = createHeldPayments({ file: join(own, "spend.json") });
    ownHeld.add(0.5, Date.now() + 60_000);
    ok(existsSync(join(own, "spend.json")) && installId({ dir: own, env: {} }) !== null, "control: the same writers keep their files in a private folder");
  }

  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`agent402-mcp config files: ${pass} checks passed`);
