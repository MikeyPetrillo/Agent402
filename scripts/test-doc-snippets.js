// Every code sample on the developer-docs pages is checked against the real
// API of the package it imports.
//
// Why this exists: the adapter docs (/docs/adapters/*), the integration pages,
// /quickstart and /docs/webhooks shipped samples that could not run. Option
// tables documented `categories` and `agentKey`, which no adapter reads; pages
// imported `openai-agents` and `@strands/agents` (the first an unrelated npm
// package, the second not on npm) and `OpenAIAgent` from llamaindex (not
// exported by 0.12); per-slug examples asked for wallet-only slugs on the
// free tier, where `freeOnly: true` silently drops them; meta-tool adapters
// were destructured as `{ tools, execute }` although they return an array (or,
// for the AI SDK, an object keyed by tool name); the proof-of-work header was
// shown as "<nonce>:<hash>" when the server reads "<token>:<nonce>". Every one
// of those passed every page test, because the page tests read rendered text,
// not what the text tells a developer to type.
//
// This reads the RENDERED pages from a booted server (TARGET_URL), pulls every
// <pre> block, and for each block:
//   1. every import from one of our packages names something that package
//      exports (read from the package's own source, statically: the peers are
//      optional and need not be installed here);
//   2. every import from a third-party package is a package and name we have
//      verified exist (THIRD_PARTY below - a new import must be added there,
//      after it has been checked against the published package);
//   3. agent402Tools({...}) passes only options that adapter destructures, and
//      binds the result in the shape that adapter returns (per-slug adapters
//      return { tools, execute, client }; meta-tool adapters return the tools);
//   4. a per-slug call without `freeOnly: false` names only compute-payable
//      slugs (read from /api/pricing), because the default free filter drops
//      every wallet-only slug without a word;
//   5. new Agent402({...}) passes only constructor options agent402-client has;
//   6. no unresolved {{token}} survives a guide render, and the retired forms
//      (the "<nonce>:<hash>" PoW header, `elizaos plugins add`, a route not in
//      the catalog on a wire diagram) do not come back.
//
//   FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-doc-snippets.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requestExampleOf } from "../src/openapi-request.js";
import { stripTags as stripTagsSep } from "./lib/html-text.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = (process.env.TARGET_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  FAIL", m); } };

// ---- our packages: name -> { exports, options, shape } ---------------------
function exportsOf(src) {
  const names = new Set();
  for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(",")) { const n = part.trim().split(/\s+as\s+/).pop(); if (n) names.add(n); }
  if (/^export\s+default\b/m.test(src)) names.add("default");
  return names;
}
const keysOf = (destructure) => destructure.split(",").map((p) => p.trim().split(/[=:]/)[0].trim()).filter(Boolean);
const OURS = new Map();
function addPackage(dir) {
  const pj = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
  const main = join(ROOT, dir, pj.main || "index.js");
  if (!existsSync(main)) return;
  const src = readFileSync(main, "utf8");
  const exp = exportsOf(src);
  // A re-exported module's names (export { a } from "./x.js") are covered by
  // the export-brace rule above.
  let options = null, shape = null;
  const perSlug = src.match(/export\s+async\s+function\s+agent402Tools\s*\(\s*\{([^}]*)\}/);
  const specs = src.match(/export\s+function\s+agent402ToolSpecs\s*\(\s*\{([^}]*)\}/);
  if (perSlug) { options = keysOf(perSlug[1]); shape = "per-slug"; }
  else if (specs && /export\s+async\s+function\s+agent402Tools\s*\(\s*opts\s*\)/.test(src)) { options = keysOf(specs[1]); shape = /return\s+out;/.test(src.slice(src.indexOf("function agent402Tools"))) ? "keyed" : "array"; }
  const ctor = src.match(/constructor\s*\(\s*\{([\s\S]*?)\}\s*=\s*\{\}\s*\)/);
  OURS.set(pj.name, { dir, exports: exp, options, shape, specOptions: specs ? keysOf(specs[1]) : null, ctor: ctor ? keysOf(ctor[1].replace(/\s+/g, " ")) : null });
}
// What a per-slug adapter's agent402Tools() resolves to: the list, the
// runner, the client, the slugs it left out, and for the two raw-API packages
// the loop helpers (each name is read back from the package's own source).
const RESULT_KEYS = {
  default: ["tools", "execute", "client", "dropped"],
  "agent402-function-calling": ["tools", "execute", "client", "dropped", "responsesTools", "toolMessage", "toolMessages", "functionCallOutput", "functionCallOutputs"],
  "agent402-messages-tools": ["tools", "execute", "client", "dropped", "toolResult", "toolResults"],
};
for (const d of readdirSync(join(ROOT, "adapters"))) if (existsSync(join(ROOT, "adapters", d, "package.json"))) addPackage(join("adapters", d));
for (const [pkg, keys] of Object.entries(RESULT_KEYS)) {
  if (pkg === "default") continue;
  const src = readFileSync(join(ROOT, OURS.get(pkg).dir, "index.js"), "utf8");
  for (const k of keys.filter((x) => !RESULT_KEYS.default.includes(x))) ok(new RegExp(`\\b${k}\\b`).test(src.slice(src.indexOf("export function loopHelpers("))), `control: ${pkg} loopHelpers gives "${k}"`);
}
for (const d of ["client", "tollbooth"]) addPackage(d);
ok(OURS.get("agent402-function-calling")?.shape === "per-slug" && OURS.get("agent402-structured-tools")?.shape === "array" && OURS.get("agent402-stream-tools")?.shape === "keyed",
  "control: the source reader classifies per-slug, array and keyed adapters");
