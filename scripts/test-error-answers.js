#!/usr/bin/env node
// Error answers say what went wrong and what to send instead, in one shape:
// error, errorCode, hint, and charged false on a refusal made before any
// payment was read (src/stable-error-code.js ERROR_ANSWER_SHAPE). No answer
// loses a field it carried before.
//
// On a paid boot (port 0, stub facilitator, loopback-only fetch):
//   - a body that is not JSON: bad-request with a hint, and the route's example;
//   - /api/credits/balance with a key that is not one says the key is not
//     recognized, and with no key says to send one;
//   - an Authorization value no gate reads is named in the 402 that follows;
//   - a wrong or reused proof-of-work solution's 402 carries the reason;
//   - an over-long query reads a 431 with a body;
//   - a first-contact 402 is unchanged.
// On a free boot: an unknown value for a listed option is a 400 naming the
// allowed values on every tool the sweep found falling back without a word,
// and `algorithm` is read for `algo`.
//   node scripts/test-error-answers.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer, request } from "node:http";
import { createHash } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { ERROR_ANSWER_SHAPE, notChargedUnread } from "../src/stable-error-code.js";
import { listedOption } from "../src/tools/listed-option.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`NOT OK - ${m}`); } };
const thrown = (fn) => { try { fn(); return null; } catch (e) { return e; } };

// ------------------------------------------------------------------- offline
ok(["error", "errorCode", "hint", "charged"].every((k) => typeof ERROR_ANSWER_SHAPE[k] === "string"), "the one shape names error, errorCode, hint and charged");
ok(notChargedUnread().charged === false && !("charged" in notChargedUnread(true)), "charged false is left out for a payment that is final before the request");
ok(listedOption({}, "mode", ["encode", "decode"]) === "encode" && listedOption({ mode: "" }, "mode", ["encode", "decode"]) === "encode" && listedOption({ mode: " Decode " }, "mode", ["encode", "decode"]) === "decode", "a listed option: absent is the default, a listed value in any case is itself");
{
  const e = thrown(() => listedOption({ mode: "dec" }, "mode", ["encode", "decode"]));
  ok(e?.statusCode === 400 && e.message === '"mode" must be one of: encode, decode', `an unlisted value is a 400 naming the allowed values (${e?.message})`);
  ok([{ mode: 7 }, { mode: {} }, { mode: ["decode"] }, { mode: { toString: 1 } }].every((i) => thrown(() => listedOption(i, "mode", ["encode", "decode"]))?.statusCode === 400), "a value that is not text is a 400 too");
}

