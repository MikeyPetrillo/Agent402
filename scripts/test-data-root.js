#!/usr/bin/env node
// Where a server's file stores live by default (src/data-root.js), and why a
// shared temp directory is not it. Offline.
//   1. The order: AGENT402_DATA_DIR, the /data volume, the temp directory
//      under NODE_ENV=production (as before), else the checkout's own data
//      directory, made 0700; a checkout that cannot be written falls back to
//      the temp directory.
//   2. Two checkouts get two directories.
//   3. State an earlier version left in the temp directory is named in the
//      boot lines with what it holds, and is never chosen without the variable.
//   4. The failure this replaces: one server holds a SQLite store open in WAL
//      mode, the database file is removed under it, and the next opener of the
//      same path fails its first read with SQLITE_IOERR_SHORT_READ. Two
//      directories never meet it.
//   5. The server prints the line before any store opens, and the ignore files
//      keep the directory out of commits and images.
//   node scripts/test-data-root.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { dataRoot, dataRootReport, legacyTempState, checkoutDataDir, LEGACY_STORES, LEGACY_TEMP_ROOT } from "../src/data-root.js";
import { serverSource } from "./lib/server-source.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const scratch = mkdtempSync(join(tmpdir(), "a402-data-root-"));
process.on("exit", () => { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });
const none = () => [];

// 1. the order
{
  const a = join(scratch, "checkout-a"); mkdirSync(a);
  ok(dataRoot({ AGENT402_DATA_DIR: "/x/y", NODE_ENV: "production" }) === "/x/y", "AGENT402_DATA_DIR is read first, whatever else is set");
  const vol = dataRootReport({}, { volume: true, checkoutRoot: a, legacy: none });
  ok(vol.dir === "/data" && vol.source === "volume", "then the /data volume when mounted");
  const prod = dataRootReport({ NODE_ENV: "production" }, { volume: false, checkoutRoot: a, legacy: none });
  ok(prod.dir === LEGACY_TEMP_ROOT && prod.source === "temp" && !existsSync(join(a, "data")), "under NODE_ENV=production with no volume the temp directory stays the default, and no directory is made in the checkout");
  ok(/AGENT402_DATA_DIR/.test(prod.lines[0]) && /\/data/.test(prod.lines[0]), "...and its boot line names the variable and the volume");
  const own = dataRootReport({}, { volume: false, checkoutRoot: a, legacy: none });
  ok(own.dir === join(a, "data") && own.source === "checkout" && own.dir === checkoutDataDir(a), "otherwise the checkout's own data directory");
  ok((statSync(own.dir).mode & 0o777) === 0o700, "...made 0700");
  ok(own.lines.length === 1 && own.lines[0].includes(own.dir) && /AGENT402_DATA_DIR/.test(own.lines[0]), "...and one boot line says where state lives and which variable moves it");
  const ro = dataRootReport({}, { volume: false, checkoutRoot: a, legacy: none, makeDir: () => { throw new Error("read-only"); } });
  ok(ro.dir === LEGACY_TEMP_ROOT && ro.source === "temp-fallback" && /could not be created/.test(ro.lines[0]), "a checkout that cannot be written falls back to the temp directory and says so");
  ok(dataRoot() === process.env.AGENT402_DATA_DIR && dataRoot() !== LEGACY_TEMP_ROOT, "this suite reads a directory of its own (scripts/lib/own-stats.js)");
}

// 2. two checkouts, two directories
{
  const a = join(scratch, "two-a"), b = join(scratch, "two-b"); mkdirSync(a); mkdirSync(b);
  const ra = dataRootReport({}, { volume: false, checkoutRoot: a, legacy: none }), rb = dataRootReport({}, { volume: false, checkoutRoot: b, legacy: none });
  ok(ra.dir !== rb.dir && ra.dir.startsWith(a) && rb.dir.startsWith(b), "two checkouts on one machine get two data directories");
}

