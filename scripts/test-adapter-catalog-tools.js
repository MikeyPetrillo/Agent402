#!/usr/bin/env node
// The catalog-listing adapters' default tool set (offline):
//   - each adapter's catalog-tools.js is the generated copy of the template
//     and src/mcp-flagship.js FLAGSHIP_SLUGS (scripts/gen-adapter-catalog-tools.js),
//     ships in its package and is imported by its index.js;
//   - the runner's catalog_search, catalog_find and catalog_call answer from
//     stub reads, and refuse a bad input before any read or call;
//   - each adapter, built against a stub catalog of 300 tools, lists the three
//     catalog tools and the listed flagships by default (under 128), every
//     tool with fullCatalog, and exactly the named ones with slugs.
// The live checks (a real server) are in each adapter's own test.js.
//   node scripts/test-adapter-catalog-tools.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FLAGSHIP_SLUGS } from "../src/mcp-flagship.js";
import { CATALOG_ADAPTERS, staleCopies, copyPath, generated } from "./gen-adapter-catalog-tools.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. Generated copies, shipped and imported.
ok(staleCopies().length === 0, `every adapter's catalog-tools.js is current (${CATALOG_ADAPTERS.join(", ")})`);
ok(generated(["a", "b"]) !== generated(), "control: a different flagship list generates a different file");
for (const a of CATALOG_ADAPTERS) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "adapters", a, "package.json"), "utf8"));
  ok(Array.isArray(pkg.files) && pkg.files.includes("catalog-tools.js"), `adapters/${a} ships catalog-tools.js`);
  ok(/from "\.\/catalog-tools\.js"/.test(readFileSync(join(ROOT, "adapters", a, "index.js"), "utf8")), `adapters/${a}/index.js reads its default set from catalog-tools.js`);
}
const lib = await import(copyPath(CATALOG_ADAPTERS[0]));
ok(JSON.stringify([...lib.FLAGSHIP_SLUGS]) === JSON.stringify(FLAGSHIP_SLUGS), "the copy's FLAGSHIP_SLUGS is the connector's list");
ok(lib.FULL_CATALOG_OPTION === "fullCatalog" && lib.DEFAULT_TOOL_LIMIT === 128, "the opt-in is named fullCatalog and the bound is 128");
ok(JSON.stringify(lib.defaultSlugsOf(["memory-read", "hash", "pdf-to-markdown"])) === JSON.stringify(["pdf-to-markdown", "memory-read"]), "defaultSlugsOf keeps the listed flagships in the connector's order");

// 2. The runner, on stub reads.
{
  const reads = []; const calls = [];
  const endpoints = [
    { slug: "hash", name: "Hash", category: "crypto", price: "$0.001", computePayable: true, description: "Hash text." },
    { slug: "dns-lookup", name: "DNS lookup", category: "network", price: "$0.002", computePayable: false, description: "Resolve a name." },
    { slug: "hash-file", name: "File hash", category: "files", price: "$0.002", computePayable: false, description: "Hash a file." },
  ];
  const run = lib.catalogToolRunner({
    getJSON: async (path) => { reads.push(path); return path === "/api/pricing" ? { endpoints } : { results: [{ slug: "hash", computePayable: true, inputSchema: { type: "object" }, example: { text: "x" } }], matched: 1, returned: 1, complete: true, truncated: false }; },
    call: async (slug, params) => { calls.push([slug, params]); return { slug, params }; },
  });
  const s = await run("catalog_search", { query: "hash" });
  ok(s.matched === 2 && s.results[0].slug === "hash" && s.results[1].walletRequired === true, "catalog_search matches every word and ranks name hits first");
  const s1 = await run("catalog_search", { query: "hash", limit: 1 });
  ok(s1.returned === 1 && s1.truncated === true && s1.complete === false, "catalog_search says when its answer is capped");
  ok(reads.filter((r) => r === "/api/pricing").length === 1, "the pricing read is reused across searches");
  const f = await run("catalog_find", { task: "hash a string", k: 3 });
  ok(reads.includes("/api/find?q=hash%20a%20string&k=3") && f.results[0].walletRequired === false && f.complete === true, "catalog_find reads /api/find and keeps its partial-answer fields");
  ok(JSON.stringify(await run("catalog_call", { slug: "hash", params: { text: "a" } })) === JSON.stringify({ slug: "hash", params: { text: "a" } }), "catalog_call runs the slug with its params");
  ok(JSON.stringify(await run("catalog_call", { slug: "hash", params: '{"text":"b"}' })) === JSON.stringify({ slug: "hash", params: { text: "b" } }), "catalog_call reads params sent as JSON text");
  const before = calls.length + reads.length;
  for (const [name, args, re] of [
    ["catalog_call", { slug: "hash", params: [1] }, /must be a JSON object/],
    ["catalog_call", { slug: "hash", params: "nope" }, /must be a JSON object/],
    ["catalog_call", {}, /needs a "slug"/],
    ["catalog_search", { query: " " }, /needs a "query"/],
    ["catalog_search", { query: "x", limit: 0 }, /"limit" must be/],
    ["catalog_find", {}, /needs a "task"/],
    ["catalog_find", { task: "x", k: "many" }, /"k" must be/],
    ["web_search", {}, /not a catalog tool/],
  ]) {
    let e = null; try { await run(name, args); } catch (x) { e = x; }
    ok(e && e.inputError === true && re.test(e.message), `${name} ${JSON.stringify(args)} is refused: ${e?.message}`);
  }
  ok(calls.length + reads.length === before, "a refused input makes no read and no call");
}

