#!/usr/bin/env node
// FACILITATOR_HOST_KEYS (src/facilitator-host-keys.js): a comma list of
// `host=key`; a facilitator request to a URL whose host name is listed carries
// `x-api-key: <key>`, and no other request does.
//
// Offline half: the parser (malformed entries warned by position, never by
// text), the exact host match (case-insensitive, no suffix, subdomain or
// prefix), the client config wrapper, the stock client vs ours byte for byte
// with nothing set, the key scrubbed from an echoing facilitator's answers,
// the gas and health probes and the referral settler, a listed host that
// redirects to another host (the key is never carried on; unkeyed clients
// follow as the stock client does), and a source guard: no
// stock facilitator client is built in src/ outside the module.
//
// Booted half (paid mode, stub facilitators on port 0): the key reaches the
// listed host on /supported, /verify and /settle (Robinhood list, Solana
// listed facilitator); the unlisted hosts in the same fallback chain and the
// boot-order facilitators get nothing; a facilitator that echoes the key puts
// it in no log line and no served answer; a malformed entry warns at boot
// without its value; a second boot that lists only lookalike hosts sends the
// key nowhere.
//
//   node scripts/test-facilitator-host-keys.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { isHost } from "./lib/url-host.js";
import {
  parseFacilitatorHostKeys, facilitatorHostKeyFor, facilitatorHostKeyHeaders, withFacilitatorHostKey,
  facilitatorHostKeysBootLines, facilitatorHostKeysState, redactFacilitatorHostKeys, FacilitatorClient,
} from "../src/facilitator-host-keys.js";
import { createRelayerGasCheck } from "../src/facilitator-gas.js";
import { stellarFacilitatorStatus } from "../src/stellar-facilitator-status.js";
import { createReferralSettler } from "../src/referral-settle.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (name, fn) => Promise.resolve().then(fn)
  .then(() => console.log(`  ok   ${name}`))
  .catch((e) => { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); });

const secret = (tag) => `${tag}${randomBytes(18).toString("hex")}`;
const KEY = secret("hk");
const VAR = "FACILITATOR_HOST_KEYS";
const setKeys = (v) => { if (v === undefined) delete process.env[VAR]; else process.env[VAR] = v; };
const json = (res, status, obj) => { res.writeHead(status, { "Content-Type": "application/json", Connection: "close" }); res.end(JSON.stringify(obj)); };

// A stub that records every request: path, raw header pairs, body.
function recordingStub(handler) {
  const seen = [];
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      let body = {}; try { body = JSON.parse(b || "{}"); } catch { /* not JSON */ }
      seen.push({ path: req.url, method: req.method, raw: [...req.rawHeaders], key: req.headers["x-api-key"], text: b });
      handler(req, res, body);
    });
  });
  return { srv, seen, listen: () => new Promise((r) => srv.listen(0, "127.0.0.1", r)), port: () => srv.address().port };
}

console.log("facilitator host keys");

// ---------------------------------------------------------------------------
// Parser
await check("parse: host=key entries; malformed ones are warned by position and never by text", () => {
  const bad = [secret("noeq"), `https://fac.example=${secret("scheme")}`, `fac.example:8443=${secret("port")}`, `fac.example/x=${secret("path")}`,
    `under_score.example=${secret("us")}`, "short.example=abc", `space.example=${secret("a")} b`, `FAC.example=${secret("dup")}`, `=${secret("nohost")}`];
  const raw = [`fac.example=${KEY}`, ...bad, "", `Other.Example = ${secret("ok2")}`].join(",");
  const { keys, warnings } = parseFacilitatorHostKeys(raw);
  assert.deepEqual([...keys.keys()], ["fac.example", "other.example"], "two usable entries, hosts lowercased");
  assert.equal(keys.get("fac.example"), KEY, "the first entry for a host stays");
  assert.equal(warnings.length, bad.length, `one warning per malformed entry: ${warnings.join(" | ")}`);
  for (let i = 0; i < bad.length; i++) assert.ok(warnings.some((w) => w.includes(`entry ${i + 2} `)), `entry ${i + 2} is named by position`);
  for (const w of warnings) {
    for (const part of raw.split(",")) for (const piece of part.split(/[=:/ ]/)) if (piece.length >= 8 && !/^(?:https?|FACILITATOR_HOST_KEYS)$/.test(piece)) assert.ok(!w.includes(piece), `a warning prints no entry text: ${w}`);
  }
  assert.deepEqual(parseFacilitatorHostKeys(undefined), { keys: new Map(), warnings: [] });
  assert.deepEqual(parseFacilitatorHostKeys("  "), { keys: new Map(), warnings: [] });
});

