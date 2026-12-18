#!/usr/bin/env node
// Refresh the private list of protected tools (scripts/lib/protected-tools.js)
// from the operator route /__operator/steady-buyers.json (`protectedSlugs`).
//
//   PROTECTED_TOOLS_FILE=<private path> node scripts/refresh-protected-tools.js [--write] < answer.json
//
// Run locally only: it prints names. The file is never inside the repository.
// Exceptions stay. A slug with no single definition in src/tools/ is left out.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { protectedDefs } from "./lib/protected-tools.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILE = process.env.PROTECTED_TOOLS_FILE ? resolve(process.env.PROTECTED_TOOLS_FILE) : "";
if (process.env.CI || !FILE || FILE.startsWith(ROOT)) { console.error("refresh-protected-tools: set PROTECTED_TOOLS_FILE to a path outside the repository; never under CI"); process.exit(2); }
let answer;
try { answer = JSON.parse(readFileSync(0, "utf8")); } catch { answer = null; }
if (!Array.isArray(answer?.protectedSlugs) || !answer.protectedSlugs.every((s) => typeof s === "string" && /^[a-z0-9][a-z0-9-]*$/.test(s))) {
  console.error("refresh-protected-tools: stdin has no protectedSlugs list (pipe the /__operator/steady-buyers.json answer)");
  process.exit(2);
}
const file = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : { slugs: [], exceptions: [] };
const slugs = [];
for (const s of [...new Set(answer.protectedSlugs)].sort()) {
  if ((await protectedDefs(s)).length === 1) slugs.push(s);
  else console.log(`left out ${s}: no single definition in src/tools/`);
}
if (!slugs.length) { console.error("refresh-protected-tools: no slug to protect; nothing written"); process.exit(2); }
for (const s of slugs) if (!file.slugs.includes(s)) console.log(`add ${s}`);
for (const s of file.slugs) if (!slugs.includes(s)) console.log(`drop ${s}`);
if (process.argv.includes("--write")) { writeFileSync(FILE, JSON.stringify({ ...file, slugs }, null, 2) + "\n", { mode: 0o600 }); console.log(`wrote ${slugs.length} slug(s)`); }
else console.log("dry run: nothing written (add --write)");
process.exit(0);
