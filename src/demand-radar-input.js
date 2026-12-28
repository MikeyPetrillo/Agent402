// The paid demand radar's options (GET /api/demand-radar). On its own, with no
// import, so the catalog can check a request before payment without loading
// the report (src/demand-radar.js).
export const RADAR_DEFAULT_LIMIT = 50, RADAR_MAX_LIMIT = 200;
export const RADAR_LISTS = ["all", "gaps", "close", "served", "outside"];
export const RADAR_SORTS = ["callers", "count", "recent"];

const OPTIONS = ["sort", "list", "limit", "minCount", "qualifiedOnly", "includeLeftOut"];
// Names that say how a call was sent, not what to read: not worth a word in the answer.
const CARRIED = /^(params|input|args|slug|tool|sponsored|record|ref|utm_\w+|_\w*)$/i;

/** The names sent that are no option here: the report is served, and says it skipped them. */
export const radarIgnored = (input) => Object.keys(input || {})
  .filter((k) => !["", "undefined", "null"].includes(String(input[k]).trim()) && !OPTIONS.includes(k) && !CARRIED.test(k))
  .map((k) => k.replace(/[^\w.-]/g, "").slice(0, 40)).filter(Boolean).slice(0, 20);
/** The line that says so, or null. */
export function ignoredSays(input) {
  const names = radarIgnored(input);
  if (!names.length) return null;
  const narrowed = OPTIONS.some((k) => k !== "sort" && !["", "undefined", "null"].includes(String(input[k]).trim()));
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are not options` : `${names[0]} is not an option`;
  return `${list} here, so ${narrowed ? `${names.length > 1 ? "they" : "it"} changed nothing` : "the whole report is shown"}. The options are ${OPTIONS.slice(0, -1).join(", ")} and ${OPTIONS.at(-1)}.`;
}

/** A value of an option that this report cannot read: a 400 before any payment. */
export function validateRadarInput(input = {}) {
  const no = (message) => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  const sent = (k) => { const v = input?.[k]; return v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim().toLowerCase(); };
  for (const [k, values] of [["sort", RADAR_SORTS], ["list", RADAR_LISTS]]) if (sent(k) !== null && !values.includes(sent(k))) no(`"${k}" must be one of: ${values.join(", ")}`);
  const whole = (k, max, says) => { const v = sent(k), n = Number(v); if (v !== null && !(Number.isInteger(n) && n >= 1 && n <= max)) no(`"${k}" must be a whole number ${says}`); };
  whole("limit", RADAR_MAX_LIMIT, `from 1 to ${RADAR_MAX_LIMIT}`);
  whole("minCount", Number.MAX_SAFE_INTEGER, "of 1 or more");
  for (const k of ["qualifiedOnly", "includeLeftOut"]) if (sent(k) !== null && !["true", "false"].includes(sent(k))) no(`"${k}" must be one of: true, false`);
}
