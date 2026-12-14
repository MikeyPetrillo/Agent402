// A private cache folder in a shared temp directory (src/private-cache-dir.js),
// as the OCR engine's cache folder uses it (src/tools/ocr-kit.js). Pins, each
// with its control:
//   - a missing folder is made under the user's own name, mode 0700, and used;
//   - a folder at that name owned by another user is refused and left as it
//     is: a fresh private folder is made beside it (another user is simulated
//     by naming a different uid, the pattern mcp/key-store.js tests use);
//   - a link at that name is never followed: nothing is made where it points;
//   - a folder of this user's open to others is refused;
//   - a folder swapped for a link after it was chosen is refused on the next call;
//   - the OCR kit reads its cache folder through this module, never a fixed name.
//
//   node scripts/test-private-cache-dir.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, mkdirSync, symlinkSync, lstatSync, readdirSync, rmSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateCacheDir, privateDirProblem, _resetPrivateCacheDirsForTest } from "../src/private-cache-dir.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const warned = [];
const warn = (m) => warned.push(m);
const posix = process.platform !== "win32";
const uid = typeof process.getuid === "function" ? process.getuid() : null;
const mode = (p) => lstatSync(p).mode & 0o777;
const PREFIX = "agent402-tessdata-cache";

const root = mkdtempSync(join(tmpdir(), "a402-pcd-"));
const fresh = () => { _resetPrivateCacheDirsForTest(); warned.length = 0; return mkdtempSync(join(root, "base-")); };
try {
  if (!posix || uid === null) {
    if (process.env.CI) { console.error("FAIL - this suite needs a POSIX host with a uid under CI"); process.exit(1); }
    console.log("skip - no POSIX uid on this host");
    process.exit(0);
  }

  // Control: nothing there yet.
  {
    const base = fresh();
    const dir = privateCacheDir(PREFIX, { base, warn });
    ok(dir === join(base, `${PREFIX}-${uid}`), `a missing folder is made under the user's own name (${dir})`);
    ok(lstatSync(dir).isDirectory() && mode(dir) === 0o700 && lstatSync(dir).uid === uid, `it is a real folder of this user's, mode 0700 (${mode(dir).toString(8)})`);
    ok(privateCacheDir(PREFIX, { base, warn }) === dir && warned.length === 0, "control: the next call uses it again, with nothing refused");
    _resetPrivateCacheDirsForTest();
    ok(privateCacheDir(PREFIX, { base, warn }) === dir && warned.length === 0, "control: a folder of this user's at the name, mode 0700, is used after a restart");
  }

  // Another user's folder at the name: the planted folder is made here and
  // the call names a different uid, so its owner is not the caller.
  {
    const base = fresh();
    const other = uid + 1;
    const planted = join(base, `${PREFIX}-${other}`);
    mkdirSync(planted, { mode: 0o700 });
    ok(privateDirProblem(planted, { uid: other }) === "belongs to another user", "setup: the planted folder reads as another user's");
    const dir = privateCacheDir(PREFIX, { base, uid: other, warn });
    ok(dir !== planted && dir.startsWith(join(base, `${PREFIX}-`)) && lstatSync(dir).isDirectory() && mode(dir) === 0o700, `another user's folder is refused; a fresh private folder is made beside it (${dir})`);
    ok(readdirSync(planted).length === 0 && warned.some((w) => /belongs to another user/.test(w)), "the planted folder is left as it is and the refusal is logged");
    ok(privateCacheDir(PREFIX, { base, uid: other, warn }) === dir, "the fresh folder is kept for later calls");
  }

  // A link at the name, to a folder elsewhere: never followed.
  {
    const base = fresh();
    const target = mkdtempSync(join(root, "target-"));
    chmodSync(target, 0o700);
    const at = join(base, `${PREFIX}-${uid}`);
    symlinkSync(target, at);
    const dir = privateCacheDir(PREFIX, { base, warn });
    ok(dir !== at && !dir.startsWith(target) && lstatSync(at).isSymbolicLink(), `a link at the name is refused, left in place, and a fresh folder used (${dir})`);
    ok(readdirSync(target).length === 0 && warned.some((w) => /is a link/.test(w)), "nothing is made where the link points");
  }

  // A folder of this user's that others may read or write.
  {
    const base = fresh();
    const open = join(base, `${PREFIX}-${uid}`);
    mkdirSync(open);
    chmodSync(open, 0o777);
    const dir = privateCacheDir(PREFIX, { base, warn });
    ok(dir !== open && mode(dir) === 0o700 && warned.some((w) => /open to other users/.test(w)), "a folder open to other users is refused");
  }

  // A file at the name.
  {
    const base = fresh();
    const file = join(base, `${PREFIX}-${uid}`);
    writeFileSync(file, "");
    ok(privateCacheDir(PREFIX, { base, warn }) !== file && warned.some((w) => /is not a folder/.test(w)), "a file at the name is refused");
  }

  // Swapped after it was chosen: the next call checks again.
  {
    const base = fresh();
    const dir = privateCacheDir(PREFIX, { base, warn });
    const target = mkdtempSync(join(root, "swap-"));
    rmSync(dir, { recursive: true });
    symlinkSync(target, dir);
    const again = privateCacheDir(PREFIX, { base, warn });
    ok(again !== dir && readdirSync(target).length === 0 && lstatSync(again).isDirectory() && !lstatSync(again).isSymbolicLink(), "a chosen folder swapped for a link is refused on the next call");
  }

  // The OCR kit takes its cache folder from this module.
  {
    const src = readFileSync(new URL("../src/tools/ocr-kit.js", import.meta.url), "utf8");
    ok(/privateCacheDir\(TESS_CACHE_PREFIX\)/.test(src) && /cachePath,/.test(src), "the OCR kit's cachePath is privateCacheDir's folder");
    ok(!/join\(tmpdir\(\), "agent402-tessdata-cache"\)/.test(src) && !/mkdirSync\(/.test(src), "control: no fixed temp folder name and no mkdir of its own remain in the OCR kit");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
