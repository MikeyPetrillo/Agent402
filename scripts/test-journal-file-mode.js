// The local journal file the shared dead-letter writer keeps
// (createDeadLetter, src/ledger-mirror.js) is private to this process's user,
// for every journal it writes (sales, refunds, checkout finals, subscriptions,
// decide, outbound, gateway pending, late settlements, sanctions events):
// created 0600 whatever the umask, an existing 0644 one made 0600 on the next
// append, a link or a FIFO at the path refused (a write answers null and is
// logged, a read finds nothing, the link's target untouched), the compaction's
// temp file created 0600 without following a link, a directory it makes 0700.
// Rows behave as before: append, list, drain, replay from a fresh instance.
// Offline.
//
//   node scripts/test-journal-file-mode.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync, readFileSync, statSync, lstatSync, symlinkSync, chmodSync, existsSync, rmSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeadLetter } from "../src/ledger-mirror.js";

const realError = console.error;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; realError(`FAIL - ${m}`); } };
const mode = (p) => statSync(p).mode & 0o777;
const dir = mkdtempSync(join(tmpdir(), "journal-file-mode-"));
process.umask(0o022); // the umask a bare deploy runs under: an unprotected create lands 0644

const errors = [];
console.error = (...a) => { errors.push(a.join(" ")); };
const restore = () => { console.error = realError; };

