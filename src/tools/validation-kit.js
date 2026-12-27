// Validation kit: CSV linting and EU VAT number checks. Pure-CPU format
// validators agents reach for when sanitizing input.
// No network, no npm deps — proof-of-work eligible (free tier).

import { VAT_COUNTRIES, vatCode, checkVat } from "./vat-numbers.js";
import { partialFields } from "../partial-answer.js";

function bad(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

// ---- CSV structure checker --------------------------------------------------
// The errors an answer lists; every one is still counted (errorCount), and a
// cut list says so in fields (src/partial-answer.js).
export const CSV_LINT_MAX_ERRORS = 1000;
function csvLint(text, delimiter) {
  // One line at a time (no array of every line): memory stays bounded by the
  // longest line and the capped error list, whatever the row count.
  // Unclosed quotes are listed before column mismatches, as they always were.
  let errorCount = 0;
  const quoteErrors = [], columnErrors = [];
  const addError = (list, e) => { errorCount++; if (list.length < CSV_LINT_MAX_ERRORS) list.push(e); };
  let rows = 0, expected = 0;
  for (let pos = 0; pos <= text.length;) {
    const nl = text.indexOf("\n", pos);
    let end = nl < 0 ? text.length : nl;
    const next = end + 1;
    if (end > pos && text.charCodeAt(end - 1) === 13 && nl >= 0) end--;
    const line = text.slice(pos, end);
    pos = next;
    if (line.trim().length === 0) continue;
    rows++;
    let cols = 0, inQuote = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '"') { inQuote = !inQuote; }
      else if (ch === delimiter && !inQuote) { cols++; }
    }
    if (inQuote) addError(quoteErrors, `Row ${rows}: unclosed quote`);
    if (rows === 1) expected = cols + 1;
    else if (cols + 1 !== expected) addError(columnErrors, `Row ${rows}: expected ${expected} columns, found ${cols + 1}`);
  }
  if (rows === 0) return { valid: true, rows: 0, columns: 0, errors: [], delimiter };
  const errors = quoteErrors.concat(columnErrors).slice(0, CSV_LINT_MAX_ERRORS);
  const cut = errorCount > errors.length ? { errorCount, errorsTruncated: true, ...partialFields(errorCount, errors.length) } : {};
  return { valid: errorCount === 0, rows, columns: expected, errors, delimiter, ...cut };
}

// ---- EU VAT number check ----------------------------------------------------
export const VAT_MAX_CHARS = 40;
const VAT_PREFIXES = Object.keys(VAT_COUNTRIES).join(", ");

export function vatValidate(input) {
  const raw = input.vat;
  if (typeof raw !== "string" && typeof raw !== "number") throw bad('Missing or invalid "vat" (a string such as "DE123456788")');
  const text = String(raw);
  if (text.length > VAT_MAX_CHARS) throw bad(`"vat" exceeds ${VAT_MAX_CHARS} characters`);
  let given = null;
  if (input.country !== undefined && input.country !== null && input.country !== "") {
    if (typeof input.country !== "string" || !(given = vatCode(input.country.trim()))) {
      throw bad(`"country" must be one of ${VAT_PREFIXES} (GR is read as EL)`);
    }
  }
  // Separators a person types between groups; one pass, linear in length.
  const compact = text.replace(/[\s.\-/,:_]+/g, "").toUpperCase();
  if (!compact) throw bad('Missing or invalid "vat" (a string such as "DE123456788")');

  let code = given, national = compact, prefix = null;
  const lead = /^[A-Z]{2}/.test(compact) ? compact.slice(0, 2) : null;
  if (given) {
    // With a country named, its own prefix (or GR for EL) is optional.
    if (lead && vatCode(lead) === given) national = compact.slice(2);
  } else {
    if (!lead) throw bad('"vat" has no 2-letter country prefix; send "country" too');
    prefix = lead;
    code = vatCode(lead);
    national = compact.slice(2);
  }
  const answer = { input: text, normalized: (code || prefix) + national, country: code || prefix, countryName: code ? VAT_COUNTRIES[code] : null };
  if (!code) {
    return { ...answer, formatValid: false, checksumValid: null, valid: false, registryChecked: false, reason: `${prefix} is not an EU VAT prefix (expected one of ${VAT_PREFIXES})` };
  }
  if (!/^[A-Z0-9+*]+$/.test(national)) {
    return { ...answer, formatValid: false, checksumValid: null, valid: false, registryChecked: false, reason: "Holds characters other than letters and digits" };
  }
  const r = checkVat(national, code);
  const valid = r.format && r.checksum !== false;
  return {
    ...answer,
    formatValid: r.format,
    checksumValid: r.format ? r.checksum : null,
    valid,
    registryChecked: false,
    ...(r.kind ? { kind: r.kind } : {}),
    ...(valid ? {} : { reason: r.reason }),
  };
}


export const VALIDATION_TOOLS = [


  // ---- 3. csv-lint ---------------------------------------------------------
  {
    route: "POST /api/csv-lint", name: "CSV lint", slug: "csv-lint", category: "validation", price: "$0.001",
    description:
      "Validate the structure of CSV text. Checks consistent column counts across rows, properly closed quotes and delimiter detection. Returns row/column counts and any structural errors. Pure CPU.",
    tags: ["csv", "validation", "lint"],
    discovery: {
      bodyType: "json",
      input: { text: "name,age,city\nAlice,30,NYC\nBob,25,LA" },
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "CSV text to validate" },
          delimiter: { type: "string", description: "column delimiter (default \",\")" },
        },
        required: ["text"],
      },
      output: { example: { valid: true, rows: 3, columns: 3, errors: [], delimiter: "," } },
    },
    handler(input) {
      if (!input.text || typeof input.text !== "string") throw bad('Missing or invalid "text"');
      if (input.delimiter && typeof input.delimiter !== "string") throw bad('"delimiter" must be a string');
      const delimiter = (input.delimiter || ",").charAt(0);
      return csvLint(input.text, delimiter);
    },
  },


  // ---- vat-validate ---------------------------------------------------------
  // Format and check digits only, offline: it never asks a registry whether a
  // number is registered or active, and its answer says so in a field.
  {
    route: "POST /api/vat-validate", name: "EU VAT number check", slug: "vat-validate", category: "validation", price: "$0.001",
    description:
      "Check an EU VAT number offline: the country prefix, the national format and the published check-digit rule where the number carries one, for all 27 member states plus XI (Northern Ireland). Format and check digits only: it does not query any registry, so it does not confirm that a number is registered or active.",
    tags: ["vat", "eu", "tax", "validate", "finance"],
    discovery: {
      bodyType: "json",
      input: { vat: "DE 123 456 788" },
      inputSchema: {
        type: "object",
        properties: {
          vat: { type: "string", maxLength: VAT_MAX_CHARS, description: `VAT number, with or without its 2-letter prefix; spaces, dots and dashes are ignored (max ${VAT_MAX_CHARS} characters)` },
          country: { type: "string", description: "2-letter VAT prefix (EL or GR for Greece, XI for Northern Ireland); needed when vat has no prefix" },
        },
        required: ["vat"],
      },
      output: {
        example: {
          input: "DE 123 456 788", normalized: "DE123456788", country: "DE", countryName: "Germany",
          formatValid: true, checksumValid: true, valid: true, registryChecked: false,
        },
      },
    },
    handler(input) {
      return vatValidate(input);
    },
  },


];
