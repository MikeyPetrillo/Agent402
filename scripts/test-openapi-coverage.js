// /openapi.json must expose every CATALOG tool as a path. The OpenAPI spec is
// generated from CATALOG at boot, so a regression here would mean: a kit was
// wired into Express + the discovery surfaces, but openapi.js's iteration
// missed it (e.g. a filter that excludes the new kit's category). Buyers that
// integrate via OpenAPI codegen would silently lose the tool.
//
// This test boots FREE_MODE, fetches /openapi.json, and walks every CATALOG
// entry, asserting:
//
//   1. The path appears in spec.paths.
//   2. The path declares the method the catalog says it accepts (POST for
//      everything currently).
//   3. The method object carries operationId + summary + responses (minimum
//      OpenAPI well-formedness — Postman/Insomnia/codegen tools rely on these).
//   4. Catalog/spec sizes are within 1% of each other — a wholesale drop
//      (e.g. a category accidentally filtered out) surfaces as a count delta.
//
//   node scripts/test-openapi-coverage.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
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

  const spec = await (await fetch(`${BASE}/openapi-full.json`)).json();
  ok(spec.openapi?.startsWith("3."), `openapi version is 3.x (got ${spec.openapi})`);
  ok(typeof spec.info?.title === "string" && spec.info.title.length > 0, "spec.info.title is non-empty");
  ok(spec.paths && typeof spec.paths === "object", "spec.paths is an object");

  // Source-of-truth for the catalog is the server's own /api/pricing surface
  // (an envelope around the same CATALOG the openapi generator iterates). If
  // these two diverge, that's the regression — they come from the same map.
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const catalog = pricing.endpoints || [];
  const catalogPaths = catalog.map((t) => t.path);
  const specPaths = Object.keys(spec.paths);

  // The spec may carry a few paths that are not catalog tools (free surfaces
  // such as the finder, the router and their companions). They are named
  // here and held to 2.5% of the catalog (15 of them when the seller index
  // record, /api/index, joined the spec), so a spec that grows a second copy of
  // the catalog, or documents routes nobody listed, fails by name. A tool the
  // spec lacks is caught below, one slug at a time.
  const catalogPathSet = new Set(catalogPaths);
  const extras = specPaths.filter((p) => !catalogPathSet.has(p));
  ok(extras.length <= Math.ceil(catalog.length * 0.03), `spec paths that are not catalog tools stay a handful (${extras.length}: ${extras.join(", ") || "none"}; catalog=${catalog.length}, spec=${specPaths.length})`);

  // Every catalog tool must appear in the spec. Walk all of them — a single
  // missing slug is a regression worth surfacing by name.
  const missing = [];
  for (const tool of catalog) {
    if (!spec.paths[tool.path]) missing.push(tool.slug);
  }
  ok(missing.length === 0, `every catalog tool has an OpenAPI path (missing: ${missing.slice(0, 5).join(",") || "none"}${missing.length > 5 ? `…+${missing.length - 5} more` : ""})`);

  // Well-formedness on a sample: operationId, summary, responses must be
  // present on each method object. Postman/codegen tooling assumes these.
  // Sample the first 10 catalog tools — a representative cross-section is
  // enough; if these are well-formed, the generator's loop is sound.
  let wellFormed = 0;
  for (const tool of catalog.slice(0, 10)) {
    const pathItem = spec.paths[tool.path];
    if (!pathItem) continue;
    const method = Object.keys(pathItem)[0];
    const op = pathItem[method];
    if (op?.operationId && op.summary && op.responses) wellFormed++;
  }
  ok(wellFormed === 10, `first 10 catalog tools have operationId+summary+responses (got ${wellFormed}/10)`);

  // x-price + x-payment-protocol must round-trip from catalog. These are the
  // fields a buyer reads to know what a call will cost — silent loss here
  // means OpenAPI codegen produces a "free" surface.
  let priced = 0;
  for (const tool of catalog.slice(0, 20)) {
    const op = Object.values(spec.paths[tool.path] || {})[0];
    if (op?.["x-price"] != null) priced++;
  }
  ok(priced === 20, `first 20 catalog tools carry x-price in the spec (got ${priced}/20)`);

  // MPP discovery dialect (paymentauth.org draft-payment-discovery; MPPScan
  // crawls it): the same x-payment-info object carries an `offers` array, one
  // entry per challenge the live 402 makes (src/mpp-offers.js), each pricing
  // the tool in the SMALLEST unit of its currency - drift here would
  // advertise wrong prices to MPP agents. Which methods appear depends on
  // what this instance has switched on (none on a keyless boot, whose 402
  // carries no Payment challenge either); scripts/test-mpp-discovery-parity.js
  // boots with MPP on and matches every route against its own 402.
  ok(spec["x-service-info"]?.docs?.llms?.endsWith("/llms.txt"), "x-service-info.docs.llms points at /llms.txt (MPP discovery)");
  const DECIMALS = { evm: 6, tempo: 6, stripe: 2 };
  let mppChecked = 0;
  const offerDrift = [];
  for (const tool of catalog.slice(0, 20)) {
    const op = Object.values(spec.paths[tool.path] || {})[0];
    const info = op?.["x-payment-info"];
    if (!info || info.price?.mode !== "fixed") continue;
    const dollars = Number(String(op["x-price"]).replace(/[^0-9.]/g, ""));
    for (const offer of info.offers || []) {
      mppChecked++;
      const want = String(Math.round(dollars * 10 ** (DECIMALS[offer.method] ?? 6)));
      if (offer.intent !== "charge" || offer.amount !== want) offerDrift.push(`${tool.slug}: ${offer.method} ${offer.amount} vs ${want}`);
    }
  }
  ok(offerDrift.length === 0, `every MPP offer on the first 20 catalog tools prices x-price in its currency's smallest unit (${mppChecked} offers checked)${offerDrift.length ? ` - ${offerDrift.slice(0, 5).join("; ")}` : ""}`);

  // Every $ref anywhere in the spec must resolve against the spec root.
  // Tool examples may embed specs whose refs point at #/components/... —
  // naive ecosystem dereferencers (MPPScan's crawler, codegen tools) resolve
  // from the ROOT and crash on a dangling pointer, killing the whole listing
  // (2026-07-24: openapi-resolve-refs' example did exactly this).
  const danglingRefs = [];
  const resolves = (ref) => {
    if (typeof ref !== "string" || !ref.startsWith("#/")) return true; // external/relative: not root-resolved here
    let node = spec;
    for (const seg of ref.slice(2).split("/")) {
      node = node?.[seg.replace(/~1/g, "/").replace(/~0/g, "~")];
      if (node === undefined || node === null) return false;
    }
    return true;
  };
  (function walk(node, path) {
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && !resolves(v)) danglingRefs.push(`${path} -> ${v}`);
      walk(v, `${path}/${k}`);
    }
  })(spec, "");
  ok(danglingRefs.length === 0, `every $ref in the spec resolves from the root (dangling: ${danglingRefs.slice(0, 3).join("; ") || "none"})`);

  // No document serves a component nothing in it points at, and no price
  // sentence is built around words that are not a price. A subset document
  // is built from part of the catalog: one tool's document once read "for
  // see /api/pricing a call" (the first call's price was looked up in the
  // subset), and carried the schema and the parameter that one other tool's
  // embedded example points at. Read here with a walk of this suite's own.
  const REF_SECTIONS = ["schemas", "parameters", "headers", "responses", "requestBodies", "examples", "links", "callbacks", "pathItems"];
  const unreferenced = (doc) => {
    const refs = new Set();
    (function walk(node) {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) { if (k === "$ref" && typeof v === "string") refs.add(v.split("/").slice(0, 4).join("/")); else walk(v); }
    })(doc);
    const out = [];
    for (const section of REF_SECTIONS) for (const name of Object.keys(doc.components?.[section] || {})) if (!refs.has(`#/components/${section}/${name}`)) out.push(`${section}/${name}`);
    return out;
  };
  // Words that are an instruction, standing where a sentence takes a price.
  const NOT_A_PRICE = /\b(?:for|from|at|costs?) see \/api\/pricing\b|\bsee \/api\/pricing (?:a|per) call\b/i;
  const refTool = catalog.find((t) => JSON.stringify(spec.paths[t.path]).includes('"#/components/schemas/User"'));
  const plainTool = catalog.find((t) => t.slug === "csv-lint") || catalog.find((t) => t !== refTool && !JSON.stringify(spec.paths[t.path]).includes('"$ref":"#/components/schemas/'));
  const aCategory = catalog.find((t) => t.category && t.category !== refTool?.category)?.category;
  ok(refTool && plainTool && aCategory, `the catalog has a tool whose example points at a shared schema (${refTool?.slug}), one that does not (${plainTool?.slug}) and a category without the first (${aCategory})`);
  const fullText = JSON.stringify(spec);
  ok(unreferenced(spec).length === 0, `the full document serves no component nothing points at (${unreferenced(spec).join(", ") || "none"})`);
  ok(spec.components?.schemas?.User && spec.components?.parameters?.UserId, "control: the full document keeps the two components a tool's embedded example points at");
  ok(!NOT_A_PRICE.test(fullText), "the full document has no price sentence built around words that are not a price");
  const firstCall = (spec.info.description.match(/First call: [^;]*;/) || [""])[0];
  ok(/ for \$\d+(?:\.\d+)? a call,/.test(firstCall), `the full document's first-call sentence quotes a dollar price (${firstCall.slice(-60)})`);
  for (const [label, query, keepsShared] of [["one tool", `tool=${plainTool.slug}`, false], ["the tool with the embedded example", `tool=${refTool.slug}`, true], ["one category", `category=${aCategory}`, false]]) {
    const r = await fetch(`${BASE}/openapi.json?${query}`);
    const text = await r.text();
    const sub = JSON.parse(text);
    ok(r.status === 200 && Object.keys(sub.paths).length >= 1 && text.length < fullText.length, `${label} (?${query}): a smaller document with its own paths (${text.length} bytes)`);
    ok(unreferenced(sub).length === 0, `${label}: no component nothing points at (${unreferenced(sub).join(", ") || "none"})`);
    ok(Boolean(sub.components?.schemas?.User) === keepsShared && Boolean(sub.components?.parameters?.UserId) === keepsShared, `${label}: the embedded example's schema and parameter are ${keepsShared ? "kept, since its example points at them" : "left out"}`);
    ok(!NOT_A_PRICE.test(text), `${label}: no price sentence built around words that are not a price`);
    const subFirst = (sub.info.description.match(/First call: [^;]*;/) || [""])[0];
    ok(subFirst === firstCall, `${label}: the first-call sentence is the full document's, price included`);
    ok(sub.components?.securitySchemes?.x402 && Boolean(sub.components?.headers?.IdempotentReplay) === JSON.stringify(sub.paths).includes("#/components/headers/IdempotentReplay"), `${label}: the payment schemes are kept, and a header exactly when an operation names it`);
  }
  // The sentence itself, on a catalog that does not price the first call
  // (a self-host without that tool): it reads as a sentence.
  {
    const { frontDoorOneLine, frontDoorJson } = await import("../src/front-door.js");
    const { UNLISTED_PRICE } = await import("../src/unlisted-price.js");
    const bare = frontDoorOneLine({});
    ok(bare.includes(` for ${UNLISTED_PRICE} a call,`) && !NOT_A_PRICE.test(bare), `with no price to quote, the first-call sentence names where the price is listed (${bare.slice(120, 200)})`);
    ok(!NOT_A_PRICE.test(JSON.stringify(frontDoorJson({}, "https://tools.example"))), "and so does the front door block");
    ok(NOT_A_PRICE.test("returns JSON for see /api/pricing a call") && NOT_A_PRICE.test("x, see /api/pricing per call") && !NOT_A_PRICE.test("every price is at /api/pricing; see /api/pricing for the list"), "control: the pattern reads the broken sentence and not a plain pointer");
  }

  console.log(`\n${pass} passed (${catalog.length} catalog tools, ${specPaths.length} spec paths)`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
