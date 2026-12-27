#!/usr/bin/env node
// "Not charged" reads the same on every refusal made with no payment in hand.
//
// A body the parser refused already carried `charged: false`; a tool's own
// refusal of a bad input (`invalid_input`) did not, so a first-time caller saw
// the field on one 400 and not on the next. A tool's 4xx to a request that
// presented no payment now carries it too (server.js unpaidRefusalField). A
// request that did present one (an x402 or MPP credential, a credits key)
// keeps the field out, as before: there the payment rail says what happened
// (src/stable-error-code.js). Booted in FREE_MODE: the handler answers with no
// payment gate in front of it, as a proof-of-work or trial call does.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { bootServer } from "./lib/boot-server.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; console.log(`ok - ${m}`); };

const srv = await bootServer({ stores: "unpaid-refusal", timeoutMs: 120_000, env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off" } });
try {
  const base = srv.url;
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  let res = await post("/api/csv-lint", "{bad");
  let j = await res.json();
  ok(res.status === 400 && j.errorCode === "invalid_input" && j.charged === false, "control: a body that is not JSON answers 400 with charged false");

  // A tool's own refusal of its input, on a pure-CPU tool and on a wallet-only one.
  for (const [path, body] of [["/api/csv-lint", {}], ["/api/json-validate", {}], ["/api/extract", {}], ["/api/hash", { nope: 1 }]]) {
    res = await post(path, body);
    j = await res.json();
    ok(res.status === 400 && j.errorCode === "invalid_input" && j.charged === false && typeof j.error === "string", `${path}: the tool's invalid_input 400 carries charged false (${res.status} ${JSON.stringify(j.charged)})`);
  }
  res = await fetch(`${base}/api/csv-lint`);
  j = await res.json();
  ok(res.status === 400 && j.charged === false, "a GET with no input reads the same");

  // A request that presents a payment keeps the field out: the rail decides.
  const x402 = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x00", authorization: { from: "0x1111111111111111111111111111111111111111" } } })).toString("base64");
  for (const [label, headers] of [["a credits key", { authorization: "Bearer a402_test_key_not_real_0123456789" }], ["an x402 payment", { "payment-signature": x402 }], ["an MPP credential", { authorization: "Payment eyJjaGFsbGVuZ2UiOnsibWV0aG9kIjoidGVtcG8ifSwicGF5bG9hZCI6e319" }]]) {
    res = await post("/api/csv-lint", {}, headers);
    j = await res.json();
    ok(res.status === 400 && !("charged" in j), `with ${label} presented, the tool's 400 leaves charged out (${res.status} ${JSON.stringify(j.charged)})`);
  }
  // A proof-of-work solution is not a payment.
  res = await post("/api/csv-lint", {}, { "x-pow-solution": "abc" });
  j = await res.json();
  ok(res.status === 400 && j.charged === false, "a proof-of-work header is no payment: charged false");

  // A success carries no such field.
  res = await post("/api/csv-lint", { text: "a,b\n1,2" });
  j = await res.json();
  ok(res.status === 200 && !("charged" in j), "control: a 200 answer carries no charged field");
} finally { await srv.stop(); }

console.log(`\n${n} checks passed`);
process.exit(0);
