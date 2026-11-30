// The six-digit sign-in code emailed to an address, shared by the balance
// page (src/credits-account.js) and the connector sign-in (src/mcp-oauth.js).
//
// A code is stored only as an HMAC with the sign-in it was mailed for. An
// attempt is counted BEFORE the code is compared, on two counters: the
// requester's network (every sign-in it holds together, with a lockout) and
// the emailed code itself (its own tries). Parallel attempts each take a
// number, and one numbered past either bound is refused without a
// comparison. Nothing is counted per email, so a stranger's guesses never
// refuse an address's owner. A right code gives its numbers back, so signing
// in never counts toward a lockout. The bounds come from the private table
// (src/credits-guards.js mcpOAuth); a caller passes them as functions.
import { randomInt } from "node:crypto";

export const CODE_RE = /^\d{6}$/;
/** A fresh six-digit code, uniformly drawn. */
export const newEmailCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
/** The code as typed: spaces and dashes dropped, bounded in length. */
export const typedCode = (v) => String(v ?? "").slice(0, 32).replace(/[\s-]/g, "");

/**
 * @param {object} d
 * @param {(name:string,key:string,delta:number,windowMs:number)=>Promise<number>} d.add  one shared counter step (the new value)
 * @param {(name:string,key:string)=>Promise<number>} d.get  a shared counter's value
 * @param {()=>number} d.failsMax   wrong codes one network may send in the lockout window
 * @param {()=>number} d.triesMax   tries one emailed code allows
 * @param {()=>number} d.lockoutMs  the network's window
 * @param {()=>number} d.codeTtlMs  the code's life (its own counter's window)
 */
export function createCodeAttempts({ add, get, failsMax, triesMax, lockoutMs, codeTtlMs }) {
  const addressFails = (net) => `net|${net}`;
  const codeFails = (scope, h) => `code|${scope}|${h}`;
  return {
    /** Whether the network is past its bound now. */
    async locked(net) { return (await get("fails", addressFails(net))) >= failsMax(); },
    /** "ok" (compare it), "locked" (the network is past its bound) or "spent" (the code is). */
    async take(net, scope, h) {
      if ((await add("fails", addressFails(net), 1, lockoutMs())) > failsMax()) return "locked";
      if ((await add("fails", codeFails(scope, h), 1, codeTtlMs())) > triesMax()) return "spent";
      return "ok";
    },
    /** A right code's numbers, given back. */
    giveBack(net, scope, h) {
      return Promise.all([add("fails", addressFails(net), -1, lockoutMs()), add("fails", codeFails(scope, h), -1, codeTtlMs())]).catch(() => {});
    },
  };
}
