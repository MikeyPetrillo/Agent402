// The whole OpenAPI document of a server, for a script that needs what
// /openapi.json leaves out (request examples, answer schemas; the split is in
// src/openapi-compact.js). A server from before the split has the whole
// document at /openapi.json and answers 404 at the other address.
import { OPENAPI_FULL_PATH } from "../../src/openapi-request.js";

/** `getJson(path)` resolves to the parsed body and rejects on any answer but a 200. */
export async function readFullOpenapi(getJson) {
  let doc = null;
  try { doc = await getJson(OPENAPI_FULL_PATH); } catch { /* read below */ }
  return doc?.paths ? doc : getJson("/openapi.json");
}

/** The same with fetch, for `target`. */
export const fetchFullOpenapi = (target, { fetchImpl = fetch, timeoutMs = 60_000 } = {}) => readFullOpenapi(async (path) => {
  const r = await fetchImpl(`${target}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${path} HTTP ${r.status}`);
  return r.json();
});
