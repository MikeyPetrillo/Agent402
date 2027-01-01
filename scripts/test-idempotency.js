// Opt-in idempotency, tested against a server with the x402 paywall ACTIVE (so
// the gate is real). Exercises the proof-of-work credential path: a retry with
// the same Idempotency-Key + same PoW token replays the result without
// re-charging, while the security properties hold — no header, or a different
// key, never replays (and never leaks a paid result). PoW bypasses settlement
// entirely. The paid path then runs against a stub facilitator (verify says
// valid for a well-formed authorization, settle succeeds once per nonce):
// a re-sent signed payment with no key is answered from its first answer with
// no second settle and no second sale, a different input or route under the
// same nonce is not, an explicit key still wins, a replay past the store's
// window is not served, and a route with a lasting effect never replays.
import "./lib/file-mode.js";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import express from "express";
import { createIdempotency } from "../src/idempotency.js";
import { createLocalIdempotencyStore } from "../src/idempotency-store.js";
import { KEPT_ANSWER_HEADER, KEPT_ANSWER_VALUE } from "../src/idempotency-limits.js";
import { CORS_EXPOSE_HEADERS } from "../src/cors.js";

let B = "";
let srv = null;
const OP_TOKEN = "idempotency-test-operator-token-0123456789";
// Shortened so the past-window case can be run. Every replay below is a first
// answer and its copy sent back to back, and both must land inside this
// window: at 4 s a host busy enough to put four seconds between two requests
// read as a replay that was not served. The past-window case waits out the
// window from the first answer, so the longer window costs it nothing but
// the wait.
const IDEM_TTL_MS = 12_000;
let facilitator = null;
const fail = (m) => { console.error("FAIL:", m); for (const l of serverLog().slice(-20)) console.error("  server:", l); srv?.child.kill("SIGKILL"); facilitator?.close(); process.exit(1); };
const lz = (b) => { let t = 0; for (const x of b) { if (!x) { t += 8; continue; } t += Math.clz32(x) - 24; break; } return t; };
const solve = (c) => { let n = 0; while (lz(createHash("sha256").update(`${c.challenge}:${n}`).digest()) < c.difficulty) n++; return n; };

// The stub facilitator: /verify accepts a well-formed EIP-3009 authorization,
// /settle succeeds once per nonce and refuses a nonce it already settled (the
// chain's single-use rule), counting every call so the test can tell a served
// replay (no settle) from a re-run (a settle).
let verifies = 0, settles = 0;
const settledNonces = new Set();
facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    let auth = null; try { auth = JSON.parse(body)?.paymentPayload?.payload?.authorization || null; } catch { /* ignore */ }
    const payer = auth?.from || "0x0000000000000000000000000000000000000000";
    const wellFormed = !!auth && /^0x[0-9a-f]{64}$/i.test(String(auth.nonce || "")) && /^0x[0-9a-fA-F]{40}$/.test(String(auth.from || ""));
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") { verifies++; return reply(200, wellFormed ? { isValid: true, payer } : { isValid: false, invalidReason: "malformed authorization" }); }
    if (req.url === "/settle") {
      settles++;
      const nonce = String(auth?.nonce || "").toLowerCase();
      if (!wellFormed) return reply(200, { success: false, errorReason: "malformed authorization", transaction: "", network: "eip155:8453", payer });
      if (settledNonces.has(nonce)) return reply(200, { success: false, errorReason: "nonce already used", transaction: "", network: "eip155:8453", payer });
      settledNonces.add(nonce);
      return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(nonce).digest("hex"), network: "eip155:8453", payer });
    }
    if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, {});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

