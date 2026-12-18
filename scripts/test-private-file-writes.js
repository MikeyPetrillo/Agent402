// Private local files (src/private-file.js), two halves. Offline.
//
// 1. The guard: every raw fs write in src/ (writeFileSync, appendFileSync,
//    createWriteStream, renameSync, openSync, copyFileSync, linkSync and the
//    fs/promises writeFile, appendFile, rename, open, copyFile, under any
//    alias or namespace) is counted per file. A state file (a ledger, a
//    store, a journal, a book, a cache holding buyer or payment detail) is
//    written only through the helper, so any count outside it fails unless
//    the file is on WRITERS_WITHOUT_STATE below with that exact count: a new
//    raw write fails, and so does a listed one that went away (the list is
//    kept exact).
// 2. The helper's behavior under a 022 umask: created 0600, an existing 0644
//    file made 0600, a link or FIFO at the path refused with the target
//    untouched, a file another user owns refused, a rewrite through a private
//    temp renamed over the file (a link or stale file at the temp path never
//    written through), a directory made 0700; and the three stores the
//    review named (outbound ledger, MPP subscriber store, sanctions store)
//    through their own modules; and the SQLite files the driver creates (a
//    database, its -wal and -shm, the sales ledger through its module) 0600
//    in a 0700 directory, every writable open in src/ through openPrivateDatabase.
//
//   node scripts/test-private-file-writes.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import {
  mkdtempSync, writeFileSync, readFileSync, statSync, lstatSync, linkSync, symlinkSync, chmodSync,
  existsSync, rmSync, readdirSync, mkdirSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { childJson } from "./lib/child-json.js";
import { tmpdir } from "node:os";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  privateAppend, privateAppendAsync, privateWriteAtomic, privateWriteAtomicAsync, privateOpen,
  privateReadText, privateReadFile, privateReadTextAsync, privateWriteStream, ensurePrivateDir,
  privateCreateExclusive, isPrivateFileRefusal,
} from "../src/private-file.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const realError = console.error;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; realError(`FAIL - ${m}`); } };
const mode = (p) => statSync(p).mode & 0o777;
const throwsRefusal = (fn) => { try { fn(); return false; } catch (e) { return isPrivateFileRefusal(e); } };
const rejectsRefusal = async (fn) => { try { await fn(); return false; } catch (e) { return isPrivateFileRefusal(e); } };

// ---------------------------------------------------------------------------
// 1. The guard
// ---------------------------------------------------------------------------
// Files that write with raw fs calls and keep no state a buyer or payment
// detail could leak from, each with the exact count per call and the reason.
const WRITERS_WITHOUT_STATE = {
  "src/private-file.js": { why: "the helper itself", any: true },
  "src/x402-index.js": { why: "the crawled index cache: public seller listings, no buyer or payment detail (its NDJSON and legacy JSON files each written to a temp path and renamed over)", writeFileSync: 1, rename: 2, open: 1 },
  "src/tweet-queue.js": { why: "the queue's lock file (a token, a pid, a time: written aside, hard-linked into place, a stale one renamed away) and the directory fsync; the state file goes through the helper", writeFileSync: 2, linkSync: 2, renameSync: 1, openSync: 1 },
  "src/file-index-lock.js": { why: "an index's lock file (a token, a pid, a time: created exclusive and private through the helper, a stale one renamed away, a live one moved by mistake linked back); the index itself goes through the helper", renameSync: 1, linkSync: 1 },
  "src/crawl-parse-child.js": { why: "/proc/self/oom_score_adj", writeFileSync: 1 },
  "src/tools/media-kit.js": { why: "media scratch input inside a mkdtemp directory (0700), removed after the run", writeFile: 5 },
  "src/tools/video-join-kit.js": { why: "the clips, voiceover, caption pictures and WebVTT inside a mkdtemp directory (0700), removed after the run (the concat list goes through the helper)", writeFile: 4 },
  "src/tools/answer-cap.js": { why: "a read-only open", open: 1 },
  "src/speech-page.js": { why: "sample code in the page's text, not a call", writeFile: 1 },
};
const WRITE_FNS = new Set([
  "writeFileSync", "appendFileSync", "createWriteStream", "renameSync", "openSync", "copyFileSync", "cpSync", "linkSync", "symlinkSync", "truncateSync",
  "writeFile", "appendFile", "rename", "open", "copyFile", "cp", "link", "symlink", "truncate",
]);
const FS_MODULE = /^(node:)?fs(\/promises)?$/;

