import { keepAnswerCharges } from "../answer-charges.js";

// A date written only in numbers ("03/04/2026") is March 4 to one reader and
// April 3 to another. The date tools read it month first, as JavaScript does,
// and keep that answer; this says so beside it: which input was ambiguous, how
// it was read, the other reading, and how to be exact. A date with one possible
// reading (ISO 8601, a named month, 25/12, 05/05) adds nothing.
const NUMERIC_DATE = /^\s*(\d{1,2})([/.\- ])(\d{1,2})\2(\d{4}|\d{2})(?=$|[\sT,])/;
const two = (n) => String(n).padStart(2, "0");
// The century a two-digit year is read in (the parser's own rule).
const yearOf = (y) => (y.length === 4 ? y : String(Number(y) + (Number(y) < 50 ? 2000 : 1900)));

/** What one value leaves open, or null when it has one reading. */
export function ambiguousDate(field, value) {
  const m = typeof value === "string" ? NUMERIC_DATE.exec(value) : null;
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[3]), y = yearOf(m[4]);
  if (a < 1 || b < 1 || a > 12 || b > 12 || a === b) return null;
  const readAs = `${y}-${two(a)}-${two(b)}`, otherReading = `${y}-${two(b)}-${two(a)}`;
  return { field, input: value.trim().slice(0, 60), readAs, otherReading, note: `Read as month/day/year: ${readAs}. If you meant day/month/year, send ${otherReading}. A date written YYYY-MM-DD has one reading.` };
}

/** Every ambiguous date in `input` under the named fields (a list field is read item by item, at most 20 named). */
export function ambiguousDatesIn(input, fields) {
  const out = [];
  for (const f of fields) {
    const v = input?.[f];
    for (const x of Array.isArray(v) ? v : [v]) {
      const note = out.length < 20 ? ambiguousDate(f, x) : null;
      if (note) out.push(note);
    }
  }
  return out;
}

export const AMBIGUOUS_DATES_OUTPUT = Object.freeze({
  type: "array",
  items: { type: "object" },
  description: "Present only when a date could be read two ways (03/04/2026): each with field, input, readAs (month first), otherReading and note. Send YYYY-MM-DD to be exact.",
});

/** Has each named tool of a kit say, in `ambiguousDates`, which of its date inputs could be read two ways. `fieldsBySlug`: { slug: [input fields] }. */
export function noteAmbiguousDates(tools, fieldsBySlug) {
  for (const [slug, fields] of Object.entries(fieldsBySlug)) {
    const tool = tools.find((t) => t.slug === slug);
    if (!tool) throw new Error(`ambiguous-date: no tool ${slug} in this kit`);
    const run = tool.handler;
    const add = (input, out) => {
      const found = ambiguousDatesIn(input, fields);
      return found.length && out && typeof out === "object" && !Array.isArray(out) ? keepAnswerCharges(out, { ...out, ambiguousDates: found }) : out;
    };
    // A handler's own marks stay readable on the wrapper.
    tool.handler = Object.assign((input, ...rest) => {
      const out = run(input, ...rest);
      return typeof out?.then === "function" ? out.then((o) => add(input, o)) : add(input, out);
    }, run);
    tool.discovery.output = { ...tool.discovery.output, optional: { ...(tool.discovery.output.optional || {}), ambiguousDates: AMBIGUOUS_DATES_OUTPUT } };
  }
  return tools;
}
