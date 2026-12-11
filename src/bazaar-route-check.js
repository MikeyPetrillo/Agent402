// The vendor's bazaar route check, moved off the boot path.
//
// @x402/express builds its payment middleware and then, after one dynamic
// import, runs validateBazaarRouteExtensions over every route: a new Ajv
// instance and a schema compile per route, in one synchronous loop. With the
// whole catalog that loop held the event loop for seconds while the state
// stores' first reads were in flight, so their replies sat unread and their
// read timers fired first. The check only ever logs a warning; it decides
// nothing about how a route is served.
//
// So the middleware is built while the routes' bazaar declarations are out of
// sight of the vendor's "is bazaar needed" test (the declarations are put
// back on the same objects before the call returns, so every 402 still
// carries them), and the same vendor check runs here instead: one route at a
// time, a short slice per event-loop turn, after the server is up.
//
// An MCP tool declaration (info.input.type "mcp") is checked without the
// vendor route check's synthetic step: that check writes an HTTP `method`
// into any input that has none before validating, and an MCP input schema
// allows no such property, so it reports every valid MCP declaration as
// invalid.
//
// ONE SCHEMA COMPILER FOR THE WHOLE PASS. The vendor's schema step
// (validateDiscoveryExtension) builds a new draft 2020-12 Ajv instance for
// every route, and each one compiles the 2020-12 meta-schema again to check
// the route's schema before compiling it: hundreds of throwaway compilers,
// all garbage a moment later. On a paid boot that pass took the heap from
// about 470 MB to 1.7 GB for some seconds (the 2026-12-10 load run). The
// same step runs here on one shared instance, with the vendor's options and
// its checks in its order (the protocol shape first, then no external $ref
// or $id, then the route's info against the route's own schema), and each
// route's schema is removed from the instance once it is read, so the
// instance holds nothing between routes. The warnings are the vendor's words.
// scripts/test-bazaar-route-check.js holds the verdicts and words equal to
// the vendor's own route check over the real routes and a corpus of bad ones.
import Ajv2020 from "ajv/dist/2020.js";
import { validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";

let sharedAjv = null, compilers = 0;
const ajvFor = () => (sharedAjv ??= (compilers++, new Ajv2020({ strict: false, allErrors: true })));
/** For tests: how many compilers this process built, and how many route
 *  schemas the shared one still holds (the meta-schemas are not counted). */
export function bazaarSchemaCompilerState() {
  const held = sharedAjv ? [...sharedAjv._cache.keys()].filter((k) => !(k && typeof k === "object" && typeof k.$schema === "string" && /json-schema\.org/.test(k.$id || ""))).length : 0;
  return { instances: compilers, heldSchemas: held };
}
let compileAllowed;
const canCompileSchemas = () => (compileAllowed ??= (() => { try { new Function(""); return true; } catch { return false; } })());

/** The vendor's test: a $ref or $id that is not a local "#..." reference. */
function hasExternalSchemaReference(node) {
  if (Array.isArray(node)) return node.some((item) => hasExternalSchemaReference(item));
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if ((key === "$ref" || key === "$id") && (typeof value !== "string" || !value.startsWith("#"))) return true;
      if (hasExternalSchemaReference(value)) return true;
    }
  }
  return false;
}

const HTTP_VERB_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD)\b/i;
/** The vendor route check's synthetic step: an HTTP input with no method
 *  gets the route pattern's verb (else POST with a body, else GET). */
function withSyntheticMethod(ext, pattern) {
  const info = ext.info;
  const input = info?.input;
  if (!input || (typeof input.method === "string" && input.method)) return ext;
  const verb = pattern.match(HTTP_VERB_RE);
  const method = verb ? verb[1].toUpperCase() : input.body !== undefined || input.bodyType !== undefined ? "POST" : "GET";
  return { ...ext, info: { ...info, input: { ...input, method } } };
}

/** The vendor's schema step (validateDiscoveryExtension), on the shared
 *  compiler: { valid } or { valid: false, errors } in the vendor's words. */
