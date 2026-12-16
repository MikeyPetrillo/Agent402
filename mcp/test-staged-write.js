// Every file this package stages in the config folder goes through one helper
// (./staged-write.js): a random temp name created exclusively, never through a
// symbolic link, then renamed over the file. Another local user who can write
// the config folder may plant a link where a writer used to stage
// (`<file>.<pid>.tmp`), at a guessed staging name, or at the file itself:
//   1. per writer (spend ledger, outside-seller totals, held payments, MPP
//      sessions, install id, the wallet key file, the init backup), a link at
//      the old staging name and at the file's own name is never written
//      through: its target keeps its content and mode, and the file lands as a
//      0600 plain file with the contents a normal write gives (control);
//   2. a staging name that already exists (a guessed name) is refused with
//      EEXIST: the target, the file and the link are left as they were;
//   3. a failed write leaves no temp file behind.
// Offline: temp folders only.
//
//   node mcp/test-staged-write.js   (also run by mcp/test.js)
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, lstatSync, symlinkSync, chmodSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileStaged } from "./staged-write.js";
import { SpendLedger, dayKey } from "./spend-ledger.js";
import { OutsideCaps } from "./outside-caps.js";
import { createHeldPayments } from "./held-payments.js";
import { createSessionStore, SESSIONS_FILE } from "./mpp-session-pay.js";
import { installId } from "./install-id.js";
import { storeKey } from "./key-store.js";
import { backupFile, backupPathOf } from "./init.js";

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };

if (process.platform === "win32") {
  console.log("agent402-mcp staged writes: symbolic link checks are POSIX only (skipped on Windows)");
} else {
  const dirs = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-stage-")); chmodSync(d, 0o700); dirs.push(d); return d; };
  const mode = (p) => statSync(p).mode & 0o777;
  const victimOf = () => { const d = tmp(); const v = join(d, "victim.txt"); writeFileSync(v, "victim\n"); chmodSync(v, 0o644); return v; };
  const untouched = (v) => readFileSync(v, "utf8") === "victim\n" && mode(v) === 0o644;
  const plain600 = (f) => !lstatSync(f).isSymbolicLink() && lstatSync(f).isFile() && mode(f) === 0o600;
  const noTemps = (d) => readdirSync(d).filter((n) => n.endsWith(".tmp") && !lstatSync(join(d, n)).isSymbolicLink()).length === 0;

  // Each writer: write once in a clean folder (control), and once with links
  // planted at `<file>.<pid>.tmp` and, separately, at the file itself.
  // One instant for the ledger: its record is read back under its own UTC day.
  const T = Date.now();
  const writers = [
    { name: "spend ledger", file: "spend.json", write: (dir) => new SpendLedger({ file: join(dir, "spend.json"), dayCap: 100, now: () => T }).record(0.25), check: (doc) => doc.days?.[dayKey(T)] === 250000 },
    { name: "outside-seller totals", file: "spend.json", write: (dir) => new OutsideCaps({ file: join(dir, "spend.json"), env: {} })._record(10000, ["k"]), check: (doc) => doc.outside?.totalMicro === 10000 && doc.outside.sellers.k === 10000 },
    { name: "held payments", file: "spend.json", write: (dir) => { ok(createHeldPayments({ file: join(dir, "spend.json") }).add(0.02, Date.now() + 60_000), "held payment added"); }, check: (doc) => doc.held?.length === 1 && doc.held[0].micro === 20000 },
    { name: "MPP sessions", file: SESSIONS_FILE, write: (dir) => createSessionStore({ dir }).remove("none"), check: (doc) => doc.version === 1 && Array.isArray(doc.channels) && doc.channels.length === 0 },
    { name: "install id", file: "install-id", write: (dir) => { ok(installId({ dir, env: {} }), "install id made"); }, text: true, check: (t) => /^[0-9a-f]{32}\n$/.test(t) },
    { name: "wallet key file", file: "wallet-key", write: (dir) => { const r = storeKey("0x" + "11".repeat(32), { kind: "file", dir, run: () => ({ status: 1 }) }); ok(r.stored, `key stored (${JSON.stringify(r)})`); }, text: true, check: (t) => t.trim() === "0x" + "11".repeat(32) },
  ];
  for (const w of writers) {
    const read = (f) => (w.text ? readFileSync(f, "utf8") : JSON.parse(readFileSync(f, "utf8")));
    // Control: a clean folder.
    const c = tmp();
    await w.write(c);
    const f0 = join(c, w.file);
    ok(plain600(f0) && w.check(read(f0)) && noTemps(c), `control: the ${w.name} writes ${w.file} as a 0600 plain file with its contents, no temp left`);
    // A link at the old predictable staging name.
    const d1 = tmp(), v1 = victimOf();
    symlinkSync(v1, join(d1, `${w.file}.${process.pid}.tmp`));
    await w.write(d1);
    const f1 = join(d1, w.file);
    ok(untouched(v1) && plain600(f1) && w.check(read(f1)) && noTemps(d1), `the ${w.name} never writes through a link at ${w.file}.<pid>.tmp: its target keeps content and mode, and the file is a 0600 plain file`);
    // A link at the file's own name: replaced, never written through.
    if (w.name !== "MPP sessions" && w.name !== "install id") {
      // (the sessions file and install id read the file first: a link to a
      // non-JSON target is read as unreadable and kept aside, or not an id)
      const d2 = tmp(), v2 = victimOf();
      symlinkSync(v2, join(d2, w.file));
      try { await w.write(d2); } catch { /* an unreadable file may be refused */ }
      ok(untouched(v2), `the ${w.name} never writes through a link at ${w.file} itself (its target keeps content and mode)`);
    }
  }

  // The init backup copy: a link planted at the old-style backup temp names
  // and at the backup's own name is never written through.
  {
    const d = tmp(), v = victimOf();
    const src = join(d, "client.json");
    writeFileSync(src, "{\"a\":1}\n", { mode: 0o600 });
    symlinkSync(v, backupPathOf(src));
    const dest = backupFile(src);
    ok(untouched(v) && plain600(dest) && readFileSync(dest, "utf8") === "{\"a\":1}\n" && noTemps(d), "the init backup replaces a link at its own name as a copy with the file's mode; the link's target keeps content and mode");
    chmodSync(src, 0o644);
    ok(mode(backupFile(src)) === 0o644, "control: the backup keeps the source file's mode");
  }

  // The helper: a guessed staging name that already exists is refused.
  {
    const d = tmp(), v = victimOf();
    const f = join(d, "f.json");
    writeFileSync(f, "old\n", { mode: 0o600 });
    symlinkSync(v, join(d, "guessed.tmp"));
    let code = null;
    try { writeFileStaged(f, "new\n", { stagingName: "guessed.tmp" }); } catch (e) { code = e?.code; }
    ok(code === "EEXIST" && untouched(v) && readFileSync(f, "utf8") === "old\n" && lstatSync(join(d, "guessed.tmp")).isSymbolicLink(), "a staging name that already exists is refused with EEXIST: the target and the file keep their content, the link is left");
    writeFileSync(join(d, "plain.tmp"), "someone else's\n");
    code = null;
    try { writeFileStaged(f, "new\n", { stagingName: "plain.tmp" }); } catch (e) { code = e?.code; }
    ok(code === "EEXIST" && readFileSync(join(d, "plain.tmp"), "utf8") === "someone else's\n", "an existing plain file at the staging name is refused and left as it was");
    rmSync(join(d, "plain.tmp"));
    // The wallet key store reports it in words.
    const kd = tmp();
    symlinkSync(v, join(kd, "planted.tmp"));
    const r = storeKey("0x" + "22".repeat(32), { kind: "file", dir: kd, run: () => ({ status: 1 }), stagingName: "planted.tmp" });
    ok(!r.stored && /already exists at .*planted\.tmp/.test(r.reason) && untouched(v), `the key store refuses a staging name that exists and names it (${JSON.stringify(r)})`);
    // A failed rename (the target is a folder) removes its own temp file.
    const blocked = join(d, "dir-target");
    mkdirSync(join(blocked, "inner"), { recursive: true });
    let threw = false;
    try { writeFileStaged(blocked, "x\n"); } catch { threw = true; }
    ok(threw && noTemps(d), "a write that cannot be renamed into place throws and leaves no temp file");
    // Controls: contents, Buffer data and mode.
    writeFileStaged(f, "new\n");
    ok(readFileSync(f, "utf8") === "new\n" && plain600(f) && noTemps(d), "control: a staged write replaces the file at 0600");
    writeFileStaged(f, Buffer.from("bytes\n"), { mode: 0o640 });
    ok(readFileSync(f, "utf8") === "bytes\n" && mode(f) === 0o640, "control: a Buffer is written whole and the mode given is kept");
    const big = "x".repeat(3 * 1024 * 1024);
    writeFileStaged(f, big);
    ok(readFileSync(f, "utf8") === big, "control: a large write is written whole");
  }

  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`agent402-mcp staged writes: ${pass} checks passed`);
