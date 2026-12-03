// test-rugcheck-copy-off - static copy offers a RugCheck-backed tool only on a
// server that sets the switch. With RUGCHECK_TOOLS off (src/rugcheck-switch.js)
// the three Solana tools and the token brief are not listed, so a markdown
// line that names one without naming the switch sends a reader to a route this
// server does not offer.
//
// Scans the markdown trees (README.md, llms-install.md, wiki/, docs/,
// examples/, every package README) and the sample report fixtures
// (assets/samples/*.json, their string values). A line that names the switch
// (RUGCHECK_TOOLS) scopes the offer and is not flagged; a slug inside a longer
// token (a kit file name such as token-brief-kit.js) is not a mention. Whatever
// the switch reads, the copy is held to this, since static pages are the same
// on every server.
//
// A live control first: synthetic text with each slug is flagged, and the same
// text naming the switch is not, so a pattern that matches nothing never passes
// silently.
//
//   node scripts/test-rugcheck-copy-off.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RUGCHECK_SLUGS } from "../src/rugcheck-switch.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SLUGS = [...RUGCHECK_SLUGS, "token-brief"];
const PATTERNS = SLUGS.map((n) => ({ what: n, re: new RegExp(`(^|[^a-z0-9_-])${esc(n)}(?![a-z0-9_-])`, "i") }));
const SWITCH = /RUGCHECK_TOOLS/;

/** The findings in one text: [{ line, what, text }]. */
function scan(text) {
  const out = [];
  String(text).split("\n").forEach((line, i) => {
    if (SWITCH.test(line)) return;
    for (const p of PATTERNS) if (p.re.test(line)) out.push({ line: i + 1, what: p.what, text: line.trim().slice(0, 140) });
  });
  return out;
}

// ---- live control
ok(RUGCHECK_SLUGS.size > 0 && RUGCHECK_SLUGS.has("sol-token-safety"), `the RugCheck slugs are read from src/rugcheck-switch.js (${[...RUGCHECK_SLUGS].join(", ")})`);
for (const p of PATTERNS) {
  const sample = `call \`/v1/${p.what}\` for it`;
  ok(scan(sample).some((f) => f.what === p.what), `control: "${sample}" is flagged as ${p.what}`);
  ok(scan(`${sample} (on a server that sets RUGCHECK_TOOLS=on)`).length === 0, `control: the same line naming the switch is not flagged (${p.what})`);
}
ok(scan("the `token-brief-kit.js` module and my-sol-token-safety-x").length === 0, "control: a slug inside a longer token is not flagged");

// ---- the scan
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
const md = tracked.filter((f) => f.endsWith(".md") && (
  f === "README.md" || f === "llms-install.md"
  || /^(wiki|docs|examples)\//.test(f)
  || /^[^/]+\/README\.md$/.test(f) || /^adapters\/[^/]+\/README\.md$/.test(f)
));
const samples = tracked.filter((f) => /^assets\/samples\/[^/]+\.json$/.test(f));
ok(md.includes("README.md") && md.includes("wiki/Reports-and-Monitors.md") && md.includes("mcp/README.md") && samples.length > 0, `the scan reads the markdown trees and the sample fixtures (${md.length} markdown files, ${samples.length} fixtures)`);

const findings = [];
for (const f of md) for (const x of scan(readFileSync(join(ROOT, f), "utf8"))) findings.push(`${f}:${x.line} ${x.what}: ${x.text}`);
for (const f of samples) {
  const strings = [];
  const walk = (o, path) => {
    if (typeof o === "string") strings.push([path, o]);
    else if (Array.isArray(o)) o.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) walk(v, `${path}.${k}`);
  };
  walk(JSON.parse(readFileSync(join(ROOT, f), "utf8")), "");
  for (const [path, s] of strings) for (const x of scan(s)) findings.push(`${f} ${path} line ${x.line} ${x.what}: ${x.text}`);
}
ok(findings.length === 0, `no static copy offers a RugCheck-backed tool without naming RUGCHECK_TOOLS${findings.length ? `:\n  ${findings.join("\n  ")}` : ""}`);

console.log(`\ntest-rugcheck-copy-off: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
