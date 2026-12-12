// One pace for every request this process starts to the Companies House
// public data API.
//
// The API allows 600 requests in any five minutes per key
// (developer-specs.company-information.service.gov.uk, "Rate limiting"). This
// paces our own outbound reads under it with the SEC pace's machinery
// (createSecPace, src/tools/sec-rate.js), scaled down: at most
// CH_STARTS_PER_WINDOW_TOTAL requests STARTED in any rolling CH_WINDOW_MS,
// shared by the replicas (RATE_LIMIT_REPLICAS), so the steady pace is 480 in
// five minutes. A deploy runs the old and the new process side by side for
// about a minute, which adds at most one more process's minute of starts
// (96) to a five-minute window: still under the 600.
//
// THIS PACES OUR OUTBOUND READS. No caller is refused for how many came
// before it: a read that finds the window full waits its turn (fair across
// callers, src/caller-turns.js), and one whose turn cannot come inside its
// bounded wait is answered 503 with Retry-After, "the source is busy":
// nothing was read and nothing is charged. A run already paid for is never
// refused here (the SEC pace's paid line; see sec-rate.js).
//
// Every fetch of CH_API_HOST goes through chPaced
// (scripts/test-companies-house.js fails a src/ file that names the host
// outside this module and the kit).
import { createSecPace } from "./sec-rate.js";
import { notChargedHere } from "../not-charged.js";

export const CH_API_HOST = "api.company-information.service.gov.uk";
/** The source's own bound: requests per key in its window. */
export const CH_SOURCE_PER_WINDOW = 600;
export const CH_SOURCE_WINDOW_MS = 5 * 60_000;
/** Starts per rolling window across every replica. */
export const CH_STARTS_PER_WINDOW_TOTAL = 8;
export const CH_WINDOW_MS = 5_000;
export const CH_MAX_WAIT_MS = 10_000;
export const CH_BUSY_RETRY_AFTER_S = 5;

const replicasOf = (env) => Math.max(1, Math.floor(Number(env.RATE_LIMIT_REPLICAS) || 1));
/** This process's share of the window's starts. */
export function chStartsPerWindow(env = process.env) {
  return Math.max(1, Math.floor(CH_STARTS_PER_WINDOW_TOTAL / replicasOf(env)));
}

/** The 503 of a read whose turn did not come in time: our own pace. */
export function chBusyError() {
  return Object.assign(new Error(`Companies House is busy: this server paces its own reads of the register, and this call's turn did not come in time. Nothing was read.${notChargedHere()} Retry in a few seconds.`), {
    statusCode: 503, retryAfter: CH_BUSY_RETRY_AFTER_S, attribution: "ours", hint: "source-busy",
  });
}

/** A pace of its own (the process has one, below; tests build others). */
export function createChPace(opts = {}) {
  return createSecPace({ perSecond: chStartsPerWindow(), windowMs: CH_WINDOW_MS, maxWaitMs: CH_MAX_WAIT_MS, busyError: chBusyError, ...opts });
}

const pace = createChPace();
/** Run `read`, a function that starts ONE request to the API, in its turn. */
export function chPaced(read, opts = {}) { return pace.paced(read, opts); }
/** Counts for a test or an operator view: no URL or caller. */
export function chPaceStatus() { return pace.status(); }
export function _resetChPaceForTests() { pace._reset(); }