// -------------------------------------------------------------------- booted
const QUIET = {
  CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "",
  MPP_SECRET_KEY: "", TEMPO_API_KEY: "", OPENROUTER_API_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
  REDIS_URL: "", STATE_DATABASE_URL: "", DATABASE_URL: "", ANALYTICS_DATABASE_URL: "", BROWSER_WORKER_URL: "",
  FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off",
  FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true", NODE_ENV: "test",
};
const LOOPBACK = ["--import", "./scripts/lib/loopback-only-preload.js"];
const leadingZeroBits = (buf) => { let bits = 0; for (const b of buf) { if (b === 0) { bits += 8; continue; } bits += Math.clz32(b) - 24; break; } return bits; };
const solve = (challenge, difficulty) => { for (let n = 0; n < 5_000_000; n++) if (leadingZeroBits(createHash("sha256").update(`${challenge}:${n}`).digest()) >= difficulty) return n; throw new Error("no nonce"); };
const accepts = (h) => { try { return JSON.stringify(JSON.parse(Buffer.from(h, "base64").toString("utf8")).accepts); } catch { return null; } };
let paid = null, free = null, facilitator = null;
try {
  facilitator = createServer((req, res) => {
    req.resume(); req.on("end", () => {
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
      if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
      return reply(404, {});
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const STUB = `http://127.0.0.1:${facilitator.address().port}`;
  [paid, free] = await Promise.all([
    bootServer({ stores: "error-answers-paid", args: LOOPBACK, env: { ...QUIET, FREE_MODE: "", STRIPE_SECRET_KEY: "sk_test_x", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base", FACILITATOR_URL: STUB, AGENT402_BASE_RPC: `${STUB}/rpc`, PAYMENT_SETTLE_FALLBACK: "", POW_SECRET: "test-error-answers", POW_DIFFICULTY: "12" } }),
    bootServer({ stores: "error-answers-free", args: LOOPBACK, env: { ...QUIET, STRIPE_SECRET_KEY: "", FREE_MODE: "true", WALLET_ADDRESS: "" } }),
  ]);
  const P = paid.url;
  const call = async (base, method, path, { body, raw, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(body !== undefined || raw !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text: text.slice(0, 200), headers: res.headers };
  };

  // --- a body that is not JSON
  const badTool = await call(P, "POST", "/api/extract", { raw: "{bad" });
  ok(badTool.status === 400 && badTool.json?.ok === false && badTool.json.error === "bad-request" && badTool.json.errorCode === "invalid_input", `a body that is not JSON keeps ok, error and errorCode (${badTool.text})`);
  ok(/not valid JSON/.test(badTool.json?.hint || "") && badTool.json?.charged === false && badTool.json?.howToCall?.body?.url, "and adds a hint, charged false and the route's example call");
  const badHelper = await call(P, "POST", "/api/wish", { raw: "{'a':1}" });
  ok(badHelper.status === 400 && /not valid JSON/.test(badHelper.json?.hint || "") && badHelper.json.charged === false && !("howToCall" in badHelper.json), `on a path that is no tool the hint stands alone (${badHelper.text})`);

  // --- /api/credits/balance
  const noKey = await call(P, "GET", "/api/credits/balance");
  ok(noKey.status === 401 && /^Send your credits key/.test(noKey.json?.error || "") && noKey.json.charged === false && typeof noKey.json.hint === "string" && "topup" in noKey.json, `no key: asked to send one, with the fields it carried before (${noKey.text})`);
  const unknown = await call(P, "GET", "/api/credits/balance", { headers: { authorization: `Bearer a402_live_${"0".repeat(40)}` } });
  ok(unknown.status === 401 && /not recognized/.test(unknown.json?.error || "") && !/^Send your credits key/.test(unknown.json.error) && unknown.json.keyRecognized === false && unknown.json.charged === false && "topup" in unknown.json, `a key that was sent and is not one says it is not recognized (${unknown.text})`);

  // --- first contact, and an Authorization no gate reads
  const first = await call(P, "POST", "/api/hash", { body: { text: "a" } });
  ok(first.status === 402 && !("hint" in first.json) && !("charged" in first.json) && !("authorizationRead" in first.json) && !("powError" in first.json), "a first-contact 402 carries none of the new fields");
  const stray = await call(P, "POST", "/api/hash", { body: { text: "a" }, headers: { authorization: "Bearer sk-something-else" } });
  ok(stray.status === 402 && stray.json?.authorizationRead === false && /was not read/.test(stray.json.hint || "") && stray.json.charged === false, `an Authorization value that is not a key or a credential is named in the 402 (${stray.json?.hint?.slice(0, 90)})`);
  ok(!!stray.headers.get("payment-required") && accepts(stray.headers.get("payment-required")) === accepts(first.headers.get("payment-required")), "its PAYMENT-REQUIRED offers what the first-contact 402 offers");
  const credKey = await call(P, "POST", "/api/hash", { body: { text: "a" }, headers: { authorization: `Bearer a402_live_${"0".repeat(40)}` } });
  ok(credKey.json?.authorizationRead === undefined, `a credits key is answered by the credits gate, not this hint (${credKey.status})`);

  // --- proof of work: a wrong solution, a reused one, a tool that takes none
  const ch = await (await fetch(`${P}/api/pow/challenge?slug=hash`)).json();
  const nonce = solve(ch.challenge, ch.difficulty);
  let wrongNonce = 0; while (wrongNonce === nonce || leadingZeroBits(createHash("sha256").update(`${ch.challenge}:${wrongNonce}`).digest()) >= ch.difficulty) wrongNonce++;
  const wrong = await call(P, "POST", "/api/hash", { body: { text: "a" }, headers: { "x-pow-solution": `${ch.token}:${wrongNonce}` } });
  ok(wrong.status === 402 && wrong.headers.get("x-pow-error") === "insufficient work" && wrong.json?.powError === "insufficient work" && /fresh one/.test(wrong.json.hint || "") && wrong.json.charged === false, `a wrong solution's 402 carries the reason in its body (${wrong.json?.powError})`);
  const good = await call(P, "POST", "/api/hash", { body: { text: "a", algorithm: "sha512" }, headers: { "x-pow-solution": `${ch.token}:${nonce}` } });
  ok(good.status === 200 && good.json?.algo === "sha512", `a right solution is served, and algorithm is read for algo (${good.status} ${good.json?.algo})`);
  const replay = await call(P, "POST", "/api/hash", { body: { text: "a" }, headers: { "x-pow-solution": `${ch.token}:${nonce}` } });
  ok(replay.status === 402 && replay.json?.powError === "challenge already used" && replay.json.charged === false, `a reused solution's 402 says so (${replay.json?.powError})`);
  const noPow = await call(P, "GET", "/api/weather-current?lat=48.85&lon=2.35", { headers: { "x-pow-solution": `${ch.token}:${nonce}` } });
  ok(noPow.status === 402 && /does not take proof-of-work/.test(noPow.json?.powError || "") && noPow.json.charged === false, `a solution sent to a tool that takes none is told so (${noPow.json?.powError})`);

  // --- an unknown value for a listed option, before payment
  const md99 = await call(P, "POST", "/api/hash", { body: { text: "a", algorithm: "md99" } });
  ok(md99.status === 400 && /sha256, sha512, sha1, md5/.test(md99.json?.error || "") && md99.json.charged === false, `hash with algorithm md99 is a 400 naming the allowed values, before any payment (${md99.text})`);

  // --- an over-long query
  const big = await new Promise((resolve, reject) => {
    const u = new URL(P);
    const req = request({ host: u.hostname, port: u.port, path: `/api/hash?text=${"a".repeat(40_000)}`, method: "GET" }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b, type: res.headers["content-type"] })); });
    req.on("error", reject); req.end();
  });
  let bigJson = null; try { bigJson = JSON.parse(big.body); } catch { /* reported below */ }
  ok(big.status === 431 && /json/.test(big.type || "") && bigJson?.ok === false && bigJson.error === "request-header-fields-too-large" && /JSON body with POST/.test(bigJson.hint || ""), `an over-long query reads a 431 with a body that says what to do (${big.status} ${big.body.slice(0, 120)})`);

  // --- listed options on the free boot
  const F = free.url;
  const LISTED = [
    ["hex", { text: "hi" }, "mode", "decode", "encode, decode"], ["base64", { text: "hi" }, "mode", "decode", "encode, decode"], ["url-code", { text: "a b" }, "mode", "decode", "encode, decode"],
    ["base58", { text: "hi" }, "mode", "decode", "encode, decode"], ["base32", { text: "hi" }, "mode", "decode", "encode, decode"], ["morse", { text: "SOS" }, "mode", "decode", "encode, decode"],
    ["html-entities", { text: "<a>" }, "mode", "decode", "encode, decode"], ["sort-lines", { text: "b\na" }, "order", "desc", "asc, desc, numeric"], ["json-flatten", { json: { a: { b: 1 } } }, "mode", "unflatten", "flatten, unflatten"],
  ];
  for (const [slug, input, option, listed, names] of LISTED) {
    const base = await call(F, "POST", `/api/${slug}`, { body: input });
    const unknownValue = await call(F, "POST", `/api/${slug}`, { body: { ...input, [option]: "zz-not-a-value" } });
    const upper = await call(F, "POST", `/api/${slug}`, { body: { ...input, [option]: listed.toUpperCase() } });
    const exact = await call(F, "POST", `/api/${slug}`, { body: { ...input, [option]: listed } });
    ok(base.status === 200 && unknownValue.status === 400 && (unknownValue.json?.error || "").includes(`"${option}" must be one of: ${names}`), `${slug}: an unknown ${option} is a 400 naming ${names} (${unknownValue.status} ${unknownValue.text.slice(0, 80)})`);
    ok(exact.status === upper.status && JSON.stringify(exact.json) === JSON.stringify(upper.json), `${slug}: ${option} ${listed} reads the same in any case (${exact.status}/${upper.status})`);
  }
  const hmac = await call(F, "POST", "/api/hmac", { body: { text: "a", key: "k", algorithm: "sha1" } });
  ok(hmac.status === 200 && hmac.json?.algo === "sha1", `hmac reads algorithm for algo (${hmac.json?.algo})`);
  const both = await call(F, "POST", "/api/hash", { body: { text: "a", algo: "sha1", algorithm: "md5" } });
  ok(both.status === 200 && both.json?.algo === "sha1", `a caller who names algo is served algo (${both.json?.algo})`);
} catch (e) {
  failed++; console.error(`NOT OK - the suite threw: ${e?.stack || e}`);
} finally {
  await Promise.all([paid, free].map((s) => s?.stop().catch(() => {})));
  facilitator?.close();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
