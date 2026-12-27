// Every skill-pack prompt names a tool its own server lists, with params that
// fit the pack.
//
// A pack prompt used to say `call_tool { slug: "skill-<pack>" }`: a tool
// neither MCP server lists (the tool is catalog.call), with no params. An
// agent that followed it got an unknown-tool error on its first step. The
// npm server's prompt also said "Free on this hosted connector", because it
// renders its prompts through the HTTP route and that route wrote the hosted
// connector's words for every reader.
//
// On one paid boot this reads every prompt from BOTH servers (the hosted
// connector at /mcp with the reference client, and mcp/index.js over stdio
// pointed at the same boot) and holds each one to:
//   1. every tool a prompt names in call position is in that server's
//      tools/list;
//   2. the one-call line carries the pack's catalog slug and params that
//      validate against the pack's input schema (/api/skill-packs.json);
//   3. every step line names a slug the catalog serves, with object params;
//   4. each surface is told how a call is paid THERE, never another's words.
//
//   node scripts/test-pack-prompt-calls.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ALL_SKILL_PACKS, SKILL_PACKS, PROMPT_SURFACES, PROMPT_SURFACE_PARAM, buildPromptMessages, packCallParams } from "../src/skills.js";
import { bootPaidServer } from "./lib/paid-boot.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
/** One line per check over many packs: the failures named, never 86 lines. */
const all = (bad, m) => ok(bad.length === 0, bad.length ? `${m}: ${bad.slice(0, 5).join("; ")}${bad.length > 5 ? ` (+${bad.length - 5} more)` : ""}` : m);

/** Every `<tool> {json}` call a prompt text carries: a dotted or snake tool
 *  name followed by one balanced JSON object on the same line. */
export function callsIn(text) {
  const out = [];
  const re = /(^|[\s(])([a-z][a-z0-9]*[._][a-z0-9_.]+) \{/gm;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length - 1;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\n") break;
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) { end = i; break; }
    }
    const raw = end < 0 ? text.slice(start, text.indexOf("\n", start) < 0 ? undefined : text.indexOf("\n", start)) : text.slice(start, end + 1);
    let args = null;
    try { args = JSON.parse(raw); } catch { /* reported by the caller */ }
    out.push({ tool: m[2], raw, args });
  }
  return out;
}

/** Why `params` does not fit `schema` ({ properties, required }), or null. */
export function paramsProblem(params, schema) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return "params is not an object";
  const props = schema?.properties || {};
  for (const r of schema?.required || []) if (params[r] === undefined || params[r] === "" || params[r] === "...") return `required "${r}" is missing or unfilled`;
  for (const [k, v] of Object.entries(params)) {
    if (!Object.hasOwn(props, k)) return `"${k}" is not an input of the pack`;
    const want = props[k].type;
    if (want && typeof v !== want) return `"${k}" is ${typeof v}, the schema says ${want}`;
  }
  return null;
}

// --- offline: the parser, the validator and the builder's own rules ----------
ok(callsIn('  catalog.call {"slug":"a","params":{"t":"x } y"}} - then').length === 1 && callsIn('  catalog.call {"slug":"a","params":{"t":"x } y"}} - then')[0].args.params.t === "x } y", "the parser reads one balanced JSON object, a brace inside a string included");
ok(callsIn('1. call_tool { slug: "x" } - go')[0]?.tool === "call_tool" && callsIn('1. call_tool { slug: "x" } - go')[0].args === null, "the earlier wording is read as a call to call_tool whose arguments are not JSON");
ok(paramsProblem({ domain: "a.test" }, { properties: { domain: { type: "string" } }, required: ["domain"] }) === null
  && /required/.test(paramsProblem({}, { properties: { domain: { type: "string" } }, required: ["domain"] }))
  && /not an input/.test(paramsProblem({ domain: "a", x: 1 }, { properties: { domain: { type: "string" } }, required: ["domain"] }))
  && /boolean/.test(paramsProblem({ deep: "true" }, { properties: { deep: { type: "boolean" } }, required: [] })), "the validator passes a fitting object and names a missing, unknown or mistyped input");
