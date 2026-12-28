// The two OpenAPI documents (src/openapi-compact.js): /openapi.json stays under
// its byte limit (a directory that reads a seller's spec refuses 1 MB), is a
// valid OpenAPI 3.1 document, and says the same as /openapi-full.json on every
// operation: price, networks, method, inputs, and the MPP offers.
//
//   node scripts/test-openapi-compact.js
import "./lib/offline-stores.js";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { bootFullCatalog, switchedToolsMissing } from "./lib/full-catalog-boot.js";
import { validate as validateMppDiscovery, listOperations } from "mppx/discovery";
import { inputSchemaOf, inputAliasesOf } from "../mcp/required-fields.js";
import { imageFieldsOf } from "../mcp/local-files.js";
import { componentRefs, unreferencedComponents } from "../src/openapi-components.js";
import { compactOpenapi, shortDescription, withoutOptionalLead, OPENAPI_COMPACT_MAX_BYTES, FIELD_TEXT_MAX, REPEATED_TEXT_MAX } from "../src/openapi-compact.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const list = (xs) => `${xs.length}${xs.length ? `: ${xs.slice(0, 5).join("; ")}` : ""}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const HARD_MAX = 1_000_000;

/** The differences in one operation's payment terms, its set read from `rails`. */
export function paymentDiffs(full, compact, rails) {
  const out = [];
  const a = full["x-payment-info"], b = compact["x-payment-info"];
  if (Boolean(a) !== Boolean(b)) return ["x-payment-info on one side only"];
  if (full["x-price"] !== compact["x-price"]) out.push("x-price");
  if (!a) return out;
  for (const k of ["price", "quoteFormula", "premiumUsdByNetwork"]) if (!same(a[k], b[k])) out.push(k);
  const set = rails?.sets?.[b.rails];
  if (!set) return [...out, `no rails set ${b.rails}`];
  const terms = (o) => [o.intent, o.method, o.currency, o.chainId ?? null, o.description];
  const offers = rails.mppOffers[set.mpp] || [];
  if (!same(a.offers.map(terms), offers.map(terms))) out.push("MPP offers");
  // The amount a reader works out from the set is the one the whole document states.
  for (const [i, o] of a.offers.entries()) {
    const d = offers[i]?.decimals;
    if (o.amount !== null && String(Math.round(Number(a.price.amount) * 10 ** d)) !== o.amount) out.push(`amount of offer ${i}`);
    if (o.amount === null && a.price.mode === "fixed" && d !== undefined) out.push(`offer ${i} is quoted in the 402 and carries decimals`);
  }
  const { description: _d, chainId: _c, ...first } = a.offers[0] || {};
  if (!same(a.offers.length ? [first] : undefined, b.offers)) out.push("first offer");
  if (!same(a.protocols.slice(0, 2), b.protocols)) out.push("protocols");
  if (Boolean(a.nanopayments) !== Boolean(set.nanopayments) || (a.nanopayments && !same(a.nanopayments, rails.nanopayments))) out.push("nanopayments");
  // Every request header the whole document lists, the challenge address aside.
  const plain = (p) => [p.name, p.description.replace(/slug=[^.]+\.$/, "slug=")];
  const inline = (compact.parameters || []).filter((p) => p.in === "header").map((p) => p.name);
  const heads = set.headers.map((h) => rails.headers[h]);
  if (!same((full.parameters || []).filter((p) => p.in === "header" && !(p.name === "Prefer" && inline.includes("Prefer"))).map(plain), heads.map(plain))) out.push("request headers");
  if (inline.includes("Prefer")) {
    const wait = (o) => /\bwait=(\d+)/.exec(o.parameters.find((p) => p.name === "Prefer").description)?.[1];
    if (!wait(full) || wait(full) !== wait(compact)) out.push("the wait= a Prefer header names");
  } else if (full["x-agent402-async"]?.withoutPrefer === 400) out.push("a route that refuses a call without Prefer does not say so");
  if ((a.price.mode === "dynamic") !== /\(from \$[\d.]+\/call\)$/.test(compact.summary)) out.push("a price that moves with the request is not said beside the name");
  // The networks the whole document's price sentence names.
  const said = / over x402 \((.*?)\)(?: or MPP|\.)/.exec(full.description)?.[1] || "";
  const nets = rails.networks[set.x402] || [];
  const names = said.replace(/\b(?:USDC|USDG|USD1|or|on)\b/g, "").split(",").flatMap((x) => x.split(/\s{2,}/)).map((x) => x.trim()).filter(Boolean).sort();
  if (!same(names, nets.map((n) => n.name).sort())) out.push(`networks (${said} against ${nets.map((n) => n.name)})`);
  return out;
}