ok(OURS.get("agent402-function-calling").options.join() === "baseUrl,slugs,fullCatalog,freeOnly,fetch,maxPerCallUsd,dailyLimitUsd,maxPerHostUsd,x402Client,mppClient,creditsKey,withReceipt,returnErrors,onDroppedSlug" && OURS.get("agent402-structured-tools").options.join() === "baseUrl,fetch,fetchImpl,maxPerCallUsd,dailyLimitUsd,x402Client,mppClient,creditsKey,asyncTimeoutMs,withReceipt,returnErrors",
  "control: the source reader extracts each adapter's real option names");
ok(OURS.get("agent402-client").ctor?.includes("creditsKey") && !OURS.get("agent402-client").ctor.includes("agentKey"), "control: the Agent402 constructor options are read from source");

// ---- third-party imports verified against the published packages ------------
// name -> the named imports a sample may take from it (checked by installing
// the published package and reading its exports). "*" = default import only.
const THIRD_PARTY = {
  "openai": ["default"],
  "@anthropic-ai/sdk": ["default"],
  "ai": ["generateText", "streamText", "stepCountIs", "tool"],
  "@ai-sdk/openai": ["openai"],
  "@langchain/openai": ["ChatOpenAI"],
  "@langchain/langgraph/prebuilt": ["createReactAgent"],
  "langchain": ["createAgent"],
  "llamaindex": ["tool", "FunctionTool"],
  "@llamaindex/workflow": ["agent"],
  "@llamaindex/openai": ["openai"],
  "@google/adk": ["LlmAgent", "FunctionTool"],
  "@openai/agents": ["Agent", "run", "tool"],
  "@strands-agents/sdk": ["Agent", "tool"],
  "@x402/fetch": ["wrapFetchWithPayment"],
  "@x402/core/client": ["x402Client", "x402HTTPClient"],
  "@x402/core/server": ["HTTPFacilitatorClient", "x402ResourceServer"],
  "@x402/evm/exact/client": ["registerExactEvmScheme"],
  "@x402/evm/exact/server": ["ExactEvmScheme", "registerExactEvmScheme"],
  "@x402/express": ["paymentMiddleware", "x402ResourceServer"],
  "viem/accounts": ["privateKeyToAccount", "generatePrivateKey"],
  "mppx/client": ["Fetch", "evm", "tempo", "Mppx"],
  "mppx": ["Challenge", "Credential"],
  "express": ["default"],
  "node:crypto": ["createHash", "randomBytes", "createPublicKey", "verify"],
  "node:fs/promises": ["readFile"],
  "@coinbase/agentkit": ["AgentKit", "CdpEvmWalletProvider", "ViemWalletProvider"],
  "@coinbase/cdp-sdk/x402": ["CdpX402Client"],
  "@coinbase/x402": ["createFacilitatorConfig", "facilitator"],
  "zod": ["z"],
  "@virtuals-protocol/game": ["GameAgent", "GameWorker", "GameFunction"],
};