// 3. state left in the temp directory is named, never silently read or dropped
{
  const old = join(scratch, "old-tmp"); mkdirSync(old);
  ok(legacyTempState(old).length === 0, "control: an empty directory holds no earlier state");
  writeFileSync(join(old, "agent402-pow.db"), "x");
  writeFileSync(join(old, "agent402-refunds.db"), "x");
  mkdirSync(join(old, "credits")); // empty: not state
  mkdirSync(join(old, "human-checkout")); writeFileSync(join(old, "human-checkout", "r.json"), "{}");
  writeFileSync(join(old, "unrelated.db"), "x");
  const left = legacyTempState(old).map((s) => s.name).sort();
  ok(JSON.stringify(left) === JSON.stringify(["agent402-pow.db", "agent402-refunds.db", "human-checkout"]), `the stores an earlier version left are found by name, an empty directory and an unrelated file are not (${left.join(", ")})`);
  const c = join(scratch, "checkout-legacy"); mkdirSync(c);
  const rep = dataRootReport({}, { volume: false, checkoutRoot: c, legacyDir: old });
  ok(rep.dir === join(c, "data"), "the checkout's directory is still the default beside earlier state");
  const warn = rep.lines[1] || "";
  ok(rep.lines.length === 2 && /WARNING/.test(warn) && warn.includes("agent402-refunds.db") && warn.includes("human-checkout") && warn.includes("agent402-pow.db"), "a boot warning names every store left behind");
  ok(/paid state/.test(warn) && /refunds owed/.test(warn) && /card report purchases/.test(warn) && !/used proof-of-work challenges/.test(warn), "...and says which of them hold paid state");
  ok(warn.includes(`AGENT402_DATA_DIR=${LEGACY_TEMP_ROOT}`) && /-wal and -shm/.test(warn), "...with both ways to keep it: the variable, or moving each database with its -wal and -shm");
  const onlyPow = join(scratch, "old-pow"); mkdirSync(onlyPow); writeFileSync(join(onlyPow, "agent402-pow.db"), "x");
  ok(/None of these holds paid state/.test(dataRootReport({}, { volume: false, checkoutRoot: c, legacyDir: onlyPow }).lines[1] || ""), "state with no money in it is named as such");
  for (const [label, env, seams] of [["AGENT402_DATA_DIR", { AGENT402_DATA_DIR: join(scratch, "named") }, {}], ["the volume", {}, { volume: true }], ["NODE_ENV=production", { NODE_ENV: "production" }, { volume: false }]]) {
    ok(dataRootReport(env, { checkoutRoot: c, legacyDir: old, ...seams }).lines.length === 1, `no warning under ${label}: that server's choice did not change`);
  }
  ok(LEGACY_STORES.some((s) => s.paid) && LEGACY_STORES.some((s) => !s.paid) && LEGACY_STORES.every((s) => s.name && s.what), "the list of earlier stores marks which hold paid state");
}

// 4. the failure a shared directory produced, and its absence with two
{
  const holder = `
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(process.argv[1]); db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE IF NOT EXISTS pow_used (challenge TEXT PRIMARY KEY, exp INTEGER NOT NULL)");
    const s = db.prepare("INSERT OR IGNORE INTO pow_used VALUES (?, ?)"); for (let i = 0; i < 200; i++) s.run("c" + i, 1);
    // The timer reads db, as a server's store module does: a handle nothing
    // refers to is closed by the garbage collector, and the last close
    // checkpoints and removes the -wal, so nothing was held open any more.
    process.stdout.write("ready\\n"); setInterval(() => { if (!db.open) process.exit(1); }, 1000);`;
  const opener = `
    const { default: Database } = await import("better-sqlite3");
    try { const db = new Database(process.argv[1]); db.pragma("journal_mode = WAL"); db.exec("CREATE TABLE IF NOT EXISTS pow_used (challenge TEXT PRIMARY KEY, exp INTEGER NOT NULL)"); process.stdout.write("opened"); }
    catch (e) { process.stdout.write(String(e.code)); }`;
  const open = (file) => spawnSync(process.execPath, ["--input-type=module", "-e", opener, file], { cwd: ROOT, encoding: "utf8" }).stdout;
  const shared = join(scratch, "shared"); mkdirSync(shared);
  const file = join(shared, "agent402-pow.db");
  const child = spawn(process.execPath, ["--input-type=module", "-e", holder, file], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((res, rej) => { child.stdout.once("data", res); child.once("exit", () => rej(new Error("the holder exited"))); setTimeout(() => rej(new Error("the holder never opened")), 20_000).unref(); });
    ok(open(file) === "opened", "control: a second process opens a store another holds open");
    ok(existsSync(`${file}-wal`), "control: the first process still holds the store (its -wal is there)");
    rmSync(file); // what a temp cleaner does: the database goes, its -wal and -shm stay
    const got = open(file);
    ok(got === "SQLITE_IOERR_SHORT_READ", `with the database file removed under a running server, the next opener of that path fails its first read (${got})`);
    const other = join(scratch, "separate"); mkdirSync(other);
    ok(open(join(other, "agent402-pow.db")) === "opened", "a server with a directory of its own opens its store beside it");
  } finally { child.kill("SIGKILL"); }
}

// 5. the boot line and the ignore files
{
  const server = serverSource();
  const imports = [...server.matchAll(/^import [^\n]*?["'](\.\/[^"']+)["']/gm)].map((m) => m[1]);
  const at = imports.indexOf("./data-root-boot.js");
  const stores = ["./pow.js", "./stats.js", "./sales-ledger.js", "./refund-ledger.js"].map((f) => imports.indexOf(f)).filter((i) => i >= 0);
  ok(at >= 0 && stores.length >= 2 && stores.every((i) => i > at), "src/server.js imports the boot line ahead of the store modules");
  ok(/dataRootReport\(\)\.lines/.test(readFileSync(join(ROOT, "src", "data-root-boot.js"), "utf8")), "the boot line prints the report's own lines");
  ok(/^\/data\/$/m.test(readFileSync(join(ROOT, ".gitignore"), "utf8")), ".gitignore keeps the checkout's data directory out of commits");
  ok(/^\/data$/m.test(readFileSync(join(ROOT, ".dockerignore"), "utf8")), ".dockerignore keeps it out of images");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
