// One bound for every command sent to the shared Redis, how a client is
// retired and closed, and the drop by token the claims share, in a module of
// its own with no state: importing it fixes nothing (src/shared-limits.js reads
// its mode once, at import, so a module that only needs the bound imports it
// from here).
import { withLoopTimeout } from "./loop-deadline.js";

/** A Redis command that neither answers nor fails within this is a failure (SHARED_LIMITS_OP_MS). */
export const OP_MS = () => Math.max(50, Number(process.env.SHARED_LIMITS_OP_MS) || 1_000);

/**
 * The shared Redis client with every command bounded: a method that answers a
 * promise rejects "command timed out" when no answer came within `ms` of loop
 * time (default OP_MS), so a connected Redis that stops answering fails the
 * caller's command instead of holding it for as long as the socket lives.
 * Anything else (a property, a method that answers no promise) passes
 * through. Null stays null.
 */
export function boundedRedisClient(c, ms = OP_MS) {
  if (!c || typeof c !== "object") return c ?? null;
  const limit = () => (typeof ms === "function" ? ms() : ms);
  return new Proxy(c, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      return function boundedCommand(...args) {
        const out = v.apply(target, args);
        return out && typeof out.then === "function" ? withLoopTimeout(out, limit(), () => new Error("shared-limits: command timed out")) : out;
      };
    },
  });
}

/**
 * End a client that is being replaced, now and without waiting: its socket is
 * dropped, its reconnect loop stops and every command still queued on it
 * rejects. A client between connections has no server to send QUIT to, so its
 * quit() is never answered and is not used here.
 */
export function retireRedisClient(c) {
  try { c?.destroy?.(); } catch { /* already gone */ }
}

/** Close a client: a clean QUIT while it is connected, for at most `ms`, and
 *  the socket dropped whenever that did not end it. Always settles. */
export async function closeRedisClient(c, ms = OP_MS()) {
  if (!c) return;
  if (c.isReady) {
    try { await withLoopTimeout(c.quit(), ms, () => new Error("shared-limits: quit timed out")); return; } catch { /* dropped below */ }
  }
  retireRedisClient(c);
}

// Drop one name only while it still holds `value`: one script on a real
// Redis; a read then the delete on a client without EVAL (test doubles).
// A claim written under a token of its own is dropped this way, so a holder
// whose claim lapsed and was taken by another request never drops theirs.
const DEL_IF = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
export async function delIfValue(c, name, value) {
  if (typeof c.eval === "function") return c.eval(DEL_IF, { keys: [name], arguments: [String(value)] });
  if ((await c.get(name)) === value) return c.del(name);
  return 0;
}
