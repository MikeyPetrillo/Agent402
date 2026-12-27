#!/usr/bin/env node
// What a self-hoster starts from is generated and current
// (scripts/gen-self-host-docs.js), and the self-hosting pages say what the
// server does. Offline.
//   1. .env.example, the rails table and the tools tables are what the
//      generator writes today.
//   2. .env.example is a starter file: free mode first and live, everything
//      else commented, in the order boot, paid mode, rails, tool keys,
//      infrastructure; each variable once, each one the reference lists; the
//      form both loaders read; no value that could be a credential.
//   3. The pages: how the file is loaded (three ways), where state lives, the
//      rail switches that had no row, the tools that need a key, and no claim
//      that POW_SECRET is required.
//   node scripts/test-self-host-docs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { generated, envExampleText, starterVariables, railsTableText, toolsTablesText, withBlock, firstSentence, STARTER_BOOT, STARTER_PAID } from "./gen-self-host-docs.js";
import { RAIL_SWITCHES } from "../src/rail-switches.js";
import { SWITCHED_TOOLS, TOOL_REQUIREMENTS } from "../src/tool-requirements.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const vars = JSON.parse(read("docs/configuration.json")).vars;

// 1. current
{
  const stale = generated().filter(([path, text]) => readFileSync(path, "utf8") !== text).map(([path]) => path.split("/").slice(-2).join("/"));
  ok(stale.length === 0, `every generated file is current (${stale.join(", ") || "all 3"}; run node scripts/gen-self-host-docs.js --write)`);
  ok(withBlock("a\n<!-- x -->\nold\n<!-- /x -->\nb", "x", "new") === "a\n<!-- x -->\nnew\n<!-- /x -->\nb", "a block is replaced between its marks and nothing else moves");
  let threw = false; try { withBlock("no marks", "x", "new"); } catch { threw = true; }
  ok(threw, "a page without the marks is an error, never a silent skip");
  ok(firstSentence("Does one thing. And says more (with detail). Then more.") === "Does one thing." && firstSentence("on offers it (eip155:56), once listed; unset is off.") === "on offers it (eip155:56), once listed; unset is off.", "the starter file carries a purpose's first sentence");
}

