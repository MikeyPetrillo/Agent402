// Every place that tells someone which agent402-mcp to install names the
// version in mcp/package.json: the package's own AGENT402_MCP_VERSION and
// every `agent402-mcp@x.y.z` pin in the shipped trees, docs and pages.
// Changelog history is a record and is not read.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { AGENT402_MCP_VERSION } from "../mcp/output-schemas.js";
import { AGENT402_MCP_VERSION as SITE_MCP_VERSION } from "../src/mcp-flagship.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const version = JSON.parse(readFileSync(new URL("../mcp/package.json", import.meta.url), "utf8")).version;
ok(AGENT402_MCP_VERSION === version, `AGENT402_MCP_VERSION (${AGENT402_MCP_VERSION}) matches mcp/package.json (${version})`);
const root = fileURLToPath(new URL("..", import.meta.url));
const files = execFileSync("git", ["ls-files", "--", ".", ":!CHANGELOG.md", ":!CHANGELOG-archive.md", ":!src/changelog.js", ":!**/package-lock.json", ":!package-lock.json"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.(js|mjs|md|json|html|txt)$/.test(f));
const stale = [];
for (const f of files) {
  let s; try { s = readFileSync(root + f, "utf8"); } catch { continue; }
  for (const m of s.matchAll(/agent402-mcp@(\d+\.\d+\.\d+)/g)) if (m[1] !== version) stale.push(`${f}: ${m[0]}`);
}
// The site keeps its own copy of the constant (src/mcp-flagship.js: the
// production image carries mcp/package.json, not mcp/output-schemas.js), and
// every install line a page prints reads it. It and any other
// `AGENT402_MCP_VERSION = "x.y.z"` literal in a tracked file name the package's version.
ok(SITE_MCP_VERSION === version, `src/mcp-flagship.js AGENT402_MCP_VERSION (${SITE_MCP_VERSION}) matches mcp/package.json (${version})`);
const CONST_RE = /AGENT402_MCP_VERSION\s*=\s*["'`](\d+\.\d+\.\d+)["'`]/g;
ok([..."export const AGENT402_MCP_VERSION = \"0.0.1\";".matchAll(CONST_RE)].length === 1, "control: a version constant literal is matched");
const constants = [];
for (const f of files) {
  let s; try { s = readFileSync(root + f, "utf8"); } catch { continue; }
  for (const m of s.matchAll(CONST_RE)) constants.push({ f, v: m[1] });
}
ok(constants.some((c) => c.f === "src/mcp-flagship.js") && constants.some((c) => c.f === "mcp/output-schemas.js"), `the constant scan reads both copies (${constants.map((c) => c.f).join(", ")})`);
const staleConst = constants.filter((c) => c.v !== version).map((c) => `${c.f}: ${c.v}`);
ok(staleConst.length === 0, `every AGENT402_MCP_VERSION literal names ${version}${staleConst.length ? `; stale: ${staleConst.join(", ")}` : ""}`);
ok(stale.length === 0, `every agent402-mcp install pin names ${version}${stale.length ? `; stale: ${stale.slice(0, 5).join(", ")}` : ""}`);
// An install line with no pin at all is not seen by the scan above: in the
// markdown trees and every JSON config (the repo's own .mcp.json among them)
// every `npx -y agent402-mcp` and every "-y", "agent402-mcp" argument names
// the version.
const UNPINNED = /(?:npx -y |"-y",\s*")agent402-mcp(?!@\d+\.\d+\.\d+)/g;
ok("npx -y agent402-mcp\n".match(UNPINNED) && '"args": ["-y", "agent402-mcp"]'.match(UNPINNED) && !`npx -y agent402-mcp@${version}`.match(UNPINNED), "control: an unpinned install line is matched, a pinned one is not");
const bare = [];
// The supply-chain corpus feeds `npx -y agent402-mcp@latest` to a parser as
// test input; it is not an install line.
const bareScan = files.filter((x) => (x.endsWith(".md") || x.endsWith(".json")) && !x.startsWith("scripts/corpus/"));
ok(bareScan.includes(".mcp.json"), "the unpinned-line scan reads the repo's .mcp.json");
for (const f of bareScan) {
  let s; try { s = readFileSync(root + f, "utf8"); } catch { continue; }
  for (const m of s.matchAll(UNPINNED)) bare.push(`${f}:${s.slice(0, m.index).split("\n").length}`);
}
ok(bare.length === 0, `every markdown and JSON install line pins agent402-mcp@${version}${bare.length ? `; unpinned: ${bare.slice(0, 8).join(", ")}` : ""}`);

// (The control's typed line is split so this file's own pin scan above does
// not read it.)
// A server module types no package version: every `agent402-<pkg>@x.y.z` a
// page, a listing or a tool description prints is built from the one constant
// (`agent402-mcp@${AGENT402_MCP_VERSION}`, or a command built from it such as
// claudeCodeNpmCommand), so a release changes one line in src/. Changelog
// history and generated files are records and are not read.
const TYPED_PIN = /agent402-[a-z0-9-]+@\d+\.\d+\.\d+/g;
const typedIn = (s) => [...s.matchAll(TYPED_PIN)].map((m) => m[0]);
ok(typedIn('install: "npx -y agent402-' + 'mcp@0.0.1",').length === 1 && typedIn("`npm i agent402-client@1.2.3`").length === 1 && typedIn("args: [\"-y\", `agent402-mcp@${AGENT402_MCP_VERSION}`]").length === 0 && typedIn("agent402-mcp setup").length === 0,
  "control: a typed agent402-* version in a module is matched; one built from the constant, or no version, is not");
const srcModules = files.filter((f) => f.startsWith("src/") && /\.(js|mjs)$/.test(f) && !f.startsWith("src/generated/"));
ok(srcModules.includes("src/how-to-pay.js") && srcModules.includes("src/mcp-flagship.js") && srcModules.includes("src/tools/mcp-package-kit.js") && !srcModules.includes("src/changelog.js"), `the typed-version scan reads the page modules and tool kits, not the changelog (${srcModules.length} modules)`);
const typed = [];
for (const f of srcModules) {
  let s; try { s = readFileSync(root + f, "utf8"); } catch { continue; }
  for (const m of s.matchAll(TYPED_PIN)) typed.push(`${f}:${s.slice(0, m.index).split("\n").length} ${m[0]}`);
}
ok(typed.length === 0, `no src/ module types an agent402-* package version${typed.length ? `; typed: ${typed.slice(0, 8).join(", ")}` : ""}`);

// The pins name mcp/package.json's version before the publish job puts it on
// npm, and the deploy job does not wait on that job: after a deploy, the
// deploy job reads the registry until the pinned version resolves
// (scripts/mcp-pin-resolves.js) and fails when it never does.
{
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { load } = await import("js-yaml");
  const { expandedDeployWorkflow } = await import("./lib/ci-workflow.js");
  // A stub registry: answers the pinned version per `mode`, counting reads.
  let mode = "found", reads = 0, missingFor = 0;
  const reg = createServer((req, res) => {
    reads++;
    const want = `/agent402-mcp/${version}`;
    const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url !== want) return send(404, { error: "Not found" });
    if (mode === "late" && reads <= missingFor) return send(404, { error: "Not found" });
    if (mode === "missing") return send(404, { error: "Not found" });
    if (mode === "down") return send(503, { error: "unavailable" });
    return send(200, { name: "agent402-mcp", version });
  });
  await new Promise((r) => reg.listen(0, "127.0.0.1", r));
  const URL_ = `http://127.0.0.1:${reg.address().port}`;
  const run = (env) => new Promise((resolve) => {
    const c = spawn(process.execPath, [fileURLToPath(new URL("./mcp-pin-resolves.js", import.meta.url))], { env: { ...process.env, NPM_REGISTRY_URL: URL_, MCP_PIN_POLL_MS: "50", MCP_PIN_WAIT_MS: "600", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    c.on("exit", (code) => resolve({ code, out }));
  });
  mode = "found"; reads = 0;
  let r = await run({});
  ok(r.code === 0 && reads === 1 && r.out.includes(`agent402-mcp@${version} resolves`), `a pinned version on the registry passes at once (exit ${r.code}, ${reads} read)`);
  mode = "late"; reads = 0; missingFor = 3;
  r = await run({});
  ok(r.code === 0 && reads === 4, `a version that lands while the step waits passes (exit ${r.code}, ${reads} reads)`);
  mode = "missing"; reads = 0;
  r = await run({});
  ok(r.code === 1 && /::error::agent402-mcp@\S+ does not resolve on npm/.test(r.out) && reads >= 2, `a version that never lands fails the step with an error line (exit ${r.code}, ${reads} reads)`);
  mode = "down"; reads = 0;
  r = await run({});
  ok(r.code === 2 && /::warning::The npm registry could not be read/.test(r.out), `an unreadable registry is a warning, not a verdict (exit ${r.code})`);
  reg.close();

  const steps = load(expandedDeployWorkflow()).jobs?.deploy?.steps || [];
  const verifyAt = steps.findIndex((s) => s.id === "verify");
  const at = steps.findIndex((s) => /node scripts\/mcp-pin-resolves\.js/.test(String(s.run || "")));
  const step = steps[at] || {};
  ok(verifyAt >= 0 && at > verifyAt && /steps\.verify\.outcome == 'success'/.test(String(step.if || "")), `the deploy job reads the pin after a verified deploy (verify ${verifyAt}, pin ${at})`);
  ok(!step["continue-on-error"] && /\[ "\$CODE" = "1" \] && exit 1/.test(String(step.run || "")) && Number(step["timeout-minutes"]) >= 21, "a pin that never resolves fails the job; the step's own timeout sits above the script's 20-minute wait");
  const blank = ["CDP_KEY_ID", "CDP_KEY_SECRET", "MPP_SECRET_KEY", "X_BEARER_TOKEN", "BRAVE_API_KEY", "RAILWAY_API_TOKEN"];
  ok(blank.every((k) => k in (step.env || {}) && String(step.env[k] ?? "") === ""), "the step blanks the job's keys");
}
// After a version change: the warm-up and global-install commands, pinned, on
// every surface that says what to do (the install hints server.describe serves,
// the agent-hosts guide, llms-install.md).
{
  const { mcpInstallHints, afterVersionChangeText, afterVersionChangeCommands } = await import("../src/mcp-flagship.js");
  const warm = `npx -y agent402-mcp@${SITE_MCP_VERSION} --version`, global = `npm i -g agent402-mcp@${SITE_MCP_VERSION}`;
  const hints = mcpInstallHints("https://example.test");
  ok(hints.warmCache === warm && hints.globalInstall === global, "the install hints carry the pinned warm-up and global-install commands");
  ok(hints.afterVersionChange === afterVersionChangeText() && afterVersionChangeText().includes(warm) && afterVersionChangeText().includes(global), "the install hints say what to do after a version change");
  ok(afterVersionChangeCommands().includes(warm) && afterVersionChangeCommands().includes(global), "the guide's commands are the pinned ones");
  const guides = readFileSync(fileURLToPath(new URL("../src/guides.js", import.meta.url)), "utf8");
  const claudeCode = guides.slice(guides.indexOf("## Claude Code"), guides.indexOf("## Grok Build (formerly Cursor)"));
  ok(claudeCode.includes("# After changing the pinned version") && claudeCode.includes("${afterVersionChangeCommands()}"), "the agent-hosts guide's Claude Code block prints them");
  // /start (the wallet path, the one that runs the npm package) and /quickstart (beside its pinned npm
  // install line) print the hints' own sentence, once each, so the two pages cannot drift from the hints.
  const { startPage, walletSetup } = await import("../src/start-page.js");
  const { quickstartPage } = await import("../src/quickstart.js");
  const { pageText } = await import("./lib/html-text.js");
  const said = afterVersionChangeText();
  const start = pageText(startPage("https://example.test", {})), quick = pageText(quickstartPage("https://example.test"));
  ok(walletSetup("https://example.test").afterVersionChange === said && start.split(said).length === 2, "/start says what to do after a version change, in the install hints' words, once");
  ok(quick.split(said).length === 2, "/quickstart says the same sentence, once");
  ok(start.indexOf(said) > start.indexOf("Then add the npm server to your app") && quick.indexOf(said) > quick.indexOf("Free npm install") && quick.indexOf(said) < quick.indexOf("Wallet (optional)"), "on both pages the step follows the pinned npm install it is about");
  const install = readFileSync(fileURLToPath(new URL("../llms-install.md", import.meta.url)), "utf8");
  ok(/## Changing the pinned version/.test(install) && install.includes(warm) && install.includes(global), "llms-install.md has the section with both pinned commands");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
