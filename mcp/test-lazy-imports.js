// The server's start-up path loads no payment library: viem, ox, mppx, the
// @x402 packages and the Solana kit are imported where a payment is made (an
// `await import(...)`), so a launch with no key, and every launch before its
// first paid call, reads none of them from disk. A static import of one of
// them on the start-up path would add its whole tree to every cold start.
//
// The check walks the static import graph from index.js (`import ... from`,
// `export ... from` and bare `import "x"`, following ./ files) and fails on a
// listed package. Controls: the walk must reach the MCP SDK index.js imports
// statically, and each listed package must still be imported somewhere in the
// shipped files, so the list cannot go stale unnoticed. Offline.
//
//   node mcp/test-lazy-imports.js   (also run by mcp/test.js)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };

// Packages a start-up must not load. Each is a dependency of the package.
const PAYMENT_PACKAGES = ["viem", "ox", "mppx", "@x402/core", "@x402/evm", "@x402/fetch", "@x402/svm", "@solana/kit"];
const packageOf = (spec) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

const STATIC = /^[ \t]*(?:import|export)\b(?:[^;"'`]|\n)*?\bfrom\s*["']([^"']+)["']|^[ \t]*import\s*["']([^"']+)["']/gm;
const DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const specsOf = (re, src) => [...src.matchAll(re)].map((m) => m[1] || m[2]);

const seen = new Set();
const external = new Map(); // package -> first file that imports it statically
const walk = (file) => {
  if (seen.has(file)) return;
  seen.add(file);
  const src = readFileSync(file, "utf8");
  for (const spec of specsOf(STATIC, src)) {
    if (spec.startsWith("./") || spec.startsWith("../")) walk(resolve(dirname(file), spec));
    else if (!spec.startsWith("node:") && !external.has(packageOf(spec))) external.set(packageOf(spec), file);
  }
};
walk(join(HERE, "index.js"));

ok(seen.size > 10, `the walk follows index.js's own files (${seen.size} files)`);
ok(external.has("@modelcontextprotocol/server"), "control: the walk sees the MCP SDK index.js imports statically");
for (const name of PAYMENT_PACKAGES) {
  const at = external.get(name);
  ok(!at, `${name} is not on the start-up path${at ? ` (static import in ${at.slice(HERE.length + 1)})` : ""}`);
}

// Every listed package is a dependency and is still imported by a shipped file
// (most of them lazily), so the list names what the package really loads.
const shipped = pkg.files.filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(HERE, f), "utf8"));
const anywhere = new Set(shipped.flatMap((src) => [...specsOf(STATIC, src), ...specsOf(DYNAMIC, src)]).map(packageOf));
for (const name of PAYMENT_PACKAGES) {
  if (name !== "ox") ok(Boolean(pkg.dependencies?.[name]), `${name} is a dependency of the package`);
  ok(anywhere.has(name), `${name} is imported by a shipped file`);
}

console.log(`test-lazy-imports ✓ (${pass} checks; start-up path: ${seen.size} files, ${[...external.keys()].join(", ")})`);
