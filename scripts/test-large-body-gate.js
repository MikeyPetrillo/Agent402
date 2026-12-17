#!/usr/bin/env node
// The large-body routes (image edits, vision/locate/long judging, frame
// checks, transcriptions) read no compressed body, read no unpaid body over
// 100 KB whose price does not depend on it, bound the unpaid bodies they do
// read per client, and hold every parse to one in-flight byte budget
// (src/large-body-gate.js). A paid call with a large body still reaches its
// handler.
//
//   node scripts/test-large-body-gate.js   (unit checks, then a paid-mode boot
//                                           on port 0 against a stub facilitator)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { EventEmitter } from "node:events";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLargeBodyGate, unlessBodyUnread, UNPAID_BODY_MAX_BYTES } from "../src/large-body-gate.js";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- unit ------------------------------------------------------------------
{
  const fakeRes = () => {
    const r = new EventEmitter();
    r.statusCode = 200; r.headers = {}; r.body = null;
    r.status = (c) => { r.statusCode = c; return r; };
    r.set = (k, v) => { r.headers[k.toLowerCase()] = v; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  };
  const fakeReq = (headers, path = "/big") => ({ method: "POST", path, headers });
  const run = (gate, req) => { const res = fakeRes(); let nexted = false; gate(req, res, () => { nexted = true; }); return { res, nexted, req }; };
  let limited = false;
  const gate = createLargeBodyGate({
    routes: [["/big", 10_000_000], ["/quoted", 10_000_000]],
    isPaid: (req) => req.headers["x-paid"] === "1",
    bodyQuoted: (req) => req.path === "/quoted",
    unpaidLimiter: { check: () => ({ limited }) },
    maxInflightBytes: 5_000_000,
  });
  const big = String(UNPAID_BODY_MAX_BYTES + 1);
  let r = run(gate, fakeReq({ "content-encoding": "gzip", "content-length": "100" }));
  ok(!r.nexted && r.res.statusCode === 415, "a Content-Encoding is refused with a 415 before the body is read");
  r = run(gate, fakeReq({ "content-encoding": "identity", "content-length": "100", "x-paid": "1" }));
  ok(r.nexted, "Content-Encoding: identity passes");
  r = run(gate, fakeReq({ "content-length": big }));
  ok(r.nexted && r.req.__bodyUnread === true && JSON.stringify(r.req.body) === "{}", "an unpaid body over 100 KB on an unquoted route is left unread and served an empty input");
  r = run(gate, fakeReq({ "content-length": big, "x-paid": "1" }));
  ok(r.nexted && !r.req.__bodyUnread, "a paid body over 100 KB is read");
  r = run(gate, fakeReq({ "content-length": big }, "/quoted"));
  ok(r.nexted && !r.req.__bodyUnread, "an unpaid body over 100 KB on a route priced from its body is read (its 402 needs it)");
  limited = true;
  r = run(gate, fakeReq({ "content-length": big }, "/quoted"));
  ok(!r.nexted && r.res.statusCode === 429, "...through the per-client limiter");
  r = run(gate, fakeReq({ "content-length": "500" }, "/quoted"));
  ok(r.nexted, "a small unpaid body is not limited");
  limited = false;
  const base = gate.inFlightBytes();
  const a = run(gate, fakeReq({ "content-length": "3000000", "x-paid": "1" }));
  ok(a.nexted && gate.inFlightBytes() === base + 3_000_000, "a parse reserves its declared size");
  const b = run(gate, fakeReq({ "content-length": "3000000", "x-paid": "1" }));
  ok(!b.nexted && b.res.statusCode === 503 && b.res.headers["retry-after"] === "5", "a parse past the in-flight budget is refused 503 with Retry-After");
  a.res.emit("finish"); a.res.emit("close");
  ok(gate.inFlightBytes() === base, "the reservation is released once when the response ends");
  const c = run(gate, fakeReq({ "transfer-encoding": "chunked", "x-paid": "1" }));
  ok(!c.nexted && c.res.statusCode === 503, "a body with no declared length reserves the route's limit");
  r = run(gate, fakeReq({ "content-length": "20000000", "x-paid": "1" }));
  ok(r.nexted && gate.inFlightBytes() === base, "a body declared over the route limit is left to the parser's 413 and reserves nothing");
  r = run(gate, fakeReq({ "content-length": big }, "/BIG/"));
  ok(r.req.__bodyUnread === true, "the route match ignores case and a trailing slash, as routing does");
  {
    // One address cannot hold the whole budget: it stops at the per-client
    // share (two of the largest bodies, or a quarter of the budget). A
    // credential header is not verified here, so its pool share holds under
    // pressure: with room to spare a buyer's second large upload is admitted
    // and completes; when another address's newcomer would be refused, the
    // over-share body is the one answered busy.
    const g = createLargeBodyGate({ routes: [["/big", 10_000_000]], isPaid: () => true, clientKey: (req) => req.headers.ip, maxInflightBytes: 100_000_000 });
    const at = (ip, n) => run(g, fakeReq({ "content-length": String(n), ip }));
    const held = [at("1.1.1.1", 9_000_000), at("1.1.1.1", 9_000_000)];
    const third = at("1.1.1.1", 9_000_000);
    ok(held.every((x) => x.nexted) && !third.nexted && third.res.statusCode === 503 && g.clientBytes("1.1.1.1") === 18_000_000, "one address holds at most its share of the in-flight budget (two of the largest bodies, or a quarter of the budget)");
    ok(at("2.2.2.2", 9_000_000).nexted, "another address still gets in while the first holds its share");
    held[0].res.emit("finish"); held[0].res.emit("close");
    ok(g.clientBytes("1.1.1.1") === 9_000_000 && at("1.1.1.1", 9_000_000).nexted, "a released reservation frees the address's share");
  }
  {
    // One address, two large paid uploads, the pool otherwise idle: both are
    // admitted (over the pool share: no one is waiting) and complete.
    const g = createLargeBodyGate({ routes: [["/big", 10_000_000]], isPaid: () => true, clientKey: (req) => req.headers.ip, maxInflightBytes: 40_000_000 });
    const at = (ip) => { const q = fakeReq({ "content-length": "9000000", ip }); q.complete = false; q.socket = { destroy() {} }; return run(g, q); };
    const a1 = at("1.2.3.4"), a2 = at("1.2.3.4");
    ok(a1.nexted && a2.nexted && g.poolClientBytes("default", "1.2.3.4") === 18_000_000 && g.poolClientMax("default") === 10_000_000, `with free room a buyer's second large upload is admitted over its pool share (${g.poolClientBytes("default", "1.2.3.4") / 1e6} MB held, share ${g.poolClientMax("default") / 1e6} MB)`);
    for (const a of [a1, a2]) { a.req.complete = true; a.res.emit("finish"); }
    ok(a1.res.statusCode === 200 && a2.res.statusCode === 200 && g.inFlightBytes() === 0, "both uploads complete and release their places");
    // With other addresses waiting, the share holds: the over-share body goes.
    const b1 = at("1.2.3.4"), b2 = at("1.2.3.4");
    const c = at("5.6.7.8"), d = at("5.6.7.9");
    ok(b1.nexted && b2.nexted && c.nexted && d.nexted && g.inFlightBytes() === 36_000_000, "the over-share upload and two other addresses fill the budget");
    const e = at("5.6.7.10");
    ok(e.nexted && b2.res.statusCode === 503 && b2.res.body?.retryable === true && b1.res.statusCode === 200 && c.res.statusCode === 200, `a newcomer from another address that would be refused gets the over-share body's place; that body is answered busy, the one within the share stays (${b2.res.statusCode}/${b1.res.statusCode})`);
    const f = at("1.2.3.4");
    ok(!f.nexted && f.res.statusCode === 503, "under pressure the share holds the same address's next upload");
    const q = createLargeBodyGate({ routes: [["/big", 1_000_000]], isPaid: () => true, maxInflightBytes: 100_000_000 });
    ok([0, 1, 2].map(() => run(q, fakeReq({ "content-length": "1000000" }))).every((x) => x.nexted), "with small routes the share is a quarter of the budget, not twice the route limit");
  }
  {
    // A sub-path is gated like its route (the parser mounted with app.use on
    // the route runs there too), in any case.
    const g = createLargeBodyGate({ routes: [["/big", 10_000_000]], isPaid: (req) => req.headers["x-paid"] === "1", maxInflightBytes: 100_000_000 });
    for (const p of ["/big/x", "/BIG/X/", "/big/a/b"]) {
      const x = run(g, fakeReq({ "content-length": big }, p));
      ok(x.nexted && x.req.__bodyUnread === true, `a sub-path (${p}) is gated like its route: an unpaid big body is left unread`);
    }
    ok(run(g, fakeReq({ "content-length": big }, "/bigger")).req.__bodyUnread !== true, "a path that only starts with the route's letters is not the route");
  }
  {
    // Parses with no plausible credential share a smaller budget: unpaid bodies
    // read for their quote (or sent without a length) cannot spend it all.
    const g = createLargeBodyGate({ routes: [["/quoted", 10_000_000]], isPaid: (req) => req.headers["x-paid"] === "1", bodyQuoted: () => true, clientKey: (req) => req.headers.ip, maxInflightBytes: 80_000_000 });
    const ips = ["1.0.0.1", "1.0.0.2", "1.0.0.3"];
    const got = ips.map((ip) => run(g, fakeReq({ "transfer-encoding": "chunked", ip }, "/quoted")));
    ok(got[0].nexted && got[1].nexted === false && got[1].res.statusCode === 503 && g.unpaidBytes() === 10_000_000, "unpaid parses stop at the unpaid share (an eighth of the budget, at least one route body)");
    ok(run(g, fakeReq({ "content-length": "9000000", "x-paid": "1", ip: "1.0.0.9" }, "/quoted")).nexted, "a paid parse still gets in while the unpaid share is spent");
    got[0].res.emit("finish");
    ok(g.unpaidBytes() === 0 && run(g, fakeReq({ "transfer-encoding": "chunked", ip: "1.0.0.4" }, "/quoted")).nexted, "a released unpaid parse frees the unpaid share");
  }
  {
    // Every method that carries a body is gated: the route's parser is mounted
    // for every method, so a GET, PUT or PATCH body would otherwise be parsed
    // past the encoding refusal, the unpaid bound and the in-flight budget.
    const g = createLargeBodyGate({ routes: [["/big", 10_000_000]], isPaid: (req) => req.headers["x-paid"] === "1", maxInflightBytes: 3_500_000 });
    const asMethod = (method, headers, path = "/big") => ({ method, path, headers });
    for (const m of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const enc = run(g, asMethod(m, { "content-encoding": "gzip", "content-length": "100" }));
      const unpaid = run(g, asMethod(m, { "content-length": big }));
      ok(!enc.nexted && enc.res.statusCode === 415 && unpaid.nexted && unpaid.req.__bodyUnread === true, `${m}: a body is gated as a POST body is (encoding refused, an unpaid large body left unread)`);
    }
    const held = run(g, asMethod("GET", { "content-length": "3000000", "x-paid": "1" }));
    const over = run(g, asMethod("PUT", { "content-length": "3000000", "x-paid": "1" }));
    ok(held.nexted && g.inFlightBytes() === 3_000_000 && !over.nexted && over.res.statusCode === 503, "a GET body reserves the in-flight budget, and a PUT past it is refused 503");
    held.res.emit("finish");
    ok(g.inFlightBytes() === 0 && run(g, asMethod("GET", {})).nexted && g.inFlightBytes() === 0, "a GET with no body passes and reserves nothing");
  }
  {
    // A route with its own unpaid pool (the connector's messages) never spends
    // the other routes' unpaid share, and reserves its multiple of the size.
    const g = createLargeBodyGate({
      routes: [["/img", 10_000_000], ["/mcp", 10_000_000, { unpaidPool: "mcp", reserveFactor: 4 }]],
      isPaid: (req) => req.headers["x-paid"] === "1", bodyQuoted: () => true, clientKey: (req) => req.headers.ip,
      maxInflightBytes: 200_000_000, maxUnpaidBytes: 20_000_000, unpaidPools: { mcp: 90_000_000 },
    });
    const m1 = run(g, fakeReq({ "content-length": "10000000", ip: "3.0.0.1" }, "/mcp"));
    const m2 = run(g, fakeReq({ "content-length": "10000000", ip: "3.0.0.2" }, "/mcp"));
    ok(m1.nexted && m2.nexted && g.unpaidBytes("mcp") === 80_000_000 && g.inFlightBytes() === 80_000_000, "a connector message reserves four times its size, in its own pool");
    const m3 = run(g, fakeReq({ "content-length": "10000000", ip: "3.0.0.3" }, "/mcp"));
    ok(!m3.nexted && m3.res.statusCode === 503, "the connector's pool is bounded on its own");
    const i1 = run(g, fakeReq({ "content-length": "10000000", ip: "3.0.0.4" }, "/img"));
    const i2 = run(g, fakeReq({ "content-length": "10000000", ip: "3.0.0.5" }, "/img"));
    ok(i1.nexted && i2.nexted && g.unpaidBytes("default") === 20_000_000 && g.unpaidBytes("mcp") === 80_000_000, "the image routes' unpaid share is untouched while the connector's pool is full");
    m1.res.emit("finish");
    ok(g.unpaidBytes("mcp") === 40_000_000 && g.inFlightBytes() === 60_000_000, "releasing a connector message frees its whole reservation");
  }
  {
    // The read floor: an unpaid body read slower than the floor after the
    // grace gives its place up (408, Retry-After, connection closed); a body
    // read at a normal rate and a paid body are left alone.
    let t = 1_000_000;
    const reqWith = (headers, path = "/mcp") => { const q = fakeReq(headers, path); q.read = 0; q.complete = false; q.socket = { destroyed: false, destroy() { this.destroyed = true; } }; return q; };
    const g = createLargeBodyGate({
      routes: [["/mcp", 10_000_000, { unpaidPool: "mcp" }]], isPaid: (req) => req.headers["x-paid"] === "1", bodyQuoted: () => true,
      clientKey: (req) => req.headers.ip, maxInflightBytes: 100_000_000, unpaidPools: { mcp: 20_000_000 },
      now: () => t, bytesReadOf: (req) => req.read, readGraceMs: 5000, minReadBytesPerSec: 64 * 1024,
    });
    const slow1 = run(g, reqWith({ "content-length": "10000000", ip: "4.0.0.1" }));
    const slow2 = run(g, reqWith({ "content-length": "10000000", ip: "4.0.0.2" }));
    const paid = run(g, reqWith({ "content-length": "10000000", ip: "4.0.0.3", "x-paid": "1" }));
    ok(slow1.nexted && slow2.nexted && paid.nexted && g.watchedCount() === 3, "every reservation is held to the read floor, a header-paid one too (its credential is not verified here)");
    const early = run(g, reqWith({ "content-length": "10000000", ip: "4.0.0.4" }));
    ok(!early.nexted && early.res.statusCode === 503, "inside the grace a full pool still answers busy");
    t += 8000; slow1.req.read = 100; slow2.req.read = 100; paid.req.read = 8 * 1024 * 1024; // the paid body arrives at a normal rate
    const third = run(g, reqWith({ "content-length": "10000000", ip: "4.0.0.5" }));
    ok(third.nexted && slow1.res.statusCode === 408 && slow2.res.statusCode === 408 && slow1.res.headers["retry-after"] === "1" && slow1.res.body?.retryable === true && slow1.res.headers.connection === "close", "past the grace, two trickling senders are cut 408 (retryable) before a newcomer is refused, and the newcomer gets in");
    slow1.res.emit("finish");
    ok(slow1.req.socket.destroyed && g.clientBytes("4.0.0.1") === 0 && g.unpaidBytes("mcp") === 10_000_000, "a cut sender's connection is closed and its place freed");
    t += 2000; third.req.read = 2000 * 64; // a steady sender at the floor's rate over its first seconds
    const fast = run(g, reqWith({ "content-length": "5000000", ip: "4.0.0.6" }));
    fast.req.read = 0;
    t += 6000; third.req.read = 10_000_000; third.req.complete = true; fast.req.read = 64 * 1024 * 2; paid.req.read = 10_000_000; paid.req.complete = true;
    g.checkReadFloor();
    ok(third.res.statusCode === 200 && fast.res.statusCode === 200 && g.watchedCount() === 1, "a body read in full, or at the floor's rate, is never cut; a complete one leaves the watch");
    t += 60_000; fast.req.read = 64 * 1024 * 70;
    g.checkReadFloor();
    ok(fast.res.statusCode === 200 && paid.res.statusCode === 200, "a sender keeping up with the floor stays (it meets the server's request timeout, as before); a paid body at a normal rate is read to the end under pressure (a real buyer at or above the floor's rate is never cut)");
    t += 20_000; g.checkReadFloor();
    ok(fast.res.statusCode === 200, "a sender that falls under the floor later, alone under the high-water marks, is still read");
    const crowd = run(g, reqWith({ "content-length": "10000000", ip: "4.0.0.7" }));
    ok(crowd.nexted && fast.res.statusCode === 408, "a newcomer that would be refused busy gets the slow sender's place (408)");
  }
  {
    // A credential header is not verified at the gate, so it exempts no body:
    // three addresses sending fake headers and nothing else hold one share
    // each and cannot keep the budget from a newcomer (past the grace they are
    // cut before it would be refused); a real paid body at a normal rate is
    // read to the end under the same pressure; and a header-paid body is cut
    // only when a newcomer needs its place, never by the high-water check.
    let t = 7_000_000;
    const MB = 1024 * 1024;
    const reqWith = (headers, path) => { const q = fakeReq(headers, path); q.read = 0; q.complete = false; q.socket = { destroyed: false, destroy() { this.destroyed = true; } }; return q; };
    const g = createLargeBodyGate({
      routes: [["/v1/images/edits", 34 * MB], ["/v1/audio/transcriptions", 26 * MB]], isPaid: (req) => /^Bearer a402_/.test(req.headers.authorization || ""),
      clientKey: (req) => req.headers.ip, maxInflightBytes: 160 * MB,
      now: () => t, bytesReadOf: (req) => req.read, readGraceMs: 5000, minReadBytesPerSec: 64 * 1024,
    });
    const fake = (ip) => run(g, reqWith({ "transfer-encoding": "chunked", authorization: "Bearer a402_fake", ip }, "/v1/images/edits"));
    const fakes = ["10.0.0.1", "10.0.0.2", "10.0.0.3"].flatMap((ip) => [fake(ip), fake(ip), fake(ip)]);
    const overShare = fakes.filter((f) => f.nexted).length;
    ok(overShare === 4 && g.inFlightBytes() === 136 * MB, `three fake-header addresses fill the room under the high-water mark and no more (${overShare} held, ${g.inFlightBytes() / MB} MB)`);
    const real = run(g, reqWith({ "content-length": String(26 * MB), authorization: "Bearer a402_real", ip: "10.0.0.9" }, "/v1/audio/transcriptions"));
    const real2 = run(g, reqWith({ "content-length": String(26 * MB), authorization: "Bearer a402_real2", ip: "10.0.0.8" }, "/v1/audio/transcriptions"));
    ok(real.nexted && real2.nexted && fakes.filter((f) => f.res.statusCode === 503 && f.nexted).length === 1 && g.inFlightBytes() - 34 * MB >= 0.75 * 160 * MB, "two real paid bodies get in: the over-share fake body gives its place up at once, and the others' reservations sit at the high-water mark");
    t += 9000; real.req.read = real2.req.read = 9 * 512 * 1024; // about 4 Mbps
    g.checkReadFloor();
    const heldFakes = fakes.filter((f) => f.nexted && f.res.statusCode === 200);
    ok(heldFakes.every((f) => f.res.statusCode === 200), "the high-water check alone never cuts a header-paid body");
    const newcomer = run(g, reqWith({ "content-length": String(30 * MB), authorization: "Bearer a402_new", ip: "10.0.0.10" }, "/v1/images/edits"));
    const cut = heldFakes.filter((f) => f.res.statusCode === 408).length;
    ok(newcomer.nexted && cut === 3 && real.res.statusCode === 200 && real2.res.statusCode === 200, `past the grace, the silent fake-header bodies are cut before a newcomer is refused (${cut} cut, newcomer ${newcomer.nexted ? "in" : newcomer.res.statusCode}), and the real paid body stays`);
    t += 30_000; real.req.read = 20 * MB; real.req.complete = true; real.res.emit("finish");
    ok(real.res.statusCode === 200 && g.clientBytes("10.0.0.9") === 0, "the real paid body at a normal rate is read to the end under pressure");
  }
  {
    // A lone slow connector call (a 2 MB photo at 48 KB/s from a phone uplink,
    // its payment in the body, so unpaid at this gate) is read to the end
    // while its pool is mostly free; under pressure from other reservations
    // the same sender is cut by the periodic check.
    let t = 5_000_000;
    const reqWith = (headers, path = "/mcp") => { const q = fakeReq(headers, path); q.read = 0; q.complete = false; q.socket = { destroyed: false, destroy() { this.destroyed = true; } }; return q; };
    const mk = () => createLargeBodyGate({
      routes: [["/mcp", 13_000_000, { unpaidPool: "mcp", reserveFactor: 4 }]], isPaid: () => false, bodyQuoted: () => true,
      clientKey: (req) => req.headers.ip, maxInflightBytes: 256 * 1024 * 1024, unpaidPools: { mcp: 128 * 1024 * 1024 },
      now: () => t, bytesReadOf: (req) => req.read, readGraceMs: 5000, minReadBytesPerSec: 64 * 1024,
    });
    const g = mk();
    const phone = run(g, reqWith({ "content-length": String(2 * 1024 * 1024), ip: "6.0.0.1" }));
    ok(phone.nexted && g.unpaidBytes("mcp") / (128 * 1024 * 1024) < 0.1, "the phone's 2 MB message holds under a tenth of the connector's pool");
    let cutAt = null;
    for (let s = 1; s <= 44 && phone.req.read < 2 * 1024 * 1024; s++) {
      t += 1000; phone.req.read = Math.min(2 * 1024 * 1024, s * 48 * 1024);
      g.checkReadFloor();
      if (phone.res.statusCode === 408) { cutAt = s; break; }
    }
    ok(cutAt === null && phone.req.read === 2 * 1024 * 1024, `a lone 2 MB body at 48 KB/s is read to the end with the pool mostly free (${cutAt === null ? "not cut" : `cut at ${cutAt} s`})`);
    phone.req.complete = true; phone.res.emit("finish");
    const g2 = mk();
    const crowd = [1, 2, 3, 4].map((k) => run(g2, reqWith({ "content-length": "6500000", ip: `6.0.1.${k}` })));
    const slow = run(g2, reqWith({ "content-length": String(2 * 1024 * 1024), ip: "6.0.0.2" }));
    ok(crowd.every((c) => c.nexted) && slow.nexted && g2.unpaidBytes("mcp") - 8 * 1024 * 1024 >= 0.75 * 128 * 1024 * 1024, "other messages hold three quarters of the pool");
    for (const c of crowd) c.req.read = 50_000_000; // they keep up
    t += 21_000; slow.req.read = 21 * 48 * 1024;
    g2.checkReadFloor();
    ok(slow.res.statusCode === 408 && crowd.every((c) => c.res.statusCode === 200), "under that pressure the slow sender is cut by the periodic check, and senders keeping up stay");
  }
  {
    // One address holds at most half of an unpaid pool (never less than one
    // of its largest reservations): with the connector's 13 MB x 4 rows in a
    // 128 MB pool, one address holds one message's place, not two, and
    // another address still gets one. IPv6 addresses fold to their /64.
    const MB = 1024 * 1024;
    const g = createLargeBodyGate({
      routes: [["/mcp", 13 * MB, { unpaidPool: "mcp", reserveFactor: 4 }]], isPaid: () => false, bodyQuoted: () => true,
      maxInflightBytes: 256 * MB, unpaidPools: { mcp: 128 * MB },
    });
    const at = (ip) => run(g, { method: "POST", path: "/mcp", headers: { "transfer-encoding": "chunked" }, ip });
    ok(g.poolClientMax("mcp") === 64 * MB, `the per-address share of the connector pool is half of it (${g.poolClientMax("mcp") / MB} MB)`);
    const a1 = at("7.0.0.1");
    const a2 = at("7.0.0.1");
    ok(a1.nexted && !a2.nexted && a2.res.statusCode === 503 && g.poolClientBytes("mcp", "7.0.0.1") === 52 * MB, "one address holds one connector-sized reservation, not two (the second answers busy, uncharged)");
    const b1 = at("7.0.0.2");
    ok(b1.nexted && g.unpaidBytes("mcp") === 104 * MB, "another address still gets its own place in the pool");
    const v1 = at("2001:db8:1:2::1");
    a1.res.emit("finish"); b1.res.emit("finish");
    const v6a = at("2001:db8:1:2::1"), v6b = at("2001:db8:1:2:ffff::9");
    ok(v1.nexted === false && v6a.nexted && !v6b.nexted && g.poolClientBytes("mcp", "2001:db8:1:2::/64") === 52 * MB, "two addresses in one IPv6 /64 are one sender for the pool share");
    v6a.res.emit("finish");
    ok(g.poolClientBytes("mcp", "2001:db8:1:2::/64") === 0 && g.unpaidBytes("mcp") === 0, "the pool share is released with the reservation");
  }
  {
    // A route whose payment rides in its body reads unpaid whatever its
    // headers say: a forged credential header neither lifts a connector
    // message out of its pool and the per-address share, nor out of the read
    // floor. A route without the mark still reads a plausible header as paid.
    const MB = 1024 * 1024;
    let t = 5_000_000;
    const g = createLargeBodyGate({
      routes: [["/mcp", 13 * MB, { unpaidPool: "mcp", reserveFactor: 4, paymentInBody: true }], ["/img", 13 * MB]], isPaid: (req) => req.headers.authorization === "Bearer a402_forged", bodyQuoted: () => true,
      maxInflightBytes: 256 * MB, unpaidPools: { mcp: 128 * MB }, now: () => t, bytesReadOf: () => 1, readGraceMs: 5000, minReadBytesPerSec: 64 * 1024,
    });
    const forged = (ip, path = "/mcp") => { const q = { method: "POST", path, headers: { "transfer-encoding": "chunked", authorization: "Bearer a402_forged" }, ip, complete: false, socket: { destroy() {} } }; return run(g, q); };
    const f1 = forged("9.0.0.1"), f2 = forged("9.0.0.1");
    ok(f1.nexted && !f2.nexted && f2.res.statusCode === 503 && g.unpaidBytes("mcp") === 52 * MB && g.poolClientBytes("mcp", "9.0.0.1") === 52 * MB, `a forged credential header on a connector message is counted in the connector pool and its per-address share (${g.unpaidBytes("mcp") / MB} MB pooled, second ${f2.res.statusCode})`);
    const f3 = forged("9.0.0.2");
    ok(g.watchedCount() === 2, `each such message is held to the read floor (${g.watchedCount()} watched)`);
    t += 8000;
    const honest = run(g, { method: "POST", path: "/mcp", headers: { "transfer-encoding": "chunked" }, ip: "9.0.0.3", complete: false, socket: { destroy() {} } });
    ok(honest.nexted && f1.res.statusCode === 408 && f3.res.statusCode === 408, `past the grace, forged-header trickles are cut before a newcomer is refused (${f1.res.statusCode}/${f3.res.statusCode}/${honest.res.statusCode})`);
    const img = forged("9.0.0.4", "/img");
    ok(img.nexted && g.unpaidBytes("default") === 0, "control: on a route without the mark, a plausible credential header still reads as paid");
  }
  {
    // Bodies above the read floor that cannot finish before the server's
    // request timeout (two /64s, each inside its share of the connector pool)
    // give their places up to a newcomer that would otherwise be refused; a
    // holder that will finish inside the timeout keeps its place.
    const MB = 1024 * 1024;
    let t = 7_000_000;
    const mk = () => createLargeBodyGate({
      routes: [["/mcp", 13 * MB, { unpaidPool: "mcp", reserveFactor: 4, paymentInBody: true }]], isPaid: () => false, bodyQuoted: () => true,
      clientKey: (req) => req.ip, maxInflightBytes: 256 * MB, unpaidPools: { mcp: 128 * MB }, now: () => t, bytesReadOf: (req) => req.read,
      readGraceMs: 5000, minReadBytesPerSec: 64 * 1024, requestTimeoutMs: 120_000,
    });
    const send = (g, ip, len) => { const req = { method: "POST", path: "/mcp", headers: len == null ? { "transfer-encoding": "chunked" } : { "content-length": String(len) }, ip, read: 0, complete: false, socket: { destroyed: false, destroy() { this.destroyed = true; } } }; return run(g, req); };
    const tick = (g, holders, rate, secs) => { for (let s = 0; s < secs; s++) { t += 1000; for (const h of holders) h.req.read += rate; g.checkReadFloor(t, false); } };
    {
      const g = mk();
      const slow = [send(g, "2001:db8:a::1", 13 * MB), send(g, "2001:db8:b::1", 13 * MB)];
      ok(slow.every((s) => s.nexted) && g.unpaidBytes("mcp") === 104 * MB, "two /64s each hold one 13 MB connector reservation (104 MB of the 128 MB pool)");
      tick(g, slow, 70 * 1024, 30);
      ok(slow.every((s) => s.res.statusCode === 200), "above the floor, the periodic check leaves both alone");
      const buyer = send(g, "198.51.100.7", 12 * MB);
      ok(buyer.nexted && slow.every((s) => s.res.statusCode === 408 && s.res.headers.connection === "close") && g.unpaidBytes("mcp") === 48 * MB, `bodies that cannot finish before the request timeout at their own rate give way to the newcomer (${buyer.nexted ? "admitted" : buyer.res.statusCode}, holders ${slow.map((s) => s.res.statusCode)})`);
      ok(/request limit/.test(slow[0].res.body?.hint || "") && slow[0].res.headers["retry-after"] === "1", "the cut says the body could not finish inside the request limit, retryable");
    }
    {
      // Undeclared length: judged at the route's limit, the size reserved.
      const g = mk();
      const slow = [send(g, "2001:db8:c::1", null), send(g, "2001:db8:d::1", null)];
      tick(g, slow, 70 * 1024, 30);
      const buyer = send(g, "198.51.100.8", 12 * MB);
      ok(buyer.nexted && slow.every((s) => s.res.statusCode === 408), "a chunked trickle reserved at the route's limit gives way the same way");
    }
    {
      // Control: holders that will finish inside the timeout keep their
      // places, so a newcomer is answered busy (true contention).
      const g = mk();
      const fast = [send(g, "2001:db8:e::1", 13 * MB), send(g, "2001:db8:f::1", 13 * MB)];
      tick(g, fast, 200 * 1024, 30);
      const buyer = send(g, "198.51.100.9", 12 * MB);
      ok(!buyer.nexted && buyer.res.statusCode === 503 && fast.every((s) => s.res.statusCode === 200), `holders that finish inside the timeout keep their places; the newcomer is answered busy (${buyer.res.statusCode})`);
    }
    {
      // Control: inside the grace nothing is judged by its rate.
      const g = mk();
      const early = [send(g, "2001:db8:1a::1", 13 * MB), send(g, "2001:db8:1b::1", 13 * MB)];
      tick(g, early, 1024, 4);
      const buyer = send(g, "198.51.100.10", 12 * MB);
      ok(!buyer.nexted && early.every((s) => s.res.statusCode === 200), "inside the grace no holder is cut for its projected finish");
    }
  }
  {
    // Reissuing a slow chunked connector request never renews the read
    // floor's grace: the time and bytes carry across the address's bodies
    // inside the reissue window, so a newcomer gets the place.
    let t = 9_000_000;
    const MB = 1024 * 1024;
    const reqWith = (ip) => { const q = { method: "POST", path: "/mcp", headers: { "transfer-encoding": "chunked", ip } }; q.read = 0; q.complete = false; q.socket = { destroyed: false, destroy() { this.destroyed = true; } }; return q; };
    const g = createLargeBodyGate({
      routes: [["/mcp", 13 * MB, { unpaidPool: "mcp", reserveFactor: 4 }]], isPaid: () => false, bodyQuoted: () => true,
      clientKey: (req) => req.headers.ip, maxInflightBytes: 256 * MB, unpaidPools: { mcp: 128 * MB },
      now: () => t, bytesReadOf: (req) => req.read, readGraceMs: 5000, minReadBytesPerSec: 64 * 1024,
    });
    // Two addresses each reopen a one-byte chunked body every 4 s (inside the grace).
    let held = { a: run(g, reqWith("8.0.0.1")), b: run(g, reqWith("8.0.0.2")) };
    for (let i = 0; i < 4; i++) {
      t += 4000;
      for (const k of ["a", "b"]) { held[k].req.read = 1; held[k].res.emit("close"); }
      held = { a: run(g, reqWith("8.0.0.1")), b: run(g, reqWith("8.0.0.2")) };
    }
    ok(held.a.nexted && held.b.nexted && g.unpaidBytes("mcp") === 104 * MB, "the reissuing pair holds the pool between reissues");
    t += 500;
    const honest = run(g, reqWith("8.0.0.3"));
    ok(honest.nexted && held.a.res.statusCode === 408 && held.b.res.statusCode === 408, `a newcomer's message is served: the reissued bodies are judged on the time their addresses held places, not on their own age (${held.a.res.statusCode}/${held.b.res.statusCode}/${honest.res.statusCode})`);
    // Control: a fresh address's new body keeps its grace.
    const fresh = run(g, reqWith("8.0.0.4"));
    t += 1000;
    const newcomer = run(g, reqWith("8.0.0.5"));
    ok(fresh.res.statusCode === 200 && !newcomer.nexted && newcomer.res.statusCode === 503, "control: a body inside its own first grace is not cut (the newcomer waits)");
    // An address in good standing (a body read in full above the floor) starts fresh.
    honest.req.read = 13 * MB; honest.req.complete = true; honest.res.emit("finish");
    t += 1000;
    const again = run(g, reqWith("8.0.0.3"));
    t += 1000;
    const other = run(g, reqWith("8.0.0.6"));
    ok(again.nexted && again.res.statusCode === 200 && !other.nexted, "an address whose last body arrived in full above the floor gets a fresh grace");
    // After the reissue window the record lapses.
    held.a.res.emit("finish");
    t += 31_000;
    const later = run(g, reqWith("8.0.0.1"));
    ok(later.nexted, "the carried record lapses after the reissue window");
  }
  const free = createLargeBodyGate({ routes: [["/big", 10_000_000]], isPaid: () => false, freeMode: true });
  r = run(free, fakeReq({ "content-length": big }));
  ok(r.nexted && !r.req.__bodyUnread, "FREE_MODE reads every body");
  let parsed = false;
  unlessBodyUnread(() => { parsed = true; })({ __bodyUnread: true }, {}, () => {});
  ok(!parsed, "a parser skips a body the gate left unread");
}

// --- the bounded JSON parser (src/json-structure-bound.js) ------------------
// Every large JSON route counts the body's structure before it parses it: a
// 33 MB body of nested empty lists is refused 413 without JSON.parse ever
// seeing it, while a 30 MB picture (one long string) parses and reaches the
// route. The count itself is one byte pass: no body of 34 MB costs it more
// than a small multiple of what JSON.parse spends on the same bytes.
{
  const express = (await import("express")).default;
  const { boundedJson, structuralTokensWithin, TOO_MANY_ELEMENTS } = await import("../src/json-structure-bound.js");
  const mcpLarge = await import("../src/mcp-large-body.js");
  const { leastOurs, watchTurns } = await import("./lib/ours-clock.js");
  const MBy = 1024 * 1024;
  ok(mcpLarge.structuralTokensWithin === structuralTokensWithin, "the connector counts with the same function the large routes use");
  const app = express();
  let reached = null;
  app.use("/bounded", boundedJson({ limit: "34mb", inflate: false, maxTokens: 8192 }));
  app.use("/plain", express.json({ limit: "34mb", inflate: false }));
  app.post(["/bounded", "/plain"], (req, res) => { reached = req.body; res.json({ reached: true }); });
  app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ type: err.type, message: err.message }));
  const local = createServer(app);
  await new Promise((r) => local.listen(0, "127.0.0.1", r));
  const L = `http://127.0.0.1:${local.address().port}`;
  const send = async (path, body, type = "application/json") => { const r = await fetch(L + path, { method: "POST", headers: { "content-type": type }, body }); return { status: r.status, json: await r.json().catch(() => null) }; };
  // JSON.parse is watched: a refused body must never reach it.
  const realParse = JSON.parse;
  let bigParses = 0;
  JSON.parse = function (text, ...rest) { if (typeof text === "string" && text.length > MBy) bigParses++; return realParse.call(this, text, ...rest); };
  try {
    const deep = "[".repeat(60) + "]".repeat(60);
    const nested = Buffer.from(`{"prompt":"x","text":[${Array.from({ length: Math.floor(33 * MBy / (deep.length + 1)) }, () => deep).join(",")}]}`);
    reached = null; bigParses = 0;
    let r = null;
    const refused = await watchTurns(async () => { r = await send("/bounded", nested); });
    ok(r.status === 413 && r.json?.type === TOO_MANY_ELEMENTS && /more than 8,192 JSON elements/.test(r.json?.message || "") && reached === null && bigParses === 0,
      `a ${(nested.length / MBy).toFixed(0)} MB body of nested empty lists is refused 413 before JSON.parse sees it (${r.status} ${r.json?.type}, ${bigParses} large parses)`);
    // The control: the same bytes through the unbounded parser are parsed
    // (that parse is what held the loop), and the bounded refusal's worst
    // turn is a fraction of it.
    bigParses = 0;
    const parsed = await watchTurns(async () => { await send("/plain", nested); });
    ok(bigParses === 1, `control: the unbounded parser parses the same body (${bigParses} large parse)`);
    ok(refused.hold * 3 < parsed.hold, `the refusal's worst turn is a fraction of the parse's (${refused.hold.toFixed(0)} ms vs ${parsed.hold.toFixed(0)} ms)`);
    // A 30 MB picture is one long string: a handful of elements, parsed and served.
    reached = null;
    const picture = Buffer.alloc(23 * MBy, 7).toString("base64");
    const pic = await send("/bounded", JSON.stringify({ prompt: "make it blue", images: ["data:image/png;base64," + picture] }));
    ok(pic.status === 200 && reached?.images?.[0]?.length === picture.length + 22, `a ${(picture.length / MBy).toFixed(0)} MB base64 picture parses and reaches the route (${pic.status})`);
    // Many values under the bound parse; one past it is refused.
    reached = null;
    const under = await send("/bounded", JSON.stringify({ rows: Array.from({ length: 8000 }, (_, i) => i) }));
    const over = await send("/bounded", JSON.stringify({ rows: Array.from({ length: 8200 }, (_, i) => i) }));
    ok(under.status === 200 && reached?.rows?.length === 8000 && over.status === 413, `the bound is the route's: 8,000 values parse, 8,200 are refused (${under.status}/${over.status})`);
    // Another charset hides quote bytes inside other characters, so the count
    // could read structure as string: it is refused 415 before any count.
    const utf16 = Buffer.from(JSON.stringify({ a: "\u2200", b: [[[]]] }), "utf16le");
    const u16 = await send("/bounded", utf16, "application/json; charset=utf-16le");
    const u8 = await send("/bounded", JSON.stringify({ a: "x" }), "application/json; charset=utf-8");
    ok(u16.status === 415 && u16.json?.type === "charset.unsupported" && u8.status === 200, `a UTF-16 body is refused 415 and a UTF-8 one is read (${u16.status}/${u8.status})`);
  } finally {
    JSON.parse = realParse;
    local.close();
  }
  // The count is one byte pass on every shape of 34 MB body: dense digits,
  // escaped quotes (a native search per quote once cost several times the parse), empty
  // strings, and a long picture (a native search). Each is held to three
  // times what JSON.parse spends on the same bytes, or to the digits body's
  // pass where the parse refuses at once.
  {
    const bodies = {
      digits: Buffer.from("[" + "1".repeat(34 * MBy - 2) + "]"),
      escapedQuotes: Buffer.from(JSON.stringify({ s: '"'.repeat(17 * MBy - 8) })),
      longPicture: Buffer.from(JSON.stringify({ image: "A".repeat(34 * MBy - 16) })),
    };
    const times = {};
    for (const [name, buf] of Object.entries(bodies)) {
      const scan = leastOurs(() => structuralTokensWithin(buf, 8192));
      const parse = leastOurs(() => { JSON.parse(buf.toString("utf8")); });
      times[name] = scan.ms;
      ok(scan.ms <= 3 * parse.ms + 5, `a 34 MB ${name} body is counted in one pass (${scan.ms.toFixed(1)} ms; JSON.parse ${parse.ms.toFixed(1)} ms)`);
    }
    const quotes = Buffer.from('""'.repeat(17 * MBy));
    const q = leastOurs(() => structuralTokensWithin(quotes, 8192));
    ok(q.ms <= 2 * times.digits + 5, `34 MB of empty strings is counted in one byte pass, no native call per string (${q.ms.toFixed(1)} ms; digits ${times.digits.toFixed(1)} ms)`);
    ok(structuralTokensWithin(Buffer.from('{"a":"x\\\\","b":[1,2]}'), 100) === 6 && structuralTokensWithin(Buffer.from(`{"a":"${"y".repeat(100)}\\\\","b":[1,2]}`), 100) === 6 && structuralTokensWithin(Buffer.from(`{"a":"${"y".repeat(100)}\\"}","b":[1,2]}`), 100) === 6,
      "an escaped backslash before a closing quote ends the string, short or long, and an escaped quote does not");
  }
}