// ---- agent402-function-calling examples use agent402Toolkit -------------------
// The package names its function agent402Toolkit (agent402Tools stays exported
// as the earlier name). Every example that imports from it, on a rendered page
// (checked per block below) and in the markdown a reader copies from (the
// READMEs, the wiki, docs/ and examples/), imports and calls agent402Toolkit.
// The other adapters export only agent402Tools, so their examples keep it.
const TOOLKIT_PKG = "agent402-function-calling";
ok(OURS.get(TOOLKIT_PKG)?.exports.has("agent402Toolkit") && OURS.get(TOOLKIT_PKG).exports.has("agent402Tools"), `control: ${TOOLKIT_PKG} exports agent402Toolkit and the earlier name`);
ok([...OURS].filter(([n, i]) => n !== TOOLKIT_PKG && i.exports.has("agent402Toolkit")).length === 0, "control: no other package exports agent402Toolkit, so its examples keep agent402Tools");
/** Each `import { ... } from "agent402-function-calling"` in a text that names agent402Tools, and each agent402Tools( call in a text that imports the package. */
function oldToolkitNames(text) {
  const out = [];
  const imp = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']agent402-function-calling["']/g)];
  for (const m of imp) if (/\bagent402Tools\b/.test(m[1])) out.push(`import { ${m[1].trim()} }`);
  if (imp.length && !/from\s*["']agent402-(?!function-calling)[a-z-]+["']/.test(text)) for (const m of text.matchAll(/\bagent402Tools\s*\(/g)) out.push(`call at ${m.index}`);
  return out;
}
ok(oldToolkitNames('import { agent402Tools } from "agent402-function-calling";').length === 1 && oldToolkitNames('import { agent402Toolkit } from "agent402-function-calling";\nawait agent402Toolkit({});').length === 0
  && oldToolkitNames('import { agent402Toolkit } from "agent402-function-calling";\nawait agent402Tools({});').length === 1, "control: the reader finds the earlier name in an import and in a call, and passes the toolkit form");
{
  const md = [];
  const walk = (dir) => {
    if (!existsSync(join(ROOT, dir))) return;
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const rel = join(dir, e.name);
      if (e.isDirectory()) walk(rel); else if (e.name.endsWith(".md")) md.push(rel);
    }
  };
  for (const d of ["wiki", "docs", "examples", "adapters", "client", "mcp", "tollbooth", "openclaw"]) walk(d);
  md.push("README.md");
  let named = 0;
  for (const f of md) {
    const text = readFileSync(join(ROOT, f), "utf8");
    if (!text.includes(TOOLKIT_PKG)) continue;
    named++;
    const bad = oldToolkitNames(text);
    ok(bad.length === 0, `${f}: ${TOOLKIT_PKG} examples use agent402Toolkit${bad.length ? ` (earlier name: ${bad.join("; ")})` : ""}`);
  }
  ok(md.length > 30 && named >= 4, `the markdown sweep read the trees (${md.length} files, ${named} name ${TOOLKIT_PKG})`);
}

// ---- pages -------------------------------------------------------------------
// Strip tags until none remain (a single pass can leave a tag formed by what
// it removed), then decode entities, &amp; last.
// Remove <script> elements without a tag regex: cut from each "<script" to the
// end of the next "</script" tag, case-insensitively.
function dropScripts(html) {
  let out = "", i = 0; const low = html.toLowerCase();
  for (;;) {
    const a = low.indexOf("<script", i); if (a < 0) return out + html.slice(i);
    out += html.slice(i, a);
    const b = low.indexOf("</script", a); if (b < 0) return out;
    const c = low.indexOf(">", b); i = c < 0 ? html.length : c + 1;
  }
}
const stripTags = (s) => stripTagsSep(s, "");
const decode = (s) => stripTags(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&hellip;/g, "…").replace(/&rarr;/g, "→").replace(/&amp;/g, "&");
const get = async (p) => { const r = await fetch(BASE + p); return { status: r.status, text: await r.text() }; };
const json = async (p) => (await fetch(BASE + p)).json();

let pricing;
try { pricing = await json("/api/pricing"); } catch (e) { console.log(`FAIL: no server at ${BASE} (${e.message})`); process.exit(1); }
const priced = new Map((pricing.endpoints || []).map((e) => [e.slug, e]));
const openapi = await json("/openapi.json");
const apiPaths = new Set(Object.keys(openapi.paths || {}));
// slug -> the input field names its OpenAPI operation declares
function inputFieldsOf(slug) {
  const e = priced.get(slug);
  if (!e) return null;
  const path = e.path || String(e.route || "").split(" ").pop();
  const op = openapi.paths?.[path]?.[String(e.method || "post").toLowerCase()];
  if (!op) return null;
  const body = requestExampleOf(op)?.schema?.properties;
  return new Set([...Object.keys(body || {}), ...(op.parameters || []).map((x) => x.name)]);
}

