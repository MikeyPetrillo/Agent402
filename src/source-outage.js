// A TOOL'S OWN SOURCE FAILED: THE MARK ON ITS ANSWER.
//
// A tool that answers its own source's failure in its own words (a node that
// did not answer, an API's 5xx or rate limit, a file host that gave no
// answer) sets `sourceOutage: true` on the thrown error. src/tool-error-fields.js
// writes it as a field on a 502, 503 or 504 only: a caller can branch on it
// (retry later, the input is not at fault), and a catalog sweep grades it by
// its own read of the tool's declared source (scripts/lib/upstream-outage.js
// markedOutageVerdict). A request of ours the source refused (a 4xx, a
// JSON-RPC error answer, a body we could not parse) is never marked, and
// neither is this server's own limit (a budget spent before the read left, a
// resolver of ours that failed).

/** `err`, marked as its source's outage. */
export function markSourceOutage(err) {
  if (err && typeof err === "object") err.sourceOutage = true;
  return err;
}

/** True for an HTTP status that is the source's own failure: 500 and above,
 *  or its rate limit (429). */
export const isSourceFailureStatus = (status) => Number(status) >= 500 || Number(status) === 429;

/** True for a shared fetch helper error (src/tools/fetch-guard.js safeFetch)
 *  that is the source's own failure: its 5xx, its 429 or 408, no answer
 *  within our limit, or no connection. Never a 4xx it gave our request, a
 *  bot challenge, a body over our cap or a name our resolver refused. */
export function isFetchSourceOutage(err) {
  if (!err || typeof err !== "object") return false;
  const up = Number(err.upstreamStatus);
  if (Number.isFinite(up) && up > 0) return up >= 500 || up === 429 || up === 408;
  return Number(err.statusCode) === 504 && (err.hint === "source-timeout" || err.hint === "source-unreachable");
}

/** True for a read error of src/upstream-deadline.js upstreamFetch that is the
 *  source not answering: our limit for the read passed while it was on the
 *  wire, or the connection failed. Never a read that was not sent (the
 *  call's budget spent), an input long enough to outlast the limit, or this
 *  server's own resolver failing. */
export function isReadSourceOutage(err) {
  if (!err || typeof err !== "object" || Number(err.statusCode) !== 503) return false;
  if (err.upstreamFailure === "deadline") return !err.budgetSpent && err.hint === "our-deadline";
  if (err.upstreamFailure === "unreachable") return err.hint === "connect-failed";
  return false;
}

/** `err`, marked when `cause` is either kind of source failure above. */
export function markIfSourceOutage(err, cause = err) {
  return isFetchSourceOutage(cause) || isReadSourceOutage(cause) ? markSourceOutage(err) : err;
}
