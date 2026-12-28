// agent402-mcp refuses a call missing a required field before it pays
// (mcp/required-fields.js). It must never refuse a call this server serves:
// every tool's published example and every corpus case that expects an
// answer (scripts/corpus/*.json, status below 400) is run through the
// package's own check against a FREE_MODE boot's /api/pricing and
// /openapi.json, and none may be refused. Controls: an empty call to a tool
// with a required field is still refused, a required field sent under a name
// the server accepts (x-agent402-input-aliases) is not, and time-convert,
// whose handler reads no value as now, lists no required field.
// The same holds for every example and served case sent wrapped in
// `params`, `input` or `args` on a POST (the service unwraps them,
// src/handler-input.js), with the package's unwrap held equal to the
// service's own; for a POST field sent as null wherever the service answers
// it; and against a document without the x-agent402-input-aliases-version
// mark the package checks nothing at all.
import "./lib/offline-stores.js";
import { fitsBody, statedIn, statedMaxOf } from "../src/stated-length.js";
import { readdirSync, readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";
import { missingRequired, inputAliasesOf, inputSchemaOf, requiredCheckOf, servedInputOf } from "../mcp/required-fields.js";
import { handlerInputOf } from "../src/handler-input.js";
import { imageFieldsOf, resolveLocalFiles } from "../mcp/local-files.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({ env: { FREE_MODE: "true" }, stores: "mcp-required" });
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const openapi = await (await fetch(`${srv.url}/openapi.json`)).json();
  // The published examples are in the whole document; the schemas checked are the ones the package reads.
  const whole = await (await fetch(`${srv.url}/openapi-full.json`)).json();
  ok(requiredCheckOf(openapi) === true, `/openapi.json carries the x-agent402-input-aliases-version mark (${openapi["x-agent402-input-aliases-version"]})`);
  const checkRequired = requiredCheckOf(openapi);
  const tools = new Map();
  for (const e of pricing.endpoints || []) {
    const slug = e.slug ?? e.docs?.split("/tools/").pop();
    if (!slug) continue;
    const op = openapi.paths?.[e.path]?.[String(e.method).toLowerCase()];
    // The package builds its catalog entry from these same three reads (mcp/index.js loadCatalog).
    const tool = { slug, method: e.method, inputSchema: inputSchemaOf(e.method, op), inputAliases: inputAliasesOf(op), checkRequired };
    let example = null;
    if (e.method === "GET") example = Object.fromEntries((op?.parameters || []).filter((p) => p.in === "query" && p.example !== undefined).map((p) => [p.name, p.example]));
    else example = whole.paths?.[e.path]?.[String(e.method).toLowerCase()]?.requestBody?.content?.["application/json"]?.example ?? null;
    tools.set(slug, { tool, example });
  }
  ok(tools.size >= 400, `the catalog read from the boot (${tools.size} tools)`);

  const refused = [];
  let examples = 0, cases = 0;
  for (const [slug, { tool, example }] of tools) {
    if (!example || typeof example !== "object") continue;
    examples++;
    const m = missingRequired(tool, example);
    if (m.length) refused.push(`example ${slug}: ${m.join(",")}`);
  }
  const dir = new URL("./corpus/", import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    for (const c of JSON.parse(readFileSync(new URL(f, dir), "utf8")).cases || []) {
      if (Number(c.expect?.status || 200) >= 400) continue;
      const t = tools.get(c.slug);
      if (!t) continue;
      cases++;
      const m = missingRequired(t.tool, c.input);
      if (m.length) refused.push(`corpus ${f} ${c.slug} "${c.name || ""}": ${m.join(",")}`);
    }
  }
  ok(examples >= 400 && cases >= 300 && refused.length === 0, `no published example (${examples}) or served corpus case (${cases}) is refused by the package's pre-payment check (${refused.slice(0, 10).join("; ") || "none"})`);

  // The same inputs wrapped as the service accepts them on a POST: in
  // params, input or args, and in input inside params (src/handler-input.js).
  const wrappedRefused = [];
  let wrappedShapes = 0;
  const wraps = [(x) => ({ params: x }), (x) => ({ input: x }), (x) => ({ args: x }), (x) => ({ params: { input: x } })];
  const postInputs = [];
  for (const [slug, { tool, example }] of tools) {
    if (tool.method !== "GET" && example && typeof example === "object") postInputs.push([`example ${slug}`, tool, example]);
  }
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    for (const c of JSON.parse(readFileSync(new URL(f, dir), "utf8")).cases || []) {
      const t = tools.get(c.slug);
      if (!t || t.tool.method === "GET" || Number(c.expect?.status || 200) >= 400 || !c.input || typeof c.input !== "object") continue;
      postInputs.push([`corpus ${f} ${c.slug}`, t.tool, c.input]);
    }
  }
  for (const [label, tool, input] of postInputs) {
    for (const [i, w] of wraps.entries()) {
      wrappedShapes++;
      const m = missingRequired(tool, w(input));
      if (m.length) wrappedRefused.push(`${label} wrap ${i}: ${m.join(",")}`);
    }
  }
  ok(postInputs.length >= 300 && wrappedRefused.length === 0, `no POST example or served case wrapped in params, input or args (${wrappedShapes} shapes) is refused (${wrappedRefused.slice(0, 10).join("; ") || "none"})`);

  // The package's unwrap is the service's own: every shape reads the same
  // fields through servedInputOf and through handlerInputOf.
  const shapes = [
    { params: { a: 1 } }, { input: { a: 1 }, a: 2 }, { args: { a: 1 }, params: { a: 3 } },
    { params: { input: { a: 1 } } }, { input: { params: { a: 1 } } }, { args: { b: null }, b: undefined },
    { params: [1, 2] }, { params: "x" }, { input: null }, { a: null, params: { a: 5 } }, { args: { params: { q: "x" } } },
  ];
  const differ = shapes.filter((body) => {
    const pkg = servedInputOf("POST", body);
    const srvIn = handlerInputOf({ body: JSON.parse(JSON.stringify(body)), query: {} });
    return JSON.stringify(pkg) !== JSON.stringify(srvIn);
  });
  ok(differ.length === 0, `the package reads a wrapped body exactly as the service does (${differ.map((d) => JSON.stringify(d)).join("; ") || "all equal"})`);

  // A POST required field sent as null: whether it is missing is the tool's
  // own answer. Every free tool's example is sent with each required field
  // null; the package never refuses one the service answers, so a null
  // counts as present on a POST.
  const nullServed = [];
  let nullTried = 0;
  for (const e of pricing.endpoints || []) {
    const slug = e.slug ?? e.docs?.split("/tools/").pop();
    const t = tools.get(slug);
    if (e.method !== "POST" || !e.computePayable || !t?.example || typeof t.example !== "object") continue;
    for (const k of t.tool.inputSchema.required || []) {
      nullTried++;
      const body = { ...t.example, [k]: null };
      const r = await fetch(`${srv.url}${e.path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      await r.arrayBuffer();
      if (r.status < 400) nullServed.push([slug, k, missingRequired(t.tool, body)]);
    }
  }
  const nullRefused = nullServed.filter(([, , m]) => m.length);
  ok(nullTried >= 100 && nullServed.length > 0 && nullRefused.length === 0, `no null POST field the service answers is refused (${nullServed.length} of ${nullTried} served: ${nullServed.slice(0, 4).map(([s, k]) => `${s}.${k}`).join(", ")}; refused ${nullRefused.map(([s, k]) => `${s}.${k}`).join(", ") || "none"})`);

  // Local image files (mcp/local-files.js): the fields that take one are read
  // from the real catalog's inputSchema shapes, every POST operation with a
  // JSON body publishes the body limit its parser applies, and no published
  // example is read as a local path (with no folder allowed, a value read as
  // one would be refused).
  const imageFields = (slug) => { const t = tools.get(slug); if (!t) return []; const op = openapi.paths?.[pricing.endpoints.find((e) => (e.slug ?? e.docs?.split("/tools/").pop()) === slug)?.path]?.post; return [...imageFieldsOf({ ...t.tool, inputAliases: inputAliasesOf(op) })].sort(); };
  ok(JSON.stringify(imageFields("v1-images-edit")) === JSON.stringify(["file", "image", "images", "photo"]), `v1-images-edit: image and its accepted other names take a local file (${imageFields("v1-images-edit")})`);
  for (const [slug, field] of [["image-animate", "image"], ["barcode-decode", "image"], ["images-to-pdf", "images"], ["image-ocr", "url"], ["image-describe", "image"]]) {
    ok(imageFields(slug).includes(field), `${slug}: ${field} takes a local file (${imageFields(slug)})`);
  }
  ok(!imageFields("image-describe").includes("imageUrl") && !imageFields("linkedin-article").includes("images"), "control: a URL-only image field and an object named images take no file");
  const withImages = [...tools.values()].filter(({ tool }) => imageFieldsOf(tool).size > 0);
  const misread = withImages.filter(({ tool, example }) => example && typeof example === "object" && resolveLocalFiles(tool, example, { roots: [] }).refusal).map(({ tool }) => tool.slug);
  ok(withImages.length >= 10 && misread.length === 0, `no published example of the ${withImages.length} tools with an image field is read as a local file (${misread.join(", ") || "none"})`);
  const jsonOps = (pricing.endpoints || []).filter((e) => e.method !== "GET").map((e) => [e.method, whole.paths?.[e.path]?.[e.method.toLowerCase()]]).filter(([, op]) => op?.requestBody?.content?.["application/json"]);
  const unlabeled = jsonOps.filter(([, op]) => !Number.isInteger(op["x-agent402-max-body-bytes"]));
  ok(jsonOps.length >= 100 && unlabeled.length === 0, `every catalog operation with a JSON body publishes x-agent402-max-body-bytes on /openapi-full.json (${jsonOps.length} operations, without: ${unlabeled.map(([m, op]) => `${m} ${op.operationId}`).join(", ") || "none"})`);
  const limitOf = (path) => openapi.paths?.[path]?.post?.["x-agent402-max-body-bytes"];
  ok(limitOf("/v1/images/edits") === 34 * 1024 * 1024 && limitOf("/api/image-animate") === 9 * 1024 * 1024 && limitOf("/api/image-ocr") === 13 * 1024 * 1024 && limitOf("/api/barcode-decode") === 100 * 1024, `the published limits are the parsers' (${limitOf("/v1/images/edits")}, ${limitOf("/api/image-animate")}, ${limitOf("/api/image-ocr")}, ${limitOf("/api/barcode-decode")})`);
  // A length a tool states is one its parser takes, in any script; where an
  // unpaid body is never read that far, the request's limit stands beside it.
  const posts = (pricing.endpoints || []).filter((e) => e.method === "POST").map((e) => ({ path: e.path, free: e.computePayable, op: whole.paths?.[e.path]?.post })).filter((x) => x.op?.requestBody).map((x) => ({ ...x, max: x.op["x-agent402-max-body-bytes"], schema: x.op.requestBody.content?.["application/json"]?.schema }));
  const long = posts.filter((x) => !x.free && Math.max(statedMaxOf(x.schema), statedIn(x.op.description)) >= 30_000);
  const short = long.filter((x) => !fitsBody(Math.max(statedMaxOf(x.schema), statedIn(x.op.description)), x.max));
  ok(long.length >= 8 && long.some((x) => x.path === "/api/docx-create") && short.length === 0, `every paid tool takes the text length it states, in any script (${long.length} tools; too small: ${short.map((x) => x.path).join(", ") || "none"})`);
  const bare = (schema, max) => !schema || typeof schema !== "object" ? [] : [...(!fitsBody(Math.max(statedIn(schema.description), Number(schema.maxLength) || 0), max) && !String(schema.description).includes(`${max / 1024} KB`) ? [schema.description || "?"] : []), ...Object.values(schema.properties || {}).flatMap((v) => bare(v, max)), ...bare(schema.items, max)];
  const held = posts.filter((x) => x.free && !fitsBody(Math.max(statedMaxOf(x.schema), statedIn(x.op.description)), x.max));
  const unsaid = held.filter((x) => bare(x.schema, x.max).length || (!fitsBody(statedIn(x.op.description), x.max) && !x.op.description.includes(`${x.max / 1024} KB`)));
  const never = held.filter((x) => Math.max(statedMaxOf(x.schema), statedIn(x.op.description)) > x.max);
  ok(held.length >= 8 && unsaid.length === 0 && never.length === 0, `every free tool states the request limit beside a length it may not hold, and none it can never hold (${held.length} tools; unsaid: ${unsaid.map((x) => x.path).join(", ") || "none"}; never: ${never.map((x) => x.path).join(", ") || "none"})`);
  const sized = async (n) => { const pad = "A".repeat(Math.max(0, n - 30)); const r = await fetch(`${srv.url}/api/barcode-decode`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image: pad }) }); await r.arrayBuffer(); return r.status; };
  const under = await sized(limitOf("/api/barcode-decode") - 200), over = await sized(limitOf("/api/barcode-decode") + 200);
  ok(under !== 413 && over === 413, `barcode-decode's parser answers 413 just over its published limit and reads a body just under it (${under}, ${over})`);

  // Controls.
  const site = tools.get("site-map")?.tool, search = tools.get("search")?.tool, wb = tools.get("wallet-balance")?.tool;
  ok(!!wb && missingRequired(wb, {}).length > 0, `control: an empty call to wallet-balance is still refused (${wb ? missingRequired(wb, {}).join(",") : "no tool"})`);
  const getTool = [...tools.values()].map((t) => t.tool).find((t) => t.method === "GET" && (t.inputSchema.required || []).length);
  const getField = getTool?.inputSchema.required[0];
  ok(!!getTool && missingRequired(getTool, { params: { [getField]: "x" } }).includes(getField), `control: a GET sends a wrapper as query text, which the service does not unwrap, so it is still refused (${getTool?.slug})`);
  ok(!!wb && wb.method === "POST" && missingRequired(wb, { params: {} }).includes("address") && missingRequired(wb, { input: { chain: "base" } }).includes("address") && missingRequired(wb, { args: { params: { address: "0xabc" } } }).includes("address"), "control: a POST wrapper without the required field, or one the service does not unwrap (params inside args), is still refused");
  ok(!!wb && missingRequired({ ...wb, checkRequired: false }, {}).length === 0 && !requiredCheckOf({ paths: openapi.paths }), "a document without the x-agent402-input-aliases-version mark: nothing is checked");
  ok(!!site && missingRequired(site, {}).includes("url") && missingRequired(site, { urls: ["https://example.com/"] }).length === 0, "site-map: urls stands in for url, and an empty call is still refused");
  ok(!!search && missingRequired(search, { query: "x" }).length === 0 && missingRequired(search, {}).length > 0, "search: query stands in for q, and an empty call is still refused");
  const tc = tools.get("time-convert")?.tool;
  ok(!!tc && !(tc.inputSchema.required || []).includes("value") && missingRequired(tc, {}).length === 0, "time-convert lists no required value (its handler reads none as now)");
  const r = await fetch(`${srv.url}/api/time-convert`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ number: 1781172000 }) });
  const b = await r.json().catch(() => ({}));
  ok(r.status === 200 && b.epochSeconds === 1781172000, `time-convert still fills value from a synonym (${r.status} ${b.epochSeconds})`);
  const now = await fetch(`${srv.url}/api/time-convert`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const nb = await now.json().catch(() => ({}));
  ok(now.status === 200 && Math.abs(nb.epochSeconds - Date.now() / 1000) < 120, `time-convert with no value answers the current time (${now.status})`);
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
