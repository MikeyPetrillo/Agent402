// Every code block in every skill file and plugin README is run as printed.
//
// The OpenClaw skill's paid snippet could not work: it set a spending cap and
// handed the SDK a pre-wrapped payment fetch without the x402Client, so its
// first paid call threw SpendingLimitError before any payment. The site
// sheet's free snippet called the first search match, a wallet-only tool, with
// no wallet. Neither was read by any test, because no test ran a snippet.
//
// This suite extracts every fenced block from every SKILL.md the repository
// publishes and every plugin and skill README, plus the site's /SKILL.md as a
// paid boot serves it, and holds each to its kind:
//   js      parses (node --check) and runs on its own, against the local boot,
//           with a wallet key made for the run that holds nothing. It may end
//           by completing, at the documented funding error (the 402 that says
//           the wallet holds less than the call costs), or at a step that
//           reaches another host. Any other end (a refused setup, a missing
//           import, a tool that needs a wallet it was not given) fails.
//           Every package it imports is named by an npm install line of the
//           same file.
//   bash    parses (bash -n) and runs with HOME in a temp folder. A curl to
//           the site goes to the local boot and must find its route (never
//           404 or 405, never a 5xx); a host tool (npm, npx, git, openclaw,
//           claude) is a named step that is not run; any other command fails.
//   json    parses.
//   (none)  command blocks for a host: each line starts with a known host
//           command.
//
//   node scripts/test-skill-snippets.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { bootPaidServer } from "./lib/paid-boot.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://agent402.tools";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

/** Runs a child without blocking this process: the facilitator stub below
 *  answers from this event loop, so a synchronous spawn would hold its answer
 *  until the child gave up waiting for it. */
function run(cmd, args, { input = null, timeout = 120_000, ...opts } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("error", (e) => { clearTimeout(timer); resolve({ status: null, stdout, stderr: `${stderr}${e.message}` }); });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input ?? "");
  });
}

/** Every fenced block of a markdown text: { lang, code, line }. */
export function fencedBlocks(md) {
  const out = [];
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^\s*```([A-Za-z0-9_-]*)\s*$/);
    if (!open) continue;
    const start = i + 1;
    let end = start;
    while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) end++;
    out.push({ lang: open[1].toLowerCase(), code: lines.slice(start, end).join("\n"), line: start });
    i = end;
  }
  return out;
}

/** The npm packages a JS text imports ("@scope/name/sub" -> "@scope/name"). */
export function importedPackages(code) {
  const specs = [...code.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g)].map((m) => m[1] || m[2] || m[3]);
  return [...new Set(specs.filter((s) => !s.startsWith(".") && !s.startsWith("node:")).map((s) => (s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0])))];
}

/** The packages a file's npm install lines name. */
export function installedPackages(md) {
  const out = new Set();
  for (const m of md.matchAll(/\bnpm (?:install|i)\s+([^\n#`]+)/g)) for (const w of m[1].trim().split(/\s+/)) if (w && !w.startsWith("-")) out.add(w.replace(/(?!^)@[^/]*$/, ""));
  return out;
}

/** How a JS snippet's run ended: done, funding, network, or setup (a failure). */
export function classifyEnd(r) {
  if (!r) return "setup";
  if (r.ok) return "done";
  const text = `${r.name || ""} ${r.code || ""} ${r.reason || ""} ${r.message || ""}`;
  if (/network step reached/.test(text)) return "network";
  if (r.name === "SpendingLimitError" || r.name === "WalletRequiredError" || /wallet-only tool/.test(text)) return "setup";
  if (/HTTP 402/.test(text) && /holds less of the asset than this call costs|insufficient[ _-]funds/i.test(text)) return "funding";
  return "setup";
}

