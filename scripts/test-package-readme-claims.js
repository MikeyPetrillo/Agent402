#!/usr/bin/env node
// What the published package READMEs say about the code stays true. Offline.
//   1. agent402-client holds a default per-call ceiling (DEFAULT_MAX_PER_CALL_USD
//      in client/index.js), so no package README says no cap is set by default,
//      and a README of a package built on agent402-client that documents
//      maxPerCallUsd states that default's amount.
//   2. The AWS agent service is named "Amazon Bedrock" (the wiki page's URL
//      slug is the one exception, and a URL is not prose).
//   3. The OpenAI examples in the adapter READMEs name one model, so moving the
//      example moves every adapter (one README kept a retired model once).
//   4. agent402-mcp's suggested daily cap, written into a new setup's config,
//      is the amount mcp/README.md and /start state.
//   6. The first example of a package README calls the hosted service, never
//      localhost.
// Typed chain counts and lists are held by scripts/test-chain-list-copy.js and
// the lead sentence by scripts/test-positioning.js.
//   node scripts/test-package-readme-claims.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { publishedPackageDirs } from "./lib/published-packages.js";
import { readChangelogMd } from "./lib/changelog-md.js"; // CHANGELOG.md and CHANGELOG-archive.md as one history

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (f) => (f === "CHANGELOG.md" ? readChangelogMd() : readFileSync(join(ROOT, f), "utf8"));

