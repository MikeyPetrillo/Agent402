#!/usr/bin/env node
// No page puts a wallet's private key on a command line.
//
//   node scripts/test-no-key-on-command-line.js     (offline, reads tracked files)
//
// A key typed on a command line is kept in shell history and shown to every
// process list reader. The packages have a command for it instead:
//   - agent402-mcp: `npx -y agent402-mcp@<version> setup` asks for the key at
//     a hidden prompt and stores it in the OS keychain (mcp/setup.js), and the
//     install line beside it carries no key;
//   - agent402-model-provider: `npx agent402-model-provider setup` makes a
//     wallet key file readable only by its owner (openclaw/cli.js);
//   - a one-file demo that reads AGENT_KEY takes it from `read -rs`.
// Refused, in every page module (src/, the markdown /skill.md is built there),
// every wiki page (served under /docs), every tracked README and every file
// under examples/:
//   -e NAME_KEY=0x...            a key handed to `claude mcp add` or docker
//   export NAME_KEY=0x...        a shell assignment line, with or without export
//   NAME_KEY=0x... node demo.js  a key before a command
//   --key 0x... / --private-key  a key as an argument
// where NAME ends in KEY, MNEMONIC, SECRET or SEED and the value is a wallet
// key or its placeholder (0x...). Not refused: a key in a client's JSON config
// ("AGENT_KEY": "0x..."), a sentence that names the variable, and a prepaid
// credits key (a402_..., a capped bearer key with no setup command yet).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { decodeEntities, stripTags } from "./lib/html-text.js";
import { fileURLToPath } from "node:url";
import { AGENT402_MCP_VERSION } from "../mcp/output-schemas.js";
import { configSnippets } from "../mcp/setup.js";
import { WALLET_SETUP_COMMAND, CLAUDE_CODE_ADD_COMMAND } from "../src/get-a-wallet.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const NAME = String.raw`[A-Z][A-Z0-9_]*(?:KEY|MNEMONIC|SECRET|SEED)`;
const RULES = [
  ["-e NAME=0x", new RegExp(String.raw`(?:^|\s)-e\s+${NAME}=0x`)],
  ["assignment line", new RegExp(String.raw`^(?:export\s+)?${NAME}=0x\S*\s*(?:#.*)?$`)],
  ["key before a command", new RegExp(String.raw`(?:^|[\s;&|\`(])${NAME}=0x\S*\s+(?:node|npx|npm|pnpm|yarn|bun|deno|python3?|uv|curl|sh|bash|agent402[\w-]*)\b`)],
  ["key as an argument", /--(?:private-)?key(?:=|\s+)0x/],
];
// A source line as a reader of the page meets it: tags and the markdown code
// fence's backticks dropped, entities for < and > decoded.
const shown = (line) => decodeEntities(stripTags(line, "")).trim();
const hit = (line) => { const s = shown(line); return RULES.find(([, re]) => re.test(s) || re.test(s.replace(/^`+|`+$/g, "")))?.[0] || null; };

// --- controls -------------------------------------------------------------------
for (const bad of [
  `claude mcp add agent402 -s user -e AGENT_KEY=0xYOUR_FUNDED_KEY -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
  `claude mcp add agent402 -e AGENT_KEY=0x... -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
  "export AGENT_KEY=0x...                # or SOLANA_AGENT_KEY for a Solana wallet",
  "export AGENT402_WALLET_KEY=0x...   # an EVM key holding USDC on Base",
  "</span>AGENT_KEY=0xYOUR_FUNDED_KEY node demo.js`, { label: \"terminal\" })}</div>",
  "then `AGENT_KEY=0xYOUR_KEY node demo.js`. On Base",
  "X402_PRIVATE_KEY=0xabc123 npx some-client",
  "cast send --private-key 0xabc",
]) ok(hit(bad) !== null, `control: refused: ${bad.slice(0, 70)}`);
for (const good of [
  WALLET_SETUP_COMMAND,
  CLAUDE_CODE_ADD_COMMAND,
  '      "env": { "AGENT_KEY": "0xYOUR_PRIVATE_KEY" }',
  "const npmEvmSetup = `AGENT_KEY=0x<private key> for EVM (USDC on Base)`;",
  "The server reads the stored key whenever AGENT_KEY is not set.",
  "read -rs AGENT_KEY && export AGENT_KEY",
  `claude mcp add agent402 -s user -e AGENT402_CREDITS_KEY=a402_YOUR_KEY -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`,
  "const SIGNING_KEY=0x10;",
]) ok(hit(good) === null, `control: allowed: ${good.slice(0, 70)}`);
ok(WALLET_SETUP_COMMAND === `npx -y agent402-mcp@${AGENT402_MCP_VERSION} setup` && CLAUDE_CODE_ADD_COMMAND === `claude mcp add agent402 -s user -- npx -y agent402-mcp@${AGENT402_MCP_VERSION}`, "the shared commands are the package's setup command and a keyless install line, pinned to its version");
{
  // The command a page prints is one the package implements.
  const index = readFileSync(new URL("../mcp/index.js", import.meta.url), "utf8");
  const setup = readFileSync(new URL("../mcp/setup.js", import.meta.url), "utf8");
  ok(/process\.argv\[2\] === "setup"/.test(index) && /readHiddenLine/.test(setup) && configSnippets(AGENT402_MCP_VERSION, { env: {} }).claudeCode === CLAUDE_CODE_ADD_COMMAND, "agent402-mcp implements `setup` (hidden prompt) and prints the same keyless install line");
  const cli = readFileSync(new URL("../openclaw/cli.js", import.meta.url), "utf8");
  ok(/cmd === "setup"/.test(cli) && /generateWallet\(\)/.test(cli) && /mode: 0o600/.test(cli), "agent402-model-provider implements `setup` (a wallet key file, mode 0600)");
}