// 3. Each adapter against a stub catalog of 300 tools (more than the bound).
const SLUGS = [...Array.from({ length: 296 }, (_, i) => `tool-${i}`), "pdf-to-markdown", "weather-current", "memory-read", "hash"];
const FREE = new Set(["hash", "tool-1", "weather-current"]);
const spec = { paths: Object.fromEntries(SLUGS.map((s) => [`/api/${s}`, { post: { operationId: s, summary: s, requestBody: { content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } } } } } } } }])) };
const pricing = { endpoints: SLUGS.map((s) => ({ slug: s, computePayable: FREE.has(s), price: "$0.001" })) };
const stub = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(u.pathname === "/openapi.json" ? spec : u.pathname === "/api/pricing" ? pricing : {}));
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${stub.address().port}`;
const LISTED_FLAGSHIPS = FLAGSHIP_SLUGS.filter((s) => SLUGS.includes(s));

// Each adapter runs from a copy whose node_modules holds the client and a
// stub of the framework package (its tool() helper keeps the fields).
const work = mkdtempSync(join(tmpdir(), "a402-adapter-default-"));
try {
  const shapes = {
    "anthropic-tools": { build: "agent402Tools", nameOf: (t) => t.name },
    "openai-tools": { build: "agent402Toolkit", nameOf: (t) => t.function.name },
    strands: { build: "agent402Tools", nameOf: (t) => t.name, stub: ["@strands-agents/sdk", "export function tool(spec) { return { ...spec }; }"] },
    llamaindex: { build: "agent402Tools", nameOf: (t) => t.name, stub: ["llamaindex", "export function tool(fn, meta) { return { ...meta, call: fn }; }"] },
  };
  for (const a of CATALOG_ADAPTERS) {
    const dir = join(work, a);
    mkdirSync(dir, { recursive: true });
    for (const f of ["index.js", "catalog-tools.js", "package.json"]) cpSync(join(ROOT, "adapters", a, f), join(dir, f));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync(join(ROOT, "client"), join(dir, "node_modules", "agent402-client"));
    for (const dep of ["zod", "@x402"]) if (existsSync(join(ROOT, "node_modules", dep))) symlinkSync(join(ROOT, "node_modules", dep), join(dir, "node_modules", dep));
    if (existsSync(join(ROOT, "node_modules", "viem"))) symlinkSync(join(ROOT, "node_modules", "viem"), join(dir, "node_modules", "viem"));
    const shape = shapes[a];
    if (shape.stub) {
      const [name, body] = shape.stub;
      const p = join(dir, "node_modules", ...name.split("/"));
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "package.json"), JSON.stringify({ name, version: "0.0.0-stub", type: "module", main: "index.js" }));
      writeFileSync(join(p, "index.js"), body);
    }
    const mod = await import(join(dir, "index.js"));
    const build = mod[shape.build];
    const names = async (opts) => (await build({ baseUrl: BASE, ...opts })).tools.map(shape.nameOf);
    const warn = console.warn; const said = []; console.warn = (...x) => said.push(x.join(" "));
    try {
      const def = await names({});
      ok(JSON.stringify(def) === JSON.stringify(["catalog_search", "catalog_find", "catalog_call", ...LISTED_FLAGSHIPS]) && def.length < 128, `${a}: the default set is the three catalog tools and the listed flagships (${def.length}, under 128)`);
      ok(said.length === 0, `${a}: the default set is not named on stderr`);
      const freeDef = await names({ freeOnly: true });
      ok(JSON.stringify(freeDef) === JSON.stringify(["catalog_search", "catalog_find", "catalog_call", "weather-current"]), `${a}: freeOnly: true drops the wallet-only flagships from the default set`);
      const whole = await names({ fullCatalog: true, freeOnly: false });
      ok(whole.length === SLUGS.length && whole.length > 128, `${a}: fullCatalog: true lists every catalog tool (${whole.length})`);
      ok(said.length === 1 && said[0].includes("fullCatalog: returned 300"), `${a}: a fullCatalog list is named once on stderr`);
      const wholeFree = await names({ fullCatalog: true });
      ok(JSON.stringify([...wholeFree].sort()) === JSON.stringify([...FREE].sort()), `${a}: fullCatalog keeps freeOnly's default of true`);
      const picked = await names({ slugs: ["pdf-to-markdown", "hash"] });
      ok(JSON.stringify(picked) === JSON.stringify(["hash"]), `${a}: slugs lists exactly those, freeOnly true as before`);
      const pickedAll = await names({ slugs: ["pdf-to-markdown", "hash"], freeOnly: false, fullCatalog: true });
      ok(JSON.stringify([...pickedAll].sort()) === JSON.stringify(["hash", "pdf-to-markdown"]), `${a}: slugs wins over fullCatalog`);
    } finally { console.warn = warn; }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
  stub.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
