#!/usr/bin/env node
// What a first user of agent402-client and the framework adapters does with
// them, as their READMEs show it (offline):
//   1. strict TypeScript: for the client and every typed adapter, a sample
//      that catches an Agent402Error, reads `e.status`, and narrows with
//      `switch (e.code)` compiles under `tsc --noEmit --strict`; a code that
//      does not exist fails to compile (so the narrowing is real);
//      `execute(block.name, block.input)` takes an `unknown` input; the
//      Responses API tools are assignable to that API's function tool type,
//      and the Chat Completions tools are not;
//   2. the README tool loops, run as written (the code block itself, with a
//      scripted model in place of the SDK and a loopback catalog whose paid
//      tools refuse an unfunded wallet): the loop ends with the model's
//      answer, and each failed call reached the model as a structured error
//      with its code. Control: the loop the READMEs showed before (the tool
//      runner called bare) stops with an uncaught error on the same script;
//   3. CommonJS: `require()` and a dynamic `import()` of each package load it
//      on this Node, as the READMEs say;
//   4. the "which package for which framework" table: in the client README
//      and the repository README, one row per published adapter, with its
//      earlier name and the framework range of its peerDependencies; each
//      adapter README states that range, the shape its main export gives, the
//      error codes, and an install line for every package its paid path
//      imports.
//   node scripts/test-package-usage.js
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_RENAMES } from "./lib/package-renames.js";
import { childJson } from "./lib/child-json.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const pkgOf = (dir) => JSON.parse(read(`${dir}/package.json`));
const require = createRequire(import.meta.url);
const TS_PKG = require.resolve("typescript/package.json");
const TSC = join(dirname(TS_PKG), JSON.parse(readFileSync(TS_PKG, "utf8")).bin.tsc);

const STANDALONE = ["ai-sdk", "google-adk", "langchain", "openai-agents"];
const TOOL_LISTS = ["openai-tools", "anthropic-tools", "llamaindex", "strands"];
const SHAPED = ["agentkit", "eliza", "virtuals-game"];
const ADAPTERS = [...TOOL_LISTS, ...STANDALONE, ...SHAPED];
// The framework package each adapter is for (null: none is a dependency).
const FRAMEWORK = { "ai-sdk": "ai", "google-adk": "@google/adk", langchain: "@langchain/core", "openai-agents": "@openai/agents", llamaindex: "llamaindex", strands: "@strands-agents/sdk", agentkit: "@coinbase/agentkit", "virtuals-game": "@virtuals-protocol/game", "openai-tools": null, "anthropic-tools": null, eliza: null };

