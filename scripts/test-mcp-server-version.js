// The hosted connector's serverInfo.version is the version the MCP Registry
// lists for it (mcp/package.json, the same figure mcp/server.json carries)
// with the deploy's commit as semver build metadata: "0.13.32+build.abc1234".
// A client comparing serverInfo with the registry entry sees one version.
// Boots a free-mode server on port 0 with a known commit in the environment,
// and checks the image ships the file the connector reads.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const pkg = JSON.parse(readFileSync(join(ROOT, "mcp", "package.json"), "utf8"));
const registry = JSON.parse(readFileSync(join(ROOT, "mcp", "server.json"), "utf8"));
ok(registry.version === pkg.version, `the registry entry lists the package version (${registry.version} vs ${pkg.version})`);
// A missing or unreadable package file yields 0.0.0, never a throw at import.
{
  const { mcpPackageVersionFrom } = await import("../src/mcp-package-version.js");
  const warn = console.warn; let warned = 0; console.warn = () => { warned++; };
  const missing = mcpPackageVersionFrom(new URL("file:///nonexistent/mcp/package.json"));
  const real = mcpPackageVersionFrom(new URL("../mcp/package.json", import.meta.url));
  console.warn = warn;
  ok(missing === "0.0.0" && warned === 1, "a missing mcp/package.json reads as 0.0.0 with one warning");
  ok(real === pkg.version, "the package file's version is read as written");
}
// The registry entry lists every variable the package README's configuration
// table documents, and that table holds every variable the package reads.
{
  const readme = readFileSync(join(ROOT, "mcp", "README.md"), "utf8");
  const documented = [...readme.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)].map((m) => m[1]);
  const listed = registry.packages[0].environmentVariables.map((e) => e.name);
  const read = new Set();
  for (const f of ["index.js", "init.js", "setup.js", "key-store.js", "config-dir.js", "media-output.js", "local-files.js", "spend-ledger.js", "wallet-key.js", "wallet-new.js", "async-job.js", "stdio-call.js", "discovery.js", "networks.js"]) {
    let src; try { src = readFileSync(join(ROOT, "mcp", f), "utf8"); } catch { continue; }
    for (const m of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|env(?:Usd)?\(\s*"([A-Z][A-Z0-9_]+)"/g)) { const n = m[1] || m[2]; if (/^(AGENT402_|AGENT_KEY$|SOLANA_AGENT_KEY$)/.test(n)) read.add(n); }
  }
  ok(documented.length >= 15 && documented.includes("AGENT_KEY"), `the README configuration table is read (${documented.length} variables)`);
  const unlisted = documented.filter((n) => !listed.includes(n));
  const undocumented = listed.filter((n) => !documented.includes(n));
  ok(unlisted.length === 0, `mcp/server.json lists every documented variable${unlisted.length ? `; missing: ${unlisted.join(", ")}` : ""}`);
  ok(undocumented.length === 0, `every variable mcp/server.json lists is documented${undocumented.length ? `; extra: ${undocumented.join(", ")}` : ""}`);
  const unknown = [...read].filter((n) => !documented.includes(n));
  ok(unknown.length === 0, `every variable the package reads is in the README table${unknown.length ? `; missing: ${unknown.join(", ")}` : ""}`);
  const secret = (n) => registry.packages[0].environmentVariables.find((e) => e.name === n)?.isSecret === true;
  ok(["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_CREDITS_KEY"].every(secret), "the key variables are marked secret");
  // An install line never carries a wallet key as an argument, where a
  // shell keeps it in its history: the package README points at setup.
  ok(!/-e\s+(?:SOLANA_)?AGENT_KEY=/.test(readme) && /agent402-mcp@\d+\.\d+\.\d+ setup/.test(readme), "the package README puts no wallet key on a command line and names setup");
}
const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
ok(/^COPY\s+mcp\/package\.json\s+\.\/mcp\/package\.json\s*$/m.test(dockerfile), "the image copies mcp/package.json, which the connector reads at import");

const SHA = "0123abcdef4567890123abcdef4567890123abcd";
const want = `${pkg.version}+build.${SHA.slice(0, 7)}`;
const proc = spawn(process.execPath, [join(ROOT, "src", "server.js")], {
  cwd: ROOT,
  env: {
    ...process.env, ...ownStoreEnv("mcp-version"), FREE_MODE: "true", PORT: "0", X402_SYNC_ON_START: "false",
    RAILWAY_GIT_COMMIT_SHA: SHA, GIT_COMMIT_SHA: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
proc.stdout.on("data", (d) => { log += d; });
proc.stderr.on("data", (d) => { log += d; });
let exited = null;
proc.on("exit", (code, signal) => { exited = { code, signal }; });
try {
  let base = null;
  await waitUntil(() => { const m = log.match(/listening on :(\d+)/); if (m) base = `http://127.0.0.1:${m[1]}`; return !!m || !!exited; }, { deadlineMs: 120_000, stepMs: 250 });
  if (!base) throw new Error(`server did not come up inside the 120 s deadline${exited ? ` (exited ${JSON.stringify(exited)})` : ""}:\n${log.slice(-800)}`);
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-mcp-server-version", version: "0.0.0" } } }),
  });
  const text = await res.text();
  const json = (res.headers.get("content-type") || "").startsWith("text/event-stream")
    ? JSON.parse(text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""))
    : JSON.parse(text);
  const version = json?.result?.serverInfo?.version;
  ok(version === want, `initialize serverInfo.version is the package version with the build as metadata (${version} vs ${want})`);
  ok(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?\+[0-9A-Za-z.-]+$/.test(String(version)), `serverInfo.version is semver with build metadata (${version})`);
} catch (e) {
  fail++; console.error(`FAIL - ${e.message}`);
} finally {
  proc.kill("SIGKILL");
}
console.log(`test-mcp-server-version: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
