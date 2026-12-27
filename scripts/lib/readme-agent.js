// Runs the card-only agent example of a framework adapter's README, as it is
// written, against the real framework with a scripted model:
//   - the framework's packages are installed (exact versions, no lifecycle
//     scripts) into a scratch folder with this tree's adapter and client;
//   - every request the example makes is answered inside the process: the model
//     asks for one paid tool and then answers, and the service takes a credits
//     key and nothing else, so an example that needed a wallet would fail;
//   - the answer the tool gives holds a null, and the model has to receive it.
// AGENT402_README_AGENT_DIR=<folder> reuses installs kept in <folder>/<adapter>.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const KEY = `a402_${"k".repeat(43)}`;

/** Per adapter: the README heading its example is under, what it installs, and
 *  the one replacement a run needs (a model host that signs its requests
 *  cannot be answered by a script, so that example gets a scripted host). */
export const README_AGENTS = {
  "ai-sdk": { heading: "Quickstart", install: ["ai@7.1.20", "@ai-sdk/openai@4.0.144", "zod@4.6.7"] },
  langchain: { heading: "Quickstart", install: ["langchain@1.6.14", "@langchain/core@1.5.7", "@langchain/openai@1.9.1", "zod@4.6.7"] },
  "openai-agents": { heading: "Quickstart", install: ["@openai/agents@0.25.0", "zod@4.6.7"] },
  "google-adk": { heading: "Quickstart", install: ["@google/adk@2.7.0", "zod@4.6.7"] },
  llamaindex: { heading: "Use with an agent workflow", install: ["llamaindex@0.12.1", "@llamaindex/workflow@1.1.24", "@llamaindex/openai@0.4.22", "zod@4.6.7"] },
  strands: { heading: "Use", install: ["@strands-agents/sdk@1.30.0", "openai@6.45.0", "zod@4.6.7"], replace: [/new Agent\(\{ tools \}\)/, `new Agent({ tools, model: new (await import("@strands-agents/sdk/models/openai")).OpenAIModel({ api: "chat", modelId: "scripted", apiKey: "x" }) })`] },
};

/** The first fenced code block under a README heading. */
export function readmeBlock(text, heading) {
  const at = text.indexOf(`\n## ${heading}\n`);
  const m = at < 0 ? null : /```(?:js|ts)\n([\s\S]*?)```/.exec(text.slice(at));
  return m ? m[1] : null;
}

// Answers every fetch of the example's process and logs what was asked.
const PRELOAD = `
import { appendFileSync } from "node:fs";
const log = (x) => appendFileSync(process.env.TRANSCRIPT, JSON.stringify(x) + "\\n");
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const sse = (events) => new Response(events.map((e) => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\\n\\n").join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const DONE = "DONE the protocol pays for web requests";
const input = { q: "x402 payment protocol" };
const ANSWER = { query: input.q, results: [{ title: "x402", url: "https://example.com", published: null }], next: null };
// The tool a listed set offers for a paid search, with its arguments.
const pick = (names) => names.includes("agent402_call") ? ["agent402_call", { slug: "search", params: input }] : names.includes("search") ? ["search", input] : ["catalog_call", { slug: "search", params: input }];
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
globalThis.fetch = async (target, init = {}) => {
  const req = target instanceof Request ? target : null;
  const url = new URL(String(req ? req.url : target));
  const headers = new Headers(init.headers ?? req?.headers);
  const raw = init.body ?? (req ? await req.text() : null);
  const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : raw;
  let body = null; try { body = JSON.parse(text); } catch { /* none */ }
  if (url.host === "agent402.tools") {
    log({ service: url.pathname, auth: headers.get("authorization"), signed: headers.has("payment-signature") });
    if (url.pathname === "/api/pricing") return json(200, { endpoints: [["search", "$0.009"], ["answer", "$0.02"]].map(([slug, price]) => ({ slug, path: "/api/" + slug, method: "POST", price, computePayable: false, name: slug, category: "web", description: "The " + slug + " tool." })) });
    if (url.pathname === "/openapi.json") return json(200, { paths: Object.fromEntries(["search", "answer"].map((slug) => ["/api/" + slug, { post: { operationId: slug, summary: slug, requestBody: { content: { "application/json": { schema: { type: "object", properties: { q: { type: "string" } } } } } } } }])) });
    if (url.pathname !== "/api/search") return json(404, { error: "not found" });
    if (headers.get("authorization") === "Bearer ${KEY}") return json(200, ANSWER, { "x-credits-balance": "4.991" });
    return json(402, { error: "Payment required", accepts: [] });
  }
  if (/\\/chat\\/completions$/.test(url.pathname)) {
    const seen = body.messages.filter((m) => m.role === "tool").map((m) => m.content);
    log({ model: "chat", seen });
    const [name, args] = pick((body.tools || []).map((t) => t.function.name));
    const message = seen.length ? { role: "assistant", content: DONE } : { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] };
    const finish_reason = seen.length ? "stop" : "tool_calls";
    const id = { id: "x" + seen.length, created: 1, model: "scripted" };
    if (!body.stream) return json(200, { ...id, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage });
    const chunk = { ...id, object: "chat.completion.chunk" };
    return sse([{ ...chunk, choices: [{ index: 0, delta: { ...message, tool_calls: message.tool_calls?.map((c, index) => ({ index, ...c })) }, finish_reason: null }] }, { ...chunk, choices: [{ index: 0, delta: {}, finish_reason }], usage }, "[DONE]"]);
  }
  if (/\\/responses$/.test(url.pathname)) {
    const seen = (Array.isArray(body.input) ? body.input : []).filter((m) => m.type === "function_call_output").map((m) => m.output);
    log({ model: "responses", seen });
    const [name, args] = pick((body.tools || []).map((t) => t.name));
    const output = seen.length ? [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: DONE, annotations: [] }] }] : [{ type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: JSON.stringify(args), status: "completed" }];
    return json(200, { id: "resp_1", object: "response", created_at: 1, model: "scripted", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
  }
  if (/[Gg]enerateContent$/.test(url.pathname)) {
    const seen = (body.contents || []).flatMap((c) => c.parts || []).filter((p) => p.functionResponse).map((p) => p.functionResponse.response);
    log({ model: "generateContent", seen });
    const [name, args] = pick((body.tools || []).flatMap((t) => t.functionDeclarations || []).map((f) => f.name));
    const answer = { candidates: [{ content: { role: "model", parts: [seen.length ? { text: DONE } : { functionCall: { name, args } }] }, finishReason: "STOP", index: 0 }] };
    return /stream/.test(url.pathname) ? sse([answer]) : json(200, answer);
  }
  log({ other: url.host + url.pathname });
  return json(404, { error: { message: "no script for " + url.host } });
};
`;