export function validateExtensionSchema(extension) {
  const ajv = ajvFor();
  let schemaKey = null;
  try {
    if (hasExternalSchemaReference(extension.schema)) return { valid: false, errors: ["schema must not contain external $ref/$id references"] };
    schemaKey = extension.schema;
    const validate = ajv.compile(extension.schema);
    if (validate(extension.info)) return { valid: true };
    const errors = validate.errors?.map((err) => `${err.instancePath || "(root)"}: ${err.message}`) || ["Unknown validation error"];
    return { valid: false, errors };
  } catch (error) {
    return { valid: false, errors: [`Schema validation failed: ${error instanceof Error ? error.message : String(error)}`] };
  } finally {
    if (schemaKey && typeof schemaKey === "object") { try { ajv.removeSchema(schemaKey); } catch { /* nothing held */ } }
  }
}

/** One route's check, as the vendor's route check makes it (the synthetic
 *  method for an HTTP declaration, none for an MCP one). Warns in the
 *  vendor's words; never throws for a bad shape. */
export function validateBazaarRoute(routes) {
  for (const [pattern, cfg] of Object.entries(routes || {})) {
    const ext = cfg?.extensions?.bazaar;
    if (!ext) continue;
    if (!(typeof ext === "object" && "info" in ext && "schema" in ext)) {
      console.warn(`x402: Route "${pattern}" declares a bazaar extension but it is malformed (expected an object with "info" and "schema" fields)`);
      continue;
    }
    const spec = validateDiscoveryExtensionSpec(ext);
    if (!spec.valid) { console.warn(`x402: Route "${pattern}" has an invalid bazaar extension: ${spec.errors?.join(", ")}`); continue; }
    if (!canCompileSchemas()) continue;
    const result = validateExtensionSchema(ext.info?.input?.type === "mcp" ? ext : withSyntheticMethod(ext, pattern));
    if (!result.valid) console.warn(`x402: Route "${pattern}" has an invalid bazaar extension: ${result.errors?.join(", ")}`);
  }
}

/**
 * Run `build()` with each route config's `bazaar` extension hidden, then put
 * every one back. Returns what `build()` returns.
 */
export function withBazaarHidden(routes, build) {
  const held = [];
  for (const cfg of Object.values(routes || {})) {
    const ext = cfg && typeof cfg === "object" ? cfg.extensions : null;
    if (!ext || typeof ext !== "object" || !("bazaar" in ext)) continue;
    const rest = { ...ext };
    delete rest.bazaar;
    held.push([cfg, ext]);
    cfg.extensions = rest;
  }
  try { return build(); }
  finally { for (const [cfg, ext] of held) cfg.extensions = ext; }
}

/**
 * The vendor's check over `routes`, `sliceMs` of work per turn. Resolves
 * { routes, ms, longestTurnMs }. `validate` is injectable for tests.
 */
export async function checkBazaarRoutesInSlices(routes, { sliceMs = 15, validate = validateBazaarRoute, yieldTurn = () => new Promise((r) => setTimeout(r, 0)) } = {}) {
  const entries = Object.entries(routes || {}).filter(([, cfg]) => cfg?.extensions && "bazaar" in cfg.extensions);
  const t0 = performance.now();
  let longest = 0, i = 0;
  while (i < entries.length) {
    const turn0 = performance.now();
    do {
      const [pattern, cfg] = entries[i++];
      try { validate({ [pattern]: cfg }); } catch { /* the check only warns */ }
    } while (i < entries.length && performance.now() - turn0 < sliceMs);
    longest = Math.max(longest, performance.now() - turn0);
    if (i < entries.length) await yieldTurn();
  }
  return { routes: entries.length, ms: Math.round(performance.now() - t0), longestTurnMs: Math.round(longest) };
}

/** Schedule the sliced check `delayMs` after now (unref'd); logs one summary line. */
export function scheduleBazaarRouteCheck(routes, { delayMs = Number(process.env.BAZAAR_ROUTE_CHECK_DELAY_MS ?? 60_000), log = console.log } = {}) {
  if (String(process.env.BAZAAR_ROUTE_CHECK || "").toLowerCase() === "off") return null;
  const t = setTimeout(() => {
    checkBazaarRoutesInSlices(routes)
      .then((r) => log(`[payments] bazaar route check: ${r.routes} route(s) in ${r.ms}ms (longest turn ${r.longestTurnMs}ms)`))
      .catch(() => {});
  }, Math.max(0, delayMs));
  t.unref?.();
  return t;
}
