// Resolve an operation's LOCAL references (`#/components/...`) against its own
// OpenAPI document, so the contract readers can see what a route requires.
//
// The contract readers (request-contract.js, response-contract.js) refuse any
// `$ref` and report "partial". That is right for composed schemas and for
// references to other documents, and wrong for the plain internal reference
// most frameworks emit for every body: FastAPI writes
// `{"$ref": "#/components/schemas/SearchReadInput"}` for each request and
// response model, so every FastAPI seller read "partial, nothing required"
// (reported 2026-09-25 by a seller whose `query` field is required).
//
// Only same-document JSON Pointers are followed. A reference that leaves the
// document, points nowhere, repeats itself (a cycle) or exceeds the depth or
// node budget is left as the original `$ref`, so the readers still refuse it
// and still say "partial". Names the pointer walks are checked against the
// prototype-reserved set before being read.

const MAX_DEPTH = 12;
const MAX_NODES = 20000;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** What a same-document `$ref` points at, or undefined (another document,
 *  nowhere, or through a reserved name): the reading resolveLocalRefs follows. */
export function lookupLocalRef(doc, ref) { return lookup(doc, ref); }
function lookup(doc, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;
  let node = doc;
  for (const raw of ref.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (RESERVED.has(key) || !isRecord(node) || !Object.prototype.hasOwnProperty.call(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/** `node` with local refs replaced by what they point at. A subtree with
 *  nothing to replace (no local ref resolved, no reserved key dropped) is the
 *  input's own object, not a copy: the crawl reads every operation of a seller's
 *  document twice through this, and a copy of every node of a ref-free schema
 *  was the largest allocation of a crawl cycle (scripts/test-crawl-cycle-alloc.js).
 *  The readers only read the result, so sharing is invisible to them; a changed
 *  node is a fresh plain object or array as before. */
export function resolveLocalRefs(node, doc, state = { nodes: 0 }, depth = 0, active = new Set()) {
  if (++state.nodes > MAX_NODES || depth > MAX_DEPTH) return node;
  if (Array.isArray(node)) {
    if (!isDense(node)) return resolveSparse(node, doc, state, depth, active); // a hole stays a hole, as map leaves it
    let out = null;
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      const r = resolveLocalRefs(v, doc, state, depth + 1, active);
      if (out === null && r !== v) out = node.slice(0, i);
      if (out !== null) out.push(r);
    }
    return out === null ? node : out;
  }
  if (!isRecord(node)) return node;
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    const target = active.has(ref) ? undefined : lookup(doc, ref);
    if (target === undefined) return node;               // external, missing or cyclic: leave it
    active.add(ref);
    const out = resolveLocalRefs(target, doc, state, depth + 1, active);
    active.delete(ref);
    return out;
  }
  let out = null;
  for (const k in node) {
    if (!Object.hasOwn(node, k)) continue;
    const v = node[k];
    const r = RESERVED.has(k) ? DROP : resolveLocalRefs(v, doc, state, depth + 1, active);
    if (out === null && r !== v) out = copyBefore(node, k);
    if (out !== null && r !== DROP) out[k] = r;
  }
  return out === null ? node : out;
}
// Kept out of resolveLocalRefs: a closure there over its parameters makes the
// engine allocate a context on every call, one per node walked.
function resolveSparse(node, doc, state, depth, active) {
  return node.map((v) => resolveLocalRefs(v, doc, state, depth + 1, active));
}
const DROP = Symbol("drop");
const isDense = (a) => { for (let i = 0; i < a.length; i++) if (!(i in a)) return false; return true; };
// The keys of `node` before `stop`, copied as they were (none is reserved:
// a reserved key is where the copy starts).
function copyBefore(node, stop) {
  const out = {};
  for (const k in node) {
    if (!Object.hasOwn(node, k)) continue;
    if (k === stop) break;
    out[k] = node[k];
  }
  return out;
}