// --- offline: the extractor and the classifier --------------------------------
{
  const md = "a\n```js\nimport { A } from \"agent402-client\";\nimport x from \"@x402/core/client\";\n```\nb\n```\n/plugin install x\n```\n```bash\nnpm install agent402-client @x402/core viem@2\n```\n";
  const b = fencedBlocks(md);
  ok(b.length === 3 && b[0].lang === "js" && b[1].lang === "" && b[2].lang === "bash" && b[1].code === "/plugin install x", "the extractor reads each fenced block with its language");
  ok(JSON.stringify(importedPackages(b[0].code)) === JSON.stringify(["agent402-client", "@x402/core"]), "imports are read as packages, a subpath dropped");
  ok(installedPackages(md).has("@x402/core") && installedPackages(md).has("viem") && installedPackages(md).has("agent402-client"), "npm install lines are read as packages, a version dropped");
  ok(classifyEnd({ ok: true }) === "done"
    && classifyEnd({ ok: false, name: "SpendingLimitError", code: "SPENDING_LIMIT", reason: "x402-client-required", message: "refusing to pay" }) === "setup"
    && classifyEnd({ ok: false, name: "Error", message: 'call "extract" failed: HTTP 500 - wallet-only tool; construct with { x402Client }' }) === "setup"
    && classifyEnd({ ok: false, name: "Error", status: 402, message: 'call "extract" failed: HTTP 402 - 0x12...ab holds less of the asset than this call costs ($0.0010) on Base.' }) === "funding"
    && classifyEnd({ ok: false, name: "TypeError", message: "fetch failed (snippet run: network step reached at example.org)" }) === "network"
    && classifyEnd({ ok: false, name: "ReferenceError", message: "privateKeyToAccount is not defined" }) === "setup",
  "a refused setup, a wallet-only tool with no wallet and a missing name are setup faults; the funding 402 and a network step are not");
}

// --- the files -------------------------------------------------------------------
// Every SKILL.md and every plugin or skill README the repository tracks. The
// batch skill is the maintainers' own procedure (git and gh commands on this
// repository), not a published skill.
const NOT_PUBLISHED = new Set([".claude/skills/batch/SKILL.md"]);
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
const docFiles = tracked.filter((f) => !NOT_PUBLISHED.has(f) && !f.startsWith("renamed/") && (
  /(^|\/)SKILL\.md$/.test(f) || /^plugins\/[^/]+\/README\.md$/.test(f) || /^skills\/.*README\.md$/.test(f) || f === "openclaw/README.md"
)).sort();
for (const must of ["skills/openclaw/agent402/SKILL.md", "plugins/agent402/skills/agent402/SKILL.md", "plugins/agent402/README.md", "plugins/agent402-directory/README.md", "openclaw/README.md"]) {
  ok(docFiles.includes(must), `the scan reads ${must}`);
}

