#!/usr/bin/env node
// CLAUDE.md's repository map is what a new session reads first, so it is held
// to the tree in both directions:
//   - every `src/...` path or glob it names exists (a renamed or retired
//     module leaves no stale pointer behind);
//   - every payment wire module (the Lightning rail and the wires it serves:
//     MPP `lightning`, L402 and x402 `lnbtc`) is named by the map, so the
//     money paths a session can change are never missing from it.
// Offline: reads files only.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const md = readFileSync(join(root, "CLAUDE.md"), "utf8");
const named = [...new Set([...md.matchAll(/`(src\/[^`\s]+)`/g)].map((m) => m[1]))];
const files = [];
const walk = (rel) => { for (const e of readdirSync(join(root, rel), { withFileTypes: true })) { const p = `${rel}/${e.name}`; if (e.isDirectory()) walk(p); else files.push(p); } };
walk("src");
const globRe = (g) => new RegExp(`^${g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".+")}$`);
const isDir = (rel) => { try { return statSync(join(root, rel)).isDirectory(); } catch { return false; } };
const covers = (entry, f) => entry === f || globRe(entry).test(f) || (entry.endsWith("/") && f.startsWith(entry));

ok(named.length >= 100, `the map names the src tree (${named.length} entries)`);
const stale = named.filter((n) => !(n.endsWith("/") ? isDir(n) : files.some((f) => covers(n, f))));
ok(stale.length === 0, `every src path or glob the map names exists${stale.length ? ` - STALE: ${stale.join(", ")}` : ""}`);

// The Lightning rail's modules, derived from the tree.
const wire = files.filter((f) => /^src\/(lightning-[^/]+|l402|x402-lnbtc|mpp-lightning)\.js$/.test(f));
ok(wire.length >= 4, `the Lightning wire modules are found in the tree (${wire.length})`);
const unmapped = wire.filter((f) => !named.some((n) => covers(n, f)));
ok(unmapped.length === 0, `every Lightning wire module is named in the CLAUDE.md map${unmapped.length ? ` - MISSING: ${unmapped.join(", ")}` : ""}`);
// The map points the reader at the rules file that holds the rail's detail.
const line = md.split(/\n(?=- )/).find((b) => b.includes("`src/l402.js`")) || "";
ok(/\.claude\/rules\/payments\.md/.test(line), "the Lightning map line points to .claude/rules/payments.md");

// Control: the matcher is not vacuous.
ok(covers("src/lightning-*.js", "src/lightning-rail.js") && !covers("src/lightning-*.js", "src/l402.js") && !covers("src/x.js", "src/y.js"), "control: a glob covers its own family and nothing else");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
