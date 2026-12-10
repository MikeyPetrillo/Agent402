// An outside tool's input fields in a decide plan, named by neutral tokens.
//
// A seller's field names are its own words, and a seller's words reach an
// agent only inside a `sellerProvided` envelope. So a served plan names an
// outside tool's fields field1, field2, ... (the order its row lists them, the
// tokens the decision prompts use: services/decide/llm.js neutralFields) in
// every place an agent reads them as ours: the tool's inputSchema, its
// exampleParams and exampleParamsNeedInput, and the compiled prompt. The one
// map from token to the seller's name is the tool's sellerProvided.fields
// ({ "field1": "<name>", ... }); POST /api/decide/execute reads it back to call
// the seller under its own names. Our own catalog rows keep their names.

export const FIELD_TOKEN = /^field[1-9]\d{0,2}$/;
const PLACEHOLDER = /^<([^<>]*)>$/;

/** The token -> seller name map a served outside tool carries, or null (a
 *  first-party tool, or a plan from before tokens: its names as written). */
export function servedFieldMap(tool) {
  if (!tool || tool.firstParty === true) return null;
  const f = tool.sellerProvided?.fields;
  if (!f || typeof f !== "object" || Array.isArray(f)) return null;
  const toReal = Object.create(null);
  for (const [t, n] of Object.entries(f)) if (FIELD_TOKEN.test(t) && typeof n === "string" && n) toReal[t] = n;
  return Object.keys(toReal).length ? toReal : null;
}

const invert = (toReal) => {
  const out = Object.create(null);
  for (const [t, n] of Object.entries(toReal)) if (!Object.hasOwn(out, n)) out[n] = t;
  return out;
};

/** `params` with every key read in token space: a token stays, one of the
 *  tool's seller names becomes its token, anything else is kept as given (the
 *  validator names it). A "<name>" placeholder becomes "<token>". */
export function paramsToTokens(params, toReal) {
  if (!toReal || !params || typeof params !== "object" || Array.isArray(params)) return params;
  const toToken = invert(toReal);
  const ph = (v) => { const m = typeof v === "string" ? PLACEHOLDER.exec(v) : null; return m && Object.hasOwn(toToken, m[1]) && !Object.hasOwn(toReal, m[1]) ? `<${toToken[m[1]]}>` : v; };
  const out = {};
  for (const [k, v] of Object.entries(params)) {
    if (Object.hasOwn(toReal, k)) out[k] = ph(v);
    // A token and its seller name both given: the token's value stands.
    else if (Object.hasOwn(toToken, k)) { if (!Object.hasOwn(params, toToken[k])) out[toToken[k]] = ph(v); }
    else out[k] = v;
  }
  return out;
}

/** `params` (token space) as the seller is called: each token under the
 *  seller's name for it; any other key as given. */
export function paramsToNames(params, toReal) {
  if (!toReal || !params || typeof params !== "object" || Array.isArray(params)) return params;
  const out = {};
  for (const [k, v] of Object.entries(params)) out[Object.hasOwn(toReal, k) ? toReal[k] : k] = v;
  return out;
}

/** An outside tool as a plan serves it: `tool` (its inputSchema, exampleParams
 *  and exampleParamsNeedInput under the seller's names) with each name it
 *  carries in sellerProvided.fields written as its token. A field the map
 *  does not name is not served. A tool with no map is returned as it is. */
export function tokenizeTool(tool) {
  const toReal = servedFieldMap(tool);
  if (!toReal) return tool;
  const toToken = invert(toReal);
  const out = { ...tool };
  const schema = tool.inputSchema;
  if (schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    const properties = {};
    for (const [name, sub] of Object.entries(schema.properties)) if (Object.hasOwn(toToken, name)) properties[toToken[name]] = sub;
    out.inputSchema = { ...schema, properties, required: (Array.isArray(schema.required) ? schema.required : []).filter((n) => Object.hasOwn(toToken, n)).map((n) => toToken[n]) };
  }
  if (tool.exampleParams && typeof tool.exampleParams === "object" && !Array.isArray(tool.exampleParams)) {
    const ex = {};
    for (const [name, v] of Object.entries(tool.exampleParams)) {
      if (!Object.hasOwn(toToken, name)) continue;
      const m = typeof v === "string" ? PLACEHOLDER.exec(v) : null;
      ex[toToken[name]] = m && Object.hasOwn(toToken, m[1]) ? `<${toToken[m[1]]}>` : v;
    }
    out.exampleParams = ex;
  }
  if (Array.isArray(tool.exampleParamsNeedInput)) out.exampleParamsNeedInput = tool.exampleParamsNeedInput.filter((n) => Object.hasOwn(toToken, n)).map((n) => toToken[n]);
  return out;
}