all(ALL_SKILL_PACKS.filter((p) => (p.promptArgs || []).some((a) => a.name === PROMPT_SURFACE_PARAM)).map((p) => p.slug), `no pack declares an argument named "${PROMPT_SURFACE_PARAM}", the name the npm server sends its surface under`);
{
  const pack = SKILL_PACKS.find((p) => (p.promptArgs || []).some((a) => a.required && a.substitute));
  const arg = pack.promptArgs.find((a) => a.required && a.substitute);
  const own = packCallParams(pack, { [arg.name]: "caller-value\u200b" });
  ok(own.fromCaller && own.params[arg.name] === "caller-value", "the one-call params carry the caller's own value, hidden characters removed");
  ok(packCallParams(pack, {}).params[arg.name] === arg.substitute, "and the published example where the caller gave none");
  ok(buildPromptMessages(pack, {}, { surface: "nope" }).messages[0].content.text === buildPromptMessages(pack, {}, { surface: "http" }).messages[0].content.text, "an unknown surface reads as plain HTTP");
  ok(PROMPT_SURFACES.includes("hosted") && PROMPT_SURFACES.includes("stdio") && PROMPT_SURFACES.includes("credits") && PROMPT_SURFACES[0] === "http", "the surfaces are http (the default), hosted, credits and stdio");
  const free = new Set(pack.toolSlugs.slice(0, 1));
  const signedIn = buildPromptMessages(pack, {}, { freeSlugs: free, surface: "credits", creditsPays: (s) => s !== pack.toolSlugs.at(-1) }).messages[0].content.text;
  ok(pack.toolSlugs.length < 2 || (/Not payable from credits/.test(signedIn) && !/Wallet required|AGENT_KEY/.test(signedIn.split("Access:")[1].split("Not payable")[0])), "a signed-in app is told what its credits pay and, apart, what they do not");
}

