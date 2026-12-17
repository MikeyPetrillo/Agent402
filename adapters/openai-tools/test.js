// Smoke test for agent402-function-calling. Spawns its own paywalled server
// (X402_SYNC_ON_START=false so the facilitator is never contacted; PoW bypasses
// settlement) and exercises the auto-payment path through the OpenAI tool shape.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Make the local agent402-client resolvable without requiring a manual install.
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
if (!existsSync(join(HERE, "node_modules", "agent402-client"))) {
  execSync("npm install ../../client --no-save --silent --ignore-scripts", { cwd: HERE, stdio: "inherit" });
}

const { agent402Toolkit, agent402Tools, agent402Execute } = await import("./index.js");
// The documented name, and the earlier one kept exported beside it.
if (typeof agent402Toolkit !== "function" || agent402Tools !== agent402Toolkit) { console.error("FAIL: agent402Toolkit is exported and agent402Tools is the same function"); process.exit(1); }

// Without AGENT402_BASE_URL the test boots its own server on port 0, the port
// read back from the child's own listening line (bootServer): a fixed port is
// answered by whatever else already holds it.
let BASE = process.env.AGENT402_BASE_URL;
let proc = null;
if (!BASE) {
  const { bootServer } = await import("../../scripts/lib/boot-server.js");
  const srv = await bootServer({ stores: false, readyPath: null, env: { WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", FACILITATOR_URL: "https://facilitator.payai.network", X402_SYNC_ON_START: "false", POW_DIFFICULTY: "12", FREE_MODE: "" } });
  proc = srv.child;
  BASE = srv.url;
  // The server this test started is stopped by its own PID on every exit,
  // so a standalone run ends when its checks do.
  process.on("exit", () => { try { process.kill(proc.pid); } catch { /* already gone */ } });
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${BASE}/api/pow`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  // 1. Catalog → OpenAI tool definitions
  const { tools, execute } = await agent402Toolkit({ baseUrl: BASE, slugs: ["hash"] });
  if (!Array.isArray(tools)) throw new Error("tools should be an array");
  if (!tools.length) throw new Error("expected at least one tool (hash)");

  const hashTool = tools.find((t) => t.function.name === "hash");
  if (!hashTool) throw new Error("expected the 'hash' tool to be present");
  if (hashTool.type !== "function") throw new Error("expected type=function");
  if (!hashTool.function.parameters?.properties) throw new Error("expected parameters schema");

  // 2. Tool definitions match OpenAI's documented shape
  if (typeof hashTool.function.name !== "string") throw new Error("function.name must be string");
  if (typeof hashTool.function.description !== "string") throw new Error("function.description must be string");

  // 3. execute() resolves the slug and returns a real result
  const out = await execute("hash", { text: "hello world", algo: "sha256" });
  if (!out || typeof out !== "object") throw new Error("expected an object from execute");
  if (!out.hex && !out.digest && !out.hash && !out.result) throw new Error(`expected a hash field in: ${JSON.stringify(out)}`);

  // 4. Standalone executor works the same
  const exec = agent402Execute({ baseUrl: BASE });
  const out2 = await exec("hash", { text: "hello world", algo: "sha256" });
  if (JSON.stringify(out) !== JSON.stringify(out2)) throw new Error("standalone executor disagreed with bundled one");

  console.log(`PASS: agent402-function-calling: ${tools.length} tool(s) generated, execute() returned a real result.`);
}

// Spending caps pass through to agent402-client: with none set the client's
// own default holds (a $5 per-call ceiling from agent402-client 0.10.0, none
// before it), and the ones a caller sets reach the client.
{
  const { agent402Toolkit: tools402 } = await import("./index.js");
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
    await checkDefaultSet({ label: "agent402-function-calling", dir: "openai-tools", base: BASE, mod, build: mod.agent402Toolkit, nameOf: (t) => t.function.name });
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

main().then(() => process.exit(0), (e) => { console.error("FAIL:", e); process.exit(1); });
