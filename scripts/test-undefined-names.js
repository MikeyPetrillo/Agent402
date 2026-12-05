#!/usr/bin/env node
// Every name a module uses is defined somewhere. A name left behind when a
// table was removed throws only when its line runs: /revenue answered 500 on the
// first sale of a payment type it had no label for (2026-12-05). The TypeScript
// compiler reads the modules as they are; only "cannot find name" is judged,
// and not inside a comment.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tsc = join(ROOT, "node_modules/.bin/tsc");
let failed = 0;
const ok = (c, m) => { if (c) console.log(`ok - ${m}`); else { failed++; console.error(`FAIL - ${m}`); } };

function undefinedNames(files, cwd = ROOT) {
  let out = "";
  const args = ["--allowJs", "--checkJs", "--noEmit", "--skipLibCheck", "--target", "esnext", "--module", "nodenext", "--moduleResolution", "nodenext", "--maxNodeModuleJsDepth", "0", "--pretty", "false"];
  try { out = execFileSync(tsc, [...args, ...files], { cwd, encoding: "utf8", maxBuffer: 256 << 20 }); } catch (e) { out = String(e.stdout || ""); }
  return out.split("\n").map((l) => /^(.+?)\((\d+),\d+\): error TS(?:2304|2552|18004): (.*)$/.exec(l)).filter(Boolean)
    .filter(([, file, line]) => !/^\s*(\*|\/\/|\/\*)/.test(readFileSync(join(cwd, file), "utf8").split("\n")[line - 1] || ""))
    .map(([, file, line, what]) => `${file}:${line} ${what}`);
}

// Control: a name left behind is found, and one only a comment says is not.
{
  const dir = mkdtempSync(join(tmpdir(), "undefined-names-"));
  writeFileSync(join(dir, "a.js"), "/**\n * @returns { total }\n */\nexport const label = (n) => LEFT_BEHIND[n] || n;\n");
  const found = undefinedNames(["a.js"], dir);
  rmSync(dir, { recursive: true, force: true });
  ok(found.length === 1 && /a\.js:4 .*LEFT_BEHIND/.test(found[0]), `control: a name left behind is found, a comment's is not (${found.join("; ")})`);
}

const entries = ["src/server.js", "client/index.js", "mcp/index.js", "tollbooth/index.js", "openclaw/index.js", "facilitator/server.js", "facilitator/index.js",
  ...readdirSync(join(ROOT, "services")).flatMap((d) => [`services/${d}/server.js`]),
  ...readdirSync(join(ROOT, "workers")).flatMap((d) => [`workers/${d}/src/index.js`])].filter((f) => existsSync(join(ROOT, f)));
ok(entries.length >= 5, `${entries.length} entry points read, with every module they import`);
const left = undefinedNames(entries);
ok(left.length === 0, `no module uses a name that is not defined${left.length ? `:\n  ${left.join("\n  ")}` : ""}`);
process.exit(failed ? 1 : 0);