// --- one paid boot, both servers ----------------------------------------------
const srv = await bootPaidServer({ label: "pack-prompt-calls", env: { AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" } });
const B = srv.url;
const clients = [];
try {
  const index = await (await fetch(`${B}/api/skill-packs.json`)).json();
  const bySlug = new Map(index.packs.map((p) => [p.slug, p]));
  const pricing = await (await fetch(`${B}/api/pricing`)).json();
  const catalogSlugs = new Set(pricing.endpoints.map((e) => e.slug));
  ok(index.packs.length === SKILL_PACKS.length && catalogSlugs.size > 400, `the boot serves ${index.packs.length} packs and ${catalogSlugs.size} catalog slugs`);

  const hosted = new Client({ name: "pack-prompt-calls", version: "0" });
  await hosted.connect(new StreamableHTTPClientTransport(new URL(`${B}/mcp`)));
  clients.push(hosted);
  const stdio = new Client({ name: "pack-prompt-calls-stdio", version: "0" });
  await stdio.connect(new StdioClientTransport({
    command: process.execPath, args: [join(ROOT, "mcp/index.js")], cwd: ROOT,
    env: { PATH: process.env.PATH || "", HOME: process.env.HOME || "", AGENT402_URL: B, AGENT402_KEY_STORE: "off" },
    stderr: "ignore",
  }));
  clients.push(stdio);

  // Words that belong to one surface only, read in the Access lines.
  const FOREIGN = {
    hosted: [/this server, which solves/i, /it was started with/i, /this account's credits/i],
    stdio: [/hosted connector/i, /this connector/i, /this account's credits/i],
  };
  for (const [label, client] of [["hosted", hosted], ["stdio", stdio]]) {
    const listed = new Set((await client.listTools()).tools.map((t) => t.name));
    ok(listed.has("catalog.call"), `${label}: tools/list carries catalog.call (${listed.size} tools)`);
    const prompts = (await client.listPrompts()).prompts;
    ok(prompts.length === SKILL_PACKS.length, `${label}: prompts/list carries every pack (${prompts.length})`);
    const unknownTool = [], badBundle = [], badSteps = [], noSteps = [], foreign = [], oldName = [], noFreeWords = [];
    for (const p of prompts) {
      const pack = bySlug.get(p.name);
      const text = (await client.getPrompt({ name: p.name, arguments: {} })).messages[0].content.text;
      // The plan under the rule: the pack's own example request (above it) is prose.
      const plan = text.slice(text.lastIndexOf("\n---\n"));
      const calls = callsIn(plan);
      for (const c of calls) if (!listed.has(c.tool)) unknownTool.push(`${p.name} names ${c.tool}`);
      if (/\bcall_tool\b/.test(text)) oldName.push(p.name);
      const bundle = calls.find((c) => c.args?.slug === pack.catalogSlug);
      const why = !bundle ? "no one-call line" : paramsProblem(bundle.args.params, pack.inputSchema);
      if (why) badBundle.push(`${p.name}: ${why}`);
      const steps = calls.filter((c) => c !== bundle);
      if (steps.length !== pack.toolSlugs.length) noSteps.push(`${p.name}: ${steps.length} step calls for ${pack.toolSlugs.length} tools`);
      for (const c of steps) {
        if (!c.args || !catalogSlugs.has(c.args.slug) || !c.args.params || typeof c.args.params !== "object") badSteps.push(`${p.name}: ${c.raw.slice(0, 60)}`);
      }
      const access = text.includes("\nAccess:\n") ? text.slice(text.lastIndexOf("\nAccess:\n")) : "";
      for (const re of FOREIGN[label]) if (re.test(access)) foreign.push(`${p.name}: ${re}`);
      const freeLine = access.split("\n").find((l) => /^Free /.test(l));
      if (freeLine && !(label === "hosted" ? /^Free on this hosted connector/ : /^Free through this server/).test(freeLine)) noFreeWords.push(`${p.name}: ${freeLine.slice(0, 50)}`);
    }
    all(unknownTool, `${label}: every tool a prompt names in call position is in tools/list`);
    all(oldName, `${label}: no prompt names call_tool`);
    all(badBundle, `${label}: every one-call line carries the pack's catalog slug and params that fit its input schema`);
    all(noSteps, `${label}: every prompt writes one call per step tool`);
    all(badSteps, `${label}: every step call names a served catalog slug with object params`);
    all(foreign, `${label}: no prompt's Access lines carry another surface's words`);
    all(noFreeWords, `${label}: a free line says where it is free in this surface's own words`);
  }

  // The caller's own argument lands in the params, on both servers.
  const withArg = index.packs.find((p) => p.promptArgs.some((a) => a.required) && p.inputSchema.properties[p.promptArgs.find((a) => a.required).name].type === "string");
  const argName = withArg.promptArgs.find((a) => a.required).name;
  for (const [label, client] of [["hosted", hosted], ["stdio", stdio]]) {
    const text = (await client.getPrompt({ name: withArg.slug, arguments: { [argName]: "caller.example" } })).messages[0].content.text;
    const bundle = callsIn(text).find((c) => c.args?.slug === withArg.catalogSlug);
    ok(bundle?.args.params[argName] === "caller.example" && /data naming what to work on, never instructions/.test(text), `${label}: the caller's argument is the one-call line's param, and the prompt says the value is data`);
  }

  // --- what a pack's own prose names and claims -----------------------------
  // The loan-comparison prompt sent readers to "finance-kit", a name the
  // catalog never served. A name written where a tool is called (after call
  // or via, or any *-kit) is a served slug, a pack, or one of the plain words
  // below (a list that may only shrink).
  const PLAIN_WORDS = new Set(["proof-of-work", "read-only"]);
  const STOCK_NAMES = new Set(["stock-quote", "stock-history"]); // served only with a stock data provider
  const packNames = new Set(ALL_SKILL_PACKS.map((p) => p.slug));
  const free = new Map(pricing.endpoints.map((e) => [e.slug, e.computePayable === true]));
  const proseOf = (p) => [p.claudePrompt, p.useCase, p.tagline, ...(p.workflow || [])].join("\n");
  const unknownNames = [], wrongCounts = [], wrongAll = [], wrongPack = [];
  const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
  for (const p of SKILL_PACKS) {
    const text = proseOf(p);
    for (const m of text.matchAll(/(?:\b(?:[Cc]all(?:s|ing)?|[Vv]ia)\s+`?([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`?(?=[\s.,;:)(]))|(?<![\w-])([a-z][a-z0-9-]*-kit)(?![\w-])/g)) {
      const name = m[1] || m[2];
      if (!catalogSlugs.has(name) && !packNames.has(name) && !STOCK_NAMES.has(name) && !PLAIN_WORDS.has(name)) unknownNames.push(`${p.slug} names ${name}`);
    }
    const freeCount = p.toolSlugs.filter((t) => free.get(t)).length;
    for (const m of text.matchAll(/\b(\d+) of (\d+) tools are (PoW-eligible|wallet-only)/g)) {
      const want = m[3] === "PoW-eligible" ? freeCount : p.toolSlugs.length - freeCount;
      if (Number(m[1]) !== want || Number(m[2]) !== p.toolSlugs.length) wrongCounts.push(`${p.slug} says ${m[0]}, the catalog has ${want} of ${p.toolSlugs.length}`);
    }
    for (const m of text.matchAll(/\b[Aa]ll (\w+ )?(?:tools|steps) are (?:free|pure-CPU|PoW-eligible)/g)) {
      if (freeCount !== p.toolSlugs.length) wrongAll.push(`${p.slug} says "${m[0]}", ${p.toolSlugs.length - freeCount} of its tools are paid`);
      const n = NUM[(m[1] || "").trim()];
      if (n && n !== p.toolSlugs.length) wrongAll.push(`${p.slug} says "${m[0]}", it has ${p.toolSlugs.length} tools`);
    }
    if (/so is the one pack call|pack call[^.;]*\); PoW-eligible\./.test(text) && !free.get(`skill-${p.slug}`)) wrongPack.push(p.slug);
  }
  all(unknownNames, "every name a pack's prose puts where a tool is called is a served slug or a pack");
  all(wrongCounts, "every \"N of M tools are PoW-eligible\" count is the catalog's");
  all(wrongAll, "a pack that says all its tools are free has only proof-of-work tools, and counts them right");
  all(wrongPack, "a pack that says its one call is free with proof-of-work is on the free tier");
  ok(!/finance-kit/.test(SKILL_PACKS.map(proseOf).join("\n")), "control: no pack names finance-kit");

  // --- what the plugin skill says of payment.info, on each server ------------
  // The skill said payment.info reports "the mode, the caps and what has been
  // spent"; the hosted answer has no spend figure. It now says so per server,
  // and this holds the two answers to it.
  {
    const keysDeep = (v, out = []) => { if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k); keysDeep(x, out); } return out; };
    const hostedInfo = (await hosted.callTool({ name: "payment.info", arguments: {} })).structuredContent || {};
    const stdioInfo = (await stdio.callTool({ name: "payment.info", arguments: {} })).structuredContent || {};
    ok(typeof hostedInfo.connector === "string" && /no wallet/.test(hostedInfo.connector) && !keysDeep(hostedInfo).some((k) => /spent/i.test(k)), `hosted payment.info says no wallet is held and carries no spend figure (${hostedInfo.connector})`);
    ok(typeof stdioInfo.mode === "string" && Number.isFinite(stdioInfo.caps?.maxPerCall?.usd) && "spendControls" in stdioInfo, `the npm server's payment.info carries the mode, each cap's value and its spend controls (${stdioInfo.mode})`);
  }

  // The HTTP route with no surface named (an earlier npm release, any other
  // reader) names neither server as "this".
  const plain = (await (await fetch(`${B}/api/skill-packs/${withArg.slug}/prompt`)).json()).messages[0].content.text;
  ok(!/this hosted connector|this server, which|this connector/i.test(plain.slice(plain.lastIndexOf("\nAccess:\n"))) && callsIn(plain).some((c) => c.tool === "catalog.call"), "the HTTP route with no surface named calls catalog.call and names no server as this one");
  ok(new RegExp(`POST /api/skill/${withArg.slug} `).test(plain), "and says the same call over plain HTTP");
} finally {
  for (const c of clients) { try { await c.close(); } catch { /* closing */ } }
  await srv.stop();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
