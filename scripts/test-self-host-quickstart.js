#!/usr/bin/env node
// The free-mode quick start on wiki/Self-Hosting.md works as written:
// scripts/self-host-quickstart.js reads the page's own commands, boots a
// server from a copy of .env.example alone and runs the page's two checks.
// Also holds the script's readers to the page's form.
//   node scripts/test-self-host-quickstart.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { runQuickstart, manualBlocks, parseCurl, DOCUMENTED_STEPS, PAGE } from "./self-host-quickstart.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const blocks = manualBlocks(readFileSync(PAGE, "utf8"));
ok(JSON.stringify(blocks[0]) === JSON.stringify(DOCUMENTED_STEPS), "the page's first block is the four documented steps");
const c = parseCurl(`curl -X POST http://localhost:3000/api/hash -H "Content-Type: application/json" -d '{"text":"hello"}'`);
ok(c.method === "POST" && c.path === "/api/hash" && c.headers["Content-Type"] === "application/json" && c.body === '{"text":"hello"}', "a documented curl line is read into its method, path, header and body");
let threw = 0;
for (const bad of ["curl http://example.com/health", "curl --insecure http://localhost:3000/health", "wget http://localhost:3000/health"]) { try { parseCurl(bad); } catch { threw++; } }
ok(threw === 3, "a check that calls another host, uses an unread flag or is not curl is refused, never run as something else");
let noSection = false; try { manualBlocks("# Self-Hosting\n\n## Quick start\n"); } catch { noSection = true; }
ok(noSection, "a page without the section is an error, never a vacuous pass");

const lines = [];
const r = await runQuickstart({ log: (l) => lines.push(l) });
for (const l of lines) console.log(`  ${l}`);
ok(r.ok && lines.filter((l) => l.startsWith("ok - ")).length >= 9, `the quick start runs end to end as the page writes it (${r.fails.join("; ") || "every step"})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
