#!/usr/bin/env node
// The paid canary's Tempo leg mints its credential through Tempo's public RPC
// before any money moves. 2026-12-10 run 48436356081: that RPC answered two
// balance reads three seconds apart with HTTP 403 ("HTTP request failed.
// Status: 403"), the one retry spent, and the leg paged as a rail failure; the
// next run settled. mintTempoCredential (scripts/paid-canary.js) keeps the one
// retry for any error and waits longer only for the RPC refusing a read by
// HTTP status; a failure that outlasts the ladder still fails the leg.
//   node scripts/test-canary-tempo-credential.js   (offline)
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { mintTempoCredential, isRpcHttpRefusal } from "./paid-canary.js";

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); } catch (e) { fail++; console.error(`FAIL - ${name}: ${e?.message || e}`); }
}
const rpcErr = (status) => new Error(`HTTP request failed.\n\nStatus: ${status}\nURL: https://rpc.tempo.xyz/\nRequest body: {"method":"eth_call"}`);
const run = async (errors, opts = {}) => {
  const waits = [], warns = [];
  let calls = 0;
  const mint = async () => { const e = errors[calls++]; if (e) throw e; return "Payment abc"; };
  try {
    const v = await mintTempoCredential(mint, { sleep: async (ms) => { waits.push(ms); }, warn: (m) => warns.push(m), ...opts });
    return { v, calls, waits, warns };
  } catch (e) { return { err: e, calls, waits, warns }; }
};

await check("the run's case: two 403s from the RPC, then a credential", async () => {
  const r = await run([rpcErr(403), rpcErr(403)]);
  assert.equal(r.v, "Payment abc");
  assert.equal(r.calls, 3);
  assert.deepEqual(r.waits, [3000, 15000]);
  assert.equal(r.warns.length, 2, "every error is printed");
});
await check("a 429 and a 5xx from the RPC are waited out the same way", async () => {
  assert.equal((await run([rpcErr(429), rpcErr(503), rpcErr(502)])).v, "Payment abc");
});
await check("an RPC refusal that outlasts the ladder still throws (the leg fails)", async () => {
  const r = await run([rpcErr(403), rpcErr(403), rpcErr(403), rpcErr(403)]);
  assert.ok(r.err && /Status: 403/.test(r.err.message));
  assert.equal(r.calls, 4);
  assert.deepEqual(r.waits, [3000, 15000, 30000]);
});
await check("control: any other error keeps the one retry it had, and the second throws", async () => {
  const bug = new Error("Cannot convert undefined to a BigInt");
  const r = await run([bug, bug]);
  assert.equal(r.err, bug);
  assert.equal(r.calls, 2);
  assert.deepEqual(r.waits, [3000]);
  assert.equal((await run([bug])).v, "Payment abc", "one such error is retried once, as before");
});
await check("control: a 400 or 404 from the RPC is not waited out past the first retry", async () => {
  const r = await run([rpcErr(400), rpcErr(400)]);
  assert.ok(r.err);
  assert.equal(r.calls, 2);
  assert.ok(!isRpcHttpRefusal(rpcErr(404)) && isRpcHttpRefusal(rpcErr(403)) && !isRpcHttpRefusal(new Error("Status: 403")));
});
await check("a first-try credential waits for nothing", async () => {
  const r = await run([]);
  assert.equal(r.v, "Payment abc");
  assert.deepEqual(r.waits, []);
});
await check("the caller path: the Tempo leg mints through mintTempoCredential, with no retry of its own", () => {
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const at = src.indexOf("const mintCredential = async () => tempoClient.createCredential(");
  assert.ok(at > 0);
  const leg = src.slice(at, src.indexOf('railFail("mpp-tempo", `client produced', at));
  assert.match(leg, /const credential = await mintTempoCredential\(mintCredential\);/);
  assert.doesNotMatch(leg, /setTimeout/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