/** Install, compile and run one README example. Returns what happened. */
export function runReadmeAgent(adapter) {
  const { heading, install, replace } = README_AGENTS[adapter];
  const keep = process.env.AGENT402_README_AGENT_DIR;
  const dir = keep ? join(keep, adapter) : mkdtempSync(join(tmpdir(), `a402-readme-${adapter}-`));
  mkdirSync(dir, { recursive: true });
  try {
    const nm = join(dir, "node_modules");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "readme-agent", private: true, type: "module" }));
    if (!existsSync(nm)) execFileSync("npm", ["install", "--silent", "--ignore-scripts", "--no-audit", "--no-fund", ...install, "@types/node@22"], { cwd: dir, stdio: "inherit" });
    for (const from of ["client", `adapters/${adapter}`]) {
      const pkg = JSON.parse(readFileSync(join(ROOT, from, "package.json"), "utf8"));
      const to = join(nm, pkg.name);
      rmSync(to, { recursive: true, force: true });
      mkdirSync(to, { recursive: true });
      for (const f of [...pkg.files, "package.json"]) if (existsSync(join(ROOT, from, f))) cpSync(join(ROOT, from, f), join(to, f), { recursive: true });
    }
    const code = readmeBlock(readFileSync(join(ROOT, "adapters", adapter, "README.md"), "utf8"), heading);
    if (!code) return { code: null };
    writeFileSync(join(dir, "preload.mjs"), PRELOAD);
    writeFileSync(join(dir, "example.ts"), code);
    // Compiled as written, before the one replacement a run may need.
    const require = createRequire(import.meta.url);
    const tsPkg = require.resolve("typescript/package.json");
    const tsc = join(tsPkg, "..", JSON.parse(readFileSync(tsPkg, "utf8")).bin.tsc);
    const compile = spawnSync(process.execPath, [tsc, "--noEmit", "--strict", "--skipLibCheck", "--target", "es2022", "--module", "nodenext", "--moduleResolution", "nodenext", "--types", "node", "example.ts"], { cwd: dir, encoding: "utf8" });
    const runnable = replace ? code.replace(replace[0], replace[1]) : code;
    writeFileSync(join(dir, "run.mts"), runnable);
    const transcript = join(dir, "transcript.jsonl");
    writeFileSync(transcript, "");
    const env = { PATH: process.env.PATH, HOME: dir, TRANSCRIPT: transcript, AGENT402_CREDITS_KEY: KEY, OPENAI_API_KEY: "x", GEMINI_API_KEY: "x", GOOGLE_API_KEY: "x", OPENAI_AGENTS_DISABLE_TRACING: "1" };
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--import", "./preload.mjs", "run.mts"], { cwd: dir, encoding: "utf8", timeout: 120_000, env });
    const log = readFileSync(transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const paid = log.filter((l) => l.service === "/api/search" && l.auth === `Bearer ${KEY}`);
    const seen = log.filter((l) => l.model && l.seen.length).at(-1)?.seen ?? [];
    return {
      code, replaced: !replace || runnable !== code,
      compiled: compile.status === 0, compileErrors: compile.stdout.split("\n").slice(0, 6).join("\n"),
      status: run.status, stdout: run.stdout, stderr: run.stderr,
      paidCalls: paid.length, signed: log.some((l) => l.signed), seen: JSON.stringify(seen),
    };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}
