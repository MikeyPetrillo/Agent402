// The document served at /openapi.json, small enough for readers with a size
// limit: a directory that refuses a spec over 1 MB, an agent's context, a
// model provider's tool importer. The whole document (every answer schema,
// sample answer, response text and offer) is at OPENAPI_FULL_PATH, and one
// tool's whole operation is at /openapi.json?tool=<slug>.
//
// It is made from the whole document, never built beside it, so the two cannot
// disagree. Kept inline on every operation, because installed clients read
// them there and do not follow a `$ref`: the path and method, operationId,
// tags, x-price, the price of x-payment-info, the request body or query
// parameters with every field's name, type, bounds and description, the
// accepted other names of a required field and a body limit that is not the
// usual one, or that a field taking a file as base64 has to fit. Request
// examples are in each route's 402 and at ?tool=<slug>.
//
// Said once instead of per operation:
//   - x-payment-rails: the x402 networks, every MPP offer and the request
//     headers a route reads. An operation names its set in
//     x-payment-info.rails, and its protocols and offers keep x402 and the
//     first MPP offer (what the 402 lists first) with its amount;
//   - the 402 response, behind a `$ref`. No client of ours reads it, and a
//     reader that follows none still sees that the operation answers 402.
import { bazaarCapDescription } from "./payments.js";
import { withoutUnreferencedComponents } from "./openapi-components.js";
import { OPENAPI_FULL_PATH } from "./openapi-request.js";
import { stepsDone } from "./build-steps.js";
import { pushAll } from "./spread-safe.js";

export { OPENAPI_FULL_PATH };
/** The most bytes the compact document may hold with every switched and
 *  key-gated tool listed (scripts/test-openapi-compact.js, on
 *  scripts/lib/full-catalog-boot.js). Readers refuse 1,000,000: this keeps ten
 *  percent under it. A tool takes about 1,250 bytes. Over it, lower
 *  OPERATION_TEXT_MAX or FIELD_TEXT_MAX, or move a repeated value to the top
 *  level; never raise it. */
export const OPENAPI_COMPACT_MAX_BYTES = 900_000;
export const OPERATION_TEXT_MAX = 100;
export const FIELD_TEXT_MAX = 100;
/** A field text an earlier operation already gave (the model tiers share theirs). */
export const REPEATED_TEXT_MAX = 60;

// What a shorter text must still say: how the answer is made, and what it is not.
// Said once each: these words alone. Kept whole: who the data is from, whom we are not.
const MARKS = [[/\bmodel-backed\b/i, "Model-backed."], [/\bai-generated voice\b/i, "AI-generated voice."], [/\bdeterministic code\b/i, "Deterministic code."], [/\bnot investment advice\b/i, "Not investment advice."], [/\bnot medical advice\b/i, "Not medical advice."]];
const CREDIT = /\b(?:powered by\b|source: |CC BY\b|not affiliated\b|not endorsed\b)/i;
const clausesOf = (sentence) => (sentence.length <= OPERATION_TEXT_MAX ? [sentence] : sentence.split(/\s*[:;,()]\s*/).filter((c) => CREDIT.test(c)).map((c) => `${c[0].toUpperCase()}${c.slice(1).replace(/[.\s]+$/, "")}.`));
/** A tool's description for the compact document: its opening, whole sentences
 *  where they fit, with its source credits (bazaarCapDescription) and then each
 *  credit, marking and disclaimer the opening left out. */
