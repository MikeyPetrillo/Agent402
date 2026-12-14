// No tracked file types a real person's home directory.
//
// Why: a script's default path once carried the operator's own home directory
// (a /Users/<name>/ path and the private project folder derived from it), which
// names a person and points at where private notes live. Our public files
// carry mechanism only. A path that needs a home directory reads it at run time
// (os.homedir(), $HOME), and an example or a test fixture uses a placeholder
// user from PLACEHOLDER_USERS below. This reads every tracked text file for a
// home path in each form it takes (macOS, Linux, Windows, and the dashed folder
// name a tool derives from a path) and fails on any user segment that is not a
// placeholder, so the name itself never has to appear here.
//
//   node scripts/test-no-home-paths.js
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Users an example or a fixture may name: obvious placeholders, and the fixed
// accounts of the CI runner and the container images.
export const PLACEHOLDER_USERS = new Set(["you", "me", "a", "u", "x", "someone", "app", "user", "username", "name", "example", "runner", "node", "ubuntu", "root", "dev", "alice", "bob"]);

const FORMS = [
  /\/Users\/([A-Za-z0-9._-]+)\//g,                 // macOS
  /\/home\/([A-Za-z0-9._-]+)\//g,                  // Linux
  /[A-Za-z]:\\{1,2}Users\\{1,2}([A-Za-z0-9._-]+)/g, // Windows, with escaped or bare separators
  /[A-Za-z]:\/Users\/([A-Za-z0-9._-]+)/g,          // Windows, forward slashes
  /\bprojects\/-(?:Users|home)-([A-Za-z0-9._]+)-/g, // a tool's folder name derived from a home path
];

export function homePathHits(text) {
  const out = [];
  for (const re of FORMS) for (const m of text.matchAll(re)) if (!PLACEHOLDER_USERS.has(m[1].toLowerCase())) out.push(m[0]);
  return out;
}

// ---- controls ------------------------------------------------------------------
{
  // The planted user is joined at run time, so this file types no home path itself.
  const who = ["zz", "operator"].join("");
  const planted = [`/Users/${who}/Agent402/scripts/x.js`, `/home/${who}/.config/x`, `C:\\\\Users\\\\${who}\\\\a.png`, `c:/Users/${who}/a.png`, `~/.claude/projects/-Users-${who}-Agent402/private/x.json`];
  for (const p of planted) ok(homePathHits(`const f = "${p}";`).length >= 1, `control: a planted home path is caught (${p.replace(who, "<name>")})`);
  ok(homePathHits('"AGENT402_INPUT_DIRS": "/Users/you/Pictures/agent402"').length === 0, "control: a placeholder user passes");
  ok(homePathHits("at /home/runner/work/x/y.js:1:1").length === 0, "control: the CI runner's path passes");
  ok(homePathHits("join(os.homedir(), \".claude\", \"projects\")").length === 0, "control: a path read at run time passes");
}

// ---- every tracked text file ------------------------------------------------------
const SKIP = /(^|\/)package-lock\.json$|\.(png|jpe?g|gif|ico|woff2?|ttf|otf|pdf|webp|mp3|mp4|wav|zip|gz|wasm)$/i;
const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter((f) => f && !SKIP.test(f));
ok(files.length > 1000, `scanned ${files.length} tracked files`);
let hits = 0;
for (const f of files) {
  let text;
  try { text = readFileSync(join(ROOT, f), "utf8"); } catch { continue; }
  if (text.includes("\0")) continue;
  for (const [i, line] of text.split("\n").entries()) {
    const found = homePathHits(line);
    if (found.length) { hits++; ok(false, `${f}:${i + 1} types a home directory (${found.length} path${found.length > 1 ? "s" : ""}): read it at run time or use a placeholder user`); }
  }
}
ok(hits === 0, "no tracked file types a real home directory");

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (home paths)`);
process.exit(fail ? 1 : 0);
