#!/usr/bin/env node
// A picture a handler fetches from a URL the body names draws on the
// large-body gate's in-flight budget with the request's own body
// (src/large-body-gate.js reserveExtra, src/dispatch-caller.js
// reserveFetchedBytes): the image edit references, the animate picture
// (src/tools/picture-input.js readPicture) and image-describe's pictures each
// reserve their bytes before the fetch, are answered busy (503, Retry-After)
// when they do not fit, and are released with the response. Controls: a call
// that fits reads on; a call with no gate reservation (an in-process step)
// reserves nothing.
//
// Offline: no fetch leaves the process (the reads are refused before it, or
// the fetch is a stub).
//
//   node scripts/test-fetched-picture-budget.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createLargeBodyGate, bodyPricedTwinRows, UNPAID_BODY_MAX_BYTES } from "../src/large-body-gate.js";
import { runAsCallerOf, reserveFetchedBytes } from "../src/dispatch-caller.js";
import { readPicture, FETCHED_PICTURE_RESERVE_FACTOR } from "../src/tools/picture-input.js";
import { editPictureOptions, IMAGE_EDIT_MAX_REF_BYTES } from "../src/tools/llm-images-fast-kit.js";
import { IMAGE_DESCRIBE_TOOLS, __setStepsForTest } from "../src/tools/image-describe-kit.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const thrown = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const MB = 1024 * 1024;
const fakeRes = () => {
  const r = new EventEmitter();
  r.statusCode = 200; r.headers = {}; r.body = null;
  r.status = (c) => { r.statusCode = c; return r; };
  r.set = (k, v) => { r.headers[k.toLowerCase()] = v; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const fakeReq = (headers, path = "/v1/images/edits") => ({ method: "POST", path, headers, ip: "203.0.113.7" });
const admit = (gate, req) => { const res = fakeRes(); req.res = res; let nexted = false; gate(req, res, () => { nexted = true; }); return { res, nexted }; };

// --- the gate: an extra reservation is counted, bounded and released ----------------
{
  const gate = createLargeBodyGate({ routes: [["/v1/images/edits", 34 * MB]], isPaid: () => true, maxInflightBytes: 40 * MB, maxPerClientBytes: 30 * MB, clientKey: (req) => req.ip });
  const req = fakeReq({ "content-length": "300", "x-paid": "1" });
  const { res, nexted } = admit(gate, req);
  ok(nexted && typeof req.__largeBodyReserve === "function", "an admitted body carries the gate's reserve hook");
  ok(req.__largeBodyReserve(14 * MB) === true && gate.inFlightBytes() === 300 + 14 * MB && gate.clientBytes("203.0.113.7") === 300 + 14 * MB, `a fitting extra reservation is counted (${gate.inFlightBytes()})`);
  ok(req.__largeBodyReserve(14 * MB) === true, "(control) a second one under the address's share fits");
  ok(req.__largeBodyReserve(14 * MB) === false && gate.inFlightBytes() === 300 + 28 * MB, "one past the address's share is refused and counts nothing");
  res.emit("finish"); res.emit("close");
  ok(gate.inFlightBytes() === 0 && gate.clientBytes("203.0.113.7") === 0, `the body and its extra bytes are released once with the response (${gate.inFlightBytes()})`);
  ok(req.__largeBodyReserve(1) === false, "a released request reserves nothing more");
}

// --- the caller scope: reserveFetchedBytes reads the request's hook -----------------
{
  const asked = [];
  const req = { headers: {}, ip: "203.0.113.8", __largeBodyReserve: (n) => { asked.push(n); return n <= 10; } };
  ok((await thrown(() => runAsCallerOf(req, () => reserveFetchedBytes(5)))) === null && asked.at(-1) === 5, "(control) bytes that fit pass");
  const e = await thrown(() => runAsCallerOf(req, () => reserveFetchedBytes(50)));
  ok(e?.statusCode === 503 && e.retryAfter > 0, `bytes that do not fit answer 503 with Retry-After (${e?.statusCode} ${e?.message})`);
  const inner = { headers: {}, ip: "203.0.113.8" };
  const n = await thrown(() => runAsCallerOf(req, () => runAsCallerOf(inner, () => reserveFetchedBytes(50))));
  ok(n?.statusCode === 503, "a dispatch inside the request (a connector call's own request object) keeps the request's hook");
  ok((await thrown(() => reserveFetchedBytes(1e12))) === null, "(control) a call with no gate reservation reserves nothing");
  ok((await thrown(() => runAsCallerOf({ headers: {}, ip: "203.0.113.9" }, () => reserveFetchedBytes(1e12)))) === null, "(control) a request the gate did not bound reserves nothing");
}

// --- readPicture (edit references, the animate picture) reserves before it fetches --
{
  const asked = [];
  const refusing = { headers: {}, ip: "203.0.113.10", __largeBodyReserve: (n) => { asked.push(n); return false; } };
  const e = await thrown(() => runAsCallerOf(refusing, () => readPicture({ url: "https://pictures.example/a.png" }, editPictureOptions("image"))));
  ok(e?.statusCode === 503 && asked[0] === Math.ceil(IMAGE_EDIT_MAX_REF_BYTES * FETCHED_PICTURE_RESERVE_FACTOR), `an edit reference that does not fit is answered 503 before its fetch, having asked its cap's bytes (${e?.statusCode}, asked ${asked[0]})`);
  const inline = await thrown(() => runAsCallerOf(refusing, () => readPicture({ b64: "AAAA" }, editPictureOptions("image"))));
  ok(inline?.statusCode !== 503 && asked.length === 1, "(control) an inline picture reserves nothing here (its bytes are the body's)");
  // An end-to-end pass through the gate: the body's reservation and the picture's share one budget.
  const gate = createLargeBodyGate({ routes: [["/v1/images/edits", 34 * MB]], isPaid: () => true, maxInflightBytes: 20 * MB, maxPerClientBytes: 20 * MB, clientKey: (req) => req.ip });
  const req = fakeReq({ "content-length": "300", "x-paid": "1" });
  const { res } = admit(gate, req);
  const first = await thrown(() => runAsCallerOf(req, () => readPicture({ url: "http://127.0.0.1/a.png" }, editPictureOptions("image"))));
  ok(first?.statusCode !== 503 && gate.inFlightBytes() === 300 + Math.ceil(IMAGE_EDIT_MAX_REF_BYTES * FETCHED_PICTURE_RESERVE_FACTOR), `(control) the first reference fits and is held (${first?.statusCode}, in flight ${gate.inFlightBytes()})`);
  const second = await thrown(() => runAsCallerOf(req, () => readPicture({ url: "http://127.0.0.1/b.png" }, editPictureOptions("image"))));
  ok(second?.statusCode === 503, `the second reference past the budget is answered busy (${second?.statusCode})`);
  res.emit("finish");
  ok(gate.inFlightBytes() === 0, "everything is released with the response");
}

// --- image-describe reserves its pictures before the first read --------------------
{
  const tool = IMAGE_DESCRIBE_TOOLS[0];
  const fetched = [];
  __setStepsForTest({ fetch: async (u) => { fetched.push(u); throw Object.assign(new Error("stub"), { statusCode: 400 }); }, robots: async () => {} });
  const asked = [];
  const refusing = { headers: {}, ip: "203.0.113.11", __largeBodyReserve: (n) => { asked.push(n); return false; } };
  const e = await thrown(() => runAsCallerOf(refusing, () => tool.handler({ question: "Is there a dog?", imageUrls: ["https://pictures.example/a.png", "https://pictures.example/b.png"] }, refusing)));
  ok(e?.statusCode === 503 && fetched.length === 0 && asked[0] > 0, `a describe call whose pictures do not fit is answered 503 before any fetch (${e?.statusCode}, fetched ${fetched.length}, asked ${asked[0]})`);
  const fits = { headers: {}, ip: "203.0.113.12", __largeBodyReserve: () => true };
  await thrown(() => runAsCallerOf(fits, () => tool.handler({ question: "Is there a dog?", imageUrls: ["https://pictures.example/a.png"] }, fits)));
  ok(fetched.length === 1, `(control) a describe call that fits reads its picture (${fetched.length})`);
  __setStepsForTest({});
}

// --- a copy priced from its body is on the gate too ---------------------------------
// Such a copy is left off the large-body rows (it keeps the global parser), so
// it had no reserve hook and its fetched pictures were read outside the budget.
{
  const large = [["/api/image-describe", 13 * MB], ["/api/image-ocr", 13 * MB], ["/api/unrelated", 2 * MB]];
  const twins = { "/api/image-describe": ["/ref/image-describe"], "/api/image-ocr": ["/ref/image-ocr"] };
  const rows = bodyPricedTwinRows(large, (p) => twins[p] || [], (twin) => twin === "/ref/image-describe");
  ok(JSON.stringify(rows) === JSON.stringify([["/ref/image-describe", UNPAID_BODY_MAX_BYTES]]), `only the body-priced copy gets a row, at the global parser's size (${JSON.stringify(rows)})`);
  let unread = 0;
  const gate = createLargeBodyGate({ routes: [...large, ...rows], isPaid: (req) => req.headers["x-paid"] === "1", bodyQuoted: (req) => req.path === "/ref/image-describe", maxInflightBytes: 20 * MB, maxPerClientBytes: 20 * MB, clientKey: (req) => req.ip });
  const tool = IMAGE_DESCRIBE_TOOLS[0];
  const fetched = [];
  __setStepsForTest({ fetch: async (u) => { fetched.push(u); throw Object.assign(new Error("stub"), { statusCode: 400 }); }, robots: async () => {} });
  const urls = Array.from({ length: 10 }, (_, i) => `https://pictures.example/${i}.png`);
  const req = fakeReq({ "content-length": "900", "x-paid": "1" }, "/ref/image-describe");
  const { res, nexted } = admit(gate, req);
  ok(nexted && typeof req.__largeBodyReserve === "function" && gate.inFlightBytes() === 900, `the copy's small body is counted and carries the reserve hook (${gate.inFlightBytes()})`);
  const e = await thrown(() => runAsCallerOf(req, () => tool.handler({ question: "Is there a dog?", imageUrls: urls }, req)));
  ok(e?.statusCode === 503 && fetched.length === 0, `ten pictures past the budget on the copy are answered busy before any fetch (${e?.statusCode}, fetched ${fetched.length})`);
  await thrown(() => runAsCallerOf(req, () => tool.handler({ question: "Is there a dog?", imageUrls: urls.slice(0, 1) }, req)));
  ok(fetched.length === 1 && gate.inFlightBytes() > 900, `(control) one picture fits, is read, and is held in the budget (${gate.inFlightBytes()})`);
  res.emit("finish");
  ok(gate.inFlightBytes() === 0, "the copy's body and pictures are released with the response");
  // A body past the global parser is left to that parser (which refuses it), paid or not: never marked unread.
  for (const paid of ["1", "0"]) {
    const big = fakeReq({ "content-length": String(UNPAID_BODY_MAX_BYTES + 1), "x-paid": paid }, "/ref/image-describe");
    const r = admit(gate, big);
    if (big.__bodyUnread) unread++;
    ok(r.nexted && gate.inFlightBytes() === 0 && typeof big.__largeBodyReserve !== "function", `a body over the global parser's size passes on to it uncounted (paid ${paid})`);
  }
  ok(unread === 0, "and is never treated as an empty body");
  __setStepsForTest({});
  // The server builds those rows from its own tables and hands them to the gate.
  const src = serverSource();
  ok(/const REFERRAL_BODY_PRICED_ROUTES = bodyPricedTwinRows\(LARGE_BODY_ROUTES,/.test(src) && /routes: \[\.\.\.LARGE_BODY_ROUTES, \.\.\.REFERRAL_BODY_PRICED_ROUTES\]/.test(src) && /REFERRAL_BODY_PRICED_PATHS\.has\(p\)/.test(src), "the server gates every body-priced copy of a large-body route and reads its body to quote it");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
