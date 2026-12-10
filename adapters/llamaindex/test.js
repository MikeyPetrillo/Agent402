// Smoke test for agent402-function-tools. Expects a FREE_MODE server reachable at
// AGENT402_BASE_URL (defaults to http://localhost:3000). Self-installs
// agent402-client and llamaindex if they're not in node_modules.
import { execSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// ONE install command for both, into an empty node_modules. llamaindex is an
// optional peer of this package, and npm 11 answers a separate no-save install
// of llamaindex here with "up to date" and installs nothing whenever a tree is
// already there (the client alone, installed first, was enough); into an
// empty node_modules, the two named together both land (npm 10 and 11 alike).
// This node_modules holds only these --no-save test installs.
if (!existsSync(join(HERE, "node_modules", "agent402-client")) || !existsSync(join(HERE, "node_modules", "llamaindex"))) {
  rmSync(join(HERE, "node_modules"), { recursive: true, force: true });
  // EXACT pin + --ignore-scripts. "^0.12" was described as a pin but is a
  // RANGE: it accepts any 0.12.x, and every transitive dep floats freely. This
  // install pulls a large third-party tree, so its lifecycle scripts are the
  // widest install-time execution surface in this repo - the 2026 worm waves
  // (ChainDrop et al) all delivered through exactly that hook. Nothing here
  // needs a build step, so scripts are simply off.
  execSync("npm install ../../client llamaindex@0.12.0 --no-save --silent --ignore-scripts", { cwd: HERE, stdio: "inherit" });
}
for (const dep of ["agent402-client", "llamaindex"]) {
  if (!existsSync(join(HERE, "node_modules", dep))) throw new Error(`the install left node_modules/${dep} missing`);
}

const { agent402Tools, agent402Execute } = await import("./index.js");
const BASE = process.env.AGENT402_BASE_URL || "http://localhost:3000";

async function main() {
  const { tools, execute } = await agent402Tools({ baseUrl: BASE, slugs: ["hash"] });
  if (!Array.isArray(tools)) throw new Error("tools should be an array");
  if (!tools.length) throw new Error("expected at least one tool (hash)");

  // LlamaIndex tools expose metadata via .metadata (FunctionTool) or directly.
  const findName = (t) => t.metadata?.name || t.name;
  const hashTool = tools.find((t) => findName(t) === "hash");
  if (!hashTool) throw new Error("expected the 'hash' tool to be present");

  const meta = hashTool.metadata || hashTool;
  if (typeof meta.name !== "string") throw new Error("name must be string");
  if (typeof meta.description !== "string") throw new Error("description must be string");
  if (!meta.parameters || meta.parameters.type !== "object") throw new Error("parameters must be a JSON object schema");

  // Drive the tool's call() — both FunctionTool and the newer tool() helper
  // expose it. The result is the raw object returned from agent402-client.
  const callable = hashTool.call || hashTool.invoke;
  if (typeof callable !== "function") throw new Error("tool must expose call() or invoke()");
  const out = await callable.call(hashTool, { text: "hello world", algo: "sha256" });
  if (!out || typeof out !== "object") throw new Error("expected an object from tool.call");
  if (!out.hex && !out.digest && !out.hash) throw new Error(`expected a hash field in: ${JSON.stringify(out)}`);

  // Standalone executor agrees.
  const exec = agent402Execute({ baseUrl: BASE });
  const out2 = await exec("hash", { text: "hello world", algo: "sha256" });
  if (JSON.stringify(out) !== JSON.stringify(out2)) throw new Error("standalone executor disagreed with bundled one");

  // Bundled execute() helper agrees.
  const out3 = await execute("hash", { text: "hello world", algo: "sha256" });
  if (JSON.stringify(out) !== JSON.stringify(out3)) throw new Error("bundled execute() disagreed with tool.call");

  console.log(`PASS: agent402-function-tools: ${tools.length} tool(s) generated, call() returned a real result.`);
}

// Spending caps pass through to agent402-client: with none set the client's
// own default holds (a $5 per-call ceiling from agent402-client 0.10.0, none
// before it), and the ones a caller sets reach the client.
{
  const { agent402Tools: tools402 } = await import("./index.js");
  const base = BASE;
  // The server this test reads may still be starting (when the test boots its own).
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 500)); }
  const plain = (await tools402({ baseUrl: base, slugs: ["hash"] })).client.spendingSummary().limits;
  const capped = (await tools402({ baseUrl: base, slugs: ["hash"], maxPerCallUsd: 0.5, dailyLimitUsd: 2, maxPerHostUsd: 1 })).client.spendingSummary().limits;
  const clientDefault = (await import("agent402-client")).DEFAULT_MAX_PER_CALL_USD ?? null;
  if (plain.maxPerCallUsd !== clientDefault || plain.dailyLimitUsd !== null || plain.maxPerHostUsd !== null) { console.error("FAIL: with no cap set, only the client's own per-call default holds", plain, clientDefault); process.exit(1); }
  if (capped.maxPerCallUsd !== 0.5 || capped.dailyLimitUsd !== 2 || capped.maxPerHostUsd !== 1) { console.error("FAIL: caller-set caps reach the client", capped); process.exit(1); }
  console.log("ok - spending caps pass through to agent402-client; with none set only its own per-call default holds");
}

// The default set (the three catalog tools and the flagships, under 128),
// the fullCatalog opt-in and the catalog tools' runs.
{
  const mod = await import("./index.js");
  for (let i = 0; i < 120; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 500)); }
  const { checkDefaultSet } = await import("../../scripts/lib/adapter-default-set-check.js");
  try {
    await checkDefaultSet({ label: "agent402-function-tools", dir: "llamaindex", base: BASE, mod, build: mod.agent402Tools, nameOf: (t) => t.metadata?.name || t.name , runTool: (t, args) => (t.call || t.invoke).call(t, args) });
  } catch (e) { console.error(`FAIL - ${e.message}`); process.exit(1); }
}

// The mppClient option reaches agent402-client. Under the default per-call
// cap agent402-client (0.15.0 and later) never hands a paid call to a plain
// payment fetch, so MPP is paid only through an mppClient: an MPP-only 402 is
// paid through the signer once, at its signed amount (a loopback seller and a
// push signer of our own; nothing reaches a chain).
{
  const { startMppSeller, pushSigner, MPP_SLUG } = await import("../../scripts/lib/adapter-mpp-seller.js");
  const seller = await startMppSeller();
  try {
    const signer = pushSigner();
    const { agent402Execute: exec402 } = await import("./index.js");
    const paidOut = await exec402({ baseUrl: seller.baseUrl, mppClient: signer })(MPP_SLUG, {});
    if (JSON.stringify(paidOut) !== '{"ok":true,"paidBy":"mpp"}' || signer.st.broadcasts.join() !== "10000" || seller.seen.credentials.length !== 1) {
      throw new Error(`mppClient: an MPP-only $0.01 charge under the default cap was not paid through the signer once (out ${JSON.stringify(paidOut)}, broadcasts ${signer.st.broadcasts.join()}, credentials ${seller.seen.credentials.length})`);
    }
    console.log("ok - mppClient passes through to agent402-client: an MPP-only 402 under the default cap is paid through it once, at its signed amount");
  } finally { await seller.close(); }
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