// --- one paid boot whose facilitator says the wallet holds too little ---------
const fac = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/supported") return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
    if (req.url === "/verify") {
      let payer;
      try { payer = JSON.parse(body).paymentPayload.payload.authorization.from; } catch { /* no payer to echo */ }
      return res.end(JSON.stringify({ isValid: false, invalidReason: "insufficient_funds", payer }));
    }
    res.end("{}");
  });
});
await new Promise((r) => fac.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${fac.address().port}`;
const srv = await bootPaidServer({ label: "skill-snippets", env: { FACILITATOR_URL: F, AGENT402_BASE_RPC: `${F}/rpc`, POW_DIFFICULTY: "12" } });
const B = srv.url;
const work = mkdtempSync(join(tmpdir(), "a402-snippets-"));
process.on("exit", () => { try { rmSync(work, { recursive: true, force: true }); } catch { /* left for the system */ } });

try {
  // The run folder: the packages a reader would install, as this checkout has them.
  const nm = join(work, "node_modules");
  mkdirSync(join(nm, "@x402"), { recursive: true });
  const LOCAL_PACKAGES = { "agent402-client": "client", "agent402-mcp": "mcp" };
  const link = (name) => {
    const src = LOCAL_PACKAGES[name] ? join(ROOT, LOCAL_PACKAGES[name]) : join(ROOT, "node_modules", name);
    if (!existsSync(src)) return false;
    if (!existsSync(join(nm, name))) symlinkSync(src, join(nm, name), "dir");
    return true;
  };
  const key = `0x${randomBytes(32).toString("hex")}`; // made for this run, holds nothing
  const home = join(work, "home");
  mkdirSync(home);

  const docs = docFiles.map((f) => ({ name: f, md: readFileSync(join(ROOT, f), "utf8") }));
  const site = await fetch(`${B}/SKILL.md`);
  ok(site.status === 200, `the boot serves /SKILL.md (${site.status})`);
  // The served sheet names the boot's own address; read it as the site would print it.
  docs.push({ name: "/SKILL.md (served)", md: (await site.text()).split(B).join(SITE) });

  // The bash prelude: curl goes to the local boot and reports its status; a
  // host tool is a named step that is not run; nothing else is defined, so
  // any other command ends the block with "command not found".
  const HOST_TOOLS = ["npm", "npx", "git", "openclaw", "claude"];
  const prelude = [
    "set -u",
    `curl() { local a out=(); for a in "$@"; do case "$a" in ${SITE}*) out+=("${B}\${a#${SITE}}");; http://*|https://*) echo "__NETWORK_STEP__ $a"; return 0;; *) out+=("$a");; esac; done; command curl "\${out[@]}" -w '\\n__STATUS__%{http_code}\\n'; }`,
    ...HOST_TOOLS.map((t) => `${t}() { echo "__HOST_STEP__ ${t} $*"; }`),
  ].join("\n");

  const ends = {}; // "<file> js#n" -> end
  let jsCount = 0, bashCount = 0, jsonCount = 0, hostCount = 0, curlCount = 0;
  const problems = [];
  for (const doc of docs) {
    const blocks = fencedBlocks(doc.md);
    const installs = installedPackages(doc.md);
    let jsN = 0;
    for (const b of blocks) {
      const at = `${doc.name}:${b.line}`;
      if (b.lang === "js" || b.lang === "javascript" || b.lang === "mjs" || b.lang === "ts") {
        jsCount++; jsN++;
        const file = join(work, `snippet-${jsCount}.mjs`);
        writeFileSync(file, b.code);
        const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
        if (check.status !== 0) { problems.push(`${at} does not parse: ${check.stderr.split("\n").find((l) => /Error/.test(l)) || check.stderr.slice(0, 120)}`); continue; }
        for (const p of importedPackages(b.code)) {
          if (!installs.has(p)) problems.push(`${at} imports ${p}, which no npm install line of the file names`);
          if (!link(p)) problems.push(`${at} imports ${p}, which this checkout cannot resolve`);
        }
        const log = join(work, `fetch-${jsCount}.log`);
        const ran = await run(process.execPath, ["--import", join(ROOT, "scripts/lib/snippet-fetch-preload.mjs"), join(ROOT, "scripts/lib/snippet-run.mjs"), file], {
          cwd: work,
          env: { PATH: process.env.PATH || "", HOME: home, EVM_PRIVATE_KEY: key, AGENT_KEY: key, SNIPPET_SITE_ORIGIN: SITE, SNIPPET_LOCAL_ORIGIN: B, SNIPPET_FETCH_LOG: log },
        });
        const line = (ran.stdout || "").split("\n").find((l) => l.startsWith("__SNIPPET_RESULT__"));
        let result = null;
        try { result = JSON.parse(line.slice("__SNIPPET_RESULT__".length)); } catch { /* no result line: a setup fault */ }
        const end = classifyEnd(result);
        const fetched = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
        ends[`${doc.name} js#${jsN}`] = { end, fetched, result };
        if (end === "setup") problems.push(`${at} ends in a setup fault: ${result ? `${result.name}: ${result.message.slice(0, 200)}` : (ran.stderr || ran.stdout || "no result").slice(-200)}`);
      } else if (b.lang === "bash" || b.lang === "sh" || b.lang === "shell") {
        bashCount++;
        const syn = spawnSync("bash", ["-n"], { input: b.code, encoding: "utf8" });
        if (syn.status !== 0) { problems.push(`${at} is not valid bash: ${syn.stderr.slice(0, 160)}`); continue; }
        const ran = await run("bash", [], { input: `${prelude}\n${b.code}\n`, cwd: work, env: { PATH: process.env.PATH || "", HOME: home } });
        const out = `${ran.stdout || ""}`;
        if (/command not found/.test(ran.stderr || "")) problems.push(`${at} runs a command that is neither curl nor a named host tool: ${(ran.stderr.match(/line \d+: ([^:]+): command not found/) || [])[1]}`);
        if (/unbound variable/.test(ran.stderr || "")) problems.push(`${at} reads a variable it never sets: ${ran.stderr.slice(0, 120)}`);
        for (const m of out.matchAll(/__STATUS__(\d{3})/g)) {
          curlCount++;
          const s = Number(m[1]);
          if (s === 0 || s === 404 || s === 405 || s >= 500) problems.push(`${at} has a curl the boot answers ${s || "with no response"}`);
        }
        hostCount += (out.match(/__HOST_STEP__/g) || []).length;
      } else if (b.lang === "json") {
        jsonCount++;
        try { JSON.parse(b.code); } catch (e) { problems.push(`${at} is not JSON: ${e.message.slice(0, 80)}`); }
      } else if (b.lang === "") {
        // A host's command block: each line is a slash command or a host tool.
        for (const l of b.code.split("\n").map((x) => x.trim()).filter(Boolean)) {
          hostCount++;
          if (!/^\/plugin /.test(l) && !HOST_TOOLS.includes(l.split(/\s+/)[0])) problems.push(`${at} has a line that is neither a slash command nor a named host tool: ${l.slice(0, 60)}`);
        }
      } else if (b.lang !== "text") {
        problems.push(`${at} is a \`${b.lang}\` block, a kind this suite has no rule for`);
      }
    }
  }
  ok(problems.length === 0, problems.length ? `every block holds to its kind: ${problems.join(" | ")}` : `every block holds to its kind (${docs.length} files: ${jsCount} js, ${bashCount} bash with ${curlCount} curl calls answered, ${jsonCount} json, ${hostCount} host steps named and not run)`);
  ok(jsCount >= 4 && bashCount >= 6 && curlCount >= 5, `the scan is not empty (${jsCount} js, ${bashCount} bash, ${curlCount} curl calls)`);

  // The two snippets the trial could not run.
  const oc = ends["skills/openclaw/agent402/SKILL.md js#1"];
  ok(oc?.end === "funding" && oc.fetched.some((f) => f.method === "POST" && f.path === "/api/extract" && f.status === 402), `the OpenClaw skill's paid snippet reaches the payment and stops at the funding 402, not at a refused setup (${oc?.end}: ${oc?.result?.message?.slice(0, 90)})`);
  const free = ends["/SKILL.md (served) js#1"];
  const paidFreeCall = free?.fetched.find((f) => f.method === "POST" && f.status === 200);
  ok(free?.end === "done" && Boolean(paidFreeCall), `the site sheet's free snippet completes with no wallet: one tool call answered 200 through proof-of-work (${free?.end}, ${paidFreeCall?.path})`);
  const x402 = ends["/SKILL.md (served) js#3"];
  ok(x402?.end === "done" && ends["/SKILL.md (served) js#2"]?.end === "done", `the site sheet's MPP and x402 setup blocks each run on their own (${ends["/SKILL.md (served) js#2"]?.end}, ${x402?.end})`);

  // The site sheet's own install lines put the file where each host reads it.
  const served = docs.at(-1).md;
  for (const p of [".claude/skills/agent402/SKILL.md", ".openclaw/skills/agent402/SKILL.md"]) {
    const at = join(home, p);
    ok(existsSync(at) && readFileSync(at, "utf8").split(B).join(SITE) === served, `the sheet's install line writes ~/${p}, byte for byte the served sheet`);
  }
  ok(/^name: agent402$/m.test(served) && served.includes("<its skills folder>/agent402/SKILL.md"), "the folder it names is the skill's own name");

  // Each skill file says where it goes on each host it names.
  const ocSkill = docs.find((d) => d.name === "skills/openclaw/agent402/SKILL.md").md;
  ok(/openclaw skills install \.\/Agent402\/skills\/openclaw\/agent402 --global/.test(ocSkill) && ocSkill.includes("~/.openclaw/skills/agent402/SKILL.md") && ocSkill.includes("~/.claude/skills/agent402/SKILL.md"), "the OpenClaw skill gives its install command and the folder for each host");
  ok(/npm install agent402-client @x402\/fetch @x402\/core @x402\/evm viem/.test(ocSkill) && /x402Client: client/.test(ocSkill), "and names the five packages its paid snippet imports, with the x402Client handed to the SDK");

  // The same install lines in the three other places a reader lands: the
  // repository README, the OpenClaw README and the /skills page.
  const rootReadme = readFileSync(join(ROOT, "README.md"), "utf8");
  ok(rootReadme.includes("curl -fsSL https://agent402.tools/SKILL.md -o ~/.claude/skills/agent402/SKILL.md") && rootReadme.includes("~/.openclaw/skills/agent402/SKILL.md") && rootReadme.includes("openclaw skills install ./skills/openclaw/agent402 --global") && rootReadme.includes("/plugin install agent402 --marketplace"), "the README gives an install line or path for each host: Claude Code, OpenClaw, and the plugin");
  const wikiPacks = readFileSync(join(ROOT, "wiki/Skill-Packs.md"), "utf8");
  ok(rootReadme.includes("wiki/Skill-Packs#install-agent402-as-a-skill-file") && /^## Install Agent402 as a skill file$/m.test(wikiPacks) && wikiPacks.includes(served.match(/^mkdir -p ~\/\.claude\/skills\/agent402 .*$/m)[0].replaceAll(B, "https://agent402.tools")), "and links the wiki section that prints the sheet's own install line");
  const ocReadme = readFileSync(join(ROOT, "openclaw/README.md"), "utf8");
  ok(ocReadme.includes("openclaw skills install ./Agent402/skills/openclaw/agent402 --global") && ocReadme.includes("~/.openclaw/skills/agent402/SKILL.md"), "the OpenClaw README installs the skill and names where it lands");
  // The plugin install has two forms. The second passes the two answers as
  // flags, and the README says what each flag consents to, beside the command.
  const flagged = "openclaw plugins install npm:agent402-model-provider --force --accept-capabilities";
  const plain = ocReadme.indexOf("openclaw plugins install npm:agent402-model-provider\n");
  const at = ocReadme.indexOf(flagged);
  const consent = at < 0 ? "" : ocReadme.slice(at, at + 1400);
  ok(plain >= 0 && at > plain, "the OpenClaw README prints the asking install first and the flagged one after it");
  ok(/`--force` confirms a source outside ClawHub/.test(consent) && /overwrites a\s+copy of the plugin that is already installed/.test(consent), "it says what --force consents to: a source outside the review, and an overwrite");
  ok(/`--accept-capabilities` accepts what the plugin declares/.test(consent) && /text inference as the model provider `agent402`/.test(consent) && consent.includes("openclaw plugins inspect agent402"), "it says what --accept-capabilities consents to, and how to list the capabilities");
  ok(/The flags are consent/.test(consent) && /asks that person first/.test(consent), "and it says the flags are consent, for the person to give");
  const skillsPage = await (await fetch(`${B}/skills`)).text();
  const pageText = skillsPage.replace(/<wbr\s*\/?>/g, "").replace(/&amp;/g, "&");
  ok(pageText.includes("Install Agent402 as a skill") && pageText.includes(`curl -fsSL ${B}/SKILL.md -o ~/.claude/skills/agent402/SKILL.md`) && pageText.includes(`curl -fsSL ${B}/SKILL.md -o ~/.openclaw/skills/agent402/SKILL.md`) && pageText.includes("openclaw skills install ./skills/openclaw/agent402 --global"), "the /skills page prints the same install lines as the sheet's own header");

  // The plugin README's one way to pay: the npm server beside the plugin's
  // connector, holding a wallet key. With a key it signs and sends the
  // payment (here it stops at the funding 402, the wallet being empty); with
  // none it refuses before any payment and says what to set up.
  const stdioCall = async (extraEnv) => {
    const c = new Client({ name: "skill-snippets", version: "0" });
    await c.connect(new StdioClientTransport({
      command: process.execPath, args: [join(ROOT, "mcp/index.js")], cwd: ROOT,
      env: { PATH: process.env.PATH || "", HOME: home, AGENT402_URL: B, AGENT402_KEY_STORE: "off", ...extraEnv },
      stderr: "ignore",
    }));
    try {
      const info = (await c.callTool({ name: "payment.info", arguments: {} })).structuredContent || {};
      const r = await c.callTool({ name: "catalog.call", arguments: { slug: "extract", params: { url: "https://example.com/article" } } });
      return { mode: info.mode, isError: r.isError === true, text: r.content?.[0]?.text || "" };
    } finally { await c.close(); }
  };
  const keyed = await stdioCall({ AGENT_KEY: key, AGENT402_MAX_PER_CALL: "0.05" });
  ok(keyed.mode === "usdc" && keyed.isError && /^Not run: "extract" costs \$[\d.]+/.test(keyed.text) && /holds (less than that|\$0\.00 USDC)/.test(keyed.text) && /the x402 payment was refused/.test(keyed.text), `the npm server with a wallet key pays a paid tool: an empty wallet stops at the funding answer (${keyed.mode}: ${keyed.text.slice(0, 70)})`);
  const keyless = await stdioCall({});
  ok(keyless.mode === "proof-of-work" && keyless.isError && !/insufficient-funds/.test(keyless.text) && /AGENT_KEY|wallet/.test(keyless.text), `with no key it refuses the paid tool before any payment and names the wallet setup (${keyless.text.slice(0, 80)})`);
} finally {
  await srv.stop();
  await new Promise((r) => { fac.closeAllConnections?.(); fac.close(() => r()); });
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