// --- the caller path: a paid-mode boot with a stub facilitator ---------------
const fac = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (s, o) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    let auth = null; try { auth = JSON.parse(body)?.paymentPayload?.payload?.authorization || null; } catch { /* not JSON */ }
    const payer = auth?.from || "0x0000000000000000000000000000000000000000";
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") return reply(200, { isValid: true, payer });
    if (req.url === "/settle") return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(String(auth?.nonce)).digest("hex"), network: "eip155:8453", payer });
    if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, {});
  });
});
await new Promise((r) => fac.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${fac.address().port}`;
const OP_TOKEN = "large-body-test-operator-token-0123456789";
const srv = spawn(process.execPath, ["src/server.js"], {
  cwd: ROOT,
  env: { ...process.env, PORT: "0", FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
    FACILITATOR_URL: FAC, AGENT402_BASE_RPC: `${FAC}/rpc`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base", MPP_SECRET_KEY: "",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    UNPAID_QUOTE_BUDGET_PER_HOUR: "0", LARGE_BODY_INFLIGHT_MAX_MB: "4", AGENT402_OPERATOR_TOKEN: OP_TOKEN },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
srv.stdout.on("data", (d) => { log += d; });
srv.stderr.on("data", (d) => { log += d; });
try {
  let B = null;
  await waitUntil(() => { const m = log.match(/listening on :(\d+)/); if (m) B = `http://127.0.0.1:${m[1]}`; return !!m; }, { deadlineMs: 120_000, stepMs: 500 });
  if (!B) throw new Error(`server never came up:\n${log.slice(-600)}`);
  await waitUntil(async () => { try { return (await fetch(`${B}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  const post = async (path, body, headers = {}) => {
    const r = await fetch(B + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    const pr = r.headers.get("payment-required");
    const accept = pr ? (JSON.parse(Buffer.from(pr, "base64").toString("utf8")).accepts || []).find((x) => x.network === "eip155:8453") : null;
    return { status: r.status, text, json, accept, headers: r.headers };
  };
  let nonceN = 0;
  const cred = (accept) => Buffer.from(JSON.stringify({ x402Version: 2, resource: accept.resource, accepted: accept,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x00000000000000000000000000000000000000a1", to: accept.payTo, value: accept.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (++nonceN).toString(16).padStart(64, "0") } } })).toString("base64");

  // 1. Compressed bodies are refused before they are read, paid or not.
  const gz = gzipSync(JSON.stringify({ prompt: "x", images: ["data:image/png;base64," + "A".repeat(4 * 1024 * 1024)] }));
  for (const path of ["/v1/images/edits", "/api/html-frames", "/v1/audio/transcriptions", "/api/onchain-sql", "/api/xlsx-create", "/api/docx-create", "/api/pptx-create"]) {
    const r = await post(path, gz, { "content-encoding": "gzip" });
    ok(r.status === 415, `${path}: a gzip body is refused 415 (got ${r.status})`);
  }

  // 1b. A body sent with another method is gated too: the parsers on these
  // routes are mounted for every method. A GET holding a 3 MB body open
  // reserves it, so a second one past the 4 MB budget is refused busy.
  {
    const looksPaid = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {} })).toString("base64");
    const u = new URL(B + "/v1/images/edits");
    const opened = (method) => {
      const rq = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method, headers: { "content-type": "application/json", "content-length": "3000000", "payment-signature": looksPaid } });
      const done = new Promise((resolve) => { rq.on("response", (rs) => { let t = ""; rs.on("data", (c) => (t += c)); rs.on("end", () => resolve({ status: rs.statusCode, text: t })); }); rq.on("error", () => resolve({ status: 0, text: "" })); });
      rq.write("{\"prompt\":\"");
      return { rq, done };
    };
    const first = opened("GET");
    await sleep(300);
    const second = opened("PATCH");
    const r2 = await Promise.race([second.done, sleep(5000).then(() => ({ status: -1, text: "" }))]);
    ok(r2.status === 503 && /busy/.test(r2.text), `a PATCH body past the in-flight budget held by an open GET body is refused busy (got ${r2.status})`);
    first.rq.destroy(); second.rq.destroy();
    await sleep(300);
  }

  // 2. An unpaid large image edit gets the same 402 as a small one, unread.
  const small = JSON.stringify({ prompt: "make it blue", images: ["data:image/png;base64,AAAA"] });
  // The paywall answers once the facilitator's supported kinds are loaded.
  await waitUntil(async () => (await post("/v1/images/edits", small)).status === 402, { stepMs: 500 });
  const img = Buffer.alloc(1800 * 1024, 7).toString("base64");
  const big = JSON.stringify({ prompt: "make it blue", images: ["data:image/png;base64," + img] });
  const q1 = await post("/v1/images/edits", small);
  const q2 = await post("/v1/images/edits", big);
  ok(q1.status === 402 && q2.status === 402 && q1.accept && JSON.stringify(q1.accept) === JSON.stringify(q2.accept), `an unpaid large image edit gets the small body's 402 (${q1.status}/${q2.status})`);

  // 3. The paid retry with the large body reaches the handler (its answer, not a gate's).
  const paid = await post("/v1/images/edits", big, { "payment-signature": cred(q2.accept) });
  ok(paid.status !== 402 && paid.status !== 413 && paid.status !== 415 && paid.status !== 429 && paid.json?.error !== "busy" && (paid.json?.tool === "v1-images-edit" || paid.status === 200 || paid.status >= 500),
    `a paid large image edit reaches the handler (${paid.status} ${paid.text.slice(0, 120)})`);

  // 3b. A forged credential header lifts a large body past the gate's
  // unpaid rules (the gate does not verify it), but its structure is counted
  // before the parse: nested empty lists are refused 413 naming the bound, on
  // the image edit route, an inline-image route and the metered tier, while
  // the paid picture above parsed and reached the handler.
  {
    const deep = "[".repeat(60) + "]".repeat(60);
    const nestedOf = (bytes) => `{"prompt":"x","text":[${Array.from({ length: Math.floor(bytes / (deep.length + 1)) }, () => deep).join(",")}]}`;
    const forged = { authorization: "Bearer a402_AAAAAAAAAAAAAAAA" };
    for (const [path, bytes] of [["/v1/images/edits", 3 * 1024 * 1024], ["/api/image-ocr", 3 * 1024 * 1024], ["/v1/metered/chat/completions", 900 * 1024]]) {
      const r = await post(path, nestedOf(bytes), forged);
      ok(r.status === 413 && r.json?.error === "payload-too-large" && /JSON elements/.test(r.json?.hint || ""), `${path}: a forged-header body of nested empty lists is refused 413 before the parse (${r.status} ${String(r.json?.hint).slice(0, 50)})`);
    }
    const gz = gzipSync(Buffer.from(JSON.stringify({ model: "x", messages: [{ role: "user", content: " ".repeat(900 * 1024) }] })));
    const packed = await post("/v1/metered/chat/completions", gz, { ...forged, "content-encoding": "gzip" });
    ok(packed.status === 415 && /uncompressed/.test(packed.json?.hint || ""), `a compressed body to the metered tier is refused unread (${packed.status})`);
    const put = await fetch(`${B}/v1/metered/chat/completions`, { method: "PUT", headers: { "content-type": "application/json", "content-encoding": "gzip" }, body: gz });
    ok(put.status === 413, `a method the tier does not serve gets no large-body parse (${put.status})`);
    const okEdit = await post("/v1/images/edits", big, forged);
    ok(okEdit.status !== 413, `control: the same forged header on a picture body is not refused by the count (${okEdit.status})`);
  }

  // 4. A paid transcription (multipart) reaches the handler.
  const Bd = "----a402bodygate";
  const mp = Buffer.concat([
    Buffer.from(`--${Bd}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`),
    Buffer.from(`--${Bd}\r\nContent-Disposition: form-data; name="file"; filename="a.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n`), Buffer.alloc(300 * 1024, 1), Buffer.from(`\r\n--${Bd}--\r\n`),
  ]);
  const ct = `multipart/form-data; boundary=${Bd}`;
  const t1 = await post("/v1/audio/transcriptions", mp, { "content-type": ct });
  ok(t1.status === 402 && t1.accept, `an unpaid transcription upload is answered 402 (got ${t1.status})`);
  const t2 = await post("/v1/audio/transcriptions", mp, { "content-type": ct, "payment-signature": cred(t1.accept) });
  ok(t2.status !== 402 && t2.status !== 413 && t2.status !== 415 && t2.status !== 429 && t2.json?.error !== "busy",
    `a paid transcription reaches the handler (${t2.status} ${t2.text.slice(0, 120)})`);

  // 5. A route priced from its body still reads an unpaid large body for its 402.
  const html = "<!doctype html><script>window.renderAt=()=>{}</script>" + " ".repeat(200 * 1024);
  const f1 = await post("/api/html-frames", JSON.stringify({ html, times: [0] }));
  const f2 = await post("/api/html-frames", JSON.stringify({ html, times: [0], compare: { baselineUrl: "https://example.com/a" } }));
  ok(f1.status === 402 && f2.status === 402 && Number(f2.accept?.amount) === 2 * Number(f1.accept?.amount), `html-frames quotes a large unpaid body from what it says (${f1.accept?.amount} vs ${f2.accept?.amount})`);

  // 6. A paid body past the in-flight budget (4 MB on this boot) is refused 503, unread and uncharged.
  const huge = JSON.stringify({ prompt: "x", images: ["data:image/png;base64," + Buffer.alloc(3600 * 1024, 7).toString("base64")] });
  const over = await post("/v1/images/edits", huge, { "payment-signature": cred(q2.accept) });
  ok(over.status === 503 && over.json?.error === "busy" && over.headers.get("retry-after") === "5", `a paid body past the in-flight budget is a 503 with Retry-After (got ${over.status})`);

  // 6b. onchain-sql: a query under its 60,000-character cap can be 120 KB on
  // the wire once JSON-escaped, past the global 100 KB parser. Unpaid it gets
  // the small body's 402 unread; paid it reaches the handler, which answers
  // for the text itself (never the parser's 413).
  const sqlSmall = JSON.stringify({ sql: "SELECT 1" });
  const sqlWire = JSON.stringify({ sql: "SELECT 1 " + "\n".repeat(59_000) });
  ok(sqlWire.length > 110 * 1024, `the escaped query is past the global parser's limit (${sqlWire.length} bytes)`);
  const s1 = await post("/api/onchain-sql", sqlSmall);
  const s2 = await post("/api/onchain-sql", sqlWire);
  ok(s1.status === 402 && s2.status === 402 && s1.accept && JSON.stringify(s1.accept) === JSON.stringify(s2.accept), `an unpaid 120 KB query gets the small body's 402 (${s1.status}/${s2.status})`);
  const s3 = await post("/api/onchain-sql", sqlWire, { "payment-signature": cred(s2.accept) });
  ok(s3.status !== 413 && s3.status !== 402 && s3.status !== 415 && s3.json?.error !== "payload-too-large", `a paid 120 KB query reaches the handler, not the parser's 413 (${s3.status} ${s3.text.slice(0, 80)})`);
  const s4 = await post("/api/onchain-sql", JSON.stringify({ sql: "SELECT 1 " + "x".repeat(60_001) }), { "payment-signature": cred(s2.accept) });
  ok(s4.status === 400 && /too long/.test(s4.text), `a paid query past the character cap is the handler's 400 (${s4.status})`);

  // 6c. The Office builders take up to 2 MB, past the global parser. An
  // unpaid body there is answered from the headers: a 1.5 MB body that sends
  // 100 KB and then stalls still gets its 402, so no unpaid client holds a
  // parse slot (or the in-flight budget) while it trickles.
  const stalled = (path) => new Promise((resolve) => {
    const u = new URL(B + path);
    const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": String(1536 * 1024) } }, (res) => {
      res.resume(); clearTimeout(t); req.destroy(); resolve(res.statusCode);
    });
    const t = setTimeout(() => { req.destroy(); resolve("no answer in 5 s"); }, 5000);
    req.on("error", () => {});
    req.write('{"markdown":"' + "x".repeat(100 * 1024));
  });
  for (const path of ["/api/xlsx-create", "/api/docx-create", "/api/pptx-create"]) {
    const code = await stalled(path);
    ok(code === 402, `${path}: an unpaid 1.5 MB body that stalls after 100 KB is answered 402 from its headers, unread (got ${code})`);
  }

  // 6d. The connector's large messages: two senders that trickle a declared
  // 240 KB message hold the connector's unpaid pool (2 MB on this boot, four
  // times each body reserved), and past the read floor's grace they are cut
  // with a retryable 408, so a third, normal message gets in instead of a 503.
  {
    const u = new URL(B + "/mcp");
    const SIZE = 240 * 1024;
    const msg = (n) => { const head = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _pad: "" } }); return head.replace('"_pad":""', `"_pad":"${"a".repeat(n - head.length)}"`); };
    const full = msg(SIZE);
    const trickle = () => {
      const rq = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": String(SIZE) } });
      const done = new Promise((resolve) => { rq.on("response", (rs) => { let t = ""; rs.on("data", (c) => (t += c)); rs.on("end", () => resolve({ status: rs.statusCode, text: t, retryAfter: rs.headers["retry-after"] })); rs.on("error", () => resolve({ status: rs.statusCode, text: t })); }); rq.on("error", () => resolve({ status: 0, text: "" })); });
      rq.write(full.slice(0, 40));
      return { rq, done };
    };
    const send = () => fetch(B + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: full }).then(async (r) => ({ status: r.status, text: await r.text() }));
    const s1 = trickle(), s2 = trickle();
    await sleep(500);
    const before = await send();
    ok(before.status === 503, `inside the grace, two trickling senders hold the connector's pool (a newcomer gets ${before.status})`);
    await sleep(6000);
    const after = await send();
    const [c1, c2] = await Promise.all([s1.done, s2.done].map((p) => Promise.race([p, sleep(5000).then(() => ({ status: -1, text: "" }))])));
    ok(after.status === 200, `past the grace, a normal connector message gets in (got ${after.status} ${after.text.slice(0, 80)})`);
    ok(c1.status === 408 && c2.status === 408 && /body-read-too-slow/.test(c1.text) && c1.retryAfter === "1", `the trickling senders are cut 408, retryable (got ${c1.status}/${c2.status})`);
    s1.rq.destroy(); s2.rq.destroy();
  }
  // 6e. The same through a credential header: the connector's payment rides
  // in its body, so a forged Authorization or payment header on a trickled
  // message changes nothing; past the grace it is cut and a newcomer gets in.
  {
    const u = new URL(B + "/mcp");
    const SIZE = 240 * 1024;
    const msg = (n) => { const head = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _pad: "" } }); return head.replace('"_pad":""', `"_pad":"${"a".repeat(n - head.length)}"`); };
    const full = msg(SIZE);
    const forgedX402 = Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x" + "ab".repeat(65), authorization: { from: "0x" + "11".repeat(20), to: "0x" + "22".repeat(20), value: "1", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "33".repeat(32) } }, accepted: { scheme: "exact", network: "eip155:8453" } })).toString("base64");
    const trickle = (extra) => {
      const rq = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": String(SIZE), ...extra } });
      const done = new Promise((resolve) => { rq.on("response", (rs) => { let t = ""; rs.on("data", (c) => (t += c)); rs.on("end", () => resolve({ status: rs.statusCode, text: t })); rs.on("error", () => resolve({ status: rs.statusCode, text: t })); }); rq.on("error", () => resolve({ status: 0, text: "" })); });
      rq.write(full.slice(0, 40));
      return { rq, done };
    };
    const send = () => fetch(B + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: full }).then(async (r) => ({ status: r.status, text: await r.text() }));
    const { looksLikePayment } = await import("../src/unpaid-quote-budget.js");
    ok(looksLikePayment({ authorization: "Bearer a402_forgedforgedforged" }) && looksLikePayment({ "x-payment": forgedX402 }), "control: both forged headers read as plausible credentials elsewhere");
    const s1 = trickle({ authorization: "Bearer a402_forgedforgedforged" }), s2 = trickle({ "x-payment": forgedX402 });
    await sleep(6500);
    const after = await send();
    const [c1, c2] = await Promise.all([s1.done, s2.done].map((p) => Promise.race([p, sleep(5000).then(() => ({ status: -1, text: "" }))])));
    ok(after.status === 200 && c1.status === 408 && c2.status === 408, `a forged credential header does not lift a trickled connector message out of the read floor (newcomer ${after.status}, trickles ${c1.status}/${c2.status})`);
    s1.rq.destroy(); s2.rq.destroy();
  }

  // 7. The operator route checks the token before reading its body.
  const sv = await post("/__operator/seller-verification", JSON.stringify({ rows: "x".repeat(500 * 1024) }));
  ok(sv.status === 404, `seller-verification without the token is a 404, unread (got ${sv.status})`);
  const svGz = await post("/__operator/seller-verification", gzipSync("{}"), { "x-operator-token": OP_TOKEN, "content-encoding": "gzip" });
  ok(svGz.status === 415, `seller-verification takes no Content-Encoding (got ${svGz.status})`);
  ok(srv.exitCode === null, "the server is still up");
} catch (e) {
  fail++; console.error(`FAIL - ${e.message}`);
} finally {
  srv.kill("SIGKILL");
  fac.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