await check("boot lines and state: a count and positions only; unset says nothing", () => {
  setKeys(undefined);
  assert.equal(facilitatorHostKeysState(), "unset");
  assert.deepEqual(facilitatorHostKeysBootLines(), []);
  const other = secret("bad");
  setKeys(`fac.example=${KEY},${other}`);
  assert.equal(facilitatorHostKeysState(), "set");
  const lines = facilitatorHostKeysBootLines();
  assert.equal(lines.length, 2, lines.join(" | "));
  assert.match(lines[0], /^WARNING: FACILITATOR_HOST_KEYS entry 2 /);
  assert.match(lines[1], /a key is sent to 1 listed facilitator host$/);
  for (const l of lines) { assert.ok(!l.includes(KEY) && !l.includes(other) && !l.includes("fac.example"), l); }
  setKeys(undefined);
});

// ---------------------------------------------------------------------------
// The match
await check("match: the listed host name exactly, any case, any port; nothing else", () => {
  setKeys(`fac.example.com=${KEY},10.1.2.3=${KEY}x`);
  const yes = ["https://fac.example.com/x402", "https://FAC.Example.COM/settle", "http://fac.example.com:8443/", "https://fac.example.com", "http://10.1.2.3:4/"];
  const no = [
    "https://sub.fac.example.com/", "https://fac.example.com.evil.test/", "https://xfac.example.com/", "https://ac.example.com/",
    "https://fac.example.co/", "https://fac-example.com/", "https://fac.example.com./", "https://FAX.EXAMPLE.COM/",
    "https://evil.test/fac.example.com", "https://evil.test/?h=fac.example.com", "https://fac.example.com@evil.test/",
    "ftp://fac.example.com/", "https://10.1.2.30/", "https://110.1.2.3/", "https://10.1.2.3.evil.test/", "not a url", "", null,
  ];
  for (const u of yes) assert.ok(facilitatorHostKeyFor(u), `listed: ${u}`);
  for (const u of no) assert.equal(facilitatorHostKeyFor(u), null, `not listed: ${u}`);
  assert.deepEqual(facilitatorHostKeyHeaders("https://fac.example.com/supported"), { "x-api-key": KEY });
  assert.deepEqual(facilitatorHostKeyHeaders("https://sub.fac.example.com/supported"), {});
  assert.deepEqual(facilitatorHostKeyHeaders("https://fac.example.com/supported", { "X-API-Key": "own" }), {}, "a request that sends its own key keeps it");
  setKeys(undefined);
  for (const u of yes) assert.equal(facilitatorHostKeyFor(u), null, `unset: ${u}`);
});

await check("config wrapper: unset or unlisted returns the same object; listed adds the header beside existing auth, never over an own key", async () => {
  const cfg = { url: "https://fac.example.com" };
  setKeys(undefined);
  assert.equal(withFacilitatorHostKey(cfg), cfg, "unset: the very same config");
  setKeys(`other.example=${KEY}`);
  assert.equal(withFacilitatorHostKey(cfg), cfg, "unlisted: the very same config");
  setKeys(`fac.example.com=${KEY}`);
  const plain = await withFacilitatorHostKey(cfg).createAuthHeaders();
  for (const p of ["verify", "settle", "supported"]) assert.deepEqual(plain[p], { "x-api-key": KEY }, p);
  const bearer = { Authorization: "Bearer t" };
  const withAuth = await withFacilitatorHostKey({ ...cfg, createAuthHeaders: async () => ({ verify: bearer, settle: bearer, supported: bearer, bazaar: bearer }) }).createAuthHeaders();
  for (const p of ["verify", "settle", "supported"]) assert.deepEqual(withAuth[p], { Authorization: "Bearer t", "x-api-key": KEY }, p);
  assert.deepEqual(withAuth.bazaar, bearer, "other paths unchanged");
  const own = { "X-API-Key": "own-key-0001" };
  const withOwn = await withFacilitatorHostKey({ ...cfg, createAuthHeaders: async () => ({ verify: own, settle: own, supported: own }) }).createAuthHeaders();
  for (const p of ["verify", "settle", "supported"]) assert.deepEqual(withOwn[p], own, `${p}: the dedicated key stays, no second one`);
  setKeys(undefined);
});

