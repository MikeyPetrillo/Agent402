// /api/skill-packs.json is the machine-readable surface the stdio
// agent402-mcp npm package fetches at startup to register its prompts
// (per `skillPacksJson()` in src/skills.js). It deliberately strips
// internal-only fields like `substitute` (a render hint) and exposes only
// the public schema the npm package + any MCP client consumes.
//
// If this shape drifts — a renamed field, a dropped key, a type change —
// every installed copy of agent402-mcp@latest silently breaks the next
// time it boots. There is no tie between this code path and a regression
// test today.
//
// This test boots FREE_MODE and locks:
//
//   1. Top-level envelope is `{ packs: [...] }` — one stable key.
//   2. Pack count matches SKILL_PACKS (the source-of-truth). A regression
//      that filters packs out before serving would surface here.
//   3. Every pack carries the exact public-schema keys: slug, title,
//      tagline, useCase, toolSlugs[], workflow[], claudePrompt, promptArgs[].
//   4. Internal-only `substitute` is NOT exposed (it's a render hint
//      meant for the HTML page; the MCP client doesn't need it).
//   5. Per-pack invariants hold across all 39 packs: toolSlugs is non-empty
//      array, workflow is non-empty array, claudePrompt is a non-empty string.
//   6. promptArgs entries carry exactly { name, description, required } —
//      and `required` is always a boolean (defaulted at server-side; MCP
//      schema needs it).
//
//   node scripts/test-skill-packs-json.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SKILL_PACKS } from "../src/skills.js";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { proc.kill("SIGKILL"); } catch {} process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// Port 0, read back (scripts/lib/boot-server.js): a fixed port collides with
// another suite's when lanes run side by side (scripts/test-port-hygiene.js).
const srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false" } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  const res = await fetch(`${BASE}/api/skill-packs.json`);
  ok(res.status === 200, `/api/skill-packs.json → 200 (got ${res.status})`);
  ok((res.headers.get("content-type") || "").includes("application/json"), `content-type is application/json (got ${res.headers.get("content-type")})`);
  const body = await res.json();

  // Envelope.
  ok(Array.isArray(body.packs), "envelope is { packs: [...] }");
  ok(body.packs.length === SKILL_PACKS.length, `pack count matches SKILL_PACKS (served=${body.packs.length}, source=${SKILL_PACKS.length}) — filtering regression surfaces here`);

  // Public schema keys — exactly these, no more no less in terms of what npm
  // package consumers can rely on. We assert "all present" + "no internal-only".
  const EXPECTED_KEYS = ["slug", "title", "tagline", "useCase", "toolSlugs", "workflow", "claudePrompt", "promptArgs"];
  const INTERNAL_KEYS = ["substitute"]; // render hint; must not leak

  let perPackOk = 0;
  for (const pack of body.packs) {
    for (const k of EXPECTED_KEYS) {
      if (!(k in pack)) { fail(`pack '${pack.slug}' missing ${k} (got keys: ${Object.keys(pack).join(",")})`); break; }
    }
    if (!Array.isArray(pack.toolSlugs) || pack.toolSlugs.length === 0) { fail(`pack '${pack.slug}' toolSlugs is not a non-empty array`); break; }
    if (!Array.isArray(pack.workflow) || pack.workflow.length === 0) { fail(`pack '${pack.slug}' workflow is not a non-empty array`); break; }
    if (typeof pack.claudePrompt !== "string" || pack.claudePrompt.length === 0) { fail(`pack '${pack.slug}' claudePrompt is not a non-empty string`); break; }

    // promptArgs entries — MCP client reads { name, description, required:boolean }
    if (!Array.isArray(pack.promptArgs)) { fail(`pack '${pack.slug}' promptArgs is not an array`); break; }
    for (const arg of pack.promptArgs) {
      if (typeof arg.name !== "string") { fail(`pack '${pack.slug}' promptArg.name is not string (got ${typeof arg.name})`); break; }
      if (typeof arg.description !== "string") { fail(`pack '${pack.slug}' promptArg.description is not string (got ${typeof arg.description})`); break; }
      if (typeof arg.required !== "boolean") { fail(`pack '${pack.slug}' promptArg.required is not boolean (got ${typeof arg.required}) — MCP schema requires boolean`); break; }
      // Internal-only fields must not leak. substitute is a render hint for
      // the HTML page only; the npm package doesn't need it.
      for (const k of INTERNAL_KEYS) {
        if (k in arg) { fail(`pack '${pack.slug}' promptArg leaked internal-only key '${k}'`); break; }
      }
    }

    perPackOk++;
  }
  ok(perPackOk === body.packs.length, `every pack (${perPackOk}/${body.packs.length}) has the full public schema and no internal-only leaks`);

  // Cross-check: at least one pack in the source DOES carry `substitute` on a
  // promptArg, so the "we strip it" assertion above is meaningful (not vacuous
  // because nothing in the source has substitute). If no pack ever has
  // substitute, this test would pass even if the stripping logic broke.
  const sourceHasSubstitute = SKILL_PACKS.some((p) => (p.promptArgs || []).some((a) => "substitute" in a));
  ok(sourceHasSubstitute, "source: at least one SKILL_PACKS pack has a promptArg with `substitute` (so the strip-test is non-vacuous)");

  // Each pack's one-call route, as its catalog entry has it: nothing typed.
  // The /skills page says a pack's contract is in this file, and it was not:
  // no price, route or input example.
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const rowBySlug = new Map(pricing.endpoints.map((e) => [e.slug, e]));
  const openapi = await (await fetch(`${BASE}/openapi-full.json`)).json();
  const wrong = [];
  for (const pack of body.packs) {
    const row = rowBySlug.get(`skill-${pack.slug}`);
    const say = (m) => wrong.push(`${pack.slug}: ${m}`);
    if (!row) { say("no catalog row"); continue; }
    if (pack.catalogSlug !== row.slug) say(`catalogSlug ${pack.catalogSlug}`);
    if (pack.price !== row.price) say(`price ${pack.price}, the catalog says ${row.price}`);
    if (pack.method !== row.method || pack.route !== row.path) say(`route ${pack.method} ${pack.route}, the catalog says ${row.method} ${row.path}`);
    if (pack.url !== `${BASE}${row.path}` && pack.url !== `${new URL(row.path, pack.url).origin}${row.path}`) say(`url ${pack.url}`);
    if (pack.proofOfWork !== Boolean(row.computePayable)) say(`proofOfWork ${pack.proofOfWork}, the catalog says ${row.computePayable}`);
    if (typeof pack.priceUnit !== "string" || !/^per /.test(pack.priceUnit)) say(`priceUnit ${pack.priceUnit}`);
    const props = pack.inputSchema?.properties || {};
    if (pack.inputSchema?.type !== "object" || !Array.isArray(pack.inputSchema.required)) say("inputSchema is not an object schema with a required list");
    if (JSON.stringify(Object.keys(props)) !== JSON.stringify(pack.promptArgs.map((a) => a.name))) say("inputSchema properties are not the pack's arguments");
    if (JSON.stringify(pack.inputSchema.required) !== JSON.stringify(pack.promptArgs.filter((a) => a.required).map((a) => a.name))) say("inputSchema.required is not the pack's required arguments");
    const ex = pack.inputExample;
    if (!ex || typeof ex !== "object") { say("no inputExample"); continue; }
    for (const r of pack.inputSchema.required) if (ex[r] === undefined || ex[r] === "") say(`inputExample lacks required "${r}"`);
    for (const [k, v] of Object.entries(ex)) if (!props[k] || typeof v !== props[k].type) say(`inputExample "${k}" does not fit the schema`);
    const published = openapi.paths?.[row.path]?.post?.requestBody?.content?.["application/json"]?.example;
    if (published !== undefined && JSON.stringify(published) !== JSON.stringify(ex)) say("inputExample is not the example /openapi-full.json publishes for the route");
    if (!String(pack.schema).endsWith(`/api/skill-packs/${pack.slug}/schema`) || !String(pack.fixture).endsWith(`/api/skill-packs/${pack.slug}/fixture`)) say("schema or fixture address");
  }
  ok(wrong.length === 0, wrong.length ? `each pack's call facts are its catalog row's: ${wrong.slice(0, 5).join("; ")}${wrong.length > 5 ? ` (+${wrong.length - 5} more)` : ""}` : `every pack carries catalogSlug, method, route, url, price, priceUnit, proofOfWork, inputSchema, inputExample, schema and fixture, each equal to its catalog row (${body.packs.length} packs)`);
  ok(body.packs.some((p) => p.proofOfWork === true) && body.packs.some((p) => p.proofOfWork === false), "both kinds are present: packs proof-of-work pays and packs it does not");

  // The per-pack schema document.
  const free = body.packs.find((p) => p.proofOfWork);
  const sres = await fetch(free.schema.replace(new URL(free.schema).origin, BASE));
  const sdoc = await sres.json();
  ok(sres.status === 200 && /application\/schema\+json/.test(sres.headers.get("content-type") || ""), `/api/skill-packs/${free.slug}/schema answers 200 as application/schema+json (${sres.status} ${sres.headers.get("content-type")})`);
  ok(sdoc.$schema === "https://json-schema.org/draft/2020-12/schema" && sdoc.type === "object" && JSON.stringify(sdoc.properties) === JSON.stringify(free.inputSchema.properties) && JSON.stringify(sdoc.required) === JSON.stringify(free.inputSchema.required) && JSON.stringify(sdoc.examples) === JSON.stringify([free.inputExample]), "the document is the pack's input schema with its example under examples");
  const x = sdoc["x-agent402"] || {};
  ok(x.pack === free.slug && x.price === free.price && x.route === free.route && x.method === "POST" && x.proofOfWork === true && Array.isArray(x.answerKeys) && x.answerKeys.includes("steps") && x.answerExample?.pack === free.slug, "x-agent402 carries the call facts and the answer's keys and example");
  const s404 = await fetch(`${BASE}/api/skill-packs/no-such-pack/schema`);
  ok(s404.status === 404 && (await s404.json()).error === "not_found", "an unknown pack's schema answers 404 not_found");
  const llms = await (await fetch(`${BASE}/llms.txt`)).text();
  const llmsFull = await (await fetch(`${BASE}/llms-full.txt`)).text();
  // The short index is at its byte bound (scripts/test-front-door.js), so the
  // line lives in the full text, which the short index points at for every pack.
  ok(llmsFull.includes("/api/skill-packs/{slug}/schema") && /its one-call route and method, price, whether proof-of-work pays it, input schema and one input example/.test(llmsFull), "/llms-full.txt names the per-pack schema and what the pack index carries");
  ok(/every pack and tool: \/llms-full\.txt/.test(llms), "/llms.txt points at the full text for every pack");
  ok(Boolean(openapi.paths?.["/api/skill-packs/{slug}/schema"]?.get), "/openapi.json documents the per-pack schema route");

  console.log(`\n${pass} passed (${body.packs.length} packs)`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
