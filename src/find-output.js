// The answer side of an /api/find row: the tool's output schema and one sample
// answer, so a pipeline knows the field names before it pays. Both are sized
// for a listing; `openapi` is the tool's own operation in /openapi.json, with
// the full schema and the whole sample.
import { boundedResponseSchemaFor } from "./openapi-schema.js";
import { trimToBudget } from "./tool-output-examples.js";
import { responseTypesOf, JSON_MIME } from "./tool-media-type.js";

export const FIND_SCHEMA_MAX_BYTES = 1200;
export const FIND_SAMPLE_MAX_BYTES = 900;

// Built once per tool definition: a search answers up to 25 rows.
const memo = new WeakMap();

function build(tool, output) {
  const types = responseTypesOf(tool);
  const outputTypes = types.length === 1 && types[0] === JSON_MIME ? {} : { outputTypes: types };
  if (!types.includes(JSON_MIME)) return outputTypes;
  const outputSchema = boundedResponseSchemaFor(tool.path, output.example, FIND_SCHEMA_MAX_BYTES, output.optional)
    || boundedResponseSchemaFor(null, output.example, FIND_SCHEMA_MAX_BYTES); // many fields: their types, no required list
  if (!outputSchema) return outputTypes;
  const { example, fits } = trimToBudget(output.example, FIND_SAMPLE_MAX_BYTES);
  const trimmed = fits && JSON.stringify(example) !== JSON.stringify(output.example);
  return { ...outputTypes, outputSchema, ...(fits ? { outputExample: example } : {}), ...(trimmed ? { outputExampleTrimmed: true } : {}) };
}

/** { outputSchema, outputExample, outputExampleTrimmed?, openapi } for a catalog tool. */
export function findOutputFields(tool, baseUrl = "") {
  const output = tool?.discovery?.output;
  if (!output || typeof output !== "object") return {};
  let fields = memo.get(output);
  if (!fields) memo.set(output, (fields = build(tool, output)));
  return { ...fields, ...(baseUrl ? { openapi: `${baseUrl}/openapi.json?tool=${tool.slug}` } : {}) };
}