/** A schema with every description taken out, and the descriptions by place. */
function bare(node, at = "", texts = {}) {
  if (Array.isArray(node)) return node.map((x, i) => bare(x, `${at}[${i}]`, texts));
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).flatMap(([k, v]) => {
    if (k === "description" && typeof v === "string") { texts[at] = v; return []; }
    return [[k, bare(v, `${at}.${k}`, texts)]];
  }));
}
/** The differences in what one operation takes. */
export function inputDiffs(full, compact) {
  const out = [];
  const ft = {}, ct = {};
  const query = (o) => (o.parameters || []).filter((p) => p.in !== "header").map(({ required, ...p }) => ({ ...p, required: Boolean(required) }));
  const sorted = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  if (sorted(bare(query(full), "", ft)) !== sorted(bare(query(compact), "", ct))) out.push("query parameters");
  const body = (o) => Object.fromEntries(Object.entries(o.requestBody?.content || {}).map(([t, m]) => [t, m.schema]));
  if (sorted(bare(body(full), "body", ft)) !== sorted(bare(body(compact), "body", ct)) || full.requestBody?.required !== compact.requestBody?.required) out.push("body schema");
  for (const [at, whole] of Object.entries(ft)) { const t = withoutOptionalLead(whole); if (!ct[at] || !(ct[at] === t || (t.length > REPEATED_TEXT_MAX && ct[at].endsWith("...") && t.startsWith(ct[at].slice(0, -3))))) out.push(`text of ${at}`); }
  if (!same(inputAliasesOf(full), inputAliasesOf(compact))) out.push("input aliases");
  return out;
}