const tmp = mkdtempSync(join(tmpdir(), "a402-usage-"));
try {
  // One consumer project: every package by its own name, as installed.
  const nm = join(tmp, "node_modules");
  mkdirSync(nm, { recursive: true });
  writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "usage-consumer", private: true, type: "module" }));
  symlinkSync(join(ROOT, "client"), join(nm, "agent402-client"));
  for (const a of ADAPTERS) symlinkSync(join(ROOT, "adapters", a), join(nm, pkgOf(`adapters/${a}`).name));
  for (const dep of ["zod", "@x402", "viem", "@types"]) if (existsSync(join(ROOT, "node_modules", dep))) symlinkSync(join(ROOT, "node_modules", dep), join(nm, dep));
  const name = (a) => pkgOf(`adapters/${a}`).name;

  // ------------------------------------------------------- 1. strict types
  const compile = (label, files) => {
    const config = join(tmp, `tsconfig.${label}.json`);
    writeFileSync(config, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "es2022", module: "nodenext", moduleResolution: "nodenext", preserveSymlinks: true, skipLibCheck: true, types: ["node"], typeRoots: [join(ROOT, "node_modules", "@types")], lib: ["es2022", "dom"], pretty: false }, files }));
    const r = spawnSync(process.execPath, [TSC, "-p", config, "--noEmit", "--pretty", "false"], { cwd: tmp, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const out = `${r.stdout || ""}${r.stderr || ""}`;
    return { status: r.status, out, errors: out.split("\n").filter((l) => /error TS\d+/.test(l)) };
  };
  // The catch block every README shows, for any package that exports the family.
  const catchSample = (spec, code = "INSUFFICIENT_FUNDS") => `
import { Agent402Error, InsufficientFundsError, toolErrorResult } from "${spec}";
import type { Agent402ErrorCode, ToolErrorResult } from "${spec}";
export function describe(e: unknown): string {
  if (!(e instanceof Agent402Error)) throw e;
  const status: number | null = e.status;
  const reason: string | null = e.reason;
  const body: unknown = e.body;
  const code: Agent402ErrorCode = e.code;
  switch (e.code) {
    case "${code}": { const usd: number | undefined = e.needs?.usd; const s: 402 = e.status; return \`fund \${usd} \${s}\`; }
    case "BAD_INPUT": { const s: 400 | 413 | 414 | 415 | 422 | null = e.status; return \`input \${s}\`; }
    case "UNKNOWN_TOOL": { const s: 404 = e.status; return \`unknown \${e.slug} \${s}\`; }
    case "PAYMENT_SETUP_REQUIRED": return e.slug;
    case "SERVER_ERROR": { const s: number = e.status; return \`server \${s} \${e.retryAfterSeconds}\`; }
    case "RATE_LIMITED": return String(e.retryAfterSeconds);
    case "SPENDING_LIMIT": return e.limit;
    default: return \`\${code} \${status} \${reason} \${typeof body}\`;
  }
}
export const isFunds = (e: unknown): e is InsufficientFundsError => e instanceof InsufficientFundsError;
export const asResult = (e: unknown): ToolErrorResult => toolErrorResult(e);
export const next: string = asResult(new Error("x")).error.nextStep;
`;
  const samples = { "client.ts": catchSample("agent402-client") + `
import { Agent402 } from "agent402-client";
export async function run(a: Agent402): Promise<boolean[]> {
  const rows = await a.find("hash some text");
  return rows.map((r) => r.free && r.freeVia === "proof-of-work");
}
` };
  for (const a of ADAPTERS.filter((x) => x !== "eliza")) samples[`${a}.ts`] = catchSample(name(a));
  // The README loops' own lines, against the shapes the two SDKs type.
  samples["messages-loop.ts"] = `
import { agent402Tools, loopHelpers, agent402Execute } from "agent402-messages-tools";
// The SDK's content block union, as far as a tool loop reads it: input is unknown.
type TextBlock = { type: "text"; text: string };
type ToolUseBlock = { type: "tool_use"; id: string; name: string; input: unknown };
type ContentBlock = TextBlock | ToolUseBlock | { type: "thinking"; thinking: string };
type ToolParam = { name: string; description?: string; input_schema: { type: "object"; properties?: unknown; required?: string[] | null; [k: string]: unknown } };
export async function turn(res: { content: ContentBlock[] }): Promise<unknown[]> {
  const { tools, execute, toolResults, toolResult, dropped } = await agent402Tools({ slugs: ["hash"], returnErrors: true, onDroppedSlug: "throw" });
  const asParams: ToolParam[] = tools;
  const out: unknown[] = [asParams.length, dropped.map((d) => d.slug + d.reason)];
  for (const b of res.content) if (b.type === "tool_use") out.push(await execute(b.name, b.input), await toolResult(b));
  const results: { type: "tool_result"; tool_use_id: string; content: string; is_error?: true }[] = await toolResults(res);
  return out.concat(results, await loopHelpers(agent402Execute()).toolResults(res.content));
}
`;
  samples["function-loop.ts"] = `
import { agent402Toolkit, toResponsesTools, loopHelpers, agent402Execute } from "agent402-function-calling";
// The Responses API's function tool and the Chat Completions message, as the SDK types them.
type ResponsesFunctionTool = { type: "function"; name: string; parameters: { [key: string]: unknown } | null; strict: boolean | null; description?: string | null };
type FunctionCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type CustomCall = { id: string; type: "custom"; custom: { name: string; input: string } };
type Message = { role: "assistant"; content: string | null; tool_calls?: (FunctionCall | CustomCall)[] };
type OutputItem = { type: "function_call"; call_id: string; name: string; arguments: string } | { type: "message"; content: unknown[] };
export async function turn(msg: Message, res: { output: OutputItem[] }): Promise<unknown[]> {
  const { tools, responsesTools, toolMessages, functionCallOutputs, execute } = await agent402Toolkit({ slugs: ["hash"] });
  const forResponses: ResponsesFunctionTool[] = responsesTools;
  const converted: ResponsesFunctionTool[] = toResponsesTools(tools);
  const messages: { role: "tool"; tool_call_id: string; content: string }[] = await toolMessages(msg);
  const outputs: { type: "function_call_output"; call_id: string; output: string }[] = await functionCallOutputs(res);
  const parsed: unknown = JSON.parse("{}");
  const viaHelpers = loopHelpers(agent402Execute(), tools).responsesTools;
  return [forResponses, converted, messages, outputs, await execute("hash", parsed), viaHelpers];
}
`;
  for (const [f, text] of Object.entries(samples)) writeFileSync(join(tmp, f), text);
  for (const f of Object.keys(samples)) {
    const r = compile(f.replace(/\W/g, "_"), [f]);
    ok(r.status === 0 && r.errors.length === 0, `strict: ${f} compiles under tsc --noEmit --strict${r.errors.length ? `:\n  ${r.errors.slice(0, 6).join("\n  ")}` : r.status !== 0 ? ` (exit ${r.status}: ${r.out.slice(0, 300)})` : ""}`);
  }
  // Controls: what must not compile.
  const refused = {
    "bad-code.ts": [catchSample("agent402-client", "NOT_A_CODE"), /TS2678|TS2339/, "a code that does not exist is refused in switch (e.code)"],
    "bad-code-adapter.ts": [catchSample(name("ai-sdk"), "NOT_A_CODE"), /TS2678|TS2339/, "the same in an adapter that ships its own copy of the declarations"],
    "bad-narrow.ts": [`import { Agent402Error } from "agent402-client";\nexport function f(e: unknown): unknown { if (!(e instanceof Agent402Error)) return null; if (e.code === "BAD_INPUT") return e.needs; return null; }\n`, /TS2339/, "needs is not on a BadInputError: the union is narrowed by code"],
    "bad-responses.ts": [`import { agent402Toolkit } from "agent402-function-calling";\ntype ResponsesFunctionTool = { type: "function"; name: string; parameters: { [key: string]: unknown } | null; strict: boolean | null; description?: string | null };\nexport async function f(): Promise<ResponsesFunctionTool[]> { const { tools } = await agent402Toolkit(); return tools; }\n`, /TS2322|TS2739|TS2741/, "the Chat Completions tools are not assignable to the Responses API's function tool"],
  };
  for (const [f, [text, expect, label]] of Object.entries(refused)) {
    writeFileSync(join(tmp, f), text);
    const r = compile(f.replace(/\W/g, "_"), [f]);
    ok(r.status !== 0 && r.errors.length >= 1 && r.errors.every((l) => l.split("(")[0].split("/").pop() === f) && r.errors.some((l) => expect.test(l)), `strict control: ${label} (${r.errors[0]?.slice(0, 110) ?? `exit ${r.status}`})`);
  }

  // ------------------------------------------------ 2. the README tool loops
  // A project the README code runs in: the adapter as installed, a scripted
  // model in place of the SDK, and a preload that answers every request (the
  // catalog, and a 402 for an unfunded wallet) so nothing leaves the process.
  const run = join(tmp, "run");
  const rnm = join(run, "node_modules");
  mkdirSync(rnm, { recursive: true });
  writeFileSync(join(run, "package.json"), JSON.stringify({ name: "readme-run", private: true, type: "module" }));
  for (const a of ["openai-tools", "anthropic-tools", "agentkit", "virtuals-game"]) {
    // A copy, so the adapter resolves agent402-client from this project.
    const dir = join(rnm, name(a));
    mkdirSync(dir, { recursive: true });
    for (const f of pkgOf(`adapters/${a}`).files.filter((x) => x.endsWith(".js")).concat("package.json")) cpSync(join(ROOT, "adapters", a, f), join(dir, f));
  }
  symlinkSync(join(ROOT, "client"), join(rnm, "agent402-client"));
  for (const dep of ["@x402", "viem", "zod"]) symlinkSync(join(ROOT, "node_modules", dep), join(rnm, dep));
  const stubPkg = (pkg, body) => { const p = join(rnm, ...pkg.split("/")); mkdirSync(p, { recursive: true }); writeFileSync(join(p, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0-stub", type: "module", main: "index.js" })); writeFileSync(join(p, "index.js"), body); };
  // The scripted models: turn 1 asks for two tool calls (the second with
  // arguments that are not JSON, for the OpenAI shapes), turn 2 answers.
  stubPkg("openai", `
import { appendFileSync } from "node:fs";
const log = (x) => appendFileSync(process.env.TRANSCRIPT, JSON.stringify(x) + "\\n");
export default class OpenAI {
  constructor() {
    let turn = 0;
    this.chat = { completions: { create: async ({ messages, tools }) => {
      log({ api: "chat", turn: ++turn, tools: tools.map((t) => t.function.name), messages });
      if (turn === 1) return { choices: [{ message: { role: "assistant", content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "search", arguments: JSON.stringify({ q: "x402" }) } },
        { id: "call_2", type: "function", function: { name: "answer", arguments: "{not json" } },
      ] } }] };
      return { choices: [{ message: { role: "assistant", content: "DONE chat" } }] };
    } } };
    let rturn = 0;
    this.responses = { create: async ({ input, tools }) => {
      log({ api: "responses", turn: ++rturn, tools, input });
      if (rturn === 1) return { output: [{ type: "reasoning", id: "rs_1", summary: [] }, { type: "function_call", id: "fc_1", call_id: "call_9", name: "hash", arguments: JSON.stringify({ algo: "sha256" }) }], output_text: "" };
      return { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "DONE responses" }] }], output_text: "DONE responses" };
    } };
  }
}
`);
  stubPkg("@anthropic-ai/sdk", `
import { appendFileSync } from "node:fs";
const log = (x) => appendFileSync(process.env.TRANSCRIPT, JSON.stringify(x) + "\\n");
export default class Anthropic {
  constructor() {
    let turn = 0;
    this.messages = { create: async ({ messages, tools }) => {
      log({ api: "messages", turn: ++turn, tools: tools.map((t) => t.name), messages });
      if (turn === 1) return { content: [{ type: "text", text: "Searching." }, { type: "tool_use", id: "toolu_1", name: "search", input: { q: "x402" } }, { type: "tool_use", id: "toolu_2", name: "answer", input: { question: "what is x402" } }] };
      return { content: [{ type: "text", text: "DONE messages" }] };
    } };
  }
}
`);
  // The two agents whose frameworks need an account of their own to start: a
  // scripted one in their shape (each was also run against the real package).
  stubPkg("@coinbase/agentkit", `
import { appendFileSync } from "node:fs";
export class ViemWalletProvider { constructor(client) { this.client = client; } getAddress() { return this.client.account.address; } getNetwork() { return { protocolFamily: "evm", chainId: "8453" }; } toSigner() { return this.client.account; } readContract() { throw new Error("no chain in this test"); } }
export const customActionProvider = (actions) => ({ actions: [].concat(actions) });
export class AgentKit {
  static async from({ walletProvider, actionProviders }) {
    return { getActions: () => actionProviders.flatMap((p) => p.actions).map((a) => ({ ...a, name: "CustomActionProvider_" + a.name, invoke: async (args) => {
      const out = await (a.invoke.length > 1 ? a.invoke(walletProvider, a.schema.parse(args)) : a.invoke(a.schema.parse(args)));
      appendFileSync(process.env.TRANSCRIPT, JSON.stringify({ api: "agentkit", name: a.name, out }) + "\\n");
      return out;
    } })) };
  }
}
`);
  stubPkg("@virtuals-protocol/game", `
import { appendFileSync } from "node:fs";
export class GameFunction { constructor(o) { Object.assign(this, o); } execute(args, logger) { return this.executable(args, logger); } }
export class GameWorker { constructor(o) { Object.assign(this, o); } }
export const ExecutableGameFunctionStatus = { Done: "done", Failed: "failed" };
export class ExecutableGameFunctionResponse { constructor(status, feedback) { this.status = status; this.feedback = feedback; } }
export class GameAgent {
  constructor(_key, o) { this.workers = o.workers; }
  async init() {}
  async step() {
    const f = this.workers[0].functions.find((x) => x.name === "agent402_call");
    const out = await f.executable({ slug: "search", params: JSON.stringify({ q: "x402" }) }, () => {});
    appendFileSync(process.env.TRANSCRIPT, JSON.stringify({ api: "game", out }) + "\\n");
  }
}
`);
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const CREDITS_KEY = `a402_${"k".repeat(43)}`;
  writeFileSync(join(run, "preload.mjs"), `
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const tools = [["search", false, "$0.009"], ["answer", false, "$0.02"], ["hash", true, "$0.001"]];
const pricing = { endpoints: tools.map(([slug, computePayable, price]) => ({ slug, path: "/api/" + slug, method: "POST", price, computePayable, name: slug, category: "test", description: "The " + slug + " tool." })) };
const spec = { paths: Object.fromEntries(tools.map(([slug]) => ["/api/" + slug, { post: { operationId: slug, summary: slug, requestBody: { content: { "application/json": { schema: { type: "object", properties: { q: { type: "string" }, text: { type: "string" } } } } } } } }])) };
const seen = [];
globalThis.__seen = seen;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const h = new Headers(input instanceof Request ? input.headers : init.headers);
  seen.push(url.host + url.pathname);
  if (url.host !== "agent402.tools") throw new TypeError("fetch failed: " + url.host + " is not the catalog host");
  if (url.pathname === "/api/pricing") return json(200, pricing);
  if (url.pathname === "/openapi.json") return json(200, spec);
  if (url.pathname === "/api/hash") return json(400, { error: "text is required", code: "invalid_input" });
  const row = pricing.endpoints.find((e) => e.path === url.pathname);
  if (!row) return json(404, { error: "not found" });
  const amount = String(Math.round(Number(row.price.slice(1)) * 1e6));
  const required = { x402Version: 2, error: "Payment required", resource: { url: url.href }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: "${USDC}", amount, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
  const challenge = { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") };
  if (h.get("authorization") === "Bearer ${CREDITS_KEY}") return json(200, { tool: row.slug, results: [], next: null }, { "x-credits-balance": "4.9" });
  if (h.get("payment-signature")) return json(402, { reason: "insufficient-funds", retry: "fund-wallet", hint: "the paying wallet holds less of the asset than this call costs (" + row.price + ") on Base.", needs: { network: "eip155:8453", asset: "${USDC}", amount, usd: Number(row.price.slice(1)) } }, challenge);
  return json(402, required, challenge);
};
`);
  /** The first fenced js block under a README heading. */
  const blockUnder = (text, heading) => {
    const at = text.indexOf(`\n## ${heading}\n`);
    const m = at < 0 ? null : /```(?:js|ts)\n([\s\S]*?)```/.exec(text.slice(at));
    return m ? m[1] : null;
  };
  /** The README's main loop paid from a wallet: its toolkit line replaced by
   *  the README's own wallet block. */
  const walletLoopOf = (text, heading) => {
    const main = blockUnder(text, heading) || "";
    const at = text.indexOf("**Paying from a wallet instead?**");
    const m = at < 0 ? null : /```(?:js|ts)\n([\s\S]*?)```/.exec(text.slice(at));
    return m ? main.replace(/^const \{ tools, \w+ \} = await agent402\w+\(.*creditsKey.*\);\n/m, () => m[1]) : null;
  };
  const { generatePrivateKey } = await import("viem/accounts");
  const runBlock = (label, code, creditsKey = "") => {
    const transcript = join(run, `${label}.jsonl`);
    writeFileSync(transcript, "");
    // The loops are TypeScript a strict project compiles; node strips the types.
    writeFileSync(join(run, `${label}.mts`), code);
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--import", "./preload.mjs", `${label}.mts`], { cwd: run, encoding: "utf8", timeout: 60_000, env: { ...process.env, TRANSCRIPT: transcript, AGENT_KEY: generatePrivateKey(), AGENT402_CREDITS_KEY: creditsKey, OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" } });
    const turns = readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", turns };
  };
  const errorIn = (text) => { try { const j = JSON.parse(text); return j?.ok === false ? j.error : null; } catch { return null; } };

  {
    const readme = read("adapters/openai-tools/README.md");
    const card = blockUnder(readme, "Use with `chat.completions`");
    ok(!!card && /creditsKey: process\.env\.AGENT402_CREDITS_KEY/.test(card) && !/AGENT_KEY|x402/.test(card.replace(/content: "[^"]*"/g, "")), "function-calling README: the main loop is paid by a credits key and needs no wallet");
    const cr = runBlock("chat-card", card || "", CREDITS_KEY);
    const paidMsg = cr.turns.find((t) => t.api === "chat" && t.turn === 2)?.messages.find((m) => m.role === "tool");
    ok(cr.status === 0 && /DONE chat/.test(cr.stdout) && paidMsg?.content === JSON.stringify({ tool: "search", results: [], next: null }), `function-calling README: the main loop, run as written with a credits key and no wallet, buys the search and ends with the model's answer (exit ${cr.status}, ${paidMsg?.content?.slice(0, 80)}${cr.status ? cr.stderr.slice(0, 300) : ""})`);
    const chat = walletLoopOf(readme, "Use with `chat.completions`");
    ok(!!chat && /toolMessages\(msg\)/.test(chat) && !/JSON\.parse\(call\.function\.arguments\)/.test(chat), "function-calling README: the chat.completions loop uses the loop helper");
    const r = runBlock("chat", chat || "");
    const second = r.turns.find((t) => t.api === "chat" && t.turn === 2);
    const toolMsgs = (second?.messages || []).filter((m) => m.role === "tool");
    const errs = toolMsgs.map((m) => errorIn(m.content));
    ok(r.status === 0 && /DONE chat/.test(r.stdout), `function-calling README: the chat.completions loop, run as written with an unfunded wallet, ends with the model's answer (exit ${r.status}${r.status ? `: ${r.stderr.slice(0, 300)}` : ""})`);
    ok(toolMsgs.length === 2 && toolMsgs[0].tool_call_id === "call_1" && errs[0]?.code === "INSUFFICIENT_FUNDS" && errs[0].status === 402 && errs[0].paid === false && /fund/i.test(errs[0].nextStep) && errs[0].needs?.usd === 0.009,
      `function-calling README: the unfunded call reached the model as a structured error (${JSON.stringify(errs[0])?.slice(0, 160)})`);
    ok(toolMsgs[1]?.tool_call_id === "call_2" && errs[1]?.code === "BAD_INPUT" && /not valid JSON/.test(errs[1].message), `function-calling README: arguments that are not JSON are that call's error, and nothing was called (${errs[1]?.code})`);

    const responses = blockUnder(readme, "Use with the Responses API");
    ok(!!responses && /tools: responsesTools/.test(responses) && !/assistants\.create/.test(readme), "function-calling README: the Responses API section passes responsesTools, and names no assistants.create");
    const rr = runBlock("responses", responses || "");
    const first = rr.turns.find((t) => t.api === "responses" && t.turn === 1);
    const next = rr.turns.find((t) => t.api === "responses" && t.turn === 2);
    const flat = first?.tools?.[0];
    ok(rr.status === 0 && /DONE responses/.test(rr.stdout), `function-calling README: the Responses loop, run as written, ends with the model's answer (exit ${rr.status}${rr.status ? `: ${rr.stderr.slice(0, 300)}` : ""})`);
    ok(flat && flat.type === "function" && flat.name === "hash" && flat.function === undefined && flat.parameters?.type === "object" && flat.strict === false && typeof flat.description === "string", `function-calling README: responses.create received flat function tools (${JSON.stringify(flat)?.slice(0, 120)})`);
    const output = (next?.input || []).find((i) => i.type === "function_call_output");
    ok(output?.call_id === "call_9" && errorIn(output.output)?.code === "BAD_INPUT" && /text is required/.test(errorIn(output.output).message) && next.input.some((i) => i.type === "function_call"), `function-calling README: a refused input is the function_call_output the model reads (${errorIn(output?.output || "")?.code})`);

    // Control: the loop as the README had it, on the same script.
    const before = (chat || "").replace("const { tools, toolMessages }", "const { tools, execute }").replace(/  \/\/ Runs every function call[\s\S]*?toolMessages\(msg\)\)\);\n/, `  for (const call of msg.tool_calls) {\n    const result = await execute(call.function.name, JSON.parse(call.function.arguments));\n    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });\n  }\n`);
    const c = runBlock("chat-before", before);
    ok(before !== chat && c.status !== 0 && /InsufficientFundsError/.test(c.stderr) && !/DONE chat/.test(c.stdout), `control: the loop with the runner called bare stops with an uncaught InsufficientFundsError (exit ${c.status})`);
  }
  {
    const readme = read("adapters/anthropic-tools/README.md");
    const card = blockUnder(readme, "Use with the Messages API");
    ok(!!card && /creditsKey: process\.env\.AGENT402_CREDITS_KEY/.test(card) && !/AGENT_KEY|x402/.test(card.replace(/content: "[^"]*"/g, "")), "messages-tools README: the main loop is paid by a credits key and needs no wallet");
    const cr = runBlock("messages-card", card || "", CREDITS_KEY);
    const paidBlocks = cr.turns.find((t) => t.api === "messages" && t.turn === 2)?.messages.at(-1).content || [];
    ok(cr.status === 0 && /DONE messages/.test(cr.stdout) && paidBlocks.length === 2 && paidBlocks.every((b) => !b.is_error && /"next":null/.test(b.content)), `messages-tools README: the main loop, run as written with a credits key and no wallet, buys both tools and ends with the model's answer (exit ${cr.status}${cr.status ? `: ${cr.stderr.slice(0, 300)}` : ""})`);
    const loop = walletLoopOf(readme, "Use with the Messages API");
    ok(!!loop && /toolResults\(res\)/.test(loop), "messages-tools README: the Messages API loop uses the loop helper");
    const r = runBlock("messages", loop || "");
    const second = r.turns.find((t) => t.api === "messages" && t.turn === 2);
    const results = second?.messages?.at(-1)?.content || [];
    const errs = Array.isArray(results) ? results.map((b) => errorIn(b.content)) : [];
    ok(r.status === 0 && /DONE messages/.test(r.stdout), `messages-tools README: the loop, run as written with an unfunded wallet, ends with the model's answer (exit ${r.status}${r.status ? `: ${r.stderr.slice(0, 300)}` : ""})`);
    ok(results.length === 2 && results.every((b) => b.type === "tool_result" && b.is_error === true) && results[0].tool_use_id === "toolu_1" && results[1].tool_use_id === "toolu_2" && errs.every((e) => e?.code === "INSUFFICIENT_FUNDS" && e.status === 402 && e.reason === "insufficient-funds") && errs[1].needs?.usd === 0.02,
      `messages-tools README: each unfunded call is a tool_result with is_error and a structured error (${errs.map((e) => e?.code).join(", ")})`);
    const before = (loop || "").replace("const { tools, toolResults }", "const { tools, execute }").replace(/  \/\/ Runs every tool_use block[\s\S]*?const results = await toolResults\(res\);\n  if \(!results\.length\) \{([^\n]*)\}\n/, (_m, body) => `  const uses = res.content.filter((b) => b.type === "tool_use");\n  if (!uses.length) {${body}}\n  const results = [];\n  for (const b of uses) results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(await execute(b.name, b.input)) });\n`);
    const c = runBlock("messages-before", before);
    ok(before !== loop && c.status !== 0 && /InsufficientFundsError/.test(c.stderr), `control: the loop with the runner called bare stops with an uncaught InsufficientFundsError (exit ${c.status})`);
  }

  for (const [a, api] of [["agentkit", "agentkit"], ["virtuals-game", "game"]]) {
    const code = blockUnder(read(`adapters/${a}/README.md`), "Paid tools by card: a credits key");
    const r = runBlock(`card-${api}`, code || "", CREDITS_KEY);
    const step = JSON.stringify(r.turns.find((t) => t.api === api)?.out ?? null);
    ok(r.status === 0 && /creditsKey: process\.env\.AGENT402_CREDITS_KEY/.test(code || "") && /next[\\":]+null/.test(step), `${name(a)} README: the card-only agent, run as written, buys the search with the credits key (exit ${r.status}, ${step.slice(0, 100)}${r.status ? r.stderr.slice(0, 400) : ""})`);
  }

  // The same loops compile as written under strict, against the shapes the
  // two SDKs type (an untyped message list, a bare process.env key and a
  // response's own items pushed back as input are what strict refuses).
  {
    const stubTypes = (pkg, body) => { const p = join(nm, ...pkg.split("/")); mkdirSync(p, { recursive: true }); writeFileSync(join(p, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0-stub", type: "module", main: "index.js", types: "index.d.ts" })); writeFileSync(join(p, "index.js"), ""); writeFileSync(join(p, "index.d.ts"), body); };
    stubTypes("openai", `
type FunctionCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: (FunctionCall | { id: string; type: "custom"; custom: { name: string; input: string } })[] };
type FunctionTool = { type: "function"; function: { name: string; description?: string; parameters?: Record<string, unknown>; strict?: boolean | null } };
type OutputItem = { type: "function_call"; call_id: string; name: string; arguments: string } | { type: "message"; role: "assistant"; content: unknown[] } | { type: "output_only"; status: "partial" };
declare class OpenAI {
  chat: { completions: { create(p: { model: string; messages: OpenAI.ChatCompletionMessageParam[]; tools?: FunctionTool[] }): Promise<{ choices: { message: AssistantMessage }[] }> } };
  responses: { create(p: { model: string; input: OpenAI.Responses.ResponseInput; tools?: { type: "function"; name: string; parameters: Record<string, unknown> | null; strict: boolean | null; description?: string | null }[] }): Promise<{ output: OutputItem[]; output_text: string }> };
}
declare namespace OpenAI {
  type ChatCompletionMessageParam = { role: "user" | "system"; content: string } | AssistantMessage | { role: "tool"; tool_call_id: string; content: string };
  namespace Responses {
    type ResponseInputItem = { role: "user"; content: string } | { type: "function_call"; call_id: string; name: string; arguments: string } | { type: "message"; role: "assistant"; content: unknown[] } | { type: "output_only"; status: "completed" } | { type: "function_call_output"; call_id: string; output: string };
    type ResponseInput = ResponseInputItem[];
  }
}
export default OpenAI;
`);
    stubTypes("@anthropic-ai/sdk", `
type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
declare class Anthropic {
  messages: { create(p: { model: string; max_tokens: number; tools?: { name: string; description?: string; input_schema: { type: "object"; properties?: unknown; required?: string[] | null; [k: string]: unknown } }[]; messages: Anthropic.MessageParam[] }): Promise<{ content: Block[] }> };
}
declare namespace Anthropic {
  type MessageParam = { role: "user" | "assistant"; content: string | (Block | { type: "tool_result"; tool_use_id: string; content?: string; is_error?: boolean })[] };
}
export default Anthropic;
`);
    const loops = {
      "readme-chat.ts": blockUnder(read("adapters/openai-tools/README.md"), "Use with `chat.completions`"),
      "readme-responses.ts": blockUnder(read("adapters/openai-tools/README.md"), "Use with the Responses API"),
      "readme-messages.ts": blockUnder(read("adapters/anthropic-tools/README.md"), "Use with the Messages API"),
      "readme-chat-wallet.ts": walletLoopOf(read("adapters/openai-tools/README.md"), "Use with `chat.completions`"),
      "readme-messages-wallet.ts": walletLoopOf(read("adapters/anthropic-tools/README.md"), "Use with the Messages API"),
    };
    for (const [f, code] of Object.entries(loops)) {
      writeFileSync(join(tmp, f), code || "export const missing: number = 'no block';\n");
      const r = compile(f.replace(/\W/g, "_"), [f]);
      ok(r.status === 0 && r.errors.length === 0, `strict: the README's own loop (${f}) compiles as written${r.errors.length ? `:\n  ${r.errors.slice(0, 4).join("\n  ")}` : ""}`);
      const plain = `plain-${f}`;
      writeFileSync(join(tmp, plain), (code || "").replace(/ as `0x\$\{string\}`/, "").replace(/const (messages|input): [\w.[\]]+ =/, "const $1 =").replace(/\(res\.output as [\w.[\]]+\)/, "res.output"));
      const c = compile(plain.replace(/\W/g, "_"), [plain]);
      ok(c.status !== 0 && c.errors.length > 0, `strict: control: ${f} without its types does not (${c.errors[0]?.slice(0, 140)})`);
    }
    // The spec and receipt examples: they compile as written, and a receipt is
    // typed (a field read as the wrong type does not compile).
    for (const a of [...STANDALONE, ...TOOL_LISTS]) {
      for (const heading of ["Framework-agnostic specs", "Signed receipts"]) {
        if (TOOL_LISTS.includes(a) && heading !== "Signed receipts") continue;
        const code = blockUnder(read(`adapters/${a}/README.md`), heading);
        const f = `readme-${a}-${heading.split(" ")[0].toLowerCase()}.ts`;
        writeFileSync(join(tmp, f), code || "export const missing: number = 'no block';\n");
        const r = compile(f.replace(/\W/g, "_"), [f]);
        ok(r.status === 0 && r.errors.length === 0, `strict: ${name(a)} README: "${heading}" compiles as written${r.errors.length ? `:\n  ${r.errors.slice(0, 4).join("\n  ")}` : ""}`);
        if (heading !== "Signed receipts") continue;
        const typed = (type) => `${code}\nexport const typed: ${type} = receipt;\n`;
        writeFileSync(join(tmp, `typed-${f}`), typed("string | null")); writeFileSync(join(tmp, `mistyped-${f}`), typed("number"));
        ok(/slug: "dns-lookup"|"dns-lookup"/.test(code || "") && !/"hash"/.test(code || "") && compile(`typed_${f.replace(/\W/g, "_")}`, [`typed-${f}`]).errors.length === 0 && compile(`mistyped_${f.replace(/\W/g, "_")}`, [`mistyped-${f}`]).errors.length === 1, `strict: ${name(a)} README: the receipt example calls a paid tool, and its receipt is typed string | null`);
        ok(/`receipt` is null when nothing was paid/.test(read(`adapters/${a}/README.md`)), `${name(a)} README: says when a receipt is null`);
      }
    }
    writeFileSync(join(tmp, "specs.ts"), STANDALONE.map((a, i) => `import { agent402ToolSpec as one${i}, agent402ToolSpecs as all${i} } from "${name(a)}";
export async function run${i}(): Promise<(string | null)[]> {
  const soft = await one${i}("agent402_call", { withReceipt: true, returnErrors: true }).execute({ slug: "dns-lookup", params: {} });
  if ("ok" in soft) return [soft.error.nextStep];
  const call = all${i}({ withReceipt: true }).find((s) => s.name === "agent402_call");
  const listed = call ? (await call.execute({ slug: "dns-lookup" })) : null;
  const plain: unknown = await one${i}("agent402_find").execute({ query: "x" });
  return [soft.receipt, listed && typeof listed === "object" && "receipt" in listed ? String(listed.receipt) : null, String(plain)];
}`).join("\n"));
    const sp = compile("specs", ["specs.ts"]);
    ok(sp.errors.length === 0, `strict: agent402ToolSpec() and agent402ToolSpecs() type the receipt and the error object${sp.errors.length ? `: ${sp.errors.slice(0, 3).join(" | ")}` : ""}`);
    writeFileSync(join(tmp, "specs-bad.ts"), `import { agent402ToolSpec } from "agent402-stream-tools";\nexport const s = agent402ToolSpec("agent402_cal");\n`);
    ok(compile("specs-bad", ["specs-bad.ts"]).errors.length > 0, "strict: control: a name that is not one of the four does not compile");
    // The mock transport for a test that spends nothing: it compiles, and it
    // runs with the network cut and a key in the environment that stays unread.
    {
      const code = blockUnder(read("client/README.md"), "Test without spending");
      writeFileSync(join(tmp, "readme-mock.ts"), code || "export const missing: number = 'no block';\n");
      const m = compile("readme-mock", ["readme-mock.ts"]);
      writeFileSync(join(tmp, "no-network.mjs"), `const own = globalThis.fetch;\nglobalThis.fetch = async (u, i) => { if (String(u).startsWith("data:")) return own(u, i); console.log("NETWORK " + u); throw new TypeError("no network in this test"); };\n`);
      writeFileSync(join(tmp, "readme-mock.mjs"), code || "process.exit(9);\n");
      const r = spawnSync(process.execPath, ["--import", "./no-network.mjs", "readme-mock.mjs"], { cwd: tmp, encoding: "utf8", timeout: 60_000, env: { ...process.env, AGENT402_CREDITS_KEY: `a402_${"z".repeat(40)}` } });
      ok(m.errors.length === 0 && r.status === 0 && /title: 'x402'/.test(r.stdout) && !/NETWORK/.test(r.stdout), `client README: the mock transport compiles under strict and answers with no network and no payment (exit ${r.status}: ${(m.errors[0] || r.stderr || r.stdout).slice(0, 300)})`);
      const kinds = `import { Agent402 } from "agent402-client";
const out = [];
for (const status of [400, 500, 402]) {
  const a = new Agent402({ creditsKey: null, fetchImpl: async (u) => new Response(JSON.stringify(String(u).endsWith("/api/pricing") ? { endpoints: [{ slug: "search", path: "/api/search", method: "POST", price: "$0.01", computePayable: false }] } : { error: "x" }), { status: String(u).endsWith("/api/pricing") ? 200 : status, headers: { "content-type": "application/json" } }) });
  try { await a.call("search", {}); out.push("answered"); } catch (e) { out.push(e.name); }
}
console.log(out.join());
`;
      writeFileSync(join(tmp, "mock-errors.mjs"), kinds);
      const k = spawnSync(process.execPath, ["mock-errors.mjs"], { cwd: tmp, encoding: "utf8", timeout: 60_000 });
      ok(k.stdout.trim() === "BadInputError,ServerError,WalletRequiredError", `client README: a status returned from the mock is the error it names (${k.stdout.trim() || k.stderr.slice(0, 200)})`);
    }
    // A viem account is a Gateway signer as it is.
    writeFileSync(join(tmp, "gateway.ts"), `import { Agent402, normalizeEvmKey } from "agent402-client";\nimport { privateKeyToAccount } from "viem/accounts";\nconst signer = privateKeyToAccount(normalizeEvmKey(process.env.AGENT_KEY));\nexport const a = new Agent402({ gateway: { signer }, maxPerCallUsd: 0.05 });\n`);
    const g = compile("gateway", ["gateway.ts"]);
    ok(g.status === 0 && g.errors.length === 0, `strict: a viem account is assignable to gateway.signer${g.errors.length ? `: ${g.errors[0]}` : ""}`);
    writeFileSync(join(tmp, "gateway-bad.ts"), `import { Agent402 } from "agent402-client";\nexport const a = new Agent402({ gateway: { signer: { address: "0x1" } } });\n`);
    ok(compile("gateway-bad", ["gateway-bad.ts"]).errors.length > 0, "strict: control: an object that signs nothing is not");
    const quick = blockUnder(read("adapters/ai-sdk/README.md"), "Quickstart");
    ok(/import \{ generateText, stepCountIs \} from "ai";/.test(quick || "") && /stopWhen: stepCountIs\(\d+\)/.test(quick || ""), "stream-tools README: the quickstart sets a step limit, so the model answers after the tool call");
  }

  // ----------------------------------------------------------- 3. CommonJS
  {
    const cjs = join(tmp, "cjs");
    const cnm = join(cjs, "node_modules");
    mkdirSync(cnm, { recursive: true });
    writeFileSync(join(cjs, "package.json"), JSON.stringify({ name: "cjs-consumer", private: true }));
    symlinkSync(join(ROOT, "client"), join(cnm, "agent402-client"));
    for (const a of ADAPTERS) {
      const dir = join(cnm, name(a));
      mkdirSync(dir, { recursive: true });
      for (const f of pkgOf(`adapters/${a}`).files.filter((x) => x.endsWith(".js")).concat("package.json")) cpSync(join(ROOT, "adapters", a, f), join(dir, f));
    }
    const names = ["agent402-client", ...ADAPTERS.map(name)];
    writeFileSync(join(cjs, "load.cjs"), `
const names = ${JSON.stringify(names)};
(async () => {
  const out = {};
  for (const n of names) {
    const row = out[n] = {};
    try { const m = require(n); row.require = typeof m.Agent402Error === "function" && Object.keys(m).length > 3; } catch (e) { row.require = String(e && e.code || e); }
    try { const m = await import(n); row.import = typeof m.Agent402Error === "function"; } catch (e) { row.import = String(e && e.code || e); }
  }
  console.log(JSON.stringify(out));
})();
`);
    const r = spawnSync(process.execPath, ["load.cjs"], { cwd: cjs, encoding: "utf8", timeout: 60_000 });
    let out = {};
    try { out = childJson(r.stdout); } catch { /* reported below */ }
    for (const n of names) ok(out[n]?.require === true && out[n]?.import === true, `CommonJS: require("${n}") and import("${n}") load it on Node ${process.versions.node} (${JSON.stringify(out[n] ?? r.stderr.slice(0, 200))})`);
    ok(Number(process.versions.node.split(".")[0]) >= 22, "this Node is one the packages support (22 or later)");
    for (const [dir, n] of [["client", "agent402-client"], ...ADAPTERS.map((a) => [`adapters/${a}`, name(a)])]) {
      const text = read(`${dir}/README.md`);
      ok(text.includes(`\`require("${n}")\` works on Node.js 22.12 and later`) && text.includes(`\`await import("${n}")\``), `${n} README: says how to load it from CommonJS`);
      ok(pkgOf(dir).type === "module" && pkgOf(dir).engines?.node === ">=22", `${n}: is an ES module for Node 22 or later, as its README says`);
    }
  }

  // ------------------------------------------- 4. the table and the READMEs
  {
    const heading = "## Which package for which framework";
    const tableOf = (text) => {
      const lines = text.split("\n");
      const from = lines.findIndex((l, i) => i > lines.indexOf(heading) && lines.indexOf(heading) >= 0 && l.startsWith("| "));
      if (from < 0) return [];
      const to = lines.findIndex((l, i) => i > from && !l.startsWith("|"));
      return lines.slice(from + 2, to < 0 ? undefined : to);
    };
    const client = tableOf(read("client/README.md"));
    const root = tableOf(read("README.md"));
    ok(client.length >= 14 && JSON.stringify(client) === JSON.stringify(root), `the package table is in the client README and the repository README, row for row (${client.length} rows)`);
    const rowOf = (n, registry = "npm") => client.find((l) => l.split("|")[2].includes(`\`${n}\``) && (registry === "pypi") === /PyPI/.test(l.split("|")[2]));
    for (const a of ADAPTERS) {
      const pkg = pkgOf(`adapters/${a}`);
      const row = rowOf(pkg.name);
      const text = read(`adapters/${a}/README.md`);
      ok(!!row, `table: a row for ${pkg.name}`);
      const renamed = PACKAGE_RENAMES.find((r) => r.registry === "npm" && r.name === pkg.name);
      ok(row && (renamed ? row.includes(`formerly \`${renamed.old}\``) : !/formerly/.test(row)), `table: ${pkg.name} carries its earlier name (${renamed?.old ?? "none"})`);
      const fw = FRAMEWORK[a];
      if (fw) {
        const range = pkg.peerDependencies?.[fw];
        ok(typeof range === "string" && row?.includes(`\`${fw}\` \`${range}\``), `table: ${pkg.name} names ${fw} ${range}, its peerDependencies range`);
        ok(text.includes(`\`${fw}\` \`${range}\``), `${pkg.name} README: states the supported ${fw} range (${range})`);
      } else ok(!Object.keys(pkg.peerDependencies || {}).some((p) => /openai|anthropic|elizaos/.test(p)), `table: ${pkg.name} has no framework peer, as its row says`);
      for (const [peer, range] of Object.entries(pkg.peerDependencies || {})) if (peer === "zod" || peer.startsWith("@x402/")) ok(text.includes(`\`${range}\``), `${pkg.name} README: states the ${peer} range (${range})`);
      // The first paragraph says what the main export gives.
      const firstPara = text.split("\n\n")[1] || "";
      ok(/the package table\]\(https:\/\/github\.com\/MikeyPetrillo\/Agent402\/blob\/main\/client\/README\.md#which-package-for-which-framework\)/.test(firstPara) && (SHAPED.includes(a) ? /exports no `agent402Tools`/.test(firstPara) : /resolves to (an object|an array)/.test(firstPara) && /a function of the same name resolves to/.test(firstPara)),
        `${pkg.name} README: its first paragraph says what the main export gives and that the same name differs elsewhere`);
      for (const code of ["INSUFFICIENT_FUNDS", "PAYMENT_SETUP_REQUIRED", "BAD_INPUT", "UNKNOWN_TOOL", "SERVER_ERROR"]) if (!text.includes(`\`${code}\``)) ok(false, `${pkg.name} README: names the code ${code}`);
      ok(/When a call fails/.test(text), `${pkg.name} README: has a "When a call fails" section`);
      // Every payment package a snippet imports has an install line.
      const imported = new Set([...text.matchAll(/from "((?:@x402\/[a-z]+)|viem|mppx)(?:\/[^"]*)?"/g)].map((m) => m[1]));
      const installs = [...text.matchAll(/(?:npm install|bun add|optional peers|`npm install)([^\n]*)/g)].map((m) => m[1]).join(" ") + " " + [...text.matchAll(/needs ([^)\n]*)\)/g)].map((m) => m[1]).join(" ");
      const missing = [...imported].filter((p) => !installs.includes(p));
      ok(missing.length === 0, `${pkg.name} README: every payment package its snippets import is in an install line (${missing.join(", ") || [...imported].join(", ") || "none imported"})`);
    }
    for (const a of TOOL_LISTS) {
      const text = read(`adapters/${a}/README.md`);
      ok(/onDroppedSlug: "throw"/.test(text) && /`dropped`/.test(text) && /returnErrors: true/.test(text), `${name(a)} README: documents the left-out slug warning and returnErrors`);
    }
    for (const a of STANDALONE) {
      const text = read(`adapters/${a}/README.md`);
      ok(/npm install @x402\/fetch @x402\/core @x402\/evm viem/.test(text) && /const payFetch = wrapFetchWithPayment\(fetch, payClient\);/.test(text) && /npm install mppx viem/.test(text) && /returnErrors: true/.test(text) && /`free: true`/.test(text),
        `${name(a)} README: the paid path has its install line and defines payFetch and payClient; returnErrors and free are documented`);
    }
    // One settings table, the same in every package README.
    const settingsOf = (f) => /<!-- settings table: the same in every Agent402 package README -->\n([\s\S]*?)\n<!-- \/settings table -->/.exec(read(f))?.[1];
    const table = settingsOf("client/README.md");
    ok(/AGENT402_MAX_USD_PER_DAY/.test(table || ""), "client README: has the settings table");
    for (const f of [...ADAPTERS.map((a) => `adapters/${a}/README.md`), "adapters/langchain-py/README.md", "adapters/virtuals-game-py/README.md", "openclaw/README.md", "mcp/README.md"]) ok(settingsOf(f) === table, `${f}: carries the same settings table`);
    // Card first: the first example that pays in every adapter README uses the credits key.
    for (const a of ADAPTERS) {
      const text = read(`adapters/${a}/README.md`);
      const card = text.indexOf("AGENT402_CREDITS_KEY"), wallet = text.search(/AGENT_KEY|AGENT402_WALLET_KEY|CDP_WALLET_SECRET/);
      ok(card >= 0 && (wallet < 0 || card < wallet), `${name(a)} README: the credits key comes before the wallet`);
    }
    const pyLangchain = rowOf("agent402-structured-tools", "pypi");
    ok(pyLangchain && /formerly `agent402-langchain` on PyPI/.test(pyLangchain) && !!rowOf("agent402-worker-functions", "pypi") && !!rowOf("agent402-model-provider") && /formerly `agent402-openclaw`/.test(rowOf("agent402-model-provider")), "table: the two Python packages and the model provider have rows");
    const c = read("client/README.md");
    ok(/\*\*Free or paid\?\*\*/.test(c) && /`computePayable`/.test(c) && /\*\*An empty wallet\.\*\*/.test(c) && /There is no free way to get a real receipt/.test(c) && /agent402-receipt-verify/.test(c) && /the wallet must already\s+hold the call's price/.test(c),
      "client README: says what free means in find(), what an empty wallet gets, that no receipt is free, and what the first-call allowance needs");
    for (const code of Object.values((await import("../client/errors.js")).ERROR_CODES)) if (!c.includes(`\`${code}\``)) ok(false, `client README: names the code ${code}`);
    ok(true, "client README: names every error code");
  }
} catch (e) {
  fail++;
  console.error(`FAIL - the suite threw: ${e?.stack || e}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\ntest-package-usage: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
