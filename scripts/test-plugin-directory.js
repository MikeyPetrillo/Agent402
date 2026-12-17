#!/usr/bin/env node
// The Claude directory plugin (plugins/agent402-directory): a second plugin
// folder, submitted to Claude's directory as its own plugin bundle, that
// connects ONLY to the directory connector (/mcp/claude, src/claude-directory.js).
// The Claude Code marketplace plugin (plugins/agent402) connects to /mcp and
// stays as it is.
//
// What this pins:
//  - its .mcp.json registers one server, over http, at the directory
//    connector, and no file in the folder names any other Agent402 MCP path;
//  - its manifest carries the release version (package.json), the trade name,
//    its own icon and MCP config, and no text in a class the directory's
//    policy denies (DIRECTORY_DENIED_TEXT: crypto, wallets, x402 and MPP,
//    media makers, ads, catalog.call);
//  - its README's Tools list is exactly what the connector serves: every
//    DIRECTORY_TOOLS entry under its name and title, then tools.search and
//    credits.balance, so an entry added to or dropped from the allowlist fails
//    here until the README follows;
//  - its manifest names the terms and a support page that shows the help and
//    security addresses, its README names both addresses, and neither the
//    description nor the README title says "for Claude" (the directory says
//    where it runs; the name never implies a relationship);
//  - its README says a recording sent to audio.transcribe goes to an outside
//    provider's speech-to-text model;
//  - the folder holds only the manifest, the icon, the MCP config and the
//    README (the README says it runs no local code, hooks or scripts), and it
//    is not on the Claude Code marketplace, whose plugin of the same name is
//    plugins/agent402.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const { DIRECTORY_TOOLS, DIRECTORY_SEARCH_NAME, DIRECTORY_SERVER_NAME, CLAUDE_DIRECTORY_PATH, DIRECTORY_DENIED_TEXT, CRYPTO_WORDS } = await import("../src/claude-directory.js");
const { ACCOUNT_MCP_NAMES } = await import("../src/mcp-flagship.js");
const { TRADE_NAME } = await import("../src/legal-entity.js");
const { SUPPORT_PATH } = await import("../src/help-pages.js");
const { COMPANY_MAILBOXES } = await import("../src/company-mailboxes.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const ROOT = new URL("..", import.meta.url);
const text = (p) => readFileSync(new URL(p, ROOT), "utf8");
const json = (p) => JSON.parse(text(p));

const DIR = "plugins/agent402-directory";
const HOST = "https://agent402.tools";
const CONNECTOR = `${HOST}${CLAUDE_DIRECTORY_PATH}`;
const release = json("package.json").version;

// ---- the folder
const files = execFileSync("git", ["ls-files", "--", DIR], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean).sort();
const expected = [".claude-plugin/icon.png", ".claude-plugin/plugin.json", ".mcp.json", "README.md"].map((f) => `${DIR}/${f}`).sort();
ok(JSON.stringify(files) === JSON.stringify(expected), `${DIR} holds only the manifest, the icon, the MCP config and the README (${files.join(", ")})`);

// ---- .mcp.json: one server, the directory connector
const mcp = json(`${DIR}/.mcp.json`);
const servers = Object.entries(mcp.mcpServers || {});
ok(Object.keys(mcp).join() === "mcpServers", `${DIR}/.mcp.json carries only mcpServers`);
ok(servers.length === 1 && servers[0][0] === DIRECTORY_SERVER_NAME, `it registers one server, named ${DIRECTORY_SERVER_NAME} (${servers.map(([k]) => k).join(", ")})`);
const [, entry = {}] = servers[0] || [];
ok(entry.type === "http" && entry.url === CONNECTOR && Object.keys(entry).sort().join() === "type,url", `that server is the directory connector over http, and nothing else (${JSON.stringify(entry)})`);

// No file names another Agent402 MCP path (/mcp, /mcp/credits, ...).
const MCP_URL = /https?:\/\/(?:www\.)?agent402\.tools\/mcp(?:\/[A-Za-z0-9_-]+)?/g;
const otherMcp = (s) => [...s.matchAll(MCP_URL)].map((m) => m[0]).filter((u) => u !== CONNECTOR);
ok(otherMcp(`see ${HOST}/mcp and ${HOST}/mcp/credits`).length === 2 && otherMcp(`see ${CONNECTOR}.`).length === 0, "control: the URL scan flags /mcp and /mcp/credits and passes /mcp/claude");
for (const f of files.filter((f) => !f.endsWith(".png"))) {
  const found = otherMcp(text(f));
  ok(found.length === 0, `${f} names no Agent402 MCP path but ${CLAUDE_DIRECTORY_PATH} (${found.join(", ") || "none"})`);
}
ok(json("plugins/agent402/.mcp.json").mcpServers?.agent402?.url === `${HOST}/mcp`, "control: the Claude Code marketplace plugin still connects to /mcp");

// ---- plugin.json
const manifest = json(`${DIR}/.claude-plugin/plugin.json`);
ok(manifest.version === release, `${DIR}/.claude-plugin/plugin.json version ${manifest.version} equals the release version ${release}`);
ok(manifest.name === "agent402" && manifest.displayName === "Agent402", `its name and display name (${manifest.name}, ${manifest.displayName})`);
ok(manifest.author?.name === TRADE_NAME && manifest.author?.url === `${HOST}/company`, `its author is "${TRADE_NAME}" (${manifest.author?.name})`);
ok(manifest.mcpServers === "./.mcp.json", `it names its own MCP config (${manifest.mcpServers})`);
ok(manifest.icon === "./.claude-plugin/icon.png" && existsSync(new URL(`${DIR}/.claude-plugin/icon.png`, ROOT)), "its icon is in the folder");
ok(manifest.privacyPolicyUrl === `${HOST}/privacy` && manifest.homepage === `${HOST}/credits` && manifest.license === "AGPL-3.0-or-later", "its privacy policy, homepage (the credits page, which gives the connector address) and license");
ok(manifest.termsOfServiceUrl === `${HOST}/terms` && manifest.supportUrl === `${HOST}${SUPPORT_PATH}`, `its terms and support pages (${manifest.termsOfServiceUrl}, ${manifest.supportUrl})`);
{
  const src = text("src/help-pages.js");
  ok(src.includes("COMPANY_MAILBOXES.security") && src.includes("COMPANY_MAILBOXES.operator"), `the support page ${SUPPORT_PATH} prints the help and security addresses`);
}
const FOR_CLAUDE = /\bfor Claude\b/i;
ok(FOR_CLAUDE.test("Agent402 for Claude") && !FOR_CLAUDE.test("Agent402 gives Claude a set of tools"), "control: the for-Claude rule flags the phrase and not a sentence that names Claude");
ok(!FOR_CLAUDE.test(manifest.description) && !FOR_CLAUDE.test(text(`${DIR}/README.md`).split("\n")[0]), `neither the description nor the README title says "for Claude"`);
ok(!("skills" in manifest) && !("hooks" in manifest) && !("commands" in manifest) && !("agents" in manifest), "it ships no skills, hooks, commands or agents");

// ---- no denied class in the text the directory shows
ok(DIRECTORY_DENIED_TEXT.test("paid in USDC from a wallet") && DIRECTORY_DENIED_TEXT.test("over x402") && CRYPTO_WORDS.test("onchain token"), "control: the denied-text rules flag wallet, x402 and token wording");
const manifestText = [manifest.description, ...(manifest.keywords || [])].join(" \n");
ok(!DIRECTORY_DENIED_TEXT.test(manifestText) && !CRYPTO_WORDS.test(manifestText), `the manifest's description and keywords name no denied class`);
const readme = text(`${DIR}/README.md`);
ok(readme.includes(`Support: ${COMPANY_MAILBOXES.operator}.`) && readme.includes(`Security reports: ${COMPANY_MAILBOXES.security}.`), `the README names the support and security addresses (${COMPANY_MAILBOXES.operator}, ${COMPANY_MAILBOXES.security})`);
ok(!readme.includes("audio.transcribe") || /recording to a speech-to-text model run by an outside provider/.test(readme), "the README says a recording goes to an outside provider's speech-to-text model");
ok(!DIRECTORY_DENIED_TEXT.test(readme) && !CRYPTO_WORDS.test(readme), `the README names no denied class (${(readme.match(DIRECTORY_DENIED_TEXT) || readme.match(CRYPTO_WORDS) || ["none"])[0]})`);
ok(!/\$\d/.test(readme + manifestText), "no price is typed (prices are read from the catalog)");
ok(!/—/.test(readme + manifestText), "no em dash");

// ---- the README's Tools list is the served list
function readmeTools(md) {
  const section = (md.split(/^## Tools\s*$/m)[1] || "").split(/^## /m)[0];
  return [...section.matchAll(/^- `([^`]+)`: (.+?)\s*$/gm)].map((m) => ({ name: m[1], title: m[2].replace(/\s*\((?:free|model-backed)\)$/, "") }));
}
const served = [
  ...DIRECTORY_TOOLS.map((e) => ({ name: e.name, title: e.title })),
  { name: DIRECTORY_SEARCH_NAME, title: "Find one of these tools by keyword" },
  { name: ACCOUNT_MCP_NAMES.credits_balance, title: "Your balance and today's spend against the cap" },
];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const listed = readmeTools(readme);
ok(listed.length > 0 && same(listed.map((t) => t.name), served.map((t) => t.name)), `the README lists exactly the tools ${CLAUDE_DIRECTORY_PATH} serves, in its order (${listed.length} listed, ${served.length} served; missing ${served.filter((s) => !listed.some((l) => l.name === s.name)).map((s) => s.name).join(", ") || "none"}; extra ${listed.filter((l) => !served.some((s) => s.name === l.name)).map((l) => l.name).join(", ") || "none"})`);
ok(same(listed, served), "each listed tool carries its connector title");
ok(/^- `audio\.transcribe`: .*\(model-backed\)$/m.test(readme) && /Model-backed: the transcript is AI-generated/.test(readme), "the model-backed tool is marked as model-backed");
ok(/^- `tools\.search`: .*\(free\)$/m.test(readme) && /^- `credits\.balance`: .*\(free\)$/m.test(readme), "the two free tools are marked free");
{
  const drop = readme.replace(/^- `sec\.search`: .*\n/m, "");
  const extra = readme.replace(/^(- `tools\.search`)/m, "- `catalog.call`: Call any tool\n$1");
  ok(!same(readmeTools(drop).map((t) => t.name), served.map((t) => t.name)) && !same(readmeTools(extra).map((t) => t.name), served.map((t) => t.name)), "control: a README missing a served tool, or listing one not served, fails the comparison");
}

// ---- not on the Claude Code marketplace
const market = json(".claude-plugin/marketplace.json");
ok(!(market.plugins || []).some((p) => String(p.source).replace(/^\.\//, "") === DIR), "the directory plugin is not on the Claude Code marketplace (a separate submission; its name is the marketplace plugin's)");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