const srv = await bootFullCatalog({ label: "openapi-compact" });
try {
  const read = async (p) => { const r = await fetch(`${srv.url}${p}`); return { r, text: await r.text() }; };
  const [{ r: cr, text }, { r: fr, text: fullText }, pricing] = await Promise.all([read("/openapi.json"), read("/openapi-full.json"), fetch(`${srv.url}/api/pricing`).then((r) => r.json())]);
  const spec = JSON.parse(text), full = JSON.parse(fullText);
  const bytes = Buffer.byteLength(text);
  ok(cr.status === 200 && fr.status === 200 && /application\/json/.test(cr.headers.get("content-type")) && /application\/json/.test(fr.headers.get("content-type")), "both documents answer JSON");
  ok(bytes <= OPENAPI_COMPACT_MAX_BYTES, `/openapi.json is ${bytes.toLocaleString("en-US")} bytes, at most ${OPENAPI_COMPACT_MAX_BYTES.toLocaleString("en-US")} (readers refuse ${HARD_MAX.toLocaleString("en-US")}; /openapi-full.json is ${Buffer.byteLength(fullText).toLocaleString("en-US")})`);
  ok(OPENAPI_COMPACT_MAX_BYTES <= HARD_MAX * 0.9, "the limit keeps ten percent under what readers refuse");
  const slugs = pricing.endpoints.map((e) => e.slug), missing = switchedToolsMissing(slugs);
  ok(slugs.length >= 690 && missing.length === 0 && spec.paths["/api/onramp-session"] && Object.keys(spec.paths).some((p) => p.startsWith("/api/receipt/")), `measured with every switched and key-gated tool listed (${slugs.length} tools, ${Object.keys(spec.paths).length} paths; missing ${list(missing)})`);
  for (const [p, r] of [["/openapi.json", cr], ["/openapi-full.json", fr]]) {
    const again = await fetch(`${srv.url}${p}`, { headers: { "If-None-Match": r.headers.get("etag") } });
    ok(again.status === 304 && r.headers.get("etag").length > 10, `${p}: a repeat read with its ETag is a 304`);
  }
  ok(cr.headers.get("etag") !== fr.headers.get("etag"), "each document has its own ETag");

  // ---- the document itself
  ok(spec.openapi === "3.1.0" && spec.info.title && spec.info.version && spec.info.contact?.email, `OpenAPI 3.1 with a title, version and contact email (${spec.info.contact?.email})`);
  ok(/^https?:\/\/[^/]+\/docs$/.test(spec.externalDocs?.url) && full.externalDocs?.url === spec.externalDocs.url, `externalDocs names the docs page (${spec.externalDocs?.url})`);
  const guidance = spec.info["x-guidance"] || "";
  ok(guidance.includes("/openapi-full.json") && guidance.includes("?tool=<slug>") && guidance.includes(full.info["x-guidance"]), "x-guidance says where the whole document is, before the paying steps");
  ok(guidance.length / 3.5 < 1000, `x-guidance is under 1,000 tokens (${guidance.length} characters)`);
  ok(spec.info["x-full-document"].endsWith("/openapi-full.json"), "info.x-full-document is the whole document's address");
  const refs = [...componentRefs(spec)];
  const at = (ref) => ref.slice(2).split("/").reduce((n, k) => n?.[k], spec);
  ok(refs.every(at) && unreferencedComponents(spec).length === 0, `every $ref resolves and no component is left unnamed (${refs.join(", ")})`);
  ok(!JSON.stringify(Object.values(spec.paths).flatMap((i) => Object.values(i)).map((o) => [o.parameters, o.requestBody?.content && Object.values(o.requestBody.content).map((m) => m.schema)])).includes('"$ref"'), "no input sits behind a $ref: installed clients read inputs without resolving one");
  const ajv = addFormats(new Ajv2020({ strict: false, allErrors: false }));
  const ids = new Set(), faults = [];
  for (const [path, item] of Object.entries(spec.paths)) for (const [method, op] of Object.entries(item)) {
    const w = `${method} ${path}`;
    if (!/^\/[^?#]*$/.test(path) || !["get", "post"].includes(method)) faults.push(`${w} is no path and method`);
    if (!op.operationId || ids.has(op.operationId)) faults.push(`${w} operationId ${op.operationId}`);
    ids.add(op.operationId);
    if (!op.summary || !op.description || !Object.keys(op.responses || {}).length || Object.values(op.responses).some((r) => !r.$ref && typeof r.description !== "string")) faults.push(`${w} lacks a summary, description or response text`);
    const params = op.parameters || [];
    if (new Set(params.map((p) => `${p.in}:${p.name}`)).size !== params.length || params.some((p) => !p.name || !["query", "path", "header"].includes(p.in) || !p.schema || (p.in === "path" && p.required !== true))) faults.push(`${w} parameters`);
    for (const s of [...params.map((p) => p.schema), ...Object.values(op.requestBody?.content || {}).map((m) => m.schema)]) { try { ajv.compile(s); } catch (e) { faults.push(`${w} schema: ${e.message}`); } }
  }
  ok(faults.length === 0, `every operation is well formed (${ids.size}; faults ${list(faults)})`);
  const mppFaults = validateMppDiscovery(spec).filter((e) => e.severity === "error");
  ok(mppFaults.length === 0 && listOperations(spec).length === ids.size, `the MPP library reads it with no error (${list(mppFaults.map((e) => `${e.path} ${e.message}`))})`);

  // ---- the same facts as the whole document, operation by operation
  const pay = [], input = [], shape = [], unsaid = [];
  const MARKINGS = [/model-backed/i, /not investment advice/i, /not medical advice/i, /not affiliated/i, /not endorsed/i, /powered by/i, /CC BY/, /ai-generated voice/i];
  const priceOf = new Map(pricing.endpoints.map((e) => [`${e.method} ${e.path}`, e.price]));
  let ops = 0, paid = 0;
  for (const [path, item] of Object.entries(full.paths)) for (const [method, op] of Object.entries(item)) {
    ops++;
    const w = `${method.toUpperCase()} ${path}`;
    const c = spec.paths[path]?.[method];
    if (!c) { shape.push(`${w} missing`); continue; }
    if (c.operationId !== op.operationId || !same(c.tags, op.tags)) shape.push(`${w} operationId or tags`);
    // A 200 the whole document gives as bytes keeps its media types.
    const types = Object.keys(op.responses[200]?.content || {});
    if (types.length && !same(types, ["application/json"]) && !same(types, Object.keys(c.responses[200]?.content || {}))) shape.push(`${w} answer types`);
    if (op["x-payment-info"]) {
      paid++;
      for (const re of MARKINGS) if (re.test(op.description.split("\n\nPrice:")[0]) && !re.test(c.description)) unsaid.push(`${w} ${re.source}`);
      if (!c.parameters?.length && !c.requestBody) shape.push(`${w} names no input of any kind`);
      if (c.responses[402]?.$ref !== "#/components/responses/402") shape.push(`${w} has no 402`);
      if (priceOf.has(w) && priceOf.get(w) !== c["x-price"]) pay.push(`${w} is not at its /api/pricing price`);
    }
    for (const d of paymentDiffs(op, c, spec["x-payment-rails"])) pay.push(`${w} ${d}`);
    for (const d of inputDiffs(op, c)) input.push(`${w} ${d}`);
    if (op["x-payment-info"] && !same(inputSchemaOf(method.toUpperCase(), c).required, inputSchemaOf(method.toUpperCase(), op).required)) input.push(`${w} required fields as agent402-mcp reads them`);
  }
  ok(ops > 600 && ops === ids.size && shape.length === 0, `the same operations in both (${ops}; faults ${list(shape)})`);
  ok(paid > 600 && pay.length === 0, `every paid operation has the same price, networks and MPP offers (${paid}; faults ${list(pay)})`);
  ok(unsaid.length === 0, `a shorter description keeps each marking, credit and disclaimer (faults ${list(unsaid)})`);
  ok(input.length === 0, `every operation takes the same inputs, with a field text cut past ${FIELD_TEXT_MAX} characters, or ${REPEATED_TEXT_MAX} where an earlier operation gave it (faults ${list(input)})`);
  ok(spec.components.responses[402].description === full.paths["/api/hash"].post.responses[402].description, "the shared 402 text is the whole document's");
  ok(same(spec.components.securitySchemes, full.components.securitySchemes) && same(spec["x-mpp-flagship"], full["x-mpp-flagship"]) && spec["x-agent402-input-aliases-version"] === full["x-agent402-input-aliases-version"], "the document-level marks a client reads are unchanged");
  const files = (doc) => Object.entries(doc.paths).filter(([, i]) => i.post?.requestBody).map(([p, i]) => [p, [...imageFieldsOf({ method: "POST", inputSchema: inputSchemaOf("POST", i.post), inputAliases: inputAliasesOf(i.post) })], i.post["x-agent402-max-body-bytes"]]).filter(([, f]) => f.length);
  ok(files(full).length >= 10 && same(files(spec), files(full)), `agent402-mcp finds the same fields that take a local image file, each with its body limit (${files(full).length} tools)`);
  const limits = Object.entries(full.paths).filter(([p, i]) => { const l = i.post?.["x-agent402-max-body-bytes"]; return l && l !== 102_400 && spec.paths[p].post["x-agent402-max-body-bytes"] !== l; });
  ok(limits.length === 0, `a route with a body limit of its own states it (${list(limits.map(([p]) => p))})`);

  // ---- the 402 itself agrees with the networks the set names
  const r402 = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const methods = [...(r402.headers.get("www-authenticate") || "").matchAll(/method="([^"]+)"/g)].map((m) => m[1]);
  const set = spec["x-payment-rails"].sets[spec.paths["/api/hash"].post["x-payment-info"].rails];
  ok(r402.status === 402 && same([...new Set(methods)].sort(), [...new Set(spec["x-payment-rails"].mppOffers[set.mpp].map((o) => o.method))].sort()), `a live 402 offers the MPP methods its set names (${[...new Set(methods)]})`);

  // ---- every pointer in a live 402 leads to a full example
  const pointers = [], lost = [];
  const queue = [...pricing.endpoints];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let e; (e = queue.pop());) {
      const r = await fetch(`${srv.url}${e.path}`, { method: e.method, headers: { "content-type": "application/json" }, body: e.method === "POST" ? "{}" : undefined });
      const said = JSON.parse(Buffer.from(r.headers.get("payment-required") || "e30=", "base64").toString("utf8")).extensions?.bazaar?.info || {};
      await r.arrayBuffer();
      const sides = [["output", said.output?.example, (op) => Object.values(op.responses[200].content)[0]?.example], ["input", said.input, (op) => Object.values(op.requestBody.content)[0]?.example]];
      for (const [side, value, whole] of sides) for (const [, address] of JSON.stringify(value ?? null).matchAll(/full example[^/]*(\/openapi[^"> ]*)/g)) {
        pointers.push(`${e.slug} ${side}`);
        const doc = JSON.parse((await read(address)).text);
        const ex = doc.paths?.[e.path]?.[e.method.toLowerCase()] && whole(doc.paths[e.path][e.method.toLowerCase()]);
        if (address !== `/openapi.json?tool=${e.slug}` || !ex || typeof ex !== "object" || !Object.keys(ex).length || /full example/.test(JSON.stringify(ex))) lost.push(`${e.slug} ${side} ${address}`);
      }
    }
  }));
  ok(pointers.length > 20 && lost.length === 0, `each 402 that shortens an example names an address holding the full one (${pointers.length} pointers; faults ${list(lost)})`);

  // ---- one tool's operation is still whole
  const oneDoc = JSON.parse((await read("/openapi.json?tool=hash")).text);
  const unranked = (item) => JSON.stringify(item, (k, v) => (k === "x-mpp-flagship" ? undefined : v)); // its order counts within the document
  ok(unranked(oneDoc.paths["/api/hash"]) === unranked(full.paths["/api/hash"]), "?tool=<slug> answers that operation as the whole document has it");

  // ---- controls
  const hash = full.paths["/api/hash"].post, chash = spec.paths["/api/hash"].post, rails = spec["x-payment-rails"];
  const edit = (o, f) => { const c = structuredClone(o); f(c); return c; };
  ok(paymentDiffs(hash, edit(chash, (c) => { c["x-payment-info"].price.amount = "0.002"; }), rails).includes("price")
    && paymentDiffs(hash, chash, edit(rails, (r) => { r.mppOffers[r.sets[chash["x-payment-info"].rails].mpp].pop(); })).includes("MPP offers")
    && paymentDiffs(hash, chash, edit(rails, (r) => { Object.values(r.networks)[0].pop(); })).some((d) => d.startsWith("networks"))
    && paymentDiffs(hash, chash, edit(rails, (r) => { r.sets[chash["x-payment-info"].rails].headers.pop(); })).includes("request headers"), "control: a changed price, a lost offer, a lost network and a lost header are each caught");
  ok(inputDiffs(hash, edit(chash, (c) => { delete c.requestBody.content["application/json"].schema.properties.algo; })).includes("body schema")
    && inputDiffs(hash, edit(chash, (c) => { c.requestBody.content["application/json"].schema.properties.algo.description = "x"; })).some((d) => d.startsWith("text of")), "control: a lost field and a changed field text are caught");
  ok(Buffer.byteLength(fullText) > OPENAPI_COMPACT_MAX_BYTES, "control: the whole document is over the limit");
  const d = shortDescription("Reads a page. It does this for you over many words that do not matter here at all, and then some more words follow it to pass the limit. Model-backed. Not investment advice.");
  const long = shortDescription(`Hand over a topic and get a finished article back with a great many words in its first sentence (not affiliated with that site): more words, model-backed, and so on until the end.`);
  ok(/\.\.\.|\.$/.test(long) && long.includes("Not affiliated with that site.") && long.includes("Model-backed.") && long.length < 200, `a long sentence gives only the clauses that carry a marking (${long})`);
  ok(d.startsWith("Reads a page.") && d.includes("Model-backed.") && d.includes("Not investment advice."), `a shortened description keeps its marking and disclaimer (${d})`);
  ok(compactOpenapi({ info: {}, components: { securitySchemes: {} }, paths: {} }, { baseUrl: "https://x.example", rows: new Map() }).info["x-full-document"] === "https://x.example/openapi-full.json", "an empty catalog still builds");
} finally { await srv.stop(); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