// ---------------------------------------------------------------------------
// Real clients against real stubs
const PAYLOAD = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x" + "11".repeat(65) } };
const REQS = { scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x" + "22".repeat(20), payTo: "0x" + "33".repeat(20), maxTimeoutSeconds: 60, extra: {} };
const okStub = recordingStub((req, res) => {
  if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
  if (req.url === "/verify") return json(res, 200, { isValid: true, payer: "0x" + "44".repeat(20) });
  if (req.url === "/settle") return json(res, 200, { success: true, transaction: "0x" + "55".repeat(32), network: "eip155:8453" });
  return json(res, 404, {});
});
await okStub.listen();
const run3 = async (client) => { await client.getSupported(); await client.verify(PAYLOAD, REQS); await client.settle(PAYLOAD, REQS); };

await check("unset: our client sends byte-identical requests to the stock client (verify, settle, supported)", async () => {
  for (const env of [undefined, `fac.example.com=${KEY}`]) {
    setKeys(env);
    const url = `http://127.0.0.1:${okStub.port()}`;
    okStub.seen.length = 0;
    await run3(new HTTPFacilitatorClient({ url }));
    const stock = okStub.seen.splice(0);
    await run3(new FacilitatorClient({ url }));
    const ours = okStub.seen.splice(0);
    assert.equal(ours.length, 3);
    assert.deepEqual(ours.map((r) => [r.method, r.path, r.raw, r.text]), stock.map((r) => [r.method, r.path, r.raw, r.text]), `byte-identical with ${env ? "another host listed" : "nothing set"}`);
    for (const r of ours) assert.equal(r.key, undefined);
  }
  setKeys(undefined);
});

await check("listed: the key reaches the listed host on supported, verify and settle; the other host gets nothing", async () => {
  setKeys(`localhost=${KEY}`);
  okStub.seen.length = 0;
  await run3(new FacilitatorClient({ url: `http://localhost:${okStub.port()}` }));
  const listed = okStub.seen.splice(0);
  assert.deepEqual(listed.map((r) => [r.path, r.key]), [["/supported", KEY], ["/verify", KEY], ["/settle", KEY]]);
  await run3(new FacilitatorClient({ url: `http://127.0.0.1:${okStub.port()}` }));
  const other = okStub.seen.splice(0);
  assert.deepEqual(other.map((r) => [r.path, r.key]), [["/supported", undefined], ["/verify", undefined], ["/settle", undefined]]);
  for (const r of other) assert.ok(!r.raw.join("\n").includes(KEY), "the key is in no header of the unlisted request");
  setKeys(undefined);
});

await check("echo: a facilitator that sends the key back has it scrubbed from what the client returns and throws", async () => {
  const echo = recordingStub((req, res) => {
    const k = String(req.headers["x-api-key"] || "");
    if (req.url === "/verify") return json(res, 200, { isValid: false, invalidReason: `bad_${k}`, invalidMessage: `key ${k} refused` });
    if (req.url === "/settle") return json(res, 200, { success: false, errorReason: "invalid", errorMessage: `key ${k} refused`, transaction: "", network: "eip155:8453" });
    if (req.url === "/supported") return json(res, 401, { error: `key ${k} refused` });
    return json(res, 404, {});
  });
  await echo.listen();
  setKeys(`localhost=${KEY}`);
  const c = new FacilitatorClient({ url: `http://localhost:${echo.port()}` });
  const texts = [];
  for (const op of [() => c.getSupported(), () => c.verify(PAYLOAD, REQS), () => c.settle(PAYLOAD, REQS)]) {
    try { texts.push(JSON.stringify(await op())); } catch (e) { texts.push(`${e.message} ${e.errorMessage || ""} ${e.invalidMessage || ""} ${e.errorReason || ""} ${e.invalidReason || ""}`); }
  }
  assert.ok(echo.seen.every((r) => r.key === KEY), "the stub was sent the key");
  for (const t of texts) { assert.ok(!t.includes(KEY), `scrubbed: ${t.slice(0, 200)}`); assert.ok(t.includes("[redacted]"), `the echo is marked: ${t.slice(0, 200)}`); }
  assert.equal(redactFacilitatorHostKeys(`a ${KEY} b`), "a [redacted] b");
  setKeys(undefined);
  assert.equal(redactFacilitatorHostKeys(`a ${KEY} b`), `a ${KEY} b`, "nothing set: text unchanged");
  echo.srv.close();
});

await check("gas probe: the /supported read of a listed facilitator carries the key; an unlisted one does not", async () => {
  setKeys(`fac.example.com=${KEY}`);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: { ...(init.headers || {}) } });
    if (String(url).endsWith("/supported")) return new Response(JSON.stringify({ kinds: [], extensions: [], signers: { "eip155:*": ["0x" + "66".repeat(20)] } }), { status: 200 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 });
  };
  const gas = createRelayerGasCheck({ urls: ["https://fac.example.com/x402", "https://sub.fac.example.com"], network: "eip155:4663", rpcUrl: "https://rpc.example.net", fetchImpl, log: () => {}, l1FeeReader: null });
  await gas.check();
  const sup = calls.filter((c) => c.url.endsWith("/supported"));
  assert.equal(sup.length, 2);
  assert.equal(sup.find((c) => isHost(c.url, "fac.example.com", { scheme: "https" }))?.headers["x-api-key"], KEY);
  assert.equal(sup.find((c) => isHost(c.url, "sub.fac.example.com", { scheme: "https" }))?.headers["x-api-key"], undefined);
  assert.ok(calls.filter((c) => !c.url.endsWith("/supported")).every((c) => !JSON.stringify(c.headers).includes(KEY)), "the chain reads carry no key");
  setKeys(undefined);
  calls.length = 0;
  await createRelayerGasCheck({ urls: ["https://fac.example.com/x402"], network: "eip155:4663", rpcUrl: "https://rpc.example.net", fetchImpl, log: () => {}, l1FeeReader: null }).check();
  assert.deepEqual(calls.find((c) => c.url.endsWith("/supported"))?.headers, {}, "unset: the /supported read is sent as before, with no headers");
});

