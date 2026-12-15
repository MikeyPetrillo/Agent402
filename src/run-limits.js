// How long a replayed run may take, in one place: the MCP tasks' and async
// jobs' run bound, the credits jobs' loopback past it, and the loopback
// dispatcher's own waits, which are derived from both so the dispatcher is
// never the first to give up on a run its callers still wait for.
//
// Before this, the dispatcher kept undici's default header and body waits
// (300 s) while a task or a job allowed 360 s and a credits job's loopback
// 420 s: a run between those bounds was cut by the dispatcher (a bare
// TypeError, read as "error") after its payment could already have settled.
import { positiveNum } from "./env-num.js";

/** The MCP tasks' and async jobs' run bound when AGENT402_MCP_TASK_RUN_MS is unset: past the 4 min worst case. */
export const TASK_RUN_DEFAULT_MS = 6 * 60_000;
/** A task store's run bound: `override` (a store's own limits.runMs), else AGENT402_MCP_TASK_RUN_MS, else the default. */
export function taskRunMs(override = undefined) {
  return positiveNum(override ?? process.env.AGENT402_MCP_TASK_RUN_MS, TASK_RUN_DEFAULT_MS);
}
/** A credits job's loopback outlives the job's own bound by this (the bound voids the hold first). */
export const CREDITS_JOB_LOOPBACK_EXTRA_MS = 60_000;
/** The dispatcher waits this much longer than the longest loopback any caller makes. */
export const LOOPBACK_DISPATCHER_MARGIN_MS = 60_000;
/** The loopback dispatcher's header and body waits: the longest replay any
 *  caller makes (a credits job: the run bound plus its extra) plus the margin. */
export function loopbackDispatcherTimeoutMs() {
  return taskRunMs() + CREDITS_JOB_LOOPBACK_EXTRA_MS + LOOPBACK_DISPATCHER_MARGIN_MS;
}
