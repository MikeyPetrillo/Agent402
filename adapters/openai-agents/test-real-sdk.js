// Builds a real @openai/agents Agent from agent402Tools() and runs one tool.
// test.js covers only the framework-agnostic specs; the native wrapper is what
// breaks when the SDK tightens its schema rules (0.18 refused the Zod form),
// so this installs the current SDK into a scratch dir and drives it for real.
// Needs a running Agent402 server (AGENT402_BASE_URL, default :3000).
import { execFileSync } from "node:child_process";
import { mkdtempSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const base = process.env.AGENT402_BASE_URL || "http://localhost:3000";
const dir = mkdtempSync(join(tmpdir(), "a402-oa-sdk-"));
writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "oa-sdk-check", private: true, type: "module" }));
execFileSync("npm", ["install", "--silent", "--ignore-scripts", "--no-audit", "--no-fund", "@openai/agents@latest"], { cwd: dir, stdio: "inherit" });
copyFileSync(join(here, "index.js"), join(dir, "adapter.mjs"));
// Every other module the package ships beside index.js (its package.json
// "files"), so the copy resolves its own imports as the installed package does.
for (const f of JSON.parse(readFileSync(join(here, "package.json"), "utf8")).files || []) {
  if (f.endsWith(".js") && f !== "index.js") copyFileSync(join(here, f), join(dir, f));
}

const { agent402Tools } = await import(join(dir, "adapter.mjs"));
const { Agent } = await import(join(dir, "node_modules", "@openai", "agents", "dist", "index.mjs")).catch(() => import(join(dir, "node_modules", "@openai", "agents", "dist", "index.js")));
let pass = 0;
const ok = (c, m) => { if (!c) { console.error(`FAIL - ${m}`); process.exit(1); } pass++; console.log(`ok - ${m}`); };

const tools = await agent402Tools({ baseUrl: base });
ok(tools.length === 4, `agent402Tools() returns four tools (${tools.length})`);
const agent = new Agent({ name: "check", instructions: "test", tools });
ok(agent.tools.length === 4, "new Agent({ tools }) accepts them under the installed SDK");
const call = tools.find((t) => t.name === "agent402_call");
const out = await call.invoke({}, JSON.stringify({ slug: "hash", params: { text: "hello world", algorithm: "sha256" } }));
ok(/b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9/.test(typeof out === "string" ? out : JSON.stringify(out)), "agent402_call runs through the SDK tool and returns the hash");
// A failed call: in a run the model reads the error object, with returnErrors or
// without it, as the README says; a call of your own throws unless it is set.
{
  const { agent402ToolSpec } = await import(join(dir, "adapter.mjs"));
  for (const opts of [{}, { returnErrors: true }]) {
    const t = (await agent402Tools({ baseUrl: base, ...opts })).find((x) => x.name === "agent402_call");
    const said = JSON.parse(await t.invoke({}, JSON.stringify({ slug: "no-such-tool", params: {} })));
    ok(said.ok === false && said.error.code === "UNKNOWN_TOOL" && typeof said.error.nextStep === "string", `the model reads the failure as { ok: false, error } (${JSON.stringify(opts)})`);
  }
  const own = (opts) => agent402ToolSpec("agent402_call", { baseUrl: base, ...opts }).execute({ slug: "no-such-tool", params: {} });
  const thrown = await own({}).catch((e) => e);
  ok(thrown?.code === "UNKNOWN_TOOL" && thrown instanceof Error && (await own({ returnErrors: true })).ok === false, "a call of your own throws, and with returnErrors resolves to the same object");
}
// The card-only agent example of each framework README, compiled strict and run
// as written against the real framework, with a scripted model.
{
  const { README_AGENTS, runReadmeAgent } = await import("../../scripts/lib/readme-agent.js");
  for (const adapter of Object.keys(README_AGENTS)) {
    const r = runReadmeAgent(adapter);
    ok(r.code && r.replaced && /creditsKey: process\.env\.AGENT402_CREDITS_KEY/.test(r.code), `${adapter} README: its main example is paid by a credits key`);
    ok(r.compiled, `${adapter} README: the example compiles under strict (${r.compileErrors || "no errors"})`);
    ok(r.status === 0 && /DONE the protocol pays for web requests/.test(r.stdout), `${adapter} README: the example runs to the model's answer with a credits key and no wallet (exit ${r.status}${r.status ? `: ${r.stderr.slice(0, 600)}` : ""})`);
    ok(r.paidCalls === 1 && !r.signed && /x402 payment protocol/.test(r.seen) && /null/.test(r.seen), `${adapter} README: the search was paid once, by the key, and the model received the answer with its null (${r.seen.slice(0, 120)})`);
  }
}
console.log(`PASS - agent402-runner-tools real SDK: ${pass} assertions`);