// --- the trees -------------------------------------------------------------------
const root = fileURLToPath(new URL("..", import.meta.url));
const files = execFileSync("git", ["ls-files", "--", "src", "wiki", ":!src/changelog.js"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.(?:js|mjs|md)$/.test(f));
ok(files.length > 300, `the page modules and wiki pages are read (${files.length} files)`);
const found = [];
for (const f of files) {
  const lines = readFileSync(root + f, "utf8").split("\n");
  lines.forEach((line, i) => { const rule = hit(line); if (rule) found.push(`${f}:${i + 1} (${rule})`); });
}
ok(found.length === 0, `no page puts a wallet key on a command line${found.length ? `: ${found.join("; ")}` : ""}`);

// --- the package READMEs and the examples -----------------------------------------
// Every tracked README (the packages', the adapters', the deploy recipes') and
// every text file under examples/, source comments included: a usage line in
// a demo's header is copied like any other.
const docs = execFileSync("git", ["ls-files", "--", "*README*.md", "examples", "llms-install.md", "AGENTS.md"], { cwd: root, encoding: "utf8" }).split("\n")
  .filter((f) => /\.(?:md|js|mjs|cjs|ts|py|sh|txt|json|ya?ml|toml|env|example)$/.test(f) || /(?:^|\/)\.env[^/]*$/.test(f));
const readmes = docs.filter((f) => /README[^/]*\.md$/.test(f));
ok(readmes.length > 40 && ["README.md", "mcp/README.md", "openclaw/README.md", "client/README.md", "tollbooth/README.md", "examples/agentcore/README.md"].every((f) => readmes.includes(f)) && docs.some((f) => /^examples\/.+\.(?:js|py)$/.test(f)),
  `the READMEs and the examples are read (${readmes.length} READMEs, ${docs.length} files)`);
const foundDocs = [];
for (const f of docs) {
  // A comment marker before a usage line is dropped, so `//   KEY=0x... node x.js` reads as the command it shows.
  readFileSync(root + f, "utf8").split("\n").forEach((line, i) => { const rule = hit(line) || hit(line.replace(/^\s*(?:\/\/+|#+|\*+|\$|>)\s*/, "")); if (rule) foundDocs.push(`${f}:${i + 1} (${rule})`); });
}
ok(foundDocs.length === 0, `no README or example puts a wallet key on a command line${foundDocs.length ? `: ${foundDocs.join("; ")}` : ""}`);
ok(hit("//   AGENT_KEY=0x... node run.js".replace(/^\s*(?:\/\/+|#+|\*+|\$|>)\s*/, "")) !== null && hit("$ export AGENT_KEY=0xabc".replace(/^\s*(?:\/\/+|#+|\*+|\$|>)\s*/, "")) !== null, "control: a usage line behind a comment marker or a prompt sign is refused");
{
  const oc = readFileSync(root + "openclaw/README.md", "utf8");
  const wallet = oc.slice(oc.indexOf("## Pay from a wallet instead"));
  ok(/npx agent402-model-provider setup\b/.test(wallet.slice(0, wallet.indexOf("```", wallet.indexOf("```") + 3))), "openclaw/README.md pays from a wallet through the package's setup command");
  const ac = readFileSync(root + "examples/agentcore/README.md", "utf8");
  ok(/read -rs AGENT_KEY && export AGENT_KEY\nnode run\.js/.test(ac) && /process\.env\.AGENT_KEY/.test(readFileSync(root + "examples/agentcore/run.js", "utf8")), "examples/agentcore/README.md takes the key the demo reads from a hidden prompt");
}

// The pages that showed one now show the setup command.
const SWITCHED = ["src/how-to-pay.js", "src/quickstart.js", "src/ledger-docs.js", "src/integration-pages.js", "src/search-landings.js", "src/guides.js", "src/skill-md.js"];
for (const f of SWITCHED) {
  const s = readFileSync(root + f, "utf8");
  ok(/agent402-mcp@(?:\d+\.\d+\.\d+|\$\{AGENT402_MCP_VERSION\}) setup\b|\$\{WALLET_SETUP_COMMAND\}/.test(s), `${f} shows the setup command`);
}
console.log(`\ntest-no-key-on-command-line: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