await check("health probe: a listed facilitator's /health read carries the key; unlisted does not", async () => {
  const prev = process.env.STELLAR_FACILITATOR_URL;
  const seen = [];
  const fetchImpl = async (url, init = {}) => { seen.push({ url: String(url), headers: { ...(init.headers || {}) } }); return new Response("{}", { status: 503 }); };
  try {
    setKeys(`fac.example.com=${KEY}`);
    process.env.STELLAR_FACILITATOR_URL = "https://fac.example.com";
    await stellarFacilitatorStatus({ fetchImpl });
    process.env.STELLAR_FACILITATOR_URL = "https://other.example.com";
    await stellarFacilitatorStatus({ fetchImpl });
    assert.equal(seen[0].headers["x-api-key"], KEY);
    assert.equal(seen[1].headers["x-api-key"], undefined);
    setKeys(undefined);
    process.env.STELLAR_FACILITATOR_URL = "https://fac.example.com";
    await stellarFacilitatorStatus({ fetchImpl });
    assert.deepEqual(seen[2].headers, { accept: "application/json" }, "unset: the headers it always sent");
  } finally {
    if (prev === undefined) delete process.env.STELLAR_FACILITATOR_URL; else process.env.STELLAR_FACILITATOR_URL = prev;
    setKeys(undefined);
  }
});

await check("referral settler: its own client sends the key to a listed host only, beside its signed headers", async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => { seen.push({ url: String(url), headers: { ...(init.headers || {}) } }); return new Response(JSON.stringify({ isValid: true }), { status: 200, headers: { "content-type": "application/json" } }); };
  const signerKey = "0x" + "1a".repeat(32);
  setKeys(`fac.example.com=${KEY}`);
  await createReferralSettler({ facilitatorUrl: "https://fac.example.com", signerKey, fetchImpl }).verify(PAYLOAD, REQS);
  await createReferralSettler({ facilitatorUrl: "https://fac.example.com.evil.test", signerKey, fetchImpl }).verify(PAYLOAD, REQS);
  assert.equal(seen[0].headers["x-api-key"], KEY);
  assert.ok(seen[0].headers["X-Agent-Signature"], "the signed headers stay");
  assert.equal(seen[1].headers["x-api-key"], undefined);
  setKeys(undefined);
});

// ---------------------------------------------------------------------------
// Redirects: a request that carries a listed key never follows one.
const target = recordingStub((req, res) => {
  if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
  if (req.url === "/verify") return json(res, 200, { isValid: true, payer: "0x" + "44".repeat(20) });
  if (req.url === "/settle") return json(res, 200, { success: true, transaction: "0x" + "55".repeat(32), network: "eip155:8453" });
  if (req.url === "/health") return json(res, 200, {});
  return json(res, 404, {});
});
await target.listen();
const bouncer = recordingStub((req, res) => {
  // 302 for the GETs, 307 for the POSTs (a followed 307 resends the body).
  res.writeHead(req.method === "GET" ? 302 : 307, { Location: `http://127.0.0.1:${target.port()}${req.url}`, Connection: "close" });
  res.end();
});
await bouncer.listen();
const bounceUrl = () => `http://localhost:${bouncer.port()}`;

