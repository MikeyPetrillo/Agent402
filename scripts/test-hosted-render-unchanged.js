// The hosted service renders as it did before the operator identity settings
// existed.
//
// A server whose BASE_URL is the production origin is the hosted service
// (src/operator-identity.js). This suite boots one with the hosted defaults
// (scripts/lib/hosted-render.js: that origin, the published wallet, no
// OPERATOR_* setting, no price override) and compares each public surface that
// names who runs the server with scripts/hosted-render-snapshot.json, byte for
// byte after the per-boot values (a port, a clock reading, the asset version)
// are masked. The snapshot was written from the commit before the settings
// were added, so a pass says the hosted pages did not move.
//
//   node scripts/test-hosted-render-unchanged.js                  compare with the snapshot
//   node scripts/test-hosted-render-unchanged.js --against <ref>  boot <ref> beside this tree and compare the two
//   node scripts/test-hosted-render-unchanged.js --write          rewrite the snapshot from this tree
//
// When a page changes on purpose (new copy, a new tool), prove the change is
// not an identity change with --against <the commit before yours>, then
// --write. A red run with no page edit of yours is the regression this suite
// exists for: a default moved on the hosted service.
import "./lib/offline-stores.js";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { readHostedSurfaces, HOSTED_SURFACES } from "./lib/hosted-render.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT = join(ROOT, "scripts", "hosted-render-snapshot.json");
const args = process.argv.slice(2);
let failed = 0;
const ok = (cond, msg) => { if (cond) console.log(`ok - ${msg}`); else { failed++; console.error(`FAIL - ${msg}`); } };

/** The first place two texts differ, with a little of each side. */
function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `at byte ${i}: expected "...${a.slice(Math.max(0, i - 60), i + 80)}..." got "...${b.slice(Math.max(0, i - 60), i + 80)}..."`;
}

const now = await readHostedSurfaces({ label: `hosted-render-${process.pid}` });
ok(Object.keys(now).length === HOSTED_SURFACES.length, `read ${Object.keys(now).length} surfaces from a hosted-defaults boot`);

if (args[0] === "--write") {
  const snap = Object.fromEntries(Object.entries(now).map(([k, v]) => [k, { status: v.status, bytes: v.bytes, sha256: v.sha256 }]));
  writeFileSync(SNAPSHOT, `${JSON.stringify(snap, null, 2)}\n`);
  console.log(`wrote ${SNAPSHOT}`);
} else if (args[0] === "--against") {
  const ref = args[1];
  if (!ref) { console.error("--against needs a git ref"); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), "hosted-render-ref-"));
  try {
    execFileSync("sh", ["-c", `git -C "${ROOT}" archive "${ref}" | tar -x -C "${dir}"`], { stdio: "inherit" });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    for (const f of ["hosted-render.js"]) cpSync(join(ROOT, "scripts", "lib", f), join(dir, "scripts", "lib", f));
    const raw = execFileSync(process.execPath, [join(dir, "scripts", "lib", "hosted-render.js")], { cwd: dir, maxBuffer: 256 * 1024 * 1024, env: { ...process.env } });
    const then = JSON.parse(String(raw));
    for (const [k, v] of Object.entries(now)) {
      const t = then[k];
      ok(t && t.status === v.status && t.text === v.text, `${k} is byte-identical to ${ref}${t && t.text !== v.text ? ` (${firstDifference(t.text, v.text)})` : ""}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
} else {
  ok(existsSync(SNAPSHOT), "the snapshot file exists");
  const snap = existsSync(SNAPSHOT) ? JSON.parse(readFileSync(SNAPSHOT, "utf8")) : {};
  ok(Object.keys(snap).length === Object.keys(now).length, `the snapshot holds every surface (${Object.keys(snap).length} of ${Object.keys(now).length})`);
  for (const [k, v] of Object.entries(now)) {
    const s = snap[k];
    ok(s && s.status === v.status && s.sha256 === v.sha256, `${k} is byte-identical to the snapshot (${v.status}, ${v.bytes} bytes)${s && s.sha256 !== v.sha256 ? `: was ${s.bytes} bytes; run with --against <the commit before your change> to see the difference` : ""}`);
    // The page itself, for a difference only this machine makes: base64 -d | gunzip.
    if (process.env.CI && s && s.sha256 !== v.sha256) console.error(`${k} as served here: ${gzipSync(v.text).toString("base64")}`);
  }
}
console.log(failed ? `\n${failed} failed` : "\nall hosted surfaces unchanged");
process.exit(failed ? 1 : 0);