const { INTEGRATIONS } = await import("../src/integration-pages.js");
const { guideSlugs } = await import("../src/guides.js");
const { learnSlugs } = await import("../src/learn.js");
// The blog posts the server lists (its feed): a post whose switch is off on
// that server is not served there (src/blog.js blogPosts).
const blogSlugs = [...(await (await fetch(`${BASE}/blog.xml`)).text()).matchAll(/<link>[^<]*\/blog\/([a-z0-9-]+)<\/link>/g)].map((m) => m[1]);
const pages = [
  "/quickstart", "/integrations", "/docs/adapters", "/docs/webhooks", "/what-is-x402", "/what-is-mpp", "/playground", "/workflows", "/learn",
  ...INTEGRATIONS.map((i) => `/integrations/${i.slug}`),
  ...guideSlugs().map((s) => `/guides/${s}`),
  ...learnSlugs().map((s) => `/learn/${s}`),
  ...blogSlugs.map((s) => `/blog/${s}`),
];

let blocks = 0, imports = 0, toolCalls = 0;
for (const page of pages) {
  const { status, text } = await get(page);
  ok(status === 200, `${page} answers 200 (got ${status})`);
  if (status !== 200) continue;
  const body = decode(dropScripts(text));
  ok(!/\{\{(?:price|amount|routerTiers|routingProof)[^}]*\}\}/.test(body), `${page}: no unresolved guide token`);
  ok(!/elizaos plugins add/.test(body), `${page}: no \`elizaos plugins add\` (the community registry is retired)`);
  ok(!/X-Pow-Solution:\s*<nonce>/i.test(body), `${page}: the PoW header is "<token>:<nonce>", never "<nonce>:..."`);
  const pageBound = new Map(); // imports seen earlier on the page carry into later blocks
  for (const m of text.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)) {
    // comment lines are prose, not code
    const code = decode(m[1]).split("\n").filter((l) => !/^\s*(?:\/\/|#)/.test(l)).join("\n");
    blocks++;
    // wire diagrams and curl lines: a catalog route must exist
    for (const r of code.matchAll(/^(?:GET|POST)\s+(\/api\/[A-Za-z0-9/_-]+)/gm)) {
      ok(apiPaths.has(r[1]), `${page}: wire line names ${r[1]}, which is in /openapi.json`);
    }
    // imports
    const bound = new Map(pageBound); // local name -> package
    for (const im of code.matchAll(/import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["']([^"']+)["']/g)) {
      const [, def, named, pkg] = im;
      imports++;
      const names = [...(def ? ["default"] : []), ...(named ? named.split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean) : [])];
      const locals = [...(def ? [def] : []), ...(named ? named.split(",").map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean) : [])];
      for (const l of locals) { bound.set(l, pkg); pageBound.set(l, pkg); }
      if (OURS.has(pkg)) {
        const { exports } = OURS.get(pkg);
        for (const n of names) ok(exports.has(n), `${page}: ${pkg} exports ${n}`);
        if (pkg === TOOLKIT_PKG) ok(!names.includes("agent402Tools"), `${page}: ${TOOLKIT_PKG} examples import agent402Toolkit, not the earlier name agent402Tools`);
      } else {
        const allowed = THIRD_PARTY[pkg];
        ok(!!allowed, `${page}: import from "${pkg}" is a verified package (add it to THIRD_PARTY after checking the published package)`);
        if (allowed) for (const n of names) ok(allowed.includes(n), `${page}: "${pkg}" import { ${n} } is a verified export`);
      }
    }
    // agent402Tools calls
    for (const c of code.matchAll(/(?:const|let)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*await\s+(?:agent402Tools|agent402Toolkit)\s*\(/g)) {
      // agent402Toolkit is agent402-function-calling's second name for the same function.
      const pkg = bound.get("agent402Tools") || bound.get("agent402Toolkit") || null;
      const info = pkg && OURS.get(pkg);
      if (!info?.options) { ok(false, `${page}: agent402Tools is called without an import from one of our adapter packages in the same block`); continue; }
      toolCalls++;
      const start = c.index + c[0].length;
      let depth = 1, i = start;
      while (i < code.length && depth > 0) { if (code[i] === "(") depth++; else if (code[i] === ")") depth--; i++; }
      const args = code.slice(start, i - 1).trim();
      const keys = [];
      if (args.startsWith("{")) {
        let d = 0, top = "";
        for (const ch of args.slice(1, args.lastIndexOf("}"))) { if ("{[(".includes(ch)) d++; else if ("}])".includes(ch)) d--; else if (d === 0) top += ch; if (d === 0 && ",".includes(ch)) top += ""; }
        for (const k of top.replace(/\/\/[^\n]*/g, "").split(",")) { const name = k.trim().split(":")[0].trim(); if (/^[A-Za-z_$][\w$]*$/.test(name)) keys.push(name); }
      }
      for (const k of keys) ok(info.options.includes(k), `${page}: ${pkg} agent402Tools() has option "${k}" (it reads ${info.options.join(", ")})`);
      const binding = c[1];
      if (info.shape === "per-slug") {
        ok(binding.startsWith("{"), `${page}: ${pkg} returns { tools, execute, client } - destructure it`);
        if (binding.startsWith("{")) for (const k of keysOf(binding.slice(1, -1))) ok((RESULT_KEYS[pkg] || RESULT_KEYS.default).includes(k), `${page}: ${pkg} result has "${k}"`);
        const freeOnlyOff = /freeOnly\s*:\s*false/.test(args);
        const slugList = args.match(/slugs\s*:\s*\[([^\]]*)\]/);
        if (!freeOnlyOff && slugList) for (const sl of slugList[1].match(/["']([^"']+)["']/g) || []) {
          const slug = sl.slice(1, -1);
          ok(priced.get(slug)?.computePayable === true, `${page}: "${slug}" must be compute-payable: the free-tier default drops wallet-only slugs (they need freeOnly: false and a paying fetch)`);
        }
      } else {
        ok(!binding.startsWith("{"), `${page}: ${pkg} returns the tools themselves (${info.shape === "keyed" ? "an object keyed by name" : "an array"}), not { tools, execute }`);
      }
    }
    // bare option examples: agent402Tools({ key: ... }) anywhere in the block
    {
      const pkg = bound.get("agent402Tools") || bound.get("agent402Toolkit");
      const info = pkg && OURS.get(pkg);
      if (info?.options) for (const c of code.matchAll(/(?:agent402Tools|agent402Toolkit)\s*\(\s*\{([^}]*)\}/g)) {
        for (const k of c[1].split(",").map((x) => x.trim().split(":")[0].trim()).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x))) {
          ok(info.options.includes(k), `${page}: ${pkg} agent402Tools() has option "${k}" (it reads ${info.options.join(", ")})`);
        }
      }
    }
    // agent402ToolSpecs({ key: ... }) on the meta-tool adapters
    {
      const pkg = bound.get("agent402ToolSpecs");
      const info = pkg && OURS.get(pkg);
      if (bound.has("agent402ToolSpecs")) ok(!!info?.specOptions, `${page}: ${pkg} exports agent402ToolSpecs`);
      if (info?.specOptions) for (const c of code.matchAll(/agent402ToolSpecs\s*\(\s*\{([^}]*)\}/g)) {
        for (const k of c[1].split(",").map((x) => x.trim().split(":")[0].trim()).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x))) {
          ok(info.specOptions.includes(k), `${page}: ${pkg} agent402ToolSpecs() has option "${k}"`);
        }
      }
    }
    // client.call("slug", { field: ... }): the slug exists and takes those fields
    if ([...bound.values()].includes("agent402-client")) {
      for (const c of code.matchAll(/\.call\(\s*"([a-z0-9-]+)"\s*,\s*\{([^}]*)\}/g)) {
        const fields = inputFieldsOf(c[1]);
        ok(!!fields, `${page}: .call("${c[1]}") names a priced catalog tool`);
        if (fields) for (const k of c[2].split(",").map((x) => x.trim().split(":")[0].trim()).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x))) {
          ok(fields.has(k), `${page}: ${c[1]} takes "${k}" (it declares ${[...fields].filter((f) => f !== "Idempotency-Key").join(", ")})`);
        }
      }
    }
    // new Agent402({...})
    if ([...bound.values()].includes("agent402-client")) {
      for (const c of code.matchAll(/new\s+Agent402\s*\(\s*\{([^}]*)\}/g)) {
        for (const k of keysOf(c[1].replace(/\/\/[^\n]*/g, ""))) ok(OURS.get("agent402-client").ctor.includes(k), `${page}: new Agent402() has option "${k}"`);
      }
    }
  }
}
// /workflows: each card's cost is the sum of its steps' list prices, and
// "free via proof-of-work" only when every step is compute-payable.
{
  const html = (await get("/workflows")).text;
  const cards = [...html.matchAll(/<div class="wf-card">([\s\S]*?)<p class="wf-cost">[\s\S]*?<span class="wf-price">([^<]*)<\/span>/g)];
  ok(cards.length >= 4, `/workflows renders its cards (${cards.length})`);
  for (const [, card, label] of cards) {
    const slugs = [...card.matchAll(/class="wf-step-name">([^<]+)</g)].map((m) => m[1]);
    const rows = slugs.map((sl) => priced.get(sl)).filter(Boolean);
    ok(rows.length === slugs.length, `/workflows: every step (${slugs.join(", ")}) is a priced catalog tool`);
    const micro = rows.reduce((n, e) => n + Math.round(Number(String(e.price).replace(/[^0-9.]/g, "")) * 1e6), 0);
    const free = rows.every((e) => e.computePayable === true);
    if (free) ok(/free via proof-of-work/.test(label), `/workflows: an all-free chain says so (${slugs.join(", ")})`);
    else ok(Math.round(Number(label.replace(/[^0-9.]/g, "")) * 1e6) === micro && !/free/i.test(label), `/workflows: "${label}" equals the steps' summed list price $${micro / 1e6} (${slugs.join(", ")})`);
  }
}
// /playground runs catalog tools only; it has no /v1 gateway client.
ok(!/\/v1\b/.test(decode(dropScripts((await get("/playground")).text))), "/playground does not offer the /v1 gateway it cannot call");
ok(blocks > 50 && imports > 30 && toolCalls >= 12, `the sweep measured something (${blocks} blocks, ${imports} imports, ${toolCalls} agent402Tools calls)`);