const bootOpts = {
  stores: "idempotency",
  readyPath: "/api/pow",
  timeoutMs: 180_000,
  env: { WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`,
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base", MPP_SECRET_KEY: "",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    SALES_LEDGER_DB: join(mkdtempSync(join(tmpdir(), "idem-sales-")), "sales.db"),
    AGENT402_OPERATOR_TOKEN: OP_TOKEN, IDEM_TTL_MS: String(IDEM_TTL_MS),
    POW_DIFFICULTY: "12", FREE_MODE: "" },
};
const serverLog = () => (srv?.log() || "").split("\n").filter((l) => l.trim()).map((l) => l.slice(0, 300)).slice(-60);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  try { srv = await bootServer(bootOpts); } catch (e) { fail(`the server did not answer /api/pow within 180 s of its start\n${e.message}`); }
  B = srv.url;

  const powFor = async () => { const c = await (await fetch(`${B}/api/pow/challenge?slug=hash`)).json(); return `${c.token}:${solve(c)}`; };
  const hash = (sol, idem) => fetch(`${B}/api/hash`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pow-Solution": sol, ...(idem ? { "Idempotency-Key": idem } : {}) },
    body: JSON.stringify({ text: "hello world" }),
  });
  let pass = 0; const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

  // 1. First paid+keyed call succeeds.
  const sol1 = await powFor();
  let r = await hash(sol1, "key-1");
  ok(r.status === 200 && (await r.json()).hex.slice(0, 8) === "b94d27b9", "first PoW call with Idempotency-Key -> 200");
  ok(!r.headers.has(KEPT_ANSWER_HEADER), "a proof-of-work answer carries no kept-answer header");

  // 2. Retry with the SAME key + SAME (now-used) token replays instead of "already used".
  r = await hash(sol1, "key-1");
  ok(r.status === 200 && r.headers.get("x-idempotent-replay") === "true", "retry (same key + credential) replays without re-charging");

  // 2b. Same key + credential on a DIFFERENT route must NOT replay this result
  // (the cache key is bound to the route). Reusing the hash PoW token elsewhere
  // also fails the gate, so this can never leak the hash result to another path.
  const other = await fetch(`${B}/api/base64`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pow-Solution": sol1, "Idempotency-Key": "key-1" },
    body: JSON.stringify({ text: "x", mode: "encode" }),
  });
  const otherBody = await other.text();
  ok(other.headers.get("x-idempotent-replay") !== "true" && !otherBody.includes("b94d27b9"), `same key+credential on a different route does not replay (got ${other.status})`);

  // 3. Replaying the used token WITHOUT a key keeps normal behavior: rejected.
  r = await hash(sol1, null);
  ok(r.status !== 200, `used token without Idempotency-Key is rejected (got ${r.status})`);

  // 4. Used token + a DIFFERENT key: cache miss, no replay, no leak.
  r = await hash(sol1, "key-DIFFERENT");
  ok(r.status !== 200, `used token + different key does not replay (got ${r.status})`);

  // 4b. CROSS-BODY (invariant: the cache key binds method+path+credential+body).
  // Same Idempotency-Key but a DIFFERENT body must NEVER return the first body's
  // cached paid result — a changed body hashes to a different key, so it's a
  // cache MISS that re-enters the gate and can only reflect the NEW body's
  // outcome. This is the core anti-replay property for mutated payloads.
  const bodyHash = (sol, idem, body) => fetch(`${B}/api/hash`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pow-Solution": sol, ...(idem ? { "Idempotency-Key": idem } : {}) },
    body: JSON.stringify(body),
  });
  const solA = await powFor();
  const rA = await bodyHash(solA, "xbody", { text: "cross-body-A" });
  const jA = await rA.json().catch(() => ({}));
  ok(rA.status === 200 && !!jA.hex, `cross-body setup: body A paid+keyed -> 200 (got ${rA.status})`);
  // Same key, same (now-spent) credential, DIFFERENT body -> different cache key
  // -> miss -> gate re-runs (token already used) -> non-200, never body A's hex.
  const rBspent = await bodyHash(solA, "xbody", { text: "cross-body-B-different" });
  const bBspent = await rBspent.text();
  ok(rBspent.headers.get("x-idempotent-replay") !== "true" && !bBspent.includes(jA.hex),
    `same key + different body does NOT replay body A's result (got ${rBspent.status})`);
  // Fresh credential + same key + body B -> a genuine new charge yields body B's
  // OWN result (different hash), never a replay of body A.
  const solB = await powFor();
  const rBfresh = await bodyHash(solB, "xbody", { text: "cross-body-B-different" });
  const jBfresh = await rBfresh.json().catch(() => ({}));
  ok(rBfresh.status === 200 && !!jBfresh.hex && jBfresh.hex !== jA.hex && rBfresh.headers.get("x-idempotent-replay") !== "true",
    `same key + different body + fresh credential -> body B's own fresh result, not a replay of A (got ${rBfresh.status})`);

  // 4c. STREAMED routes are NEVER idempotency-replayable. The idem cache hook
  // wraps res.json ONLY; a streaming gateway tier returns the __sse sentinel and
  // the route binder (src/server.js) writes SSE straight to the socket without
  // ever calling res.json — so a streamed 200 can never be stored, and no repeat
  // can be served X-Idempotent-Replay. We supply an X-Pow-Solution so the idem
  // middleware is actually engaged for the route (cred is non-null), yet the
  // streamed response is still never cached. A live 200 SSE needs
  // OPENROUTER_API_KEY (the paid canary's llm-stream leg covers that in prod);
  // here we assert the cache is never engaged for a streamed route across two
  // identical keyed requests.
  const streamReq = () => fetch(`${B}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "stream-key", "X-Pow-Solution": "irrelevant:0" },
    body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hi" }], stream: true }),
  });
  const s1 = await streamReq();
  await s1.text().catch(() => "");
  const s2 = await streamReq();
  await s2.text().catch(() => "");
  ok(s1.status !== 200 && s2.status !== 200 &&
    s1.headers.get("x-idempotent-replay") !== "true" && s2.headers.get("x-idempotent-replay") !== "true",
    `streamed route is never served from the idempotency cache (got ${s1.status}/${s2.status})`);

  // 5. Idempotency-Key but NO credential on an unproven call: gate still applies
  // (the paywall returns 402 with egress; 5xx here where the facilitator host is
  // unreachable — either way it never returns a result or a replay).
  r = await fetch(`${B}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "key-x" }, body: JSON.stringify({ text: "hi" }) });
  ok(r.status !== 200 && r.headers.get("x-idempotent-replay") !== "true", `Idempotency-Key without payment/PoW does not get through or replay (got ${r.status})`);

  // 6. Free-tier discoverability: a bare 402 for a PoW-ELIGIBLE tool must carry
  // the altPayment hint (protocol=proof-of-work + a slug-scoped challengeUrl) so
  // unfunded agents learn the compute path at the moment of rejection; a
  // wallet-only tool's 402 must NOT advertise it.
  r = await fetch(`${B}/api/hash`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "hi" }) });
  // The paywall here runs against this suite's own stub facilitator, so it
  // always builds a challenge: anything but a 402 is a failure on every
  // machine, never a check to skip.
  {
    const body = r.status === 402 ? await r.json().catch(() => ({})) : {};
    ok(r.status === 402 && body.altPayment?.protocol === "proof-of-work" && String(body.altPayment?.challengeUrl || "").includes("slug=hash"), `402 for a PoW-eligible tool advertises the free proof-of-work path (status ${r.status})`);
    // A wallet-only tool that is on sale here: its own 402 is read, so the
    // absence of the hint is observed, not assumed from another status.
    const w = await fetch(`${B}/api/extract`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://example.com" }) });
    const wb = await w.json().catch(() => null);
    ok(w.status === 402 && wb && typeof wb === "object" && !wb.altPayment, `a wallet-only tool answers 402 and its body does not advertise PoW (got ${w.status})`);
  }

  // 7. SECURITY REGRESSION: the cache key must bind to the credential the
  // paywall would actually settle from (payment-signature, per @x402/express's
  // own precedence — node_modules/@x402/express), never to x-payment when both
  // are present. Proven with externally observable behavior, not by trusting
  // that the shared helper exists: seed a cache entry via valid PoW while ALSO
  // attaching two divergent payment-shaped headers, then replay with the SAME
  // x-payment value but a DIFFERENT payment-signature value and no usable PoW
  // of its own. If the cache key were still derived from x-payment (the
  // pre-fix behavior), this would replay the first result for free; bound to
  // payment-signature (the fix), it's a cache miss with nothing left to admit it.
  const solSec = await powFor();
  const seed = await fetch(`${B}/api/hash`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Pow-Solution": solSec,
      "Idempotency-Key": "sec-key",
      "X-Payment": "unchanged-attacker-chosen-value",
      "Payment-Signature": "seed-signature-value",
    },
    body: JSON.stringify({ text: "sec-probe" }),
  });
  const seedBody = await seed.json().catch(() => ({}));
  ok(seed.status === 200 && !!seedBody.hex, `security regression setup: PoW-admitted call with divergent payment headers seeds the cache (got ${seed.status})`);

  const replaySameXPayment = await fetch(`${B}/api/hash`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "sec-key",
      "X-Payment": "unchanged-attacker-chosen-value", // SAME as seed
      "Payment-Signature": "different-signature-value", // CHANGED from seed
      // No X-Pow-Solution: this request has no admission path of its own.
    },
    body: JSON.stringify({ text: "sec-probe" }),
  });
  ok(replaySameXPayment.status !== 200 && replaySameXPayment.headers.get("x-idempotent-replay") !== "true",
    `same x-payment + different payment-signature does NOT replay (cache key binds to payment-signature, got ${replaySameXPayment.status})`);

  // 8. A RE-SENT PAYMENT IS SERVED FROM ITS FIRST ANSWER (2026-10-23). A buyer's
  // client re-sent a request with the same signed authorization a few seconds
  // after the first copy; the first settled and was served, the second ran the
  // handler and reverted at settle (nonce used), so the buyer read a 402 for a
  // paid call. With no explicit key the payment's identity (network, signed
  // payer, nonce) is the key: the copy is answered from the store, marked, with
  // no verify, no settle and no second sale.
  const PAYER = "0x00000000000000000000000000000000000000a1";
  const TOOL = "/api/demand-radar?limit=1"; // wallet-only, answers from local state
  let nonceN = 0;
  const freshNonce = () => "0x" + (++nonceN).toString(16).padStart(64, "0");
  const acceptFor = async (path, method = "GET", body) => {
    const r = await fetch(`${B}${path}`, { method, headers: { "content-type": "application/json" }, body });
    ok(r.status === 402, `unpaid ${method} ${path} -> 402 (got ${r.status})`);
    const req402 = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf-8"));
    const accept = (req402.accepts || []).find((a) => a.network === "eip155:8453");
    ok(!!accept, `${path} offers exact on Base`);
    return accept;
  };
  const credential = (accept, nonce) => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accept.resource, accepted: accept,
    payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: accept.payTo, value: accept.amount, validAfter: "0", validBefore: "9999999999", nonce } },
  })).toString("base64");
  const pay = (path, cred, { method = "GET", body, headers = {} } = {}) => fetch(`${B}${path}`, { method, headers: { "content-type": "application/json", "payment-signature": cred, ...headers }, body });
  const replayed = (r) => r.headers.get("x-replayed-answer") === "1";
  // The kept-answer header (src/idempotency.js KEPT UNDER THE PAYMENT ALONE):
  // on a paid 200 kept under the payment itself and on its replay, nowhere else.
  const keptSaid = (r) => r.headers.get(KEPT_ANSWER_HEADER) === KEPT_ANSWER_VALUE;
  const keptSilent = (...rs) => rs.every((r) => !r.headers.has(KEPT_ANSWER_HEADER));
  const opJson = async (path) => (await fetch(`${B}${path}`, { headers: { Authorization: `Bearer ${OP_TOKEN}` } })).json();

  const accept = await acceptFor(TOOL);
  const nonce1 = freshNonce();
  const cred1 = credential(accept, nonce1);
  // a. The first copy: verified, served, settled.
  const first = await pay(TOOL, cred1);
  const firstBody = await first.text();
  ok(first.status === 200 && settles === 1 && verifies === 1 && !replayed(first) && first.headers.get("x-idempotent-replay") !== "true",
    `paid call with a fresh nonce: verified, served, settled once (status ${first.status}, verifies ${verifies}, settles ${settles})`);
  // b. The same request again (same header bytes): the stored answer, marked,
  // with no verify and no settle.
  const copy = await pay(TOOL, cred1);
  const copyBody = await copy.text();
  const firstAnsweredBy = Date.now(); // the stored answer is no younger than this
  ok(copy.status === 200 && replayed(copy) && copy.headers.get("x-idempotent-replay") === "true" && copyBody === firstBody && settles === 1 && verifies === 1,
    `the re-sent payment is answered from the first answer with X-Replayed-Answer: 1, no verify, no settle (status ${copy.status}, verifies ${verifies}, settles ${settles})`);
  ok(/no-store/.test(copy.headers.get("cache-control") || ""), "the replayed answer is still no-store");
  ok(keptSaid(first) && keptSaid(copy), `a paid answer with no key, and its replay, say the answer is kept under the payment (${first.headers.get(KEPT_ANSWER_HEADER)}, ${copy.headers.get(KEPT_ANSWER_HEADER)})`);
  ok(!/kept/i.test(firstBody) && CORS_EXPOSE_HEADERS.includes(KEPT_ANSWER_HEADER) && (first.headers.get("access-control-expose-headers") || "").includes(KEPT_ANSWER_HEADER), "the JSON body is unchanged and a browser may read the header");
  // c. The same nonce with a DIFFERENT input, and on a DIFFERENT route: not a
  // replay. Each takes the normal path, where the used nonce is refused before
  // or at settlement; neither carries the marker or the first answer.
  const otherInput = await pay("/api/demand-radar?limit=2", cred1);
  const otherInputBody = await otherInput.text();
  ok(otherInput.status !== 200 && !replayed(otherInput) && otherInputBody !== firstBody,
    `the same nonce with a different input is not a replay (got ${otherInput.status})`);
  const otherRoute = await pay("/api/hash", cred1, { method: "POST", body: JSON.stringify({ text: "hello world" }) });
  const otherRouteBody = await otherRoute.text();
  ok(otherRoute.status !== 200 && !replayed(otherRoute) && !otherRouteBody.includes("b94d27b9"),
    `the same nonce on a different route is not a replay and serves nothing (got ${otherRoute.status})`);
  ok(settles === 1, `neither mutated copy settled (settles ${settles})`);
  ok(keptSilent(otherInput, otherRoute), "an answer that is not a paid 200 carries no kept-answer header");
  // d. An explicit key wins: the same nonce re-sent WITH it is an
  // Idempotency-Key replay (no implicit marker). A key added to a payment
  // first sent without one still reads that answer. An answer bought under a key
  // is read only with that key: a settled payment's header can be rebuilt from
  // public call data, the key cannot.
  const nonce2 = freshNonce();
  const cred2 = credential(accept, nonce2);
  const keyed = await pay(TOOL, cred2, { headers: { "Idempotency-Key": "k-with-nonce" } });
  ok(keyed.status === 200 && settles === 2, `a keyed paid call settles (status ${keyed.status}, settles ${settles})`);
  const keyedAgain = await pay(TOOL, cred2, { headers: { "Idempotency-Key": "k-with-nonce" } });
  ok(keyedAgain.status === 200 && keyedAgain.headers.get("x-idempotent-replay") === "true" && !replayed(keyedAgain) && settles === 2,
    `the same key + payment replays as an Idempotency-Key replay, not an implicit one (status ${keyedAgain.status})`);
  const unkeyedAgain = await pay(TOOL, cred2);
  const keyedBody = await keyedAgain.text();
  const sayKey = "If the first send carried an Idempotency-Key, send that same key with this same payment to read the answer";
  const told = async (r) => { const t = await r.text(); return r.status === 409 && t.includes(sayKey) && t.indexOf(sayKey) < t.indexOf("fresh authorization") && !t.includes(keyedBody); };
  ok(await told(unkeyedAgain) && !replayed(unkeyedAgain) && settles === 2,
    `the same payment without its key is told to send the key, reads nothing and settles nothing (got ${unkeyedAgain.status}, settles ${settles})`);
  const v0 = verifies;
  const added = await pay(TOOL, cred1, { headers: { "Idempotency-Key": "k-added-later" } });
  const changed = await pay(TOOL, cred2, { headers: { "Idempotency-Key": "k-another-one" } });
  ok(added.status === 200 && await added.text() === firstBody && settles === 2 && verifies === v0 && await told(changed) && settles === 2,
    `a key added after a keyless call brings the first answer back; another key than the first is told to send that one (${added.status}, ${changed.status}, settles ${settles})`);
  ok(keptSilent(keyed, keyedAgain, unkeyedAgain, added, changed), "no kept-answer header with an Idempotency-Key: the first answer, its replay, a key added later, a refusal");
  const forged = JSON.parse(Buffer.from(cred2, "base64").toString("utf8"));
  forged.payload.signature = `0x${"ab".repeat(65)}`;
  const forgedCred = Buffer.from(JSON.stringify(forged)).toString("base64");
  const strangers = [await pay(TOOL, forgedCred), await pay(TOOL, forgedCred, { headers: { "Idempotency-Key": "k-with-nonce" } }), await pay("/api/demand-radar?limit=2", cred2), await pay("/api/demand-radar?limit=2", cred2, { headers: { "Idempotency-Key": "k-with-nonce" } })];
  ok(strangers.every((x) => x.status !== 200 && x.headers.get("x-idempotent-replay") !== "true"), `never for another signature or another input (${strangers.map((x) => x.status)})`);
  // e. A route whose effect outlives the answer never replays implicitly: the
  // memory writer settles, and its re-sent copy takes the normal path.
  const memAccept = await acceptFor("/api/memory", "POST", JSON.stringify({ key: "idem/test", value: { n: 1 } }));
  const cred3 = credential(memAccept, freshNonce());
  const memBody = JSON.stringify({ key: "idem/test", value: { n: 1 } });
  const mem = await pay("/api/memory", cred3, { method: "POST", body: memBody });
  ok(mem.status === 200 && settles === 3, `memory-write (lasting effect) settles (status ${mem.status}, settles ${settles})`);
  const memCopy = await pay("/api/memory", cred3, { method: "POST", body: memBody });
  ok(memCopy.status !== 200 && !replayed(memCopy), `its re-sent copy is not served from the store (got ${memCopy.status})`);
  ok(keptSilent(mem, memCopy), "a lasting-effect route's paid answer carries no kept-answer header");
  // f. Past the store's window the first payment is no longer replayed.
  await sleep(Math.max(0, firstAnsweredBy + IDEM_TTL_MS + 600 - Date.now()));
  const late = await pay(TOOL, cred1);
  ok(late.status !== 200 && !replayed(late) && settles === 3, `a copy re-sent after the window is not served from the store (got ${late.status}, settles ${settles})`);
  // g. The sale is booked once per settled payment: three settles, three usdc
  // sales (the PoW calls above are usage rows on their own rail), none for
  // the replays.
  // Waited for with a deadline, then read once more after a pause: a sale
  // booked for a replay would arrive after the three.
  const usdcSales = async () => (await opJson("/__operator/sales.json")).totals?.byRail?.["external:usdc"] ?? 0;
  let sales = -1;
  for (const until = Date.now() + 20_000; sales !== settles && Date.now() < until;) { sales = await usdcSales(); if (sales !== settles) await sleep(100); }
  await sleep(300);
  const salesAfter = await usdcSales();
  ok(sales === 3 && salesAfter === 3, `the sales ledger holds one usdc sale per settled payment and none for a replay (sales ${sales}, then ${salesAfter}; settles ${settles})`);
  // h. Replays are counted per slug on the operator detail: one without a key, two with one.
  const tf = await opJson("/__operator/tool-failures.json");
  const row = (tf.replays || []).find((r) => r.slug === "demand-radar");
  ok(row && row.hour.implicit === 1 && row.hour.keyed === 2 && tf.replayTotals?.hour?.implicit === 1,
    `the operator detail counts the replays by slug (${JSON.stringify(row)})`);
  ok(!JSON.stringify(tf.replays).toLowerCase().includes(PAYER.slice(2, 12)), "and names no payer");
  // i. An identity-bound route (one payer's own data) never replays implicitly:
  // a settled payment header can be rebuilt from public chain data, so the
  // copy must take the normal path, where its used nonce is refused.
  const usageBody = JSON.stringify({ days: 30 });
  const usageAccept = await acceptFor("/api/my-usage", "POST", usageBody);
  const cred4 = credential(usageAccept, freshNonce());
  const s0 = settles;
  const usage = await pay("/api/my-usage", cred4, { method: "POST", body: usageBody });
  ok(usage.status === 200 && settles === s0 + 1, `my-usage (identity-bound) settles (status ${usage.status})`);
  const usageCopy = await pay("/api/my-usage", cred4, { method: "POST", body: usageBody });
  const usageSaid = (await usageCopy.json()).error || "";
  ok(usageCopy.status === 409 && /keeps an answer only for a request that carried one/.test(usageSaid) && /not kept, and reading again is a new call/.test(usageSaid) && /recorded as owed and repaid after on-chain proof/.test(usageSaid) && usageSaid.indexOf("fresh authorization") > usageSaid.indexOf("Idempotency-Key"), `the refusal says what this route keeps, and a new payment last (${usageSaid.slice(80, 330)})`);
  ok(keptSilent(usage, usageCopy), "an identity-bound route's paid answer carries no kept-answer header");
  ok(usageCopy.status !== 200 && !replayed(usageCopy), `its re-sent copy is never served from the store (got ${usageCopy.status}, replay ${usageCopy.headers.get("x-replayed-answer")})`);
  // j. A POST to a GET-only tool (served through the method alias) is one
  // canonical request to the store: its re-sent payment is answered from the
  // first answer, not refused as a consumed authorization, and the key it is
  // stored under is the same for an explicit Idempotency-Key.
  const postBody = JSON.stringify({ limit: 1 });
  const postAccept = await acceptFor("/api/demand-radar", "POST", postBody);
  const cred5 = credential(postAccept, freshNonce());
  const s1st = settles;
  const viaPost = await pay("/api/demand-radar", cred5, { method: "POST", body: postBody });
  const viaPostBody = await viaPost.text();
  ok(viaPost.status === 200 && settles === s1st + 1 && !replayed(viaPost), `POST on a GET-only tool settles once (status ${viaPost.status}, settles ${settles - s1st})`);
  const viaPostCopy = await pay("/api/demand-radar", cred5, { method: "POST", body: postBody });
  const viaPostCopyBody = await viaPostCopy.text();
  ok(viaPostCopy.status === 200 && replayed(viaPostCopy) && viaPostCopyBody === viaPostBody && settles === s1st + 1,
    `its re-sent payment is answered from the first answer (status ${viaPostCopy.status}, replay ${viaPostCopy.headers.get("x-replayed-answer")}, settles ${settles - s1st})`);
  const cred6 = credential(postAccept, freshNonce());
  const keyedPost = await pay("/api/demand-radar", cred6, { method: "POST", body: postBody, headers: { "Idempotency-Key": "k-post-alias" } });
  await keyedPost.text();
  const keyedPostAgain = await pay("/api/demand-radar", cred6, { method: "POST", body: postBody, headers: { "Idempotency-Key": "k-post-alias" } });
  ok(keyedPost.status === 200 && keyedPostAgain.status === 200 && keyedPostAgain.headers.get("x-idempotent-replay") === "true" && settles === s1st + 2,
    `an explicit key on the aliased call replays too (status ${keyedPostAgain.status}, settles ${settles - s1st})`);
  ok(keptSaid(viaPost) && keptSaid(viaPostCopy) && keptSilent(keyedPost, keyedPostAgain), "the aliased call: said without a key, on the answer and its replay; silent with one");
  // k. The middleware alone: who is told, by credential and by what was sent.
  {
    const mw = createIdempotency({ isCatalogRoute: () => true, freeMode: false, store: createLocalIdempotencyStore(), implicitReplay: (req) => req.path !== "/excluded" });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { if (/^Bearer a402_/.test(req.headers.authorization || "")) req.creditsSettled = true; next(); });
    app.use(mw);
    app.post("/json", (_req, res) => res.json({ ok: true }));
    app.post("/excluded", (_req, res) => res.json({ ok: true }));
    app.post("/text", (_req, res) => res.type("text/plain").send("plain"));
    app.post("/stream", (_req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: 1\n\n"); res.end(); });
    // A gate that replaces the handler's 200 after it ran, as a failed settle does.
    app.post("/unsettled", (_req, res) => { res.status(402).json({ error: "payment_failed" }); });
    const unit = await new Promise((r) => { const l = app.listen(0, "127.0.0.1", () => r(l)); });
    const U = `http://127.0.0.1:${unit.address().port}`;
    const send = (path, headers) => fetch(`${U}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ n: 1 }) });
    const wallet = () => ({ "payment-signature": credential(postAccept, freshNonce()) });
    // The x402 payment-identifier extension is a key (src/payer.js paymentIdentifierOf).
    const withId = JSON.parse(Buffer.from(credential(postAccept, freshNonce()), "base64").toString("utf8"));
    withId.extensions = { "payment-identifier": { info: { id: "pay-id-kept-answer-0001" } } };
    const byId = { "payment-signature": Buffer.from(JSON.stringify(withId)).toString("base64") };
    const credits = { authorization: `Bearer a402_${"k".repeat(32)}` };
    const w1 = wallet();
    const paid = await send("/json", w1), paidAgain = await send("/json", w1);
    ok(paid.status === 200 && keptSaid(paid) && paidAgain.headers.get("x-replayed-answer") === "1" && keptSaid(paidAgain), `middleware: a wallet-paid JSON 200 with no key, and its replay, carry the header (${paid.headers.get(KEPT_ANSWER_HEADER)})`);
    const quiet = [
      ["a credits key, no Idempotency-Key", await send("/json", credits)],
      ["a credits key with an Idempotency-Key", await send("/json", { ...credits, "idempotency-key": "credits-key-1" })],
      ["its replay", await send("/json", { ...credits, "idempotency-key": "credits-key-1" })],
      ["a wallet payment with an Idempotency-Key", await send("/json", { ...wallet(), "idempotency-key": "wallet-key-1" })],
      ["a wallet payment with a payment identifier", await send("/json", byId)],
      ["its replay", await send("/json", byId)],
      ["a proof-of-work solve with an Idempotency-Key", await send("/json", { "x-pow-solution": "solve", "idempotency-key": "pow-key-1" })],
      ["no credential", await send("/json", {})],
      ["a route with no implicit replay", await send("/excluded", wallet())],
      ["a text or file answer", await send("/text", wallet())],
      ["a streamed answer", await send("/stream", wallet())],
      ["a 200 the payment did not settle", await send("/unsettled", wallet())],
    ];
    for (const [what, r] of quiet) ok(r.status !== 500 && !r.headers.has(KEPT_ANSWER_HEADER), `middleware: no kept-answer header for ${what} (${r.status})`);
    unit.close();
    unit.closeAllConnections?.();
  }

  console.log(`\n${pass} passed`);
  srv.child.kill("SIGKILL");
  facilitator.close();
  process.exit(0);
} catch (e) {
  fail(e.message);
}