await check("redirect: a listed host that redirects to another host never passes the key on (supported, verify, settle); each is a failure", async () => {
  setKeys(`localhost=${KEY}`);
  target.seen.length = 0; bouncer.seen.length = 0;
  const c = new FacilitatorClient({ url: bounceUrl() });
  const outcomes = [];
  for (const op of [() => c.getSupported(), () => c.verify(PAYLOAD, REQS), () => c.settle(PAYLOAD, REQS)]) {
    try { await op(); outcomes.push("answered"); } catch (e) { outcomes.push(String(e.message).slice(0, 80)); }
  }
  assert.deepEqual(bouncer.seen.map((r) => [r.path, r.key]), [["/supported", KEY], ["/verify", KEY], ["/settle", KEY]], "the listed host got the key");
  assert.equal(target.seen.length, 0, `the redirect target was never reached: ${target.seen.map((r) => r.path)}`);
  assert.ok(outcomes.every((o) => /\((?:302|307)\)/.test(o)), `each redirect is a facilitator failure: ${outcomes.join(" | ")}`);
  setKeys(undefined);
});

await check("redirect control: with no key listed, our client follows the redirect exactly as the stock client does", async () => {
  setKeys(undefined);
  target.seen.length = 0;
  await run3(new HTTPFacilitatorClient({ url: bounceUrl() }));
  const stock = target.seen.splice(0);
  await run3(new FacilitatorClient({ url: bounceUrl() }));
  const ours = target.seen.splice(0);
  assert.equal(stock.length, 3, "the stock client followed all three");
  assert.deepEqual(ours.map((r) => [r.method, r.path, r.raw, r.text]), stock.map((r) => [r.method, r.path, r.raw, r.text]), "byte-identical after the redirect");
  // A key listed for ANOTHER host: this client carries none, and follows as before.
  setKeys(`fac.example.com=${KEY}`);
  await run3(new FacilitatorClient({ url: bounceUrl() }));
  assert.deepEqual(target.seen.splice(0).map((r) => [r.method, r.path, r.raw, r.text]), stock.map((r) => [r.method, r.path, r.raw, r.text]), "unkeyed requests pass the guard untouched");
  setKeys(undefined);
});

await check("redirect: the gas and health reads of a listed host do not follow a redirect either", async () => {
  const prev = process.env.STELLAR_FACILITATOR_URL;
  try {
    setKeys(`localhost=${KEY}`);
    target.seen.length = 0; bouncer.seen.length = 0;
    await createRelayerGasCheck({ urls: [bounceUrl()], network: "eip155:4663", rpcUrl: `http://127.0.0.1:${target.port()}/rpc`, log: () => {}, l1FeeReader: null }).check();
    process.env.STELLAR_FACILITATOR_URL = bounceUrl();
    await stellarFacilitatorStatus();
    assert.deepEqual(bouncer.seen.map((r) => [r.path, r.key]), [["/supported", KEY], ["/health", KEY]]);
    assert.ok(target.seen.every((r) => r.path === "/rpc" && r.key === undefined), `only the chain read reached the other host: ${target.seen.map((r) => r.path)}`);
  } finally {
    if (prev === undefined) delete process.env.STELLAR_FACILITATOR_URL; else process.env.STELLAR_FACILITATOR_URL = prev;
    setKeys(undefined);
  }
});
target.srv.close(); bouncer.srv.close();

