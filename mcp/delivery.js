// Whether the reply to a tool call reached the host. A paid answer counts as
// read only then: a host that canceled the call, closed its end or went away
// gets no reply, and the payment kept for that call (./unread.js) stays, so the
// same call made again is given the answer it paid for.
//
// The SDK aborts a request's signal on `notifications/cancelled`, on a closed
// stdin and on a broken stdout, and sends no reply for it. What is left is a
// reply written to a pipe nobody reads any more: the write's own outcome says so.
import { AsyncLocalStorage } from "node:async_hooks";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const CALLS = new AsyncLocalStorage();
const awaiting = new Map(); // id of a request answered here -> its call, until the reply is written

function newCall(id, signal) {
  const call = { id, gone: false, over: false, onGone: new Set(), ends: [] };
  // Its reply went out (`ok`) or never will. Once.
  call.finish = (ok) => {
    if (call.over) return;
    call.over = true;
    if (awaiting.get(id) === call) awaiting.delete(id);
    for (const end of call.ends) end(ok);
  };
  call.leave = () => {
    if (call.gone || call.over) return;
    call.gone = true;
    for (const f of call.onGone) f();
    if (call.returned) call.finish(false);
  };
  if (signal?.aborted) call.leave(); else signal?.addEventListener?.("abort", call.leave, { once: true });
  return call;
}

/** A tools/call handler whose paid answers are ended by their delivery. */
export const delivered = (handler) => async (req, extra) => {
  const id = extra?.mcpReq?.id, call = newCall(id, extra?.mcpReq?.signal);
  try {
    const out = await CALLS.run(call, () => handler(req, extra));
    call.returned = true;
    if (call.gone || id === undefined) call.finish(!call.gone); else awaiting.set(id, call);
    return out;
  } catch (e) { call.finish(false); throw e; }
};
/** True when the caller of the running call will get no reply. */
export const callerGone = () => CALLS.getStore()?.gone === true;
/** Runs `f` as soon as the caller of the running call is known to be gone (now,
 *  if it is). Returns the function that forgets it. */
export function whenCallerGone(f) {
  const call = CALLS.getStore();
  if (!call) return () => {};
  if (call.gone) { f(); return () => {}; }
  call.onGone.add(f);
  return () => call.onGone.delete(f);
}
/** Runs `f(ok)` once the running call's reply was written, or never will be. */
export function whenReplied(f) {
  const call = CALLS.getStore();
  if (!call || call.over) f(!call?.gone); else call.ends.push(f);
}

/** The stdio transport, which tells a call when its reply was written. */
export class DeliveringTransport extends StdioServerTransport {
  async send(message) {
    const call = message && message.method === undefined && message.id !== undefined ? awaiting.get(message.id) : null;
    if (!call) return super.send(message);
    try {
      await super.send(message);
      // The empty write is called back after the reply's own bytes, with the
      // error if the pipe is broken.
      const wrote = await new Promise((r) => { process.stdout.write("", (e) => r(!e)); });
      call.finish(wrote && !message.error);
    } catch (e) { call.finish(false); throw e; }
  }
}