// ---- commands a reader runs as written ----------------------------------------
// /demo.js is downloaded and run on its own ("curl -s .../demo.js -o demo.js;
// node demo.js"), so it must import nothing from this repo. It once did, and
// every copy died with ERR_MODULE_NOT_FOUND before doing anything. Run it here
// the way a reader does: fetched from the server into an empty folder.
{
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const r = await get("/demo.js");
  ok(r.status === 200 && r.text.length > 500, `/demo.js is served (${r.status})`);
  const relImports = [...r.text.matchAll(/(?:import\s[^"']*from\s*|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => m[1]);
  ok(relImports.length === 0, `/demo.js imports nothing by relative path (found: ${relImports.join(", ") || "none"})`);
  const dir = mkdtempSync(join(tmpdir(), "demo-download-"));
  try {
    writeFileSync(join(dir, "demo.js"), r.text);
    const run = spawnSync(process.execPath, ["demo.js"], { cwd: dir, env: { PATH: process.env.PATH, TARGET_URL: BASE }, encoding: "utf8", timeout: 60_000 });
    const out = `${run.stdout || ""}${run.stderr || ""}`;
    ok(run.status === 0, `the downloaded /demo.js runs its proof-of-work path to exit 0 in an empty folder (exit ${run.status}: ${out.slice(-300).replace(/\s+/g, " ")})`);
    ok(/sha256 = [0-9a-f]{8}/.test(out) && !/ERR_MODULE_NOT_FOUND/.test(out), "...and prints the result it paid for");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// A block that runs a package's bin through npx must install that package
// beside its optional peers in the same block: npx runs the bin from its own
// cache, which cannot see peers installed in the reader's folder, and the
// wallet proxy then starts unpaid (the tollbooth refuses to start).
{
  const { docsSlugs } = await import("../src/docs.js");
  const more = ["/docs", ...docsSlugs().map((s) => `/docs/${s}`)];
  let openclawBlocks = 0, tollBlocks = 0, payFetchBlocks = 0;
  for (const page of [...new Set([...pages, ...more])]) {
    const { status, text } = await get(page);
    if (status !== 200) continue;
    for (const m of text.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)) {
      const code = decode(m[1]);
      if (/npx\s+(?:-y\s+)?agent402-model-provider(?:@\S+)?\s+proxy/.test(code)) {
        openclawBlocks++;
ok(!/@x402\/fetch/.test(code), `${page}: the wallet proxy block installs agent402-model-provider alone, which brings what a wallet needs`);
      }
      if (/npx\s+agent402-tollbooth/.test(code) && /TOLLBOOTH_FACILITATOR_URL|TOLLBOOTH_CDP_API_KEY/.test(code)) {
        tollBlocks++;
        ok(/npm i(?:nstall)?\s+agent402-tollbooth\b[^\n]*@x402\/express[^\n]*@x402\/core[^\n]*@x402\/evm/.test(code), `${page}: a settling tollbooth block installs agent402-tollbooth with @x402/express, @x402/core and @x402/evm`);
      }
      if (/payFetch\([^)]*\{[\s\S]*?body:\s*JSON\.stringify/.test(code)) {
        payFetchBlocks++;
        ok(/Content-Type["']?\s*:\s*["']application\/json/i.test(code), `${page}: a payFetch call with a JSON string body sends Content-Type: application/json (express.json ignores text/plain)`);
      }
    }
    const body = decode(dropScripts(text));
    ok(!/smithery\.ai\/new/.test(body), `${page}: no dead "smithery.ai/new" add-server link`);
    ok(!/Paid tools by card/.test(body), `${page}: no "Paid tools by card" block (new credits keys are not sold)`);
  }
  ok(openclawBlocks >= 3, `the wallet proxy blocks were seen (${openclawBlocks})`);
  ok(tollBlocks >= 1 && payFetchBlocks >= 1, `the tollbooth and payFetch blocks were seen (${tollBlocks}, ${payFetchBlocks})`);
}
// server.describe's install block (mcpInstallHints) and the initialize
// instructions, from both connectors' copies of the module: the closed
// add-server form must not be offered there either; the hosted connector is.
{
  const DEAD = /smithery\.ai\//;
  ok(DEAD.test("Paste it at https://smithery.ai/new"), "control: the dead add-server link pattern matches");
  for (const rel of ["mcp/output-schemas.js", "src/mcp-flagship.js"]) {
    const mod = await import(pathToFileURL(join(ROOT, rel)).href);
    const base = "https://agent402.tools";
    const hints = mod.mcpInstallHints(base);
    const text = JSON.stringify(hints) + "\n" + mod.mcpInitializeInstructions(base) + "\n" + mod.mcpInitializeInstructions(base, { decide: true, mpp: true });
    ok(!DEAD.test(text), `${rel}: server.describe install text has no dead add-server link`);
    ok(hints.hostedUrl === `${base}/mcp` && text.includes(`claude mcp add --transport http -s user agent402 ${base}/mcp`), `${rel}: server.describe offers the hosted connector`);
    ok(!DEAD.test(readFileSync(join(ROOT, rel), "utf8")), `${rel}: no dead add-server link anywhere in the module`);
  }
}
// The idempotent replay needs the same credential on the retry: an example
// with no payment header on either call never replays in paid mode.
{
  const wh = (await get("/docs/webhooks")).text;
  const pre = [...wh.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => decode(m[1])).find((c) => /Idempotency-Key/.test(c));
  ok(!!pre, "/docs/webhooks shows an Idempotency-Key example");
  ok(pre && (pre.match(/X-Pow-Solution|PAYMENT-SIGNATURE|Authorization: Bearer/g) || []).length >= 2, "...and both of its calls carry the credential the replay is bound to");
  ok(!/All Agent402 tools return results synchronously/.test(decode(dropScripts(wh))), "/docs/webhooks does not say every tool is synchronous (Prefer: respond-async exists)");
}

// The checker must catch the defects it was written for (a planted control,
// run through the same functions as the pages).
const planted = OURS.get("agent402-structured-tools");
ok(!planted.options.includes("categories") && !planted.options.includes("agentKey"), "control: categories/agentKey are not adapter options");
ok(!THIRD_PARTY["openai-agents"] && !THIRD_PARTY["@strands/agents"] && !THIRD_PARTY.llamaindex.includes("OpenAIAgent"), "control: the wrong package names stay unverified");
ok(priced.get("extract")?.computePayable === false, "control: extract is wallet-only, so a free-tier sample naming it fails");
ok(inputFieldsOf("extract")?.has("url") && !inputFieldsOf("extract").has("html"), "control: extract takes url, not html, so the old chaining sample fails");

console.log(`test-doc-snippets: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