try {
  // ---- a new journal is 0600; its own directory 0700 ----
  {
    const file = join(dir, "fresh", "sub", "a.pending.ndjson");
    const dl = createDeadLetter({ file });
    const id = dl.add("row", { n: 1 });
    ok(id != null, "a write to a new journal lands");
    ok(mode(file) === 0o600, `a new journal is created 0600 (is ${mode(file).toString(8)})`);
    ok(mode(join(dir, "fresh", "sub")) === 0o700 && mode(join(dir, "fresh")) === 0o700, "directories the writer makes are 0700");
    ok(mode(dir) === 0o700, "an existing directory is left as it was");
  }

  // ---- an existing 0644 journal becomes 0600 on the next append, rows kept ----
  {
    const file = join(dir, "old.pending.ndjson");
    writeFileSync(file, JSON.stringify({ id: "1-aa", kind: "row", payload: { n: 0 }, at: 1 }) + "\n");
    chmodSync(file, 0o644);
    const dl = createDeadLetter({ file });
    ok(dl.list().length === 1, "an existing journal of ours is read");
    ok(dl.add("row", { n: 1 }) != null, "an append to an existing journal lands");
    ok(mode(file) === 0o600, `an existing 0644 journal is 0600 after the append (is ${mode(file).toString(8)})`);
    ok(dl.list().map((e) => e.payload.n).join(",") === "0,1", "earlier rows are kept beside the new one");
  }

  // ---- a link at the journal path is refused; its target untouched ----
  {
    const target = join(dir, "victim.txt");
    writeFileSync(target, JSON.stringify({ id: "9-ff", kind: "row", payload: { forged: true }, at: 1 }) + "\n");
    chmodSync(target, 0o644);
    const before = readFileSync(target, "utf8");
    const file = join(dir, "linked.pending.ndjson");
    symlinkSync(target, file);
    errors.length = 0;
    const dl = createDeadLetter({ file });
    const id = dl.add("row", { n: 1 });
    ok(id === null, "a write to a link at the journal path answers null (the caller's failure path)");
    ok(errors.some((e) => e.includes("[ledger-journal]") && e.includes("linked.pending.ndjson")), "the refused write is logged");
    ok(readFileSync(target, "utf8") === before, "the link's target keeps its content");
    ok(mode(target) === 0o644, "the link's target keeps its mode");
    ok(dl.list().length === 0, "a read through the link finds no entries (a forged row is never replayed)");
    ok(lstatSync(file).isSymbolicLink(), "the link itself is left in place");
  }

  // ---- a FIFO at the path is refused without blocking (in a child, so a blocking open fails here instead of hanging) ----
  {
    const file = join(dir, "fifo.pending.ndjson");
    let made = false;
    try { execFileSync("mkfifo", [file]); made = true; } catch { /* no mkfifo */ }
    if (made) {
      const mod = new URL("../src/ledger-mirror.js", import.meta.url).href;
      const code = `const { createDeadLetter } = await import(${JSON.stringify(mod)});
        const errs = []; console.error = (...a) => errs.push(a.join(" "));
        const dl = createDeadLetter({ file: ${JSON.stringify(file)} });
        const listed = dl.list().length;
        const refusedRead = errs.some((e) => e.includes("not a regular file"));
        const id = dl.add("row", { n: 1 });
        process.stdout.write(JSON.stringify({ listed, refusedRead, id }));`;
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 15_000, env: process.env });
      let out = null; try { out = JSON.parse(r.stdout); } catch { /* below */ }
      ok(out != null, `the FIFO reads and writes return (${r.error ? r.error.code : "exit " + r.status})`);
      ok(out?.listed === 0, "a read of a FIFO at the path finds no entries");
      ok(out?.refusedRead === true, "the read is refused as not a regular file, and logged");
      ok(out != null && out.id === null, "a write to a FIFO at the path answers null");
    } else ok(!process.env.CI, "mkfifo is available under CI");
  }

  // ---- the compaction's temp file: 0600, never written through a link ----
  {
    const file = join(dir, "compact.pending.ndjson");
    const dl = createDeadLetter({ file });
    const ids = [];
    for (let i = 0; i < 201; i++) ids.push(dl.add("row", { n: i }));
    ok(ids.every((x) => x != null), "201 writes land");
    const target = join(dir, "tmp-victim.txt");
    writeFileSync(target, "untouched\n");
    chmodSync(target, 0o644);
    symlinkSync(target, `${file}.tmp`);
    for (let i = 0; i < 200; i++) dl.remove(ids[i]);
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    ok(lines.length === 1 && JSON.parse(lines[0]).payload.n === 200, `the compaction rewrote the journal to the one live row (${lines.length} lines)`);
    ok(mode(file) === 0o600, `the rewritten journal (the renamed temp file) is 0600 (is ${mode(file).toString(8)})`);
    ok(!lstatSync(file).isSymbolicLink(), "the rewritten journal is a regular file");
    ok(readFileSync(target, "utf8") === "untouched\n" && mode(target) === 0o644, "a link at the temp path is not written through");
    ok(!existsSync(`${file}.tmp`), "no temp file is left behind");
  }

  // ---- a stale 0644 temp file is replaced, never reused ----
  {
    const file = join(dir, "stale.pending.ndjson");
    writeFileSync(`${file}.tmp`, "stale\n");
    chmodSync(`${file}.tmp`, 0o644);
    const dl = createDeadLetter({ file });
    const ids = [];
    for (let i = 0; i < 201; i++) ids.push(dl.add("row", { n: i }));
    for (let i = 0; i < 200; i++) dl.remove(ids[i]);
    ok(mode(file) === 0o600 && !readFileSync(file, "utf8").includes("stale"), "a stale temp file is not reused by the compaction");
  }

  // ---- rows: append, list, pending, drain, replay from a fresh instance ----
  {
    const file = join(dir, "rows.pending.ndjson");
    const dl = createDeadLetter({ file });
    const a = dl.add("sale", { n: 1 });
    const b = dl.add("sale", { n: 2 }, { pending: true });
    const c = dl.add("sale", { n: 3 });
    ok(dl.list().map((e) => e.payload.n).join(",") === "1,3", "a pending entry is held from the replay");
    ok(dl.state().total === 3 && dl.state().waiting === 2, "state counts every entry and the waiting ones");
    dl.release(b);
    const seen = [];
    const landed = await dl.drain(async (e) => { seen.push(e.payload.n); return e.payload.n === 3 ? "keep" : "landed"; });
    ok(landed === 2 && seen.join(",") === "1,2,3", "drain applies every entry in order and counts the landed ones");
    const fresh = createDeadLetter({ file });
    ok(fresh.list().map((e) => e.payload.n).join(",") === "3", "a fresh instance replays only the kept entry");
    ok(a != null && c != null, "ids are returned for written entries");
  }

  // ---- the sanctions events journal, through its own module ----
  {
    const sdir = join(dir, "sanctions-root", "nested");
    process.env.SANCTIONS_EVENTS_FILE = join(sdir, "sanctions.jsonl");
    const sanc = await import("../src/sanctions-events.js");
    await sanc.recordSanctionsEvent({ kind: "screen-hit", address: "0x00000000000000000000000000000000000000a4" });
    await sanc.flushSanctionsEvents();
    const j = `${process.env.SANCTIONS_EVENTS_FILE}.pending.ndjson`;
    ok(existsSync(j) && mode(j) === 0o600, `the sanctions journal is created 0600 (is ${existsSync(j) ? mode(j).toString(8) : "absent"})`);
    ok(mode(process.env.SANCTIONS_EVENTS_FILE) === 0o600, "the sanctions store beside it is 0600");
    ok(mode(sdir) === 0o700, "the directory made for them is 0700");
  }
} finally {
  restore();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