await check("source: no stock facilitator client is built in src/ outside the module; every own-request client asks for the key", () => {
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith(".js")) files.push(p); } };
  walk(join(ROOT, "src"));
  // Pages whose text shows readers how to build a client (code in a template
  // string, never run here).
  const DOC_TEXT = new Set(["guides.js", "integration-pages.js"]);
  const offenders = [];
  for (const f of files) {
    const rel = f.slice(ROOT.length + 1);
    const name = rel.split("/").pop();
    if (rel === "src/facilitator-host-keys.js" || DOC_TEXT.has(name)) continue;
    const src = readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
    const builds = /new HTTPFacilitatorClient\(/.test(src);
    const extendsStock = /extends HTTPFacilitatorClient\b/.test(src);
    if (builds) offenders.push(`${rel}: builds the stock client`);
    if (extendsStock && !/facilitatorHostKey(?:Headers|Init)\(/.test(src)) offenders.push(`${rel}: extends the stock client and sends its own requests without the host key`);
  }
  assert.deepEqual(offenders, [], offenders.join("\n"));
  for (const rel of ["src/facilitator-gas.js", "src/stellar-facilitator-status.js", "src/referral-settle.js", "src/algorand-sellers.js", "src/gateway-nanopayments.js"]) {
    assert.match(readFileSync(join(ROOT, rel), "utf8"), /facilitatorHostKey(?:Headers|Init)\(/, `${rel} asks for the host key on its facilitator requests`);
  }
  const pay = readFileSync(join(ROOT, "src/payments.js"), "utf8");
  assert.ok(/new FacilitatorClient\(/.test(pay) && /extends FacilitatorClient\b/.test(pay), "payments.js builds its clients from FacilitatorClient");
  assert.match(pay, /facilitatorHostKeysBootLines\(\)/, "the boot prints the module's lines");
});
okStub.srv.close();

// ---------------------------------------------------------------------------
// Booted
const RH = "eip155:4663";
const BASE = "eip155:8453";
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOL_PAYTO = "DdeMfXrDae49VAkvVZHUhWh7FDuirAuFCuuJruqXv5G2";
const FEE_A = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
const FEE_B = "7XBvUZS4dsEfeXYsbuj5yFcYRyRAQwRCb1fzjBw7T8yp";
const REVERTED = 'The contract function "transferWithAuthorization" reverted. Contract Call: function: transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)';
const payerOf = (body) => body?.paymentPayload?.payload?.authorization?.from;

async function bootWith(hostKeys, label) {
  const st = { rh1Mode: "revert" };
  const rhKinds = { kinds: [{ x402Version: 2, scheme: "exact", network: RH }], extensions: [], signers: {} };
  // The boot-order facilitators (Base and Solana), each on 127.0.0.1.
  const bootA = recordingStub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "exact", network: SOL, extra: { feePayer: FEE_A } }], extensions: [], signers: { [SOL]: [FEE_A] } });
    if (req.url === "/rpc") return json(res, 200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return json(res, 404, {});
  });
  const bootB = recordingStub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} });
    return json(res, 404, {});
  });
  // Robinhood list: rh1 (reached as localhost), then rh2 (as 127.0.0.1).
  const rh1 = recordingStub((req, res, body) => {
    const echoed = String(req.headers["x-api-key"] || "none");
    if (req.url === "/supported") return json(res, 200, rhKinds);
    if (req.url === "/verify") return json(res, 200, { isValid: true, payer: payerOf(body) });
    if (req.url === "/settle") {
      if (st.rh1Mode === "revert") return json(res, 200, { success: false, errorReason: "invalid_exact_evm_transaction_failed", errorMessage: `${REVERTED} (key ${echoed})`, transaction: "", network: RH, payer: payerOf(body) });
      if (st.rh1Mode === "html") { res.writeHead(502, { "Content-Type": "text/html", Connection: "close" }); return res.end(`<html><body><h1>Bad gateway</h1><p>Request with key ${echoed} failed upstream</p></body></html>`); }
      return json(res, 502, { success: false, errorReason: "unexpected_error", errorMessage: `upstream refused key ${echoed}`, transaction: "", network: RH });
    }
    return json(res, 404, {});
  });
  const rh2 = recordingStub((req, res, body) => {
    if (req.url === "/supported") return json(res, 200, rhKinds);
    if (req.url === "/settle") return json(res, 200, { success: true, transaction: "0x" + "4b".repeat(32), network: RH, payer: payerOf(body) });
    return json(res, 404, {});
  });
  // The listed Solana facilitator (reached as localhost).
  const sol = recordingStub((req, res) => {
    if (req.url === "/supported") return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "exact", network: SOL, extra: { feePayer: FEE_B } }], extensions: [], signers: { [SOL]: [FEE_B] } });
    return json(res, 404, {});
  });
  const stubs = [bootA, bootB, rh1, rh2, sol];
  await Promise.all(stubs.map((s) => s.listen()));
  const tmp = mkdtempSync(join(tmpdir(), `a402-hostkeys-${label}-`));
  const srv = await bootServer({
    stores: `host-keys-${label}`, readyPath: null,
    env: {
      STATE_DATABASE_URL: "", REDIS_URL: "", FREE_MODE: "", SOLVADOR_KEY: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base,robinhood,solana",
      SOLANA_WALLET_ADDRESS: SOL_PAYTO, SOLANA_TOKEN_ACCOUNT_CHECK: "off",
      FACILITATOR_URL: "", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", MPP_SECRET_KEY: "",
      CDP_FACILITATOR_URL: `http://127.0.0.1:${bootA.port()}`, PAYAI_FACILITATOR_URL: `http://127.0.0.1:${bootB.port()}`,
      AGENT402_BASE_RPC: `http://127.0.0.1:${bootA.port()}/rpc`,
      ROBINHOOD_FACILITATOR_URL: `http://localhost:${rh1.port()},http://127.0.0.1:${rh2.port()}`,
      SOLANA_FACILITATOR_URL: `http://localhost:${sol.port()}`, SOLANA_FACILITATOR_SHARE: "50",
      FACILITATOR_PUBLIC_INDEX_CHAINS: "robinhood,solana",
      FACILITATOR_HOST_KEYS: hostKeys,
      PAYMENT_SETTLE_FALLBACK: "true", SALES_LEDGER_DB: join(tmp, "sales.db"), REFUND_DB_DIR: tmp,
      FACILITATOR_GAS_CHECK: "off", X402_UPTO_NETWORKS: "", POSTHOG_API_KEY: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  let up = false;
  await waitUntil(async () => { try { up = (await fetch(`${srv.url}/health`)).ok; } catch { /* booting */ } return up; }, { deadlineMs: 120_000, stepMs: 500 });
  return {
    srv, st, bootA, bootB, rh1, rh2, sol, up,
    stop: async () => { await srv.stop(); for (const s of stubs) s.srv.close(); rmSync(tmp, { recursive: true, force: true }); },
  };
}

let nonce = 0;
const credential = (accepted) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: accepted.resource, accepted,
  payload: { signature: "0x" + "11".repeat(65), authorization: { from: `0x${(0xf00 + ++nonce).toString(16).padStart(40, "0")}`, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (0x9900 + nonce).toString(16).padStart(64, "0") } },
})).toString("base64");
const PATH = "/api/demand-radar?limit=1";
async function rhAccept(B) {
  const r = await fetch(`${B}${PATH}`);
  const pr = r.headers.get("payment-required");
  return (JSON.parse(Buffer.from(pr, "base64").toString("utf8")).accepts || []).find((a) => a.network === RH);
}
async function answerText(r) {
  const body = await r.text();
  return `${r.status}\n${[...r.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${body}`;
}
// The PAYMENT-RESPONSE and PAYMENT-REQUIRED headers are base64: read decoded too.
const decodedHeaders = (text) => text.split("\n").filter((l) => /^payment-(response|required): /.test(l)).map((l) => { try { return Buffer.from(l.split(": ")[1], "base64").toString("utf8"); } catch { return ""; } }).join("\n");

