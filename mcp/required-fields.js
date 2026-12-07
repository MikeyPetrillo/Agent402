// The pre-payment required-field check (index.js sendCall). The tool's
// published inputSchema `required` list is the contract: a call that omits a
// field listed there is refused before any payment is signed, unless it
// carries one of the other names the service accepts for that field
// (`x-agent402-input-aliases` on the tool's /openapi.json operation), which
// the service fills it from. A field the service defaults is not in that list.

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

const present = (a, k, method) => Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined && !(a[k] === null && method === "GET");

/** The fields `tool`'s inputSchema lists as required that `args` does not
 *  carry under that name or an accepted other name: absent or undefined, or
 *  null on a GET (which sends no null). */
export function missingRequired(tool, args) {
  const required = Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : [];
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const aliases = tool?.inputAliases && typeof tool.inputAliases === "object" ? tool.inputAliases : {};
  return required.filter((k) => typeof k === "string" && !present(a, k, tool?.method)
    && !(Array.isArray(aliases[k]) && aliases[k].some((alt) => present(a, alt, tool?.method) && a[alt] !== "" && a[alt] !== null)));
}