export function shortDescription(text, max = OPERATION_TEXT_MAX) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  const lead = bazaarCapDescription(s, max);
  const credits = s.split(/(?<=[.!?])\s+(?=[A-Z"`(])/).filter((x) => CREDIT.test(x) && !lead.includes(x)).flatMap(clausesOf).filter((x) => !lead.includes(x));
  const said = [lead, ...credits].join(" ");
  return [said, ...MARKS.filter(([re]) => re.test(s) && !re.test(said)).map(([, words]) => words)].join(" ");
}
function cut(s, max) {
  if (s.length <= max) return s;
  const at = s.lastIndexOf(" ", max - 3);
  return `${s.slice(0, at > max / 2 ? at : max - 3).replace(/[\s,;:(-]+$/, "")}...`;
}

// The words by which an installed agent402-mcp knows a field that takes a local
// file (mcp/local-files.js isImageInputSchema): a cut keeps their meaning, and
// the operation states its body limit, which that client checks before it pays.
const INLINE_FILE = /\bbase64\b|\bdata: ?ur[il]s?\b/i;
const takesInlineFile = (body) => Object.values(body?.content || {}).some((m) => Object.values(m.schema?.properties || {}).some((p) => INLINE_FILE.test(p?.description || "")));
// "Optional - " on a field its schema's `required` already leaves out.
const OPTIONAL_LEAD = /^Optional\s*[-:]\s+(?=\S)/;
export const withoutOptionalLead = (text) => { const t = String(text).replace(OPTIONAL_LEAD, ""); return t === text ? t : t[0].toUpperCase() + t.slice(1); };
const fieldText = (long, max) => { const text = withoutOptionalLead(long), t = cut(text, max); return INLINE_FILE.test(text) && !INLINE_FILE.test(t) ? text : t; };

/** A schema with each long `description` cut (never a property of that name). */
function shortSchema(node, text) {
  if (Array.isArray(node)) return node.map((x) => shortSchema(x, text));
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "description" && typeof v === "string") out[k] = text(v);
    else if (k === "properties" && v && typeof v === "object") out[k] = Object.fromEntries(Object.entries(v).map(([p, s]) => [p, shortSchema(s, text)]));
    else if (["items", "additionalProperties", "anyOf", "oneOf", "allOf", "prefixItems", "not"].includes(k)) out[k] = shortSchema(v, text);
    else out[k] = v; // enum, const, example, default, bounds: values, kept as they are
  }
  return out;
}

const shortRequestBody = (body, text) => ({
  ...body,
  content: Object.fromEntries(Object.entries(body.content || {}).map(([type, media]) => [type, { schema: shortSchema(media.schema, text) }])),
});
const shortParameter = (p, text) => ({
  name: p.name, in: p.in, ...(p.required ? { required: true } : {}),
  ...(p.description ? { description: text(p.description) } : {}), schema: p.schema,
  ...(p.example !== undefined ? { example: p.example } : {}),
});

// On the routes that refuse a paid call without it. Inline: an installed
// client reads each parameter's name where the operation lists it.
const preferParameter = (seconds) => ({ name: "Prefer", in: "header", description: `respond-async (202 and a job link) or wait=${seconds}; without either, 400 before payment.`, schema: { type: "string" } });

/**
 * The compact document of `full`.
 * `rows`: Map of an operation object of `full` to
 *   { slug, name, from, description, networks: [{ network, name, asset }], mppOffers, prefer }
 * for every priced operation (src/pages.js openapiSpec `rows`); an operation
 * with no row (the free routes, some twenty) keeps all but its answers' schemas.
 */