// Boot 1: localhost listed, plus four malformed entries carrying secrets.
const BAD = [secret("noequals"), `https://localhost=${secret("scheme")}`, `LOCALHOST=${secret("dup")}`, `bad_host=${secret("under")}`];
{
  const b = await bootWith([`localhost=${KEY}`, ...BAD].join(", "), "listed");
  const served = [];
  try {
    await check("boot: the server comes up with the list set", () => assert.ok(b.up, `never healthy: ${b.srv.log().slice(-1500)}`));
    await check("boot: each malformed entry warns by position, and the boot names the count, never a host or a value", () => {
      const log = b.srv.log();
      for (const n of [2, 3, 4, 5]) assert.match(log, new RegExp(`WARNING: FACILITATOR_HOST_KEYS entry ${n} `), `entry ${n}`);
      assert.match(log, /FACILITATOR_HOST_KEYS: a key is sent to 1 listed facilitator host/);
    });
    await check("supported: the listed hosts (Robinhood first, Solana listed) read /supported with the key; every unlisted host without", async () => {
      assert.ok(await waitUntil(() => b.sol.seen.some((r) => r.path === "/supported"), { deadlineMs: 30_000, stepMs: 100 }), "the Solana listed facilitator was read");
      for (const s of [b.rh1, b.sol]) {
        const sup = s.seen.filter((r) => r.path === "/supported");
        assert.ok(sup.length >= 1 && sup.every((r) => r.key === KEY), `listed /supported keys: ${sup.map((r) => r.key === KEY)}`);
      }
      for (const [name, s] of [["rh2", b.rh2], ["bootA", b.bootA], ["bootB", b.bootB]]) {
        assert.ok(s.seen.some((r) => r.path === "/supported"), `${name} was read`);
        assert.ok(s.seen.every((r) => r.key === undefined && !r.raw.join("\n").includes(KEY)), `${name} never got the key`);
      }
    });
    let accepted;
    await check("settle chain: the listed primary gets the key on verify and settle, the unlisted fallback that settles gets none; the echoed key is in no answer", async () => {
      accepted = await rhAccept(b.srv.url);
      assert.ok(accepted, "a Robinhood accept is offered");
      const r = await fetch(`${b.srv.url}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      const t = await answerText(r);
      served.push(t, decodedHeaders(t));
      assert.equal(r.status, 200, t.slice(0, 400));
      const v = b.rh1.seen.filter((x) => x.path === "/verify"), s1 = b.rh1.seen.filter((x) => x.path === "/settle"), s2 = b.rh2.seen.filter((x) => x.path === "/settle");
      assert.equal(v.length, 1); assert.equal(v[0].key, KEY);
      assert.equal(s1.length, 1); assert.equal(s1[0].key, KEY);
      assert.equal(s2.length, 1, "the fallback settled"); assert.equal(s2[0].key, undefined, "the unlisted fallback in the same chain gets no key");
      assert.ok(!s2[0].raw.join("\n").includes(KEY));
    });
    await check("echo: a JSON and an HTML failure that quote the key reach the buyer and the log without it", async () => {
      for (const mode of ["5xx", "html"]) {
        b.st.rh1Mode = mode;
        const r = await fetch(`${b.srv.url}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
        const t = await answerText(r);
        served.push(t, decodedHeaders(t));
        assert.equal(r.status, 402, `${mode}: ${t.slice(0, 300)}`);
      }
      assert.ok(b.rh1.seen.filter((x) => x.path === "/settle").every((x) => x.key === KEY));
      assert.ok(await waitUntil(() => /\[facilitator-diag\] 502 /.test(b.srv.log()), { deadlineMs: 10_000, stepMs: 100 }), "the HTML failure was diagnosed in the log");
    });
    await check("surfaces: the key and every malformed value are in no served answer and no log line", async () => {
      for (const p of ["/health", "/.well-known/x402", "/api/gateway-status", "/api/rails", "/api/pricing", "/privacy", "/terms", "/llms.txt", PATH]) {
        const r = await fetch(`${b.srv.url}${p}`);
        const t = await answerText(r);
        served.push(t, decodedHeaders(t));
      }
      const all = served.join("\n");
      const log = b.srv.log();
      const values = [KEY, ...BAD.map((e) => e.split("=").pop())];
      for (const v of values) {
        assert.ok(!all.includes(v), `a served answer carries a configured value (${v.slice(0, 6)}...)`);
        assert.ok(!log.includes(v), `the log carries a configured value (${v.slice(0, 6)}...)`);
      }
      assert.ok(/\[redacted\]/.test(log), "the echoed key was redacted where it was logged");
    });
  } finally {
    if (failures) console.log(b.srv.log().split("\n").filter((l) => !l.includes(KEY)).slice(-40).map((l) => `  server: ${l}`).join("\n"));
    await b.stop();
  }
}

