// An option a tool lists the values of ("mode: encode | decode") is read
// through one function: absent is the default, a listed value in any case is
// itself, and anything else is the caller's 400 naming the allowed values.
// A value that is not listed never falls back to the default without a word:
// a caller who asked for "decode " or "dec" and got the encoding back had no
// way to know.

/** The listed value `input[name]` names (lowercased, trimmed), `dflt` when it
 *  is absent or empty, else a 400 that names `allowed`. */
export function listedOption(input, name, allowed, dflt = allowed[0]) {
  const v = input?.[name];
  if (v === undefined || v === null || v === "") return dflt;
  const s = typeof v === "string" ? v.trim().toLowerCase() : null;
  if (s !== null && allowed.includes(s)) return s;
  throw Object.assign(new Error(`"${name}" must be one of: ${allowed.join(", ")}`), { statusCode: 400 });
}