export function compactOpenapi(...args) { return stepsDone(compactOpenapiSteps(...args)); }
/** The same document built a path at a time (src/build-steps.js). */
export function* compactOpenapiSteps(full, { baseUrl, rows, defaultBodyBytes = 102_400 }) {
  const fullUrl = `${baseUrl}${OPENAPI_FULL_PATH}`;
  const networkLists = new Map(); // JSON -> name
  const offerLists = new Map(); // JSON -> name
  const headers = new Map(); // JSON -> name
  const sets = new Map(); // JSON -> name
  const nameIn = (map, value, nameOf) => {
    const key = JSON.stringify(value);
    if (!map.has(key)) map.set(key, nameOf(map.size));
    return map.get(key);
  };
  let nanopayments = null;
  const given = new Set();
  const textOnce = (t) => { const max = given.has(t) ? REPEATED_TEXT_MAX : FIELD_TEXT_MAX; given.add(t); return fieldText(t, max); };

  const compactOp = (op) => {
    const row = rows.get(op);
    if (!row) {
      return { ...op, responses: Object.fromEntries(Object.entries(op.responses || {}).map(([code, r]) => [code, r.content
        ? { description: r.description, content: Object.fromEntries(Object.keys(r.content).map((t) => [t, {}])) }
        : r])) };
    }
    const info = op["x-payment-info"];
    const shortOp = (query, pay) => {
      const answers = Object.keys(op.responses?.[200]?.content || {});
      const bodyLimit = op["x-agent402-max-body-bytes"];
      return {
        operationId: op.operationId,
        summary: row.from ? `${row.name} (${row.from}/call)` : row.name,
        description: shortDescription(row.description),
        tags: op.tags,
        ...(query.length ? { parameters: query } : {}),
        ...(op.requestBody ? { requestBody: shortRequestBody(op.requestBody, textOnce) } : {}),
        responses: {
          200: answers.length === 1 && answers[0] === "application/json" ? { description: "JSON" } : { description: "Success", content: Object.fromEntries(answers.map((t) => [t, {}])) },
          402: pay ? { $ref: "#/components/responses/402" } : op.responses[402],
        },
        "x-price": op["x-price"],
        ...(pay ? { "x-payment-info": pay } : { security: op.security, "x-agent402-payment-methods": op["x-agent402-payment-methods"] }),
        ...(bodyLimit && (bodyLimit !== defaultBodyBytes || takesInlineFile(op.requestBody)) ? { "x-agent402-max-body-bytes": bodyLimit } : {}),
        ...(op["x-agent402-input-aliases"] ? { "x-agent402-input-aliases": op["x-agent402-input-aliases"] } : {}),
      };
    };
    if (!info) return shortOp((op.parameters || []).filter((p) => p.in !== "header" || (!op.requestBody && p.name === "Idempotency-Key")).map((p) => shortParameter(p, textOnce)), null); // paid from a credits key only
    const { protocols, offers, nanopayments: nano, ...payment } = info;
    if (nano) nanopayments = nano;
    const rails = nameIn(sets, {
      x402: nameIn(networkLists, row.networks, (n) => `x${n + 1}`),
      mpp: nameIn(offerLists, row.mppOffers.map(({ intent, method, currency, chainId, decimals, atRate, description }) => ({ intent, method, currency, ...(chainId ? { chainId } : {}), ...(atRate ? {} : { decimals }), description })), (n) => `m${n + 1}`),
      headers: (op.parameters || []).filter((p) => p.in === "header" && !(row.prefer && p.name === "Prefer")).map((p) => nameIn(headers, { ...p, description: p.description.replace(`slug=${row.slug}.`, "slug=<slug>.") }, (n) => `h${n + 1}`)),
      ...(nano ? { nanopayments: true } : {}),
    }, (n) => `r${n + 1}`);
    const first = offers[0] ? Object.fromEntries(Object.entries(offers[0]).filter(([k]) => k !== "description" && k !== "chainId")) : null;
    const query = (op.parameters || []).filter((p) => p.in !== "header").map((p) => shortParameter(p, textOnce));
    if (row.prefer) query.push(preferParameter(row.prefer));
    // A crawler takes an operation with neither a parameter nor a body as one
    // that forgot its inputs: a tool that takes none keeps the header every tool reads.
    if (!query.length && !op.requestBody) pushAll(query, (op.parameters || []).filter((p) => p.name === "Idempotency-Key").map((p) => shortParameter(p, textOnce)));
    return shortOp(query, { protocols: [...protocols.filter((p) => p.x402), ...protocols.filter((p) => p.mpp).slice(0, 1)], ...payment, ...(first ? { offers: [first] } : {}), rails });
  };

  const entries = [];
  for (const [path, item] of Object.entries(full.paths)) {
    yield;
    entries.push([path, Object.fromEntries(Object.entries(item).map(([method, op]) => [method, compactOp(op)]))]);
  }
  const paths = Object.fromEntries(entries);
  const pay = Object.values(full.paths).flatMap((i) => Object.values(i)).find((o) => rows.has(o) && o["x-payment-info"])?.responses?.[402]?.description;
  const byName = (map) => Object.fromEntries([...map].map(([json, name]) => [name, JSON.parse(json)]));
  const { "x-skill-packs": _packs, ...top } = full; // served at /api/skill-packs.json
  return withoutUnreferencedComponents({
    ...top,
    info: {
      ...full.info,
      "x-full-document": fullUrl,
      "x-guidance": `This document is short: ${baseUrl}/openapi.json?tool=<slug> adds one tool's answer schema, sample answer and full text (its slug is the operationId without a final Get), and ${fullUrl} is all of them. ${full.info["x-guidance"]}`,
    },
    components: {
      ...full.components,
      responses: {
        ...(pay ? { 402: { description: pay } } : {}),
      },
    },
    paths,
    "x-payment-rails": {
      note: "An operation's x-payment-info.rails names one of sets: the x402 networks its 402 offers (a list in networks), every MPP offer in the 402's order (a list in mppOffers) and the request headers it reads (each in headers). An MPP amount is the operation's price times 10 to the offer's decimals; an offer with no decimals is quoted in the 402. The 402 is authoritative.",
      sets: byName(sets),
      networks: byName(networkLists),
      mppOffers: byName(offerLists),
      headers: byName(headers),
      ...(nanopayments ? { nanopayments } : {}),
    },
  });
}
