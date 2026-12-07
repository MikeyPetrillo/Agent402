// One "finish" and one "close" listener per response, shared by every module
// that needs to hear the end of a request.
//
// A paid call passes through many modules that each act on the final response
// (request timing, the payment gates, idempotency, the hang-up and outcome
// recorders, phase timing, receipts, telemetry). Each used to put its own
// listener on the response, so a paid call carried eleven or twelve "close"
// and ten or eleven "finish" listeners, past Node's default bound of ten, and
// the process logged a MaxListenersExceededWarning on a minority of paid
// calls. Nothing leaked: the listeners went away with the response. The bound
// is a useful alarm for a real pile-up, so it is kept and not raised; instead
// every module registers here, and the response carries ONE listener per
// event that runs the registrations in the order they were made.
//
// Semantics match EventEmitter's own: `responseOnce` runs at most once and
// `responseOn` on every emit; a registration made while the event is being
// emitted does not run for that emit; one removed while it is being emitted
// still runs for that emit (Node clones its listener list the same way). A
// callback that throws does not stop the ones after it; the first error is
// thrown again once all have run, as an emit would throw it. When the last
// registration for an event is removed, the shared listener comes off too.
// A value with no event methods (a stub in a test, a missing response) is
// ignored, so a caller never throws for registering on it.
//
// scripts/test-response-listeners.js drives a paid call through the server
// and holds the count, and guards src/ against a module listening on a
// response's "finish" or "close" directly.

const HUBS = new WeakMap();
const EVENTS = new Set(["finish", "close"]);

function hubFor(res, event, create) {
  let hubs = HUBS.get(res);
  if (!hubs) {
    if (!create) return null;
    hubs = Object.create(null);
    HUBS.set(res, hubs);
  }
  let hub = hubs[event];
  if (!hub && create) {
    hub = { entries: [], dispatch: null };
    hub.dispatch = function dispatchResponseEvent(...args) {
      const run = hub.entries.slice();
      hub.entries = hub.entries.filter((e) => !e.once);
      if (!hub.entries.length) detach(res, event, hub);
      let first = null;
      for (const e of run) {
        try { e.fn.apply(this, args); } catch (err) { if (!first) first = { err }; }
      }
      if (first) throw first.err;
    };
    hubs[event] = hub;
    attach(res, event, hub);
  }
  return hub || null;
}

function attach(res, event, hub) {
  if (typeof res.on === "function") res.on(event, hub.dispatch);
  else res.once(event, hub.dispatch);
}

function detach(res, event, hub) {
  const hubs = HUBS.get(res);
  if (hubs && hubs[event] === hub) delete hubs[event];
  try {
    if (typeof res.removeListener === "function") res.removeListener(event, hub.dispatch);
    else if (typeof res.off === "function") res.off(event, hub.dispatch);
  } catch { /* a stub without removal keeps a listener that runs nothing */ }
}

function listenable(res) {
  return !!res && (typeof res === "object" || typeof res === "function") && (typeof res.on === "function" || typeof res.once === "function");
}

function add(res, event, fn, once) {
  if (!EVENTS.has(event)) throw new TypeError(`response-events: unsupported event ${event}`);
  if (typeof fn !== "function" || !listenable(res)) return res;
  hubFor(res, event, true).entries.push({ fn, once });
  return res;
}

/** Run `fn` on every `event` ("finish" or "close") of `res`. */
export function responseOn(res, event, fn) { return add(res, event, fn, false); }

/** Run `fn` on the next `event` ("finish" or "close") of `res`. */
export function responseOnce(res, event, fn) { return add(res, event, fn, true); }

/** Remove a registration made with responseOn or responseOnce (the last one made for that function). */
export function responseOff(res, event, fn) {
  if (!listenable(res)) return res;
  const hub = hubFor(res, event, false);
  if (!hub) return res;
  for (let i = hub.entries.length - 1; i >= 0; i--) {
    if (hub.entries[i].fn === fn) { hub.entries.splice(i, 1); break; }
  }
  if (!hub.entries.length) detach(res, event, hub);
  return res;
}

/** How many registrations `res` holds for `event` (for tests and diagnostics). */
export function responseListenerCount(res, event) {
  const hub = listenable(res) ? hubFor(res, event, false) : null;
  return hub ? hub.entries.length : 0;
}