const NO_DEFAULT_CAP = /\bno (?:spending )?(?:cap|ceiling|limit)s? (?:is |are )?(?:set )?by default\b|\bnone by default\b|Spending caps \(opt-in\)|\bno cap is set\b/i;
const AWS_BEDROCK = /\bAWS Bedrock\b/;
const OPENAI_MODEL = /\bopenai\(\s*"([^"]+)"\s*\)|\bopenai\(\{\s*model:\s*"([^"]+)"|chat\.completions\.create\(\{\s*model:\s*"([^"]+)"/g;

// Controls: each pattern sees what it guards and passes the corrected text.
ok(NO_DEFAULT_CAP.test("No cap is set by default: a call is never refused") && NO_DEFAULT_CAP.test("maxPerCallUsd?: number; // opt-in spending caps (none by default)") && NO_DEFAULT_CAP.test("## Spending caps (opt-in)"),
  "control: the old no-default-cap sentences are matched");
ok(!NO_DEFAULT_CAP.test("agent402-client 0.10.0 and later hold one ceiling by default: `maxPerCallUsd` of $5") && !NO_DEFAULT_CAP.test("the other two USD caps are optional, none set by default"),
  "control: the corrected sentences are not matched");
ok(AWS_BEDROCK.test("including on AWS Bedrock AgentCore") && !AWS_BEDROCK.test("wiki/AWS-Bedrock-AgentCore") && !AWS_BEDROCK.test("Amazon Bedrock AgentCore"), "control: the Bedrock rule reads prose, not the URL slug");

const src = read("client/index.js");
const capM = /^export const DEFAULT_MAX_PER_CALL_USD = (\d+(?:\.\d+)?);$/m.exec(src);
const cap = capM ? Number(capM[1]) : NaN;
ok(Number.isFinite(cap), `agent402-client's default per-call ceiling is read from client/index.js ($${capM?.[1] ?? "none"})`);

const dirs = publishedPackageDirs();
ok(dirs.length >= 14, `the publish job's packages are read (${dirs.length})`);
const models = new Map();
for (const dir of dirs) {
  const readme = `${dir}/README.md`;
  if (!existsSync(join(ROOT, readme))) { ok(false, `${readme} exists`); continue; }
  const text = read(readme);
  const pkg = JSON.parse(read(`${dir}/package.json`));
  // 1. The default ceiling.
  if (cap > 0) {
    const line = text.split("\n").find((l) => NO_DEFAULT_CAP.test(l));
    ok(!line, `${readme}: no sentence says no cap is set by default (agent402-client defaults $${cap})${line ? `: "${line.trim().slice(0, 120)}"` : ""}`);
    const onClient = dir === "client" || Boolean(pkg.dependencies?.["agent402-client"]);
    if (onClient && /\bmaxPerCallUsd\b/.test(text)) {
      // Some window of three lines names maxPerCallUsd, "default" and the
      // amount ($5 or `5`), so the default is stated next to the option.
      const amount = new RegExp(`(?:\\$|\`)${String(cap).replace(".", "\\.")}(?![\\d.])`);
      const lines = text.split("\n");
      const statesDefault = lines.some((_, i) => {
        const w = lines.slice(i, i + 3).join("\n");
        return /\bmaxPerCallUsd\b/.test(w) && /\bdefault\b/.test(w) && amount.test(w);
      });
      ok(statesDefault,
        `${readme}: documents maxPerCallUsd with agent402-client's $${cap} default`);
    }
  }
  // 2. Bedrock naming, in the README and the npm description.
  const bad = [readme, `${dir}/package.json`].filter((f) => AWS_BEDROCK.test(read(f)));
  ok(bad.length === 0, `${dir}: names the service "Amazon Bedrock"${bad.length ? ` (AWS Bedrock in ${bad.join(", ")})` : ""}`);
  // 3. Collect the OpenAI example models.
  if (dir.startsWith("adapters/")) for (const m of text.matchAll(OPENAI_MODEL)) models.set(`${readme}:${m[1] || m[2] || m[3]}`, m[1] || m[2] || m[3]);
}
const distinct = [...new Set(models.values())];
// 5. The model provider's setup makes a wallet and its gateway pays from it, so
//    what a wallet needs ships as the package's own dependencies: an optional
//    peer is installed by neither npx nor the host's plugin installer. No page
//    tells a reader to install them beside it.
{
  const pkg = JSON.parse(readFileSync(join(ROOT, "openclaw/package.json"), "utf8"));
  ok(["@x402/fetch", "@x402/evm", "viem"].every((d) => pkg.dependencies?.[d]) && !pkg.peerDependencies && !pkg.peerDependenciesMeta, "the model provider installs its wallet packages itself");
  for (const f of ["openclaw/README.md", "src/guides.js", "src/shortlinks.js", "src/quickstart.js", "src/integration-pages.js", "wiki/Model-Provider.md", "wiki/LLM-Gateway.md"]) {
    const lines = readFileSync(join(ROOT, f), "utf8").split("\n").filter((l) => /agent402-model-provider\b.*@x402\/|optional peers; skip with a credits key/.test(l));
    ok(lines.length === 0, `${f}: no line asks for the wallet packages beside the model provider`);
  }
}
ok(models.size >= 3, `the adapter READMEs' OpenAI examples are found (${models.size}): zero would mean the scan is blind`);
ok(distinct.length === 1, `every adapter README's OpenAI example names one model (${distinct.join(", ")})${distinct.length > 1 ? `: ${[...models.keys()].join(", ")}` : ""}`);

// 4. agent402-mcp applies no daily budget by default, new setup or existing:
// the code declares no suggested cap and writes none into the printed config,
// and the README, the wiki and /start say exactly that.
{
  const ledger = read("mcp/spend-ledger.js"), setup = read("mcp/setup.js"), walletNew = read("mcp/wallet-new.js");
  ok(!/SUGGESTED_DAY_CAP/.test(ledger + setup + walletNew + read("mcp/index.js")), "agent402-mcp declares no suggested daily cap");
  const { configSnippets } = await import("../mcp/setup.js");
  const sn = configSnippets("9.9.9", { env: {} });
  ok(!/MAX_USD_PER_DAY/.test(JSON.stringify(sn)), `the config setup and wallet new print writes no daily cap (${sn.claudeCode})`);
  const { DAY_CAP_HOW } = await import("../mcp/spend-ledger.js");
  ok(/AGENT402_MAX_USD_PER_DAY=/.test(DAY_CAP_HOW) && /No daily spending cap is set/.test(DAY_CAP_HOW) && /say\(DAY_CAP_HOW\)/.test(setup) && /say\(DAY_CAP_HOW\)/.test(walletNew), "setup and wallet new print one line showing how to set a daily cap");
  const readme = read("mcp/README.md"), wiki = read("wiki/MCP-Connector.md");
  for (const [name, text] of [["mcp/README.md", readme], ["wiki/MCP-Connector.md", wiki]]) {
    ok(/No daily budget is written or applied by default|no daily budget is written or applied by default/.test(text) && !/suggested daily cap|suggested `20`|set to `20`/.test(text), `${name} says no daily budget is written or applied by default`);
  }
  // Where the stored key lives: mcp/key-store.js falls back to a 0600 file
  // where no OS store is available, so a doc that says "keychain" says so too.
  ok(/else\s+a file \(wallet-key, mode 0600\)/.test(read("mcp/key-store.js")), "control: mcp/key-store.js keeps a 0600 file where no OS store is available");
  for (const [name, text] of [["mcp/README.md", readme], ["wiki/MCP-Connector.md", wiki]]) {
    const said = text.split("\n").filter((l) => /\b(stays in|stores it in|read from)\b[^.]*\bkeychain\b/i.test(l));
    ok(said.length > 0 && said.every((l) => /0600|readable only by your user/.test(l)), `${name}: each line that puts the key in the keychain names the file fallback (${said.length})`);
  }
  ok(!/AGENT402_MAX_USD_PER_DAY[^.|]{0,80}\bby default\b/.test(readme.replace(/No daily budget is written or applied by default/g, "")), "mcp/README.md never calls a daily cap a default");
  const { SETUP_DAY_CAP_SENTENCE, startPage } = await import("../src/start-page.js");
  ok(/^No daily budget is written or applied by default/.test(SETUP_DAY_CAP_SENTENCE) && /AGENT402_MAX_PER_CALL/.test(SETUP_DAY_CAP_SENTENCE) && startPage("https://agent402.tools", {}).includes("No daily budget is written or applied by default"), `/start says so: "${SETUP_DAY_CAP_SENTENCE}"`);
}

// 5. `init` makes a spending wallet with --wallet, or when a person at the
// terminal answers yes to its question (mcp/init.js asks on an interactive run
// without --yes). A doc that names when init makes a wallet names both.
{
  const initSrc = read("mcp/init.js");
  ok(/if \(interactive\) wantWallet = await ask\(/.test(initSrc), "mcp/init.js asks before making a wallet on an interactive run");
  const docs = ["README.md", "wiki/MCP-Connector.md", "mcp/README.md", "llms-install.md"];
  let seen = 0;
  for (const f of docs) {
    for (const s of read(f).split(/\n+|(?<=[.)])\s+(?=[A-Z`*])/)) {
      if (!/\binit\b|\bIt shows each change\b/.test(s) || !/spending wallet/.test(s) || !/--wallet/.test(s)) continue;
      seen++;
      ok(!/only with `--wallet`(?! or )/.test(s), `${f}: a wallet sentence that says "only with --wallet" also names the yes answer ("${s.slice(0, 90)}...")`);
    }
  }
  ok(seen >= 2, `the init wallet sentences are found (${seen}): zero would mean the scan is blind`);
}

// 6. The GAME packages' release line says how each one pays: the JavaScript
// package through agent402-client's spend caps, the Python one through the
// caller's own x402 fetch. The Python package's ceilings hold to the signed
// amount through x402_client and mpp_client. With a ceiling set, a 402 with
// no signer for it is refused before any payment is sent: the payment fetch's
// own request draws its own 402, which the package does not read. README and
// code alike.
{
  const py = read("adapters/virtuals-game-py/README.md"), pyCode = read("adapters/virtuals-game-py/agent402_worker_functions/__init__.py");
  ok(/hold to the amount signed|holds them to the amount\s+signed/.test(py) && /With a ceiling\s+set, a 402 with no signer for it is refused/.test(py) && /`mpp_client`/.test(py) && !/an MPP challenge is held to its own\s+amount/.test(py)
    && /def _signer_refusal/.test(pyCode) && /if pre\.status_code != 402:\s+return answer\(pre\)\s+(?:#[^\n]*\n\s*)*raise self\._signer_refusal\(slug, self\._need\(pre\)\)/.test(pyCode) && !/_no_client_refusal|_quoted_usd/.test(pyCode)
    && !/Without `x402_client`, the ceilings hold to the amount the call's 402/.test(py) && !/checked\s+against the tool.s listed price/.test(py),
    "the Python package holds its ceilings to the signed amount with x402_client and mpp_client; a 402 with no signer for it is refused before any payment (README and code)");
  for (const f of ["CHANGELOG.md", "src/changelog.js"]) {
    const t = read(f).replace(/\s+/g, " ");
    const line = (t.match(/agent402-worker-functions for JavaScript and Python[^"]{0,600}/) || [""])[0];
    ok(/JavaScript package pays through agent402-client under its spend caps/.test(line) && /Python package pays through the caller's own x402 fetch, with its ceilings checked against listed prices/.test(line), `${f}: the GAME line says how each package pays (${line.slice(0, 80)}...)`);
  }
}

// 7. The stop and unsubscribe links: the confirm page's button stops the mail,
// and so does a mail app's one-click unsubscribe (RFC 8058 POST, /privacy).
for (const f of ["CHANGELOG.md", "src/changelog.js"]) {
  const t = read(f).replace(/\s+/g, " ");
  ok(!/only the button stops the mail/.test(t) && /a mail app's one-click unsubscribe still works/.test(t), `${f}: the stop-link line names both ways the mail stops`);
}

// 5. agent402-mcp's kept held payments: with no readable expiry a row is kept
//    at most HELD_UNKNOWN_MAX_MS (mcp/held-payments.js), which the README
//    states in days and minutes, and names the release that brought it.
{
  const { HELD_UNKNOWN_MAX_MS } = await import("../mcp/held-payments.js");
  const t = read("mcp/README.md").replace(/\s+/g, " ");
  const m = /at most a day and (\d+) minutes when no expiry is readable/.exec(t);
  ok(m && 86_400_000 + Number(m[1]) * 60_000 === HELD_UNKNOWN_MAX_MS, `mcp/README.md states the longest a held payment with no readable expiry is kept, as held-payments.js holds it (${m ? m[0] : "no such sentence"}; ${HELD_UNKNOWN_MAX_MS} ms)`);
  ok(/Since 0\.23\.4 each held payment/.test(t), "mcp/README.md names 0.23.4 as the release that keeps held payments across restarts");
}

// 6. A new user's first working example calls the hosted service. The first
//    code block of a package README that imports the package must not point it
//    at localhost: a reader with no server running got ECONNREFUSED from the
//    two worker-function quick starts. Running your own server comes after.
{
  const LOCAL = /\b(?:localhost|127\.0\.0\.1)(?::\d+)?\b/;
  const IMPORTS = /^\s*(?:import\b[^\n]*\bfrom\s+["']agent402[\w./-]*["']|import\s+["']agent402|(?:const|let|var)\b[^\n]*require\(["']agent402|from\s+agent402_\w+\s+import\b|import\s+agent402_\w+)/m;
  /** The first fenced block that imports an Agent402 package, or null. */
  const firstExample = (md) => [...md.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]).find((code) => IMPORTS.test(code)) || null;
  let seen = 0;
  const local = [];
  for (const dir of publishedPackageDirs()) {
    const f = `${dir}/README.md`;
    if (!existsSync(join(ROOT, f))) continue;
    const first = firstExample(read(f));
    if (!first) continue;
    seen++;
    if (LOCAL.test(first)) local.push(f);
  }
  ok(seen >= 12, `the first example of the package READMEs is read (${seen} READMEs import their package in a code block)`);
  ok(local.length === 0, `no package README's first example points at localhost${local.length ? ` (${local.join(", ")})` : ""}`);
  // Controls: the quick start as it was is caught, in both languages; a later block is not the first.
  ok(LOCAL.test(firstExample('```bash\nnpm install x\n```\n```js\nimport { agent402Functions } from "agent402-worker-functions";\nawait agent402Functions({ baseUrl: "http://localhost:3000" });\n```') || ""), "control: a first JS example on localhost is caught");
  ok(LOCAL.test(firstExample('```python\nfrom agent402_worker_functions import agent402_functions\nagent402_functions(base_url="http://localhost:3000")\n```') || ""), "control: a first Python example on localhost is caught");
  ok(!LOCAL.test(firstExample('```js\nimport { Agent402 } from "agent402-client";\nnew Agent402();\n```\n```js\nimport { Agent402 } from "agent402-client";\nnew Agent402({ baseUrl: "http://localhost:3000" });\n```')), "control: localhost in a later example is not the first example");
}

console.log(`\ntest-package-readme-claims: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
