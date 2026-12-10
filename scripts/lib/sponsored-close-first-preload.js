// Test-only preload (node --import): a sponsored first call's close
// (src/sponsored-listing.js finishSponsoredFirstCall, registered through
// src/hangup-settlement.js onResponseEnd) is made to hear the response end
// BEFORE the credits gate decides its hold, the order a middleware that calls
// onResponseEnd ahead of the credits gate, or a gate that decides later than
// it does today, would produce. scripts/test-sponsored-credits-serve.js boots
// with it to show a sponsored credits call is waived whichever side runs first.
//
// Two seams: every request's response-end outcome is registered before any
// middleware runs (so its "finish" listener is the first one), and a 200 that
// holds a claimed sponsored grant runs the response-events "finish"
// registrations as its answer is ended, ahead of the credits gate's own end
// wrapper (installed earlier, so inside this one).
//
// It refuses to load unless SPONSORED_TEST_CLOSE_FIRST=1, so it can never ride
// a real boot by accident.
import express from "express";
import { onResponseEnd } from "../../src/hangup-settlement.js";
import { allowanceOf } from "../../src/allowance-state.js";

if (process.env.SPONSORED_TEST_CLOSE_FIRST !== "1") {
  throw new Error("sponsored-close-first preload: refusing to load outside its test (set SPONSORED_TEST_CLOSE_FIRST=1)");
}

const realHandle = express.application.handle;
express.application.handle = function closeFirstHandle(req, res, cb) {
  try { onResponseEnd(req, res, () => {}); } catch { /* the request is served as usual */ }
  return realHandle.call(this, req, res, cb);
};

const realJson = express.response.json;
express.response.json = function closeFirstJson(body) {
  const a = allowanceOf(this.req);
  if (a?.kind === "sponsored" && a.state === "claimed" && this.statusCode === 200 && !Object.hasOwn(this, "__a402CloseFirst")) {
    Object.defineProperty(this, "__a402CloseFirst", { value: true });
    const innerEnd = this.end;
    this.end = function closeFirstEnd(...args) {
      // The shared "finish" listener of src/response-events.js only (Node's own
      // socket bookkeeping is never run early): the registrations in order.
      for (const l of this.listeners("finish")) if (l.name === "dispatchResponseEvent") { try { l.call(this); } catch { /* a registration's throw is the server's own */ } }
      return innerEnd.apply(this, args);
    };
  }
  return realJson.call(this, body);
};
