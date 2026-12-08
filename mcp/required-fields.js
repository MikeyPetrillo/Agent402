// The pre-payment required-field check (index.js sendCall). The tool's
// published inputSchema `required` list is the contract: a call that omits a
// field listed there is refused before any payment is signed, unless it
// carries one of the other names the service accepts for that field
// (`x-agent402-input-aliases` on the tool's /openapi.json operation), which
// the service fills it from. A field the service defaults is not in that list.
//
// The check runs only against a server whose /openapi.json carries the
// document-level mark `x-agent402-input-aliases-version` (requiredCheckOf): a
// server without it (an older self-hosted one) may accept names this package
// cannot see, so every call is left to that server's own answer.

/** True when an /openapi.json document publishes every accepted other name
 *  for its required fields, so a required field missing under every name is
 *  one the server refuses too. */
export function requiredCheckOf(openapi) {
  const v = openapi?.["x-agent402-input-aliases-version"];
  return Number.isInteger(v) && v >= 1;
}

/** A tool's inputSchema from its /openapi.json operation: the query
 *  parameters of a GET, the JSON body schema otherwise. */
export function inputSchemaOf(method, op) {
  let inputSchema = { type: "object" };
  if (!op) return inputSchema;
  if (method === "GET") {
    const params = op.parameters ?? [];
    inputSchema = {
      type: "object",
      properties: Object.fromEntries(
        params.map((p) => [p.name, { type: p.schema?.type ?? "string", ...(p.description ? { description: p.description } : {}) }])
      ),
    };
    const required = params.filter((p) => p.required).map((p) => p.name);
    if (required.length) inputSchema.required = required;
  } else {
    const body = op.requestBody?.content?.["application/json"]?.schema;
    if (body) inputSchema = { type: "object", properties: body.properties ?? {}, ...(body.required?.length ? { required: body.required } : {}) };
  }
  return inputSchema;
}

/** The accepted other names for each required field, from an openapi operation. */
export function inputAliasesOf(op) {
  const raw = op?.["x-agent402-input-aliases"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) { const alts = v.filter((a) => typeof a === "string" && a); if (alts.length) out[k] = alts; }
  }
  return out;
}

/** The fields the service reads from a JSON body: the service's own rule
 *  (src/handler-input.js handlerInputOf) applied to it. Fields wrapped in a
 *  plain-object `params`, `input` or `args` member are read as if sent at the
 *  top level, in that order, and a top-level field wins on conflict. A GET
 *  sends each value as query text, so it carries no wrapper to unwrap. */
export function servedInputOf(method, args) {
  const input = { ...(args && typeof args === "object" && !Array.isArray(args) ? args : {}) };
  if (method === "GET") return input;
  for (const wrap of ["params", "input", "args"]) {
    const inner = input[wrap];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      for (const [k, v] of Object.entries(inner)) {
        if (input[k] === undefined) input[k] = v;
      }
    }
  }
  return input;
}

// A null in a JSON body is sent as null, and whether a null field is missing
// is the tool's own answer (json-diff serves a null document; a rate field
// reads null as 0), so it counts as present on a POST. A GET sends no null.
const present = (a, k, method) => Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined && !(a[k] === null && method === "GET");

/** The fields `tool`'s inputSchema lists as required that `args` does not
 *  carry, read the way the service reads them (servedInputOf), under that
 *  name or an accepted other name: absent or undefined, or null on a GET
 *  (which sends no null). Nothing is missing unless the tool's catalog entry
 *  was read from a document that publishes its accepted names
 *  (`checkRequired`, from requiredCheckOf). */
export function missingRequired(tool, args) {
  if (tool?.checkRequired !== true) return [];
  const required = Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : [];
  const a = servedInputOf(tool?.method, args);
  const aliases = tool?.inputAliases && typeof tool.inputAliases === "object" ? tool.inputAliases : {};
  return required.filter((k) => typeof k === "string" && !present(a, k, tool?.method)
    && !(Array.isArray(aliases[k]) && aliases[k].some((alt) => present(a, alt, tool?.method) && a[alt] !== "" && a[alt] !== null)));
}