// Boot 2: only lookalike hosts are listed; no stub may see a key.
{
  const LOOK = ["ocalhost", "xlocalhost", "localhos", "sub.localhost", "localhost.test", "localhost.localdomain", "LOCALHOSTS", "127.0.0.10", "27.0.0.1", "127.0.0.1.test", "1127.0.0.1"];
  const b = await bootWith(LOOK.map((h) => `${h}=${KEY}`).join(","), "lookalike");
  try {
    await check("lookalikes: a list of suffix, prefix, subdomain and other-case names of the real hosts sends the key to none of them", async () => {
      assert.ok(b.up, `never healthy: ${b.srv.log().slice(-1500)}`);
      assert.match(b.srv.log(), new RegExp(`FACILITATOR_HOST_KEYS: a key is sent to ${LOOK.length} listed facilitator hosts`));
      assert.ok(await waitUntil(() => b.sol.seen.some((r) => r.path === "/supported"), { deadlineMs: 30_000, stepMs: 100 }));
      const accepted = await rhAccept(b.srv.url);
      const r = await fetch(`${b.srv.url}${PATH}`, { headers: { "payment-signature": credential(accepted) } });
      await r.text();
      assert.equal(r.status, 200);
      for (const [name, s] of [["rh1", b.rh1], ["rh2", b.rh2], ["sol", b.sol], ["bootA", b.bootA], ["bootB", b.bootB]]) {
        assert.ok(s.seen.length > 0, `${name} was asked`);
        assert.ok(s.seen.every((x) => x.key === undefined && !x.raw.join("\n").toLowerCase().includes("x-api-key")), `${name} got no key`);
      }
      assert.ok(!b.srv.log().includes(KEY));
    });
  } finally {
    await b.stop();
  }
}

console.log(failures ? `\nFAILED (${failures})` : "\nall passed");
process.exit(failures ? 1 : 0);