/** Strip block comments and `//` comments (full-line, or after whitespace): a mention in prose is not a call. */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n").map((l) => (/^\s*\/\//.test(l) ? "" : l.replace(/\s\/\/\s.*$/, ""))).join("\n");
}
/** The fs bindings a file holds: local name -> fs function, and namespace names. */
function fsBindings(src) {
  const names = new Map();
  const spaces = new Set();
  const addList = (list) => {
    for (const part of list.split(",")) {
      const m = /^\s*([A-Za-z_$][\w$]*)(?:\s*(?:as|:)\s*([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      if (!m) continue;
      if (m[1] === "promises") { if (m[2]) spaces.add(m[2]); continue; }
      if (WRITE_FNS.has(m[1])) names.set(m[2] || m[1], m[1]);
    }
  };
  for (const m of src.matchAll(/import\s*\{([^{}]*)\}\s*from\s*["']([^"']+)["']/g)) if (FS_MODULE.test(m[2])) addList(m[1]);
  for (const m of src.matchAll(/import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/g)) if (FS_MODULE.test(m[2])) spaces.add(m[1]);
  for (const m of src.matchAll(/\{([^{}]*)\}\s*=\s*(?:await\s+import|require)\(\s*["']([^"']+)["']\s*\)/g)) if (FS_MODULE.test(m[2])) addList(m[1]);
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+import|require)\(\s*["']([^"']+)["']\s*\)/g)) if (FS_MODULE.test(m[2])) spaces.add(m[1]);
  return { names, spaces };
}
/** Every regular-expression metacharacter escaped. */
const escapeRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Raw fs write calls in one file's source: fs function -> count. */
export function rawWriteCalls(source) {
  const src = stripComments(source);
  const { names, spaces } = fsBindings(src);
  const out = {};
  const bump = (fn) => { out[fn] = (out[fn] || 0) + 1; };
  for (const [local, fn] of names) {
    const re = new RegExp(`(?<![\\w$.])${escapeRe(local)}\\s*\\(`, "g");
    for (const _ of src.matchAll(re)) bump(fn);
  }
  for (const ns of spaces) {
    const re = new RegExp(`(?<![\\w$.])${escapeRe(ns)}\\.(?:promises\\.)?([A-Za-z_$][\\w$]*)\\s*\\(`, "g");
    for (const m of src.matchAll(re)) if (WRITE_FNS.has(m[1])) bump(m[1]);
  }
  return out;
}
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") walk(p, out); }
    else if (/\.(m?js|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

{
  // The scanner itself, on known shapes (a scanner that reads nothing passes everything).
  const probe = rawWriteCalls([
    'import { writeFileSync as wf, readFileSync } from "node:fs";',
    'import fs from "fs";',
    'import { rename } from "node:fs/promises";',
    'const { appendFile } = await import("node:fs/promises");',
    'wf("a", "b"); readFileSync("a"); fs.renameSync("a", "b"); fs.promises.writeFile("x", "y");',
    'await rename("a", "b"); await appendFile("c", "d"); obj.rename("x"); // writeFileSync("prose")',
  ].join("\n"));
  ok(JSON.stringify(probe) === JSON.stringify({ writeFileSync: 1, rename: 1, appendFile: 1, renameSync: 1, writeFile: 1 }),
    `the scanner counts aliased, namespace and dynamic-import writes and skips reads, methods and comments (${JSON.stringify(probe)})`);

  const found = {};
  for (const f of walk(join(ROOT, "src"))) {
    const rel = relative(ROOT, f).split("\\").join("/");
    const calls = rawWriteCalls(readFileSync(f, "utf8"));
    if (Object.keys(calls).length) found[rel] = calls;
  }
  const bad = [];
  for (const [rel, calls] of Object.entries(found)) {
    const allow = WRITERS_WITHOUT_STATE[rel];
    if (allow?.any) continue;
    for (const [fn, n] of Object.entries(calls)) {
      if (!allow || allow[fn] !== n) bad.push(`${rel}: ${fn} x${n}${allow?.[fn] ? ` (listed x${allow[fn]})` : ""}`);
    }
  }
  ok(bad.length === 0, `no raw fs write of a state file outside src/private-file.js${bad.length ? `:\n    ${bad.join("\n    ")}\n    route it through src/private-file.js (privateAppend, privateWriteAtomic, privateWriteStream), or, for a file that holds no state, list it in WRITERS_WITHOUT_STATE with its reason` : ""}`);
  const stale = [];
  for (const [rel, allow] of Object.entries(WRITERS_WITHOUT_STATE)) {
    if (allow.any) { if (!existsSync(join(ROOT, rel))) stale.push(`${rel} (missing)`); continue; }
    for (const [fn, n] of Object.entries(allow)) {
      if (fn === "why") continue;
      if ((found[rel]?.[fn] || 0) !== n) stale.push(`${rel}: ${fn} listed x${n}, found x${found[rel]?.[fn] || 0}`);
    }
  }
  ok(stale.length === 0, `the list of writers without state is exact${stale.length ? `: ${stale.join("; ")}` : ""}`);

  // The SQLite driver creates its own files (the database, its -wal and -shm)
  // at 0666 less the umask. A database that may be written is opened through
  // openPrivateDatabase (src/private-file.js), which makes them private first;
  // a raw `new Database(` is allowed only for a read-only open, which creates nothing.
  const rawDb = [];
  for (const f of walk(join(ROOT, "src"))) {
    const rel = relative(ROOT, f).split("\\").join("/");
    if (rel === "src/private-file.js") continue;
    const src = stripComments(readFileSync(f, "utf8"));
    for (const m of src.matchAll(/new\s+Database\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
      if (!/\breadonly\s*:\s*true\b/.test(m[1])) rawDb.push(`${rel}: new Database(${m[1].slice(0, 60)})`);
    }
  }
  ok(rawDb.length === 0, `every writable SQLite open in src/ goes through openPrivateDatabase${rawDb.length ? `:\n    ${rawDb.join("\n    ")}` : ""}`);
}

// ---------------------------------------------------------------------------
// 2. Behavior
// ---------------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "private-file-"));
process.umask(0o022); // the umask a bare deploy runs under: an unprotected create lands 0644
const errors = [];
console.error = (...a) => { errors.push(a.join(" ")); };
const realGetuid = process.getuid;

try {
  // ---- directories ----
  {
    const d = join(dir, "a", "b");
    ensurePrivateDir(d);
    ok(mode(d) === 0o700 && mode(join(dir, "a")) === 0o700, "a directory made here is 0700, parents too");
    const keep = join(dir, "kept");
    mkdirSync(keep, { mode: 0o755 }); chmodSync(keep, 0o755);
    ensurePrivateDir(keep);
    ok(mode(keep) === 0o755, "an existing directory is left as it was");
  }

  // ---- append ----
  {
    const f = join(dir, "ap.ndjson");
    privateAppend(f, "one\n");
    ok(mode(f) === 0o600, `a new appended file is 0600 under a 022 umask (is ${mode(f).toString(8)})`);
    chmodSync(f, 0o644);
    privateAppend(f, "two\n");
    ok(mode(f) === 0o600 && readFileSync(f, "utf8") === "one\ntwo\n", "an existing 0644 file is made 0600 on the next append, rows kept");
    const nested = join(dir, "new-dir", "x.ndjson");
    privateAppend(nested, "a\n", { mkdir: true });
    ok(mode(nested) === 0o600 && mode(dirname(nested)) === 0o700, "mkdir: the missing directory is made 0700");
    let threw = null; try { privateAppend(join(dir, "absent-dir", "x"), "a"); } catch (e) { threw = e?.code; }
    ok(threw === "ENOENT", "without mkdir a missing directory is the caller's ENOENT, as before");

    const target = join(dir, "victim.txt");
    writeFileSync(target, "untouched\n"); chmodSync(target, 0o644);
    const link = join(dir, "linked.ndjson");
    symlinkSync(target, link);
    errors.length = 0;
    ok(throwsRefusal(() => privateAppend(link, "forged\n")), "an append to a link is refused (EPRIVATEFILE)");
    ok(readFileSync(target, "utf8") === "untouched\n" && mode(target) === 0o644, "the link's target keeps its content and mode");
    {
      // The same file under another name (a hard link).
      const other = join(dir, "hard-victim.txt"), name = join(dir, "hard.ndjson");
      writeFileSync(other, "untouched\n"); chmodSync(other, 0o644); linkSync(other, name);
      const { openPrivateDatabase } = await import("../src/private-file.js");
      ok(throwsRefusal(() => openPrivateDatabase(class { constructor() { throw new Error("opened"); } }, name)) && (statSync(other).mode & 0o777) === 0o644, "a database at a file with another name is refused before the driver opens it, its mode untouched");
      ok(throwsRefusal(() => privateAppend(name, "forged\n")) && await rejectsRefusal(() => privateAppendAsync(name, "forged\n")), "an append to a file with another name (a hard link) is refused, sync and async");
      ok(readFileSync(other, "utf8") === "untouched\n" && mode(other) === 0o644, "the other name's content and mode are untouched");
      privateWriteAtomic(name, "mine\n"); privateAppend(name, "more\n");
      ok(readFileSync(name, "utf8") === "mine\nmore\n" && readFileSync(other, "utf8") === "untouched\n", "control: a whole-file write takes the name over, and appends to it work again");
    }
    ok(errors.some((e) => e.includes("[private-file]") && e.includes("linked.ndjson") && e.includes("a link")), "the refusal is logged with the path");
    ok(await rejectsRefusal(() => privateAppendAsync(link, "forged\n")), "the async append refuses the link too");
    ok(readFileSync(target, "utf8") === "untouched\n", "the target is still untouched");
    const fa = join(dir, "ap-async.ndjson");
    await privateAppendAsync(fa, "x\n"); await privateAppendAsync(fa, "y\n");
    ok(mode(fa) === 0o600 && readFileSync(fa, "utf8") === "x\ny\n", "the async append creates 0600 and appends");
  }

  // ---- a file another user owns ----
  {
    const f = join(dir, "foreign.json");
    writeFileSync(f, '{"forged":true}');
    if (typeof realGetuid === "function") {
      process.getuid = () => realGetuid.call(process) + 1; // this file now reads as another user's
      try {
        ok(throwsRefusal(() => privateReadText(f)), "a read of a file another user owns is refused");
        ok(throwsRefusal(() => privateAppend(f, "x")), "an append to a file another user owns is refused");
        ok(await rejectsRefusal(() => privateReadTextAsync(f)), "the async read refuses it too");
        ok(throwsRefusal(() => privateOpen(f)), "privateOpen refuses it");
      } finally { process.getuid = realGetuid; }
      ok(readFileSync(f, "utf8") === '{"forged":true}', "the foreign file is left as it was");
    } else ok(!process.env.CI, "process.getuid exists under CI");
  }

  // ---- reads ----
  {
    ok(privateReadText(join(dir, "nope")) === null, "a missing file reads null");
    let code = null; try { privateReadFile(join(dir, "nope")); } catch (e) { code = e?.code; }
    ok(code === "ENOENT", "privateReadFile throws ENOENT like readFileSync");
    const f = join(dir, "own.json");
    writeFileSync(f, "{}"); chmodSync(f, 0o644);
    ok(privateReadText(f) === "{}" && mode(f) === 0o600, "an own file is read and made 0600");
    ok(throwsRefusal(() => privateReadText(join(dir, "linked.ndjson"))), "a read through a link is refused");
    ok(throwsRefusal(() => privateReadText(dir)), "a directory at the path is refused");
  }

  // ---- FIFO (in a child under a deadline: a blocking open fails there instead of hanging here) ----
  {
    // A path carrying a NUL, or whose own name is `.` or `..`, is refused
    // before any open; a directory named with `..` (an operator's relative
    // data directory) is resolved and used like any other.
    {
      const pf = await import("../src/private-file.js");
      const inside = join(dir, "inside.json");
      pf.privateWriteAtomic(inside, "{}");
      const code = (fn) => { try { fn(); return "ok"; } catch (e) { return e.code; } };
      ok(code(() => pf.privateReadText(`${inside}\u0000x`)) === "EPRIVATEFILE" && code(() => pf.privateAppend(`${dir}/sub/..`, "x")) === "EPRIVATEFILE" && code(() => pf.privateWriteAtomic(`${dir}/.`, "x")) === "EPRIVATEFILE", "a NUL path, or a name of `..` or `.`, is refused before any open");
      mkdirSync(join(dir, "sub"), { recursive: true });
      ok(pf.privateReadText(`${dir}/sub/../inside.json`) === "{}", "a directory named with `..` is resolved: the file inside it is read");
      const rel = relative(process.cwd(), join(dir, "rel-data"));
      ok(rel.split(/[\\/]/).includes(".."), `the relative directory climbs (${rel})`);
      pf.privateAppend(join(rel, "rows.ndjson"), "a\n", { mkdir: true });
      pf.privateWriteAtomic(join(rel, "doc.json"), "{}");
      ok(readFileSync(join(dir, "rel-data", "rows.ndjson"), "utf8") === "a\n" && mode(join(dir, "rel-data", "doc.json")) === 0o600, "a relative data directory with `..` is written through, files private");
      ok(pf.privateReadText(inside) === "{}", "CONTROL: the same file by its own path is read");
    }
    const fifo = join(dir, "fifo");
    let made = false;
    try { execFileSync("mkfifo", [fifo]); made = true; } catch { /* no mkfifo */ }
    if (made) {
      const mod = new URL("../src/private-file.js", import.meta.url).href;
      // The module and the path ride as arguments, never in the script's source.
      const code = `const [mod, fifo] = process.argv.slice(1); const m = await import(mod); console.error = () => {};
        const r = (fn) => { try { fn(); return "ok"; } catch (e) { return e.code; } };
        process.stdout.write(JSON.stringify({ read: r(() => m.privateReadText(fifo)), append: r(() => m.privateAppend(fifo, "x")) }));`;
      const res = spawnSync(process.execPath, ["--input-type=module", "-e", code, mod, fifo], { encoding: "utf8", timeout: 15_000 });
      let out = null; try { out = childJson(res.stdout); } catch { /* below */ }
      ok(out?.read === "EPRIVATEFILE" && out?.append === "EPRIVATEFILE", `a FIFO is refused without blocking (${res.error ? res.error.code : JSON.stringify(out)})`);
    } else ok(!process.env.CI, "mkfifo is available under CI");
  }

  // ---- atomic rewrite ----
  {
    const f = join(dir, "doc.json");
    privateWriteAtomic(f, "first");
    ok(mode(f) === 0o600 && readFileSync(f, "utf8") === "first", "a rewrite creates the file 0600");
    const inode = statSync(f).ino;
    privateWriteAtomic(f, "second");
    ok(readFileSync(f, "utf8") === "second" && statSync(f).ino !== inode, "a rewrite lands as a new file renamed over the old one");
    ok(!readdirSync(dir).some((n) => n.startsWith("doc.json.") && n.endsWith(".tmp")), "no temp file is left behind");

    const target = join(dir, "victim2.txt");
    writeFileSync(target, "untouched\n"); chmodSync(target, 0o644);
    const linked = join(dir, "doc-link.json");
    symlinkSync(target, linked);
    privateWriteAtomic(linked, "mine");
    ok(!lstatSync(linked).isSymbolicLink() && readFileSync(linked, "utf8") === "mine" && mode(linked) === 0o600, "a link at the file's path is replaced by a private file, never followed");
    ok(readFileSync(target, "utf8") === "untouched\n" && mode(target) === 0o644, "the link's target is untouched");

    const g = join(dir, "doc2.json");
    const tmp = `${g}.tmp`;
    symlinkSync(target, tmp);
    let landed = false; try { privateWriteAtomic(g, "body", { tmp }); landed = true; } catch { /* below */ }
    ok(landed && readFileSync(target, "utf8") === "untouched\n" && !existsSync(tmp) && readFileSync(g, "utf8") === "body", "a link at the temp path is removed, never written through");
    writeFileSync(tmp, "stale"); chmodSync(tmp, 0o644);
    landed = false; try { privateWriteAtomic(g, "fresh", { tmp }); landed = true; } catch { /* below */ }
    ok(landed && readFileSync(g, "utf8") === "fresh" && mode(g) === 0o600, "a stale 0644 temp is replaced, never reused");

    // The exclusive create every temp and stream goes through: a path planted
    // after the clearing (a file or a link) is refused, never opened.
    const planted = join(dir, "planted.tmp");
    writeFileSync(planted, "planted");
    let code = null; try { privateCreateExclusive(planted); } catch (e) { code = e?.code; }
    ok(code === "EEXIST" && readFileSync(planted, "utf8") === "planted", "an exclusive create refuses an existing file and leaves it as it was");
    const plantedLink = join(dir, "planted-link.tmp");
    symlinkSync(join(dir, "nowhere-yet"), plantedLink); // a dangling link: a plain create would make its target
    code = null; try { privateCreateExclusive(plantedLink); } catch (e) { code = e?.code; }
    ok(code != null && !existsSync(join(dir, "nowhere-yet")), `an exclusive create refuses a link and never creates its target (${code})`);

    const blocked = join(dir, "is-a-dir");
    mkdirSync(join(blocked, "inner"), { recursive: true });
    let threw = false; try { privateWriteAtomic(blocked, "x"); } catch { threw = true; }
    ok(threw && statSync(blocked).isDirectory() && !readdirSync(dir).some((n) => n.startsWith("is-a-dir.")), "a rename that fails throws, leaves what was there, and removes its temp");

    const h = join(dir, "deep", "er", "doc.json");
    privateWriteAtomic(h, "x", { mkdir: true, fsync: true });
    ok(mode(h) === 0o600 && mode(dirname(h)) === 0o700, "mkdir and fsync: the directory 0700, the file 0600");
  }

  // ---- async rewrite: pieces, concurrent writers ----
  {
    const f = join(dir, "pieces.json");
    await privateWriteAtomicAsync(f, (function* () { yield "a"; yield "b"; yield "c"; })());
    ok(readFileSync(f, "utf8") === "abc" && mode(f) === 0o600, "pieces are written in order to a 0600 file");
    await Promise.all(Array.from({ length: 8 }, (_, i) => privateWriteAtomicAsync(f, `w${i}`)));
    ok(/^w[0-7]$/.test(readFileSync(f, "utf8")) && !readdirSync(dir).some((n) => n.startsWith("pieces.json.")), "eight concurrent rewrites each land whole, no temp left");
    const target = join(dir, "victim3.txt");
    writeFileSync(target, "untouched\n");
    const linked = join(dir, "async-link.json");
    symlinkSync(target, linked);
    await privateWriteAtomicAsync(linked, "mine");
    ok(!lstatSync(linked).isSymbolicLink() && readFileSync(target, "utf8") === "untouched\n", "the async rewrite replaces a link, never follows it");
  }

  // ---- write stream ----
  {
    const target = join(dir, "victim4.txt");
    writeFileSync(target, "untouched\n");
    const p = join(dir, "part.gz");
    symlinkSync(target, p);
    await new Promise((res, rej) => { const s = privateWriteStream(p); s.on("error", rej); s.end("data", res); });
    ok(readFileSync(p, "utf8") === "data" && mode(p) === 0o600 && !lstatSync(p).isSymbolicLink(), "a write stream lands in a new 0600 file");
    ok(readFileSync(target, "utf8") === "untouched\n", "a link at the stream's path is removed, never written through");
  }

  // ---- the stores the review named, through their own modules (each in a child: module-level paths) ----
  const runChild = (code, env) => {
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30_000, cwd: ROOT, env: { ...process.env, ...env } });
    try { return childJson(res.stdout); } catch { realError(res.stdout, res.stderr); return null; }
  };
  const modUrl = (p) => JSON.stringify(new URL(`../${p}`, import.meta.url).href);
  const offline = modUrl("scripts/lib/offline-stores.js");
  {
    const file = join(dir, "outbound", "outbound-spend.ndjson");
    const out = runChild(`process.umask(0o022); await import(${offline});
      const m = await import(${modUrl("src/outbound-ledger.js")});
      m.recordOutbound({ chain: "base", payTo: "0x00000000000000000000000000000000000000b1", amountAtomic: "1", usd: 0.001, result: "ok" });
      const { statSync } = await import("node:fs");
      console.log(JSON.stringify({ mode: statSync(${JSON.stringify(file)}).mode & 0o777, dir: statSync(${JSON.stringify(dirname(file))}).mode & 0o777 }));`,
    { OUTBOUND_LEDGER_FILE: file });
    ok(out?.mode === 0o600 && out?.dir === 0o700, `the outbound ledger is created 0600 in a 0700 directory (${JSON.stringify(out)})`);
    const target = join(dir, "outbound-victim.txt");
    writeFileSync(target, "untouched\n");
    const link = join(dir, "outbound-link.ndjson");
    symlinkSync(target, link);
    const out2 = runChild(`await import(${offline});
      const errs = []; console.error = (...a) => errs.push(a.join(" ")); console.warn = (...a) => errs.push(a.join(" "));
      const m = await import(${modUrl("src/outbound-ledger.js")});
      m.recordOutbound({ chain: "base", payTo: "0x00000000000000000000000000000000000000b1", amountAtomic: "1", usd: 0.001, result: "ok" });
      console.log(JSON.stringify({ logged: errs.some((e) => e.includes("outbound-link.ndjson")) }));`,
    { OUTBOUND_LEDGER_FILE: link });
    ok(out2?.logged === true && readFileSync(target, "utf8") === "untouched\n", "a link at the outbound ledger's path is refused and logged; the payment path does not throw");
  }
  {
    const file = join(dir, "mpp", "mpp-subscriptions.json");
    mkdirSync(dirname(file), { recursive: true });
    const { createFileStore } = await import("../src/mpp-subscriptions.js");
    const s = createFileStore(file);
    await s.put("a402:sub:x", { accessKey: "secret" });
    ok(mode(file) === 0o600, `the MPP subscriber store is written 0600 (is ${mode(file).toString(8)})`);
    ok(!readdirSync(dirname(file)).some((n) => n.endsWith(".tmp")), "no temp file is left beside it");
    const target = join(dir, "mpp-victim.json");
    writeFileSync(target, '{"a402:sub:forged":{"accessKey":"planted"}}');
    const link = join(dir, "mpp", "linked.json");
    symlinkSync(target, link);
    const t = createFileStore(link);
    ok((await t.get("a402:sub:forged")) === null, "a store at a link does not read the planted record");
    await t.put("a402:sub:y", { accessKey: "mine" });
    ok(readFileSync(target, "utf8").includes("planted") && !readFileSync(target, "utf8").includes("mine"), "a write never reaches the link's target");
    ok(!lstatSync(link).isSymbolicLink() && mode(link) === 0o600, "the link is replaced by a private file");
  }
  {
    const target = join(dir, "sanctions-victim.jsonl");
    const forged = JSON.stringify({ id: "forged-1", kind: "screen-hit", report: true, at: 1 }) + "\n";
    writeFileSync(target, forged);
    const link = join(dir, "sanctions-link.jsonl");
    symlinkSync(target, link);
    const out = runChild(`await import(${offline});
      const errs = []; console.error = (...a) => errs.push(a.join(" ")); console.warn = (...a) => errs.push(a.join(" "));
      const m = await import(${modUrl("src/sanctions-events.js")});
      const view = await m.sanctionsEventsOperatorView();
      const readForged = view.recent.some((r) => r.id === "forged-1") || view.unfiled.some((r) => r.id === "forged-1");
      await m.recordSanctionsEvent({ kind: "screen-hit", address: "0x00000000000000000000000000000000000000a5" });
      await m.flushSanctionsEvents();
      console.log(JSON.stringify({ readForged, logged: errs.some((e) => e.includes("sanctions-link.jsonl")) }));`,
    { SANCTIONS_EVENTS_FILE: link });
    ok(out?.readForged === false, "a row planted behind a link at the sanctions store's path is never read into the record");
    ok(out?.logged === true, `a link at the sanctions store's path is refused and logged (${JSON.stringify(out)})`);
    ok(readFileSync(target, "utf8") === forged, "the sanctions store's link target is never written");
  }
  // ---- SQLite files the driver creates ----
  {
    const { default: Database } = await import("better-sqlite3");
    const { openPrivateDatabase } = await import("../src/private-file.js");
    const d = join(dir, "sqlite", "nested");
    const f = join(d, "fresh.db");
    const db = openPrivateDatabase(Database, f);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)");
    const side = ["-wal", "-shm"].map((x) => `${f}${x}`);
    ok(side.every((p) => existsSync(p)), "the WAL database has its -wal and -shm while open");
    ok([f, ...side].every((p) => mode(p) === 0o600), `a new database and its -wal and -shm are 0600 under a 022 umask (${[f, ...side].map((p) => mode(p).toString(8)).join(" ")})`);
    ok(mode(d) === 0o700 && mode(dirname(d)) === 0o700, "the directory made for it is 0700");
    db.close();
    // A database (and side files) left at 0644 by an earlier build is made private on its next open.
    const g = join(dir, "sqlite", "old.db");
    const o = new Database(g); o.pragma("journal_mode = WAL"); o.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1)");
    const gSide = ["-wal", "-shm"].map((x) => `${g}${x}`).filter((p) => existsSync(p));
    for (const p of [g, ...gSide]) chmodSync(p, 0o644);
    const o2 = openPrivateDatabase(Database, g);
    o2.prepare("INSERT INTO t VALUES (2)").run();
    ok(gSide.length === 2 && [g, ...gSide].every((p) => mode(p) === 0o600), `an existing 0644 database and its side files are made 0600 (${[g, ...gSide].map((p) => mode(p).toString(8)).join(" ")})`);
    o2.close(); o.close();
    const target = join(dir, "sqlite-victim.db");
    writeFileSync(target, "");
    const link = join(dir, "sqlite", "linked.db");
    symlinkSync(target, link);
    ok(throwsRefusal(() => openPrivateDatabase(Database, link)), "a link at a database's path is refused, never opened through");
    // The sales ledger through its own module: a fresh data directory, the file mode.
    const sf = join(dir, "sales-data", "agent402-sales.db");
    const out = runChild(`process.umask(0o022); await import(${offline});
      const m = await import(${modUrl("src/sales-ledger.js")});
      m.recordSale({ slug: "hash", priceUsd: 0.001, rail: "x402", network: "eip155:8453", payer: "0x00000000000000000000000000000000000000c1", tx: "0x" + "ab".repeat(32) });
      await m.salesLedgerFlush();
      const { statSync, existsSync } = await import("node:fs");
      const f = ${JSON.stringify(sf)};
      const md = (p) => existsSync(p) ? statSync(p).mode & 0o777 : null;
      console.log(JSON.stringify({ db: md(f), wal: md(f + "-wal"), shm: md(f + "-shm"), dir: md(${JSON.stringify(dirname(sf))}) }));`,
    { SALES_LEDGER_DB: sf });
    ok(out?.db === 0o600 && out?.wal === 0o600 && out?.shm === 0o600 && out?.dir === 0o700, `the sales ledger, its -wal and -shm are 0600 in a 0700 directory (${JSON.stringify(out)})`);
  }
  // ---- the cross-process lock ----
  {
    const { privateLockSync, privateLockHost } = await import("../src/private-file.js");
    const lock = join(dir, "ledger.lock");
    // held(): true while the lock is this take's, false once another took it over.
    const release = privateLockSync(lock, { waitMs: 50 });
    ok(typeof release === "function" && release.held?.() === true, "a taken lock reads held");
    const mine = JSON.parse(readFileSync(lock, "utf8"));
    ok(mine.host === privateLockHost() && mine.pid === process.pid && /^[0-9a-f]{32}$/.test(mine.token), "the lock names its token, pid and host");
    privateWriteAtomic(lock, JSON.stringify({ token: "thief", pid: process.pid, host: privateLockHost(), at: Date.now() }));
    ok(release.held() === false, "a lock taken over since reads not held (the holder abandons its write)");
    release();
    ok(JSON.parse(readFileSync(lock, "utf8")).token === "thief", "releasing a lost lock leaves the new holder's lock");
    rmSync(lock);
    // A pid is judged only on the host that wrote it.
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    const deadPid = Number(dead.stdout);
    let alive = true; try { process.kill(deadPid, 0); } catch { alive = false; }
    ok(Number.isInteger(deadPid) && !alive, `the planted holder's pid is gone (${deadPid})`);
    privateWriteAtomic(lock, JSON.stringify({ token: "far", pid: deadPid, host: "another-container|pid:[1]|boot", at: Date.now() }));
    ok(privateLockSync(lock, { waitMs: 30, staleMs: 60_000 }) === null, "a fresh lock from another host is not taken over by its pid (another pid namespace)");
    privateWriteAtomic(lock, JSON.stringify({ token: "far", pid: deadPid, host: "another-container|pid:[1]|boot", at: Date.now() - 120_000 }));
    const r2 = privateLockSync(lock, { waitMs: 30, staleMs: 60_000 });
    ok(typeof r2 === "function" && r2.held(), "a lock from another host older than the stale age is taken over");
    r2();
    privateWriteAtomic(lock, JSON.stringify({ token: "near", pid: deadPid, host: privateLockHost(), at: Date.now() }));
    const r3 = privateLockSync(lock, { waitMs: 30, staleMs: 60_000 });
    ok(typeof r3 === "function" && r3.held(), "CONTROL: a fresh lock this host's dead pid left is taken over at once");
    r3();
    privateWriteAtomic(lock, JSON.stringify({ token: "old", pid: deadPid, at: Date.now() }));
    ok(privateLockSync(lock, { waitMs: 30, staleMs: 60_000 }) === null, "a fresh lock with no host is judged by its age, not its pid");
    rmSync(lock);
  }

  // ---- the database file is the one checked ----
  {
    const { default: Database } = await import("better-sqlite3");
    const { openPrivateDatabase } = await import("../src/private-file.js");
    const f = join(dir, "swap", "victim.db");
    const other = join(dir, "swap-other.db");
    writeFileSync(other, ""); chmodSync(other, 0o600);
    // A constructor that swaps a link in at the path before it opens (the
    // window between the check and the driver's open by name).
    let closed = false;
    const Swapping = function (file, options) {
      rmSync(file); symlinkSync(other, file);
      const db = new Database(file, options);
      return { close: () => { closed = true; db.close(); } };
    };
    let threw = null; try { openPrivateDatabase(Swapping, f); } catch (e) { threw = e; }
    ok(isPrivateFileRefusal(threw) && closed, `a database path swapped for a link during the open is refused and closed (${threw?.message})`);
    const g = join(dir, "swap", "kept.db");
    const db = openPrivateDatabase(Database, g);
    db.exec("CREATE TABLE t (x INTEGER)");
    ok(mode(g) === 0o600, "CONTROL: an open with no swap answers the database");
    db.close();
  }

  // ---- a server booted on a relative data directory that climbs ----
  {
    const { bootServer } = await import("./lib/boot-server.js");
    const data = join(dir, "srvdata-rel");
    mkdirSync(data, { recursive: true });
    const rel = relative(ROOT, data); // bootServer runs the server from the repo root
    ok(rel.startsWith(".."), `the server's data directory is relative and climbs (${rel})`);
    let srv = null, health = null, err = null;
    try {
      srv = await bootServer({ env: { FREE_MODE: "true", AGENT402_DATA_DIR: rel, POW_DB_PATH: "" }, timeoutMs: 90_000 });
      health = (await fetch(`${srv.url}/health`)).status;
    } catch (e) { err = e; } finally { if (srv) await srv.stop(); }
    ok(health === 200, `a FREE_MODE server with AGENT402_DATA_DIR=${rel} boots and answers /health (${health ?? String(err?.message).slice(0, 300)})`);
    ok(existsSync(join(data, "agent402-pow.db")) && mode(join(data, "agent402-pow.db")) === 0o600, "its proof-of-work database is in that directory, 0600");
  }
} finally {
  console.error = realError;
  process.getuid = realGetuid;
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
