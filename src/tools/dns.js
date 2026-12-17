import { assertQueryableName } from "./dns-name-filter.js";
import { resolveHedged, isResolverFailure, dnsUnavailableError } from "./dns-resolve.js";
import { atCeiling, assertBeforeCeiling, ceilingPassed, ceilingCutError } from "../run-ceiling.js";

/** The record types the DNS lookup answers; its published schema lists them. */
export const SUPPORTED = Object.freeze(["A", "AAAA", "MX", "TXT", "NS", "CNAME"]);
const LOOKUP_MS = 5000;

/** A lookup's name and type, checked with nothing asked. */
export function readDnsQuestion(name, type = "A") {
  const recordType = String(type).toUpperCase();
  if (!SUPPORTED.includes(recordType)) {
    const err = new Error(`Unsupported record type. Use one of: ${SUPPORTED.join(", ")}`);
    err.statusCode = 400;
    throw err;
  }
  const invalid = () => Object.assign(new Error("Invalid domain name"), { statusCode: 400 });
  const text = String(name ?? "").trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(text)) throw invalid();
  // The shared internal-name filter: the name it judged (its canonical form)
  // is the name the resolver is asked for. Throws the 400.
  name = assertQueryableName(text);
  if (name.length > 253) throw invalid();
  return { name, recordType };
}
export async function dnsLookup(sent, type = "A") {
  const { name, recordType } = readDnsQuestion(sent, type);
  // Resolvers of its own per lookup, so a run's ceiling (src/run-ceiling.js;
  // none on a direct route) can cancel this query and nothing else's: the
  // lookup is the tool's only upstream wait, and it ends at the ceiling.
  // The shared hedged read (./dns-resolve.js: the host's resolver, then the
  // public ones), held to LOOKUP_MS.
  const stop = new AbortController();
  const off = atCeiling(() => stop.abort());
  try {
    assertBeforeCeiling();
    const records = await resolveHedged(name, recordType, { timeoutMs: LOOKUP_MS, signal: stop.signal });
    return { name, type: recordType, records };
  } catch (e) {
    // A lookup the ceiling ended is a run that did not finish, never "no records".
    if (e?.ceilingCut || ceilingPassed()) throw ceilingCutError();
    if (e.code === "ENODATA" || e.code === "ENOTFOUND") {
      return { name, type: recordType, records: [] };
    }
    // No resolver answered: the shared 503 with the failed query named.
    if (isResolverFailure(e)) throw dnsUnavailableError(name, e);
    const err = new Error(`DNS resolution failed: ${e.code || e.message}`);
    err.statusCode = 502;
    throw err;
  } finally { off(); }
}