// 2. the starter file
{
  const text = read(".env.example");
  ok(text === envExampleText(), "control: the committed file is the generator's text");
  const names = starterVariables();
  ok(names.length >= 40 && names.length <= 85, `it is a short list, not the whole reference (${names.length} of ${Object.keys(vars).length} variables)`);
  ok(new Set(names).size === names.length, "each variable appears once");
  const unknown = names.filter((n) => typeof vars[n] !== "string");
  ok(unknown.length === 0, `every variable in it has a line in docs/configuration.json (${unknown.join(", ") || "all"})`);
  const live = text.split("\n").filter((l) => /^[A-Z]/.test(l));
  // The documented default, from the reference (this suite starts no server).
  const port = (/^\| `PORT` \|[^\n]*\| `(\d+)` \|[^|\n]*\|$/m.exec(read("docs/configuration.md")) || [])[1];
  ok(/^\d+$/.test(port || "") && live.join() === `FREE_MODE=true,PORT=${port}`, `the only live lines are the two that boot free mode, on the documented default port (${live.join(", ")})`);
  ok(JSON.stringify(parseEnv(text)) === JSON.stringify({ FREE_MODE: "true", PORT: port }), "node --env-file reads exactly those two from it");
  const settings = text.split("\n").filter((l) => /^(?:# )?[A-Z][A-Z0-9_]+=/.test(l));
  ok(settings.every((l) => /^(?:# )?[A-Z][A-Z0-9_]+=[^\s"']*$/.test(l)), "every setting line is NAME=value with no quotes and no spaces, the form Node and Docker both read");
  const at = (n) => names.indexOf(n);
  ok(at("FREE_MODE") === 0 && at("PORT") === 1 && at("PORT") < at("WALLET_ADDRESS") && at("WALLET_ADDRESS") < at("MPP_SECRET_KEY") && at("MPP_SECRET_KEY") < at("BRAVE_API_KEY") && at("BRAVE_API_KEY") < at("ANALYTICS_DATABASE_URL"), "the order is boot, paid mode, rails, tool keys, infrastructure");
  ok([...STARTER_BOOT, ...STARTER_PAID].every(([n]) => names.includes(n)) && names.includes("PORT") && names.includes("MPP_SECRET_KEY") && names.includes("AGENT402_DATA_DIR"), "PORT, MPP_SECRET_KEY and the data directory are in it");
  const railVars = RAIL_SWITCHES.flatMap((r) => r.variables);
  ok(railVars.every((n) => names.includes(n)), "every rail's switch is in it");
  ok(SWITCHED_TOOLS.flatMap((s) => s.needs).every((n) => names.includes(n)), "every switch that lists a tool is in it");
  ok(!names.some((n) => /^REFERRAL_/.test(n)), "no marketplace setting is in a starter file");
  const valued = settings.map((l) => l.replace(/^# /, "").split("=")).filter(([, v]) => v !== "");
  ok(valued.every(([n, v]) => !/KEY|SECRET|TOKEN|PASSWORD/.test(n) || n === "BNB_PAYMENT_TOKENS") && valued.every(([, v]) => v.length <= 40), "no credential variable carries a value");
  ok(!/\u2014/.test(text) && /node --env-file=\.env src\/server\.js/.test(text) && /docker run --env-file \.env/.test(text), "its header says how to load it, with no em dash");
}

// 3. the pages
{
  const host = read("wiki/Self-Hosting.md"), table = read("wiki/Self-Hosting-Variables.md"), paid = read("wiki/Paid-Mode.md");
  ok(host.includes(toolsTablesText()) && table.includes(railsTableText()), "the pages carry the generated tables");
  for (const way of ["node --env-file=.env src/server.js", "docker run --env-file .env", "service variables"]) ok(host.includes(way), `Self-Hosting says how to load the file: ${way}`);
  ok(/does not read `\.env` on its own/.test(host) && /`npm start` runs the same server without reading the file/.test(host), "...and that npm start does not read it");
  ok(/AGENT402_DATA_DIR/.test(host) && /\| `AGENT402_DATA_DIR` \|/.test(table) && /\[state\] file stores live in/.test(host), "the data directory is documented on both pages, with its boot line");
  for (const n of ["BNB_RAIL", "X402_BATCH_SETTLEMENT_NETWORKS", "TEMPO_SESSION_OPERATOR_KEY", "MPP_LIGHTNING", "GATEWAY_NANOPAYMENTS"]) ok(table.includes(`\`${n}\``), `the variables page has a row naming ${n}`);
  for (const r of TOOL_REQUIREMENTS) ok(host.includes(r.needs.split(" ")[0]), `Self-Hosting says which tools need ${r.needs.split(" ")[0]}`);
  ok(!/and `POW_SECRET` at minimum/.test(paid) && /`POW_SECRET` is optional/.test(paid) && !/\| `POW_SECRET` \| For PoW tier \|/.test(table), "no page says POW_SECRET is required");
  ok(/NETWORK=base-sepolia node src\/server\.js/.test(paid) && /no facilitator is configured/.test(paid), "Paid-Mode walks the first paid boot on testnet and names the mainnet error");
  ok(/node scripts\/self-host-quickstart\.js/.test(host), "Self-Hosting names the script that runs its quick start");
}

// Every prose comment in the starter file is whole: a paragraph of comment
// lines ends with a full stop (or a closing bracket after one), and no
// bracket is left open. A purpose cut at a colon inside a bracket once read
// "Address that receives Tempo payments (unset." there.
{
  ok(firstSentence("Address that receives Tempo payments (unset: WALLET_ADDRESS).") === "Address that receives Tempo payments (unset: WALLET_ADDRESS).", "a colon inside a bracket does not end the sentence");
  ok(firstSentence("Turns it on: Then more. And more.") === "Turns it on." && firstSentence("One thing (a note). Two.") === "One thing (a note).", "a colon or a period outside a bracket still does");
  const text = read(".env.example");
  const config = JSON.parse(read("docs/configuration.json"));
  const paragraphs = [];
  let cur = [];
  for (const line of text.split("\n")) {
    const setting = /^#? ?[A-Z][A-Z0-9_]*=/.test(line);
    const prose = /^# /.test(line) && !setting && !/^# -{5,}/.test(line) && !/^#   /.test(line);
    if (prose) cur.push(line.slice(2)); else { if (cur.length) paragraphs.push(cur.join(" ")); cur = []; }
  }
  if (cur.length) paragraphs.push(cur.join(" "));
  // A section heading ("1. Boot in free mode: ...") and a "Lists: a, b." line are labels, not sentences.
  const sentences = paragraphs.filter((p2) => !/^\d+\. /.test(p2));
  const open = (p2) => (p2.match(/\(/g) || []).length - (p2.match(/\)/g) || []).length;
  const cut = sentences.filter((p2) => !/[.:)]$/.test(p2.trim()) || open(p2) !== 0);
  ok(sentences.length > 30, `the starter file holds ${sentences.length} prose comments`);
  ok(cut.length === 0, `every prose comment in .env.example is a whole sentence with its brackets closed${cut.length ? `: ${cut.slice(0, 3).map((c) => JSON.stringify(c.slice(-70))).join("; ")}` : ""}`);
  const names = [...text.matchAll(/^#? ?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  const unknown = [...new Set(names)].filter((n) => typeof config.vars[n] !== "string");
  ok(names.length > 40 && unknown.length === 0, `every one of the ${new Set(names).size} variables in .env.example has a line in docs/configuration.json${unknown.length ? `: missing ${unknown.join(", ")}` : ""}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
