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
//      lock is free, never written without it; a stale lock is taken over;
//   4. two processes each recording 300 confirmed payments into one spend
//      file, five times over, lose none.
// Offline: temp folders only.
//
//   node mcp/test-config-files.js   (also run by mcp/test.js)
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, symlinkSync, chmodSync, mkdirSync, utimesSync, existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readOwnFile, appendOwnFile } from "./staged-write.js";
import { SpendLedger, lockFile, pendingChanges, flushSpendFile } from "./spend-ledger.js";
import { OutsideCaps } from "./outside-caps.js";
import { createHeldPayments } from "./held-payments.js";
import { otherServersHeld, createSessionStore, SESSIONS_FILE } from "./mpp-session-pay.js";
import { installId } from "./install-id.js";
import { appendReceipt, readReceipts, RECEIPTS_FILE } from "./receipt-log.js";

const SELF = fileURLToPath(import.meta.url);
const RACE_N = 300;
if (process.argv[2] === "racer") {
  const l = new SpendLedger({ file: process.argv[3], dayCap: 1e9 });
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
  const timed = (fn) => { const t = Date.now(); let r, e = null; try { r = fn(); } catch (x) { e = x; } return { r, e, ms: Date.now() - t }; };
  const SPEND_DOC = JSON.stringify({ version: 1, unit: "micro-USD", days: { [new Date().toISOString().slice(0, 10)]: 4_000_000 }, months: {}, held: [{ id: "h1", micro: 30000, until: Date.now() + 600_000, pid: 1 }] }) + "\n";

  // Each kind of planted entry at a file's name, and the plain-file control.
  const plant = {
    link: (f) => { const v = victimOf(readFileSync(f, "utf8")); rmSync(f); symlinkSync(v, f); },
    fifo: (f) => { rmSync(f); execFileSync("mkfifo", [f]); },
    dir: (f) => { rmSync(f); mkdirSync(f); },
  };
  // 1. Every reader of a config-folder file.
  const readers = [
    { name: "daily caps (spend.json)", file: "spend.json", body: SPEND_DOC,
      read: (d) => new SpendLedger({ file: join(d, "spend.json"), dayCap: 5 }).refusal(2, "x"),
      plain: (r) => r && /\$1\.0000 left today/.test(r), refused: (r) => /cannot be read/.test(String(r)) },
    { name: "outside-seller caps (spend.json)", file: "spend.json", body: JSON.stringify({ outside: { day: new Date().toISOString().slice(0, 10), totalMicro: 70000, sellers: {} } }),
      read: (d) => new OutsideCaps({ file: join(d, "spend.json"), env: {} }).status(),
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
    const line = { host: "seller.example", path: "/x", payTo: "0xabc", network: "eip155:8453", amount: "1000", usd: 0.001, transaction: "0xdead", status: 200, verdict: "paid" };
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
    ok(untouched(v, "export PATH=/usr/bin\n") && back.transaction === "0xdead" && /is a link/.test(warned[0] || ""), `a link at receipts.jsonl is never written through or chmodded; the line is still returned and the refusal named (${warned[0]})`);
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
  }

  // 3. The lock.
  {
    const d = tmp(), f = join(d, "spend.json");
    const hold = lockFile(f);
    ok(typeof hold === "function" && existsSync(`${f}.lock`), "control: a free lock is taken");
    const second = timed(() => lockFile(f, { waitMs: 200 }));
    ok(second.r === null && second.ms >= 200 && second.ms < 1_500, `a lock held past the wait is null, never a release that holds nothing (${second.ms} ms)`);
    // A confirmed record while another server holds the lock: kept, counted, not written.
    const l = new SpendLedger({ file: f, dayCap: 1 });
    const t0 = Date.now();
    const landed = l.record(0.4);
    ok(landed === false && pendingChanges(f) === 1 && Date.now() - t0 < 1_500, "a record made while the lock is held waits a short while, then is kept in this process");
    ok(!existsSync(f), "nothing is written without the lock");
    ok(/\$0\.6000 left today/.test(l.refusal(0.7, "x") || ""), "the waiting record is counted by this process's caps at once");
    ok(createHeldPayments({ file: f }).add(0.05, Date.now() + 60_000) && pendingChanges(f) === 2, "a held-payment row made while the lock is held waits beside it");
    ok(new OutsideCaps({ file: f, env: {} })._record(20000, ["host:s"]) === undefined && pendingChanges(f) === 3, "an outside-seller total made while the lock is held waits beside them");
    // Session rows (async) wait for the lock, without holding the event loop.
    const store = createSessionStore({ dir: d, lock: lockFile });
    const sessionLock = lockFile(join(d, SESSIONS_FILE));
    let ticks = 0;
    const tick = setInterval(() => { ticks++; }, 10);
    const put = store.remove("none");
    await new Promise((r) => setTimeout(r, 300));
    ok(!existsSync(join(d, SESSIONS_FILE)) && ticks >= 10, `a sessions write waits for the lock while the event loop runs (${ticks} ticks)`);
    sessionLock();
    await put;
    clearInterval(tick);
    ok(JSON.parse(readFileSync(join(d, SESSIONS_FILE), "utf8")).channels.length === 0, "the sessions write lands once the lock is free");
    hold();
    // The retry lands the waiting changes in one locked write.
    const end = Date.now() + 3_000;
    while (pendingChanges(f) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    const doc = JSON.parse(readFileSync(f, "utf8"));
    ok(pendingChanges(f) === 0 && Object.values(doc.days)[0] === 400000 && doc.held?.length === 1 && doc.outside?.totalMicro === 20000, `the waiting changes land once the lock is free (${JSON.stringify(doc).slice(0, 200)})`);
    ok(!existsSync(`${f}.lock`), "the lock is released after the retry");
    ok(flushSpendFile(f) === "written", "control: nothing more waits");
    // A stale lock (a writer that stopped) is taken over.
    writeFileSync(`${f}.lock`, "");
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(`${f}.lock`, old, old);
    ok(l.record(0.1) === true && Object.values(JSON.parse(readFileSync(f, "utf8")).days)[0] === 500000, "a stale lock is taken over and the record is written");
    // A spend file that cannot be read is never written over.
    const u = tmp(), uf = join(u, "spend.json");
    writeFileSync(uf, "not json", { mode: 0o600 });
    new SpendLedger({ file: uf, dayCap: 1 }).record(0.1);
    ok(readFileSync(uf, "utf8") === "not json" && pendingChanges(uf) === 0, "control: an unreadable spend file is left as it is");
  }

  // 4. Two processes, one spend file.
  for (let run = 0; run < 5; run++) {
    const d = tmp(), f = join(d, "spend.json");
    const racer = () => new Promise((r) => spawn(process.execPath, [SELF, "racer", f], { stdio: "inherit" }).on("exit", r));
    const codes = await Promise.all([racer(), racer()]);
    const v = Object.values(JSON.parse(readFileSync(f, "utf8")).days)[0];
    ok(codes.every((c) => c === 0) && v === 2 * RACE_N * 10000 && !existsSync(`${f}.lock`), `run ${run}: two processes recording ${RACE_N} confirmed $0.01 payments each lose none (${v / 1e6} USD of ${2 * RACE_N * 0.01})`);
  }

  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`agent402-mcp config files: ${pass} checks passed`);
