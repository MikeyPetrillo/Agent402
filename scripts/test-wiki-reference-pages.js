#!/usr/bin/env node
// The wiki's reference pages for the model provider, the Stellar facilitator
// and the glossary say what the code does. Offline.
//   1. wiki/Glossary.md lists the site glossary's terms (src/glossary.js), each
//      by its name and linked to its own anchor, in the same order, and types
//      no definition of its own.
//   2. wiki/Stellar-Facilitator.md: every FACILITATOR_* variable it names is
//      one facilitator/ reads, the port and endpoints it states are the
//      server's, and the mainnet start rule it states is in the code.
//   3. wiki/Model-Provider.md: every command and variable it names exists in
//      the package, the loopback port is the package's default, and the
//      wallet sentence matches setup (a wallet only with the optional peers).
//   4. The sidebar links all three, and each page carries the payment-wires
//      line every wiki page opens with.
//   5. No wiki page repeats a table data row (a header row may repeat).
//   node scripts/test-wiki-reference-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GLOSSARY } from "../src/glossary.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (f) => readFileSync(join(ROOT, f), "utf8");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const codeOf = (dir) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".js") && !/^test/.test(f)).map((f) => read(`${dir}/${f}`)).join("\n");

// 1. Glossary
{
  const page = read("wiki/Glossary.md");
  const rows = [...page.matchAll(/^- \[([^\]]+)\]\(https:\/\/agent402\.tools\/glossary#([a-z0-9-]+)\)$/gm)].map((m) => ({ name: m[1], id: m[2] }));
  ok(GLOSSARY.length >= 20, `the site glossary is read (${GLOSSARY.length} terms)`);
  ok(rows.length === GLOSSARY.length && rows.every((r, i) => r.id === GLOSSARY[i].id && r.name === GLOSSARY[i].name), `wiki/Glossary.md lists the site glossary's terms by name and anchor, in order (${rows.length} of ${GLOSSARY.length})`);
  const listLines = page.split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- [["));
  ok(listLines.length === rows.length, "every term row is a link to the site's definition and nothing else");
}

// 2. Stellar facilitator
{
  const page = read("wiki/Stellar-Facilitator.md");
  const code = codeOf("facilitator");
  const vars = [...new Set(page.match(/\bFACILITATOR_[A-Z0-9_]+\b/g) || [])];
  ok(vars.length >= 8, `the page names the facilitator's variables (${vars.length})`);
  const unread = vars.filter((v) => !code.includes(v));
  ok(unread.length === 0, `every variable the page names is read in facilitator/${unread.length ? `; not read: ${unread.join(", ")}` : ""}`);
  ok(/default `4021`/.test(page) && /Number\(process\.env\.PORT\) \|\| 4021/.test(code), "the default port the page states is the server's");
  for (const path of ["/supported", "/verify", "/settle", "/health"]) ok(page.includes(path) && new RegExp(`["'\`]${path}["'\`]`).test(code), `${path} is an endpoint the server registers`);
  ok(/FACILITATOR_NETWORK=pubnet/.test(page) && /=== "pubnet"/.test(code), "mainnet is the exact value pubnet, as the page says");
  ok(/refuses to start unless `FACILITATOR_ALLOW_OPEN=1`/.test(page) && /FACILITATOR_ALLOW_OPEN/.test(code), "the open-mainnet start rule is in the code");
  for (const field of ["signerAddress", "xlmBalance", "low"]) ok(page.includes(field) && code.includes(field), `/health field ${field} is one the server answers`);
}

// 3. Model provider
{
  const page = read("wiki/Model-Provider.md");
  const code = codeOf("openclaw");
  const cli = read("openclaw/cli.js");
  const pkg = JSON.parse(read("openclaw/package.json"));
  ok(page.includes(pkg.name) && Object.keys(pkg.bin || {}).includes("agent402-model-provider"), "the page names the package and its command");
  const commands = [...new Set([...page.matchAll(/`agent402-model-provider ([a-z0-9-]+)`/g)].map((m) => m[1]))];
  ok(commands.length >= 5, `the page lists the commands (${commands.join(", ")})`);
  const unknown = commands.filter((c) => !new RegExp(`["']${c}["']`).test(cli));
  ok(unknown.length === 0, `every command the page names is one the CLI handles${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}`);
  const vars = [...new Set(page.match(/\bAGENT402_[A-Z0-9_]+\b/g) || [])];
  const unread = vars.filter((v) => !code.includes(v));
  ok(vars.length >= 2 && unread.length === 0, `every variable the page names is read by the package (${vars.join(", ")})${unread.length ? `; not read: ${unread.join(", ")}` : ""}`);
  ok(page.includes("127.0.0.1:8412") && /8412/.test(code), "the loopback port is the package's default");
  for (const flag of ["--write", "--no-wallet", "--flat"]) ok(page.includes(flag) && cli.includes(flag), `${flag} is a flag the CLI reads`);
  ok(Boolean(pkg.dependencies?.viem && pkg.dependencies?.["@x402/fetch"]) && /Everything a wallet needs is installed with the plugin/.test(page), "the page says the wallet packages come with the plugin, and they do");
  ok(!/\$\d/.test(page) && !/\$\d/.test(read("wiki/Stellar-Facilitator.md")), "neither page types a price");
  ok(/not affiliated with or endorsed by the OpenClaw project/.test(page) && /model-backed/.test(page), "the page carries the affiliation notice and says the gateway is model-backed");
}

// 4. Sidebar and the opening line
{
  const sidebar = read("wiki/_Sidebar.md");
  const banner = read("wiki/Self-Hosting.md").split("\n")[2];
  for (const [file, link] of [["Model-Provider", "|Model-Provider]]"], ["Stellar-Facilitator", "|Stellar-Facilitator]]"], ["Glossary", "[[Glossary]]"]]) {
    ok(sidebar.includes(link), `the sidebar links ${file}`);
    ok(read(`wiki/${file}.md`).split("\n")[2] === banner, `wiki/${file}.md opens with the payment-wires line`);
  }
}

// 5. No repeated table rows: a data row (any table line that is not a header,
// that is, not followed by a separator line) appears once per page.
{
  const SEP = /^\|[\s:|-]+\|?$/;
  const repeatsIn = (text) => {
    const lines = text.split("\n").map((l) => l.trim());
    const seen = new Set(), out = [];
    lines.forEach((l, i) => {
      if (!l.startsWith("|") || SEP.test(l) || SEP.test(lines[i + 1] || "")) return;
      if (seen.has(l)) out.push(l.slice(0, 60)); else seen.add(l);
    });
    return out;
  };
  ok(repeatsIn("| A | B |\n|---|---|\n| 1 | 2 |\n| 1 | 2 |\n").length === 1 && repeatsIn("| A | B |\n|---|---|\n| 1 | 2 |\n\n| A | B |\n|---|---|\n| 3 | 4 |\n").length === 0, "control: a repeated data row is found, a repeated header row is not");
  const pages = readdirSync(join(ROOT, "wiki")).filter((f) => f.endsWith(".md"));
  const found = pages.flatMap((f) => repeatsIn(read(`wiki/${f}`)).map((r) => `${f}: ${r}`));
  ok(pages.length > 20 && found.length === 0, `no wiki page repeats a table row (${pages.length} pages)${found.length ? `: ${found.join("; ")}` : ""}`);
}

// No one facilitator settles every chain: the architecture table names none for all of them.
{
  const row = read("wiki/Architecture.md").split("\n").find((l) => l.startsWith("| `src/payments.js` |")) || "";
  ok(/, x402 facilitators, /.test(row) && !/\bCDP facilitator\b/.test(row), "wiki/Architecture.md names no single facilitator for all the chains");
}

console.log(`\ntest-wiki-reference-pages: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
