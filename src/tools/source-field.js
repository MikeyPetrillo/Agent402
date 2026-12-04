// A source's answer must hold the field its document always carries.
//
// Each source named by a caller here sends that field on every answer, an
// empty list included when nothing matched. A 200 without it (an error page
// in JSON, a renamed field) is a source that did not answer. Read through
// `?? []` or `?? 0` it became a false fact the buyer paid for: no active
// alerts, no recalls, a zero balance. It is a 502 instead, and a status of
// 400 or more is never settled.
//
// Use it only on a field the source is documented, or was read, to send when
// the result is empty: a source that leaves the field out for "no match" has
// answered, and refusing it would withhold a good answer.

import { notChargedHere } from "../not-charged.js";

const KINDS = {
  list: Array.isArray,
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  text: (v) => typeof v === "string" && v !== "",
  flag: (v) => typeof v === "boolean",
  any: (v) => v !== undefined, // present, null included
  value: (v) => v !== undefined && v !== null,
};

/** True when `v` is what `kind` names (list, object, text, flag, any, value). */
export const isKind = (v, kind) => KINDS[kind](v);

/** The 502 for a source that answered without `what`. */
export function sourceFieldMissing(source, what) {
  return Object.assign(new Error(`${source} answered without its ${what}, so there is no result to give; an upstream issue, not your input.${notChargedHere()} Retry shortly.`), { statusCode: 502, attribution: "upstream" });
}

/** `data[name]` when it is of `kind`; otherwise a 502 naming the source. */
export function sourceField(data, name, kind, source) {
  const v = data === null || typeof data !== "object" ? undefined : data[name];
  if (!KINDS[kind](v)) throw sourceFieldMissing(source, `"${name}"`);
  return v;
}

/** `data` when it is a list; otherwise a 502 naming the source. */
export function sourceList(data, source) {
  if (!Array.isArray(data)) throw sourceFieldMissing(source, "list");
  return data;
}
