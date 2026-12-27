#!/usr/bin/env node
// The plugin manifests registries read (.codex-plugin, .cursor-plugin) carry
// the SERVER's release version, the one the repository's release tags use.
// They carried agent402-mcp's npm version (0.13.4) beside v2.4.0 releases, so
// a registry comparing the listed version with the release history found no
// match. package.json's version is the single source; cut a release by moving
// it, and the manifests must follow in the same commit.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));

const root = read("package.json").version;
const lock = read("package-lock.json");
ok(/^\d+\.\d+\.\d+$/.test(root), `package.json carries a release version (${root})`);
ok(lock.version === root && lock.packages?.[""]?.version === root, "package-lock.json agrees with package.json");
for (const p of [".codex-plugin/plugin.json", ".cursor-plugin/plugin.json"]) {
  ok(read(p).version === root, `${p} version ${read(p).version} equals the release version ${root}`);
}
// The Base MCP plugin page (docs/base-mcp-plugin.md) is a manifest too: its
// front matter's version is the same release version, and its `chains` field
// is what the wallet it is written for pays on. That wallet is the Base MCP
// wallet (the page's own onboarding asks for a funded Base wallet), so the
// field is the server's primary rail and no more, while the prose may list
// every chain the server accepts (scripts/test-chain-list-copy.js holds that
// list to src/rails.js).
{
  const { RAILS, railKey } = await import("../src/rails.js");
  const doc = readFileSync(new URL("../docs/base-mcp-plugin.md", import.meta.url), "utf8");
  const front = doc.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
  const field = (k) => front.match(new RegExp(`^${k}: (.*)$`, "m"))?.[1]?.trim();
  ok(field("version") === root, `docs/base-mcp-plugin.md version ${field("version")} equals the release version ${root}`);
  const chains = (field("chains") ?? "").replace(/^\[|\]$/g, "").split(",").map((c) => c.trim()).filter(Boolean);
  const primary = RAILS.filter((r) => r.primary).map(railKey);
  ok(primary.length === 1 && JSON.stringify(chains) === JSON.stringify(primary), `its chains field is the rail the Base MCP wallet pays on (${JSON.stringify(chains)} vs ${JSON.stringify(primary)})`);
  ok(chains.every((c) => RAILS.some((r) => railKey(r) === c)), "every chain it lists is a rail the server settles (src/rails.js)");
  const body = doc.slice(doc.indexOf("\n---\n", 4));
  ok(/pays in USDC on Base \(the `chains` field\)/.test(body) && /funded Base wallet/.test(body), "the page says its own wallet pays on Base, apart from the chains the server accepts");
  ok(!/^version: 0\.1\.0$/m.test(front), "control: the front matter no longer carries the first draft's version");
}
// The Claude Code marketplace (.claude-plugin/marketplace.json at the root)
// lists one plugin whose manifest and MCP config live under plugins/agent402.
// Its versions follow the same release version, and every source path it names
// must exist, or `/plugin marketplace add` installs nothing.
const market = read(".claude-plugin/marketplace.json");
ok(market.metadata?.version === root, `.claude-plugin/marketplace.json metadata version equals ${root}`);
for (const entry of market.plugins ?? []) {
  ok(entry.version === root, `marketplace plugin ${entry.name} version equals ${root}`);
  const dir = entry.source.replace(/^\.\//, "");
  ok(read(`${dir}/.claude-plugin/plugin.json`).version === root, `${dir}/.claude-plugin/plugin.json version equals ${root}`);
  ok(read(`${dir}/.mcp.json`).mcpServers?.agent402?.url === "https://agent402.tools/mcp", `${dir}/.mcp.json points at the hosted /mcp connector`);
}
// The repo's own .mcp.json is the contributors' entry: named agent402-dev, so
// inside a clone it never takes the place of a user's own `agent402` server
// (and its caps), pinned to the package version, with conservative caps. The
// Codex plugin reads its own config, which keeps the `agent402` entry users
// install, without the contributors' caps.
{
  const mcpVersion = read("mcp/package.json").version;
  const dev = read(".mcp.json").mcpServers || {};
  ok(!("agent402" in dev) && Object.keys(dev).join() === "agent402-dev", `the repo's .mcp.json registers agent402-dev only, never agent402 (${Object.keys(dev).join(", ")})`);
  const e = dev["agent402-dev"] || {};
  ok(e.command === "npx" && JSON.stringify(e.args) === JSON.stringify(["-y", `agent402-mcp@${mcpVersion}`]), `agent402-dev runs agent402-mcp@${mcpVersion} (${JSON.stringify(e.args)})`);
  const perCall = Number(e.env?.AGENT402_MAX_PER_CALL), budget = Number(e.env?.AGENT402_BUDGET);
  ok(perCall > 0 && perCall <= 0.1 && budget > 0 && budget <= 1, `agent402-dev sets conservative caps (AGENT402_MAX_PER_CALL ${e.env?.AGENT402_MAX_PER_CALL}, AGENT402_BUDGET ${e.env?.AGENT402_BUDGET})`);
  // Codex reads a manifest path only when it starts with ./ (relative to the
  // plugin root, no ..), keeps only plugin.json inside .codex-plugin/ with
  // every resource it names at the plugin root, and with no path falls back
  // to the root .mcp.json, which here is the contributors' entry.
  const codexPath = read(".codex-plugin/plugin.json").mcpServers;
  const codexRel = typeof codexPath === "string" && codexPath.startsWith("./") ? codexPath.slice(2) : null;
  ok(!!codexRel && !codexRel.split("/").includes("..") && codexRel !== ".mcp.json", `the Codex plugin names its own MCP config, not the contributors' .mcp.json (${codexPath})`);
  ok(!!codexRel && !codexRel.startsWith(".codex-plugin/"), `the Codex plugin's MCP config sits at the plugin root, outside .codex-plugin/ (${codexPath})`);
  const codexDir = execFileSync("git", ["ls-files", "--", ".codex-plugin"], { encoding: "utf8", cwd: new URL("..", import.meta.url) }).split("\n").filter(Boolean);
  ok(codexDir.join() === ".codex-plugin/plugin.json", `.codex-plugin/ holds only plugin.json (${codexDir.join(", ")})`);
  const codexDoc = codexRel ? read(codexRel) : {};
  const codex = codexDoc.mcpServers || {};
  ok(Object.keys(codex).join() === "agent402" && codex.agent402?.command === "npx" && JSON.stringify(codex.agent402?.args) === JSON.stringify(["-y", `agent402-mcp@${mcpVersion}`]) && !codex.agent402?.env, `the Codex plugin's config registers only the agent402 entry users install, with no contributors' caps (${Object.keys(codex).join(", ")})`);
  // The portable MCP format (agent-plugins.org mcp schema) names each
  // server's transport, and takes no other keys.
  const allowed = new Set(["type", "command", "args", "env"]);
  ok(codex.agent402?.type === "stdio" && Object.keys(codex.agent402 || {}).every((k) => allowed.has(k)) && Object.keys(codexDoc).every((k) => k === "$schema" || k === "mcpServers"), `the Codex plugin's config is in the portable MCP format (${JSON.stringify(codex.agent402)})`);
  const contributing = readFileSync(new URL("../CONTRIBUTING.md", import.meta.url), "utf8");
  ok(contributing.includes('"agent402-dev"') && /"command": "cmd",\s*"args": \["\/c", "npx", "-y", "agent402-mcp@/.test(contributing), "CONTRIBUTING.md gives the agent402-dev entry's Windows form (cmd /c npx)");
  // The documented Windows form is the committed entry run the way the
  // package itself writes a Windows entry (mcp/init.js claudeDesktopEntry for
  // win32): the same version and the same caps, only the command differs.
  const { claudeDesktopEntry } = await import("../mcp/init.js");
  const block = /### The repo's MCP server entry[\s\S]*?```json\n([\s\S]*?)\n```/.exec(contributing);
  let win = null;
  try { win = JSON.parse(block?.[1] || "null")?.mcpServers?.["agent402-dev"] || null; } catch { win = null; }
  const want = claudeDesktopEntry(mcpVersion, "win32");
  ok(win && win.command === want.command && JSON.stringify(win.args) === JSON.stringify(want.args), `CONTRIBUTING.md's Windows entry runs what agent402-mcp writes on Windows, at ${mcpVersion} (${JSON.stringify(win && { command: win.command, args: win.args })})`);
  ok(win && JSON.stringify(win.env) === JSON.stringify(e.env), `CONTRIBUTING.md's Windows entry keeps the committed entry's caps (${JSON.stringify(win?.env)})`);
}
// Every manifest a registry or a coding agent reads leads with the approved
// lead sentence and the supporting line (src/positioning.js), and the skill
// the plugins ship is one real SKILL.md each manifest points at.
{
  const { LEAD_SENTENCE, SUPPORT_LINE } = await import("../src/positioning.js");
  const lead = `${LEAD_SENTENCE} ${SUPPORT_LINE}`;
  const descs = [
    [".claude-plugin/marketplace.json metadata", market.metadata?.description],
    ...(market.plugins ?? []).map((e) => [`.claude-plugin/marketplace.json plugin ${e.name}`, e.description]),
    ...(market.plugins ?? []).map((e) => [`${e.source.replace(/^\.\//, "")}/.claude-plugin/plugin.json`, read(`${e.source.replace(/^\.\//, "")}/.claude-plugin/plugin.json`).description]),
    [".codex-plugin/plugin.json", read(".codex-plugin/plugin.json").description],
    [".cursor-plugin/plugin.json", read(".cursor-plugin/plugin.json").description],
  ];
  for (const [where, d] of descs) ok(typeof d === "string" && d.startsWith(lead), `${where} description leads with the lead sentence and the supporting line`);
  const server = read("mcp/server.json");
  ok(!/\d+\+? (?:agent |ready |web )?tools/i.test(server.title || "") && /^Agent402\.Tools: /.test(server.title || ""), `mcp/server.json title names the product, no tool count ("${server.title}")`);

  const { existsSync, readdirSync } = await import("node:fs");
  const SKILLS = "plugins/agent402/skills";
  const skillDirs = existsSync(new URL(`../${SKILLS}`, import.meta.url)) ? readdirSync(new URL(`../${SKILLS}`, import.meta.url), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
  ok(skillDirs.length >= 1, `the Claude Code plugin ships at least one skill under ${SKILLS} (${skillDirs.join(", ") || "none"})`);
  for (const dir of skillDirs) {
    const text = readFileSync(new URL(`../${SKILLS}/${dir}/SKILL.md`, import.meta.url), "utf8");
    const fm = (text.match(/^---\n([\s\S]*?)\n---\n/) || [])[1] || "";
    const name = (fm.match(/^name:\s*(.+)$/m) || [])[1]?.trim();
    const desc = ((fm.match(/^description:\s*(.+)$/m) || [])[1] || "").trim().replace(/^"|"$/g, "");
    ok(name === dir && /^[a-z0-9-]{1,64}$/.test(name), `${SKILLS}/${dir}/SKILL.md names itself "${dir}" in its frontmatter`);
    ok(desc.length > 0 && desc.length <= 1024 && desc.startsWith(LEAD_SENTENCE), `${SKILLS}/${dir}/SKILL.md description leads with the lead sentence, 1024 characters at most (${desc.length})`);
    ok(!/\$\d/.test(text), `${SKILLS}/${dir}/SKILL.md types no price (prices are read from the catalog)`);
    ok(!/\u2014/.test(text), `${SKILLS}/${dir}/SKILL.md carries no em dash`);
  }
  for (const p of [".codex-plugin/plugin.json", ".cursor-plugin/plugin.json"]) {
    const s = read(p).skills;
    ok(s === `./${SKILLS}/`, `${p} points its skills at ./${SKILLS}/ (${s})`);
  }
}
// The Claude Code plugin ships two servers: the hosted connector (http, no
// command, no env) and the npm server that pays (agent402-pay, pinned to the
// package version, with no key in the file). Its README once told the reader
// to set AGENT402_CREDITS_KEY and stop there, a variable the connector never
// reads. It now says what each server does and sets up a key with the npm
// server's own commands: `login` for card credits first, `setup` for a wallet.
{
  const mcpVersion = read("mcp/package.json").version;
  const servers = read("plugins/agent402/.mcp.json").mcpServers || {};
  const hosted = servers.agent402 || {}, payer = servers["agent402-pay"] || {};
  ok(Object.keys(servers).sort().join() === "agent402,agent402-pay", `the Claude Code plugin registers the hosted connector and the paying server (${Object.keys(servers).join(", ")})`);
  ok(hosted.type === "http" && !hosted.command && !hosted.env, "its hosted connector has no command and no env");
  ok(payer.type === "stdio" && payer.command === "npx" && JSON.stringify(payer.args) === JSON.stringify(["-y", `agent402-mcp@${mcpVersion}`]) && !payer.env, `its paying server runs agent402-mcp@${mcpVersion} with no key in the file (${JSON.stringify(payer)})`);
  const readme = readFileSync(new URL("../plugins/agent402/README.md", import.meta.url), "utf8");
  const paras = readme.split(/\n\s*\n/);
  const envParas = paras.filter((p) => /AGENT402_[A-Z_]+|AGENT_KEY/.test(p));
  ok(envParas.length > 0 && envParas.every((p) => /npm server|agent402-mcp/.test(p)), `every paragraph of the plugin README that names a key variable names the npm server that reads it (${envParas.length})`);
  ok(!/set it as `AGENT402_CREDITS_KEY`/.test(readme), "control: the README no longer tells a plugin user to set AGENT402_CREDITS_KEY and stop there");
  ok(/holds no wallet and reads no environment variable/.test(readme) && /free proof-of-work tools/.test(readme), "the README says the plugin's connector holds no wallet, reads no variable and runs the free tools");
  const pay = readme.slice(readme.indexOf("## Paying from Claude Code"));
  ok(readme.includes("## Paying from Claude Code") && pay.includes(`npx -y agent402-mcp@${mcpVersion} login`) && pay.indexOf(`agent402-mcp@${mcpVersion} login`) < pay.indexOf(`agent402-mcp@${mcpVersion} setup`), `the README sets up card credits first, then a wallet, with agent402-mcp@${mcpVersion}'s own commands`);
  ok(!/claude mcp add/.test(pay), "and no server has to be added by hand");
  ok(!/(AGENT_KEY|AGENT402_CREDITS_KEY)=\S/.test(readme), "no README line puts a key on a command line");
  ok(/never your main wallet/.test(pay), "the pay section carries the new-wallet warning");
  // The skill is shipped by every plugin: the Claude Code one adds the hosted
  // connector, the Codex and Cursor ones run the npm server. It says which
  // payment.info it is describing.
  const skill = readFileSync(new URL("../plugins/agent402/skills/agent402/SKILL.md", import.meta.url), "utf8");
  ok(/Claude Code plugin adds the hosted connector/.test(skill) && /\(`agent402-pay`\)/.test(skill) && /Codex and Cursor plugins run the npm server/.test(skill), "the plugin skill says which server each host's plugin adds");
  ok(/On the hosted connector\s+it reports that no wallet is held/.test(skill) && /carries\s+no spend figure/.test(skill) && /On the npm server\s+it reports the payment mode/.test(skill), "the skill says what payment.info reports on each server, with no spend figure on the hosted one");
  ok(!/`payment\.info` reports the mode, the caps and what has been spent/.test(skill), "control: the one sentence that claimed a spend figure on every server is gone");
  // The directory plugin is not in the marketplace file; its README says why
  // and how to load it, and that its server needs a sign-in.
  const dir = readFileSync(new URL("../plugins/agent402-directory/README.md", import.meta.url), "utf8");
  ok(!(market.plugins ?? []).some((e) => /agent402-directory/.test(e.source)), "the marketplace file does not list the directory plugin");
  ok(/## How to get it/.test(dir) && /not listed in this repository's marketplace file/.test(dir) && dir.includes("claude --plugin-dir ./plugins/agent402-directory") && /answers 401 until you sign in/.test(dir), "the directory plugin's README says why it is not listed, how to load it, and that its server answers 401 until a sign-in");
}
// When the checkout has tags, the newest release tag must not be AHEAD of
// package.json (a release cut without moving the version). A shallow CI
// checkout has none; the manifest checks above still hold there.
let tags = [];
try { tags = execFileSync("git", ["tag", "--list", "v*"], { encoding: "utf8" }).split("\n").filter(Boolean); } catch { /* not a git checkout */ }
if (tags.length) {
  const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
  const newest = tags.map((t) => t.slice(1)).filter((t) => /^\d+\.\d+\.\d+$/.test(t)).sort(cmp).pop();
  ok(!newest || cmp(root, newest) >= 0, `package.json ${root} is not behind the newest release tag v${newest}`);
} else {
  console.log("note - no release tags in this checkout; tag comparison not run");
}
// The display fields a plugin directory shows (author, owner, developer)
// carry the trade name, not the full legal sentence.
{
  const { TRADE_NAME } = await import("../src/legal-entity.js");
  const fsm = await import("node:fs");
  const readJson = (f) => JSON.parse(fsm.readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
  const codex = readJson(".codex-plugin/plugin.json");
  const market = readJson(".claude-plugin/marketplace.json");
  const claude = readJson("plugins/agent402/.claude-plugin/plugin.json");
  const directory = readJson("plugins/agent402-directory/.claude-plugin/plugin.json");
  const names = [codex.author?.name, codex.interface?.developerName ?? codex.developerName, market.owner?.name, ...(market.plugins || []).map((p) => p.author?.name).filter(Boolean), claude.author?.name, directory.author?.name].filter((v) => v !== undefined);
  ok(names.length >= 5 && names.every((n) => n === TRADE_NAME), `plugin manifests' display names read "${TRADE_NAME}" (${JSON.stringify(names)})`);
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
