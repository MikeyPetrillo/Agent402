#!/usr/bin/env node
// What a model call carries upstream about the buyer. Offline (fetch stubbed).
//
//   1. A buyer's own identity fields in a chat body (`user`,
//      `safety_identifier`, `session_id`, `metadata`) are never forwarded: the
//      outbound body is built field by field.
//   2. The only caller-derived value the gateway adds is upstreamUserId: a
//      keyed digest (a402: + 32 hex), the same for one buyer and different
//      for another, different under another secret, and never holding the
//      wallet, the client address or the credential it was derived from. It
//      goes to the model aggregator only (its abuse scoping and the sticky
//      routing that prompt caching needs).
//   3. The direct inference upstream is sent none of it: `user` and
//      `session_id` are dropped there. One module sends a
//      `safety_identifier`: image generation, whose provider asks for one
//      (/privacy says so), and it is the same keyed digest.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
process.env.OPENROUTER_API_KEY = "test-key-never-used";
process.env.POW_SECRET = "identity-test-secret-0123456789abcdef";
delete process.env.TELEMETRY_ID_SECRET; delete process.env.DIRECT_UPSTREAM_URL; delete process.env.DIRECT_UPSTREAM_KEY; delete process.env.DIRECT_UPSTREAM_MODELS;
const { LLM_GATEWAY_TOOLS, upstreamUserId } = await import("../src/tools/llm-gateway-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const WALLET = "0xAbCdEf0123456789aBcDeF0123456789abcdef01";
const payment = Buffer.from(JSON.stringify({ x402Version: 2, payload: { authorization: { from: WALLET } } })).toString("base64");
const reqOf = ({ pay = null, auth = null, ip = null } = {}) => ({ ip, headers: {}, header: (n) => { const k = String(n).toLowerCase(); return k === "payment-signature" || k === "x-payment" ? pay : k === "authorization" ? auth : k === "x-forwarded-for" ? ip : undefined; } });

// 2. The digest.
{
  const byWallet = upstreamUserId(reqOf({ pay: payment }));
  const byCred = upstreamUserId(reqOf({ auth: "Bearer a402_secretcreditskey0123456789" }));
  const byIp = upstreamUserId(reqOf({ ip: "203.0.113.77" }));
  for (const [label, id, raw] of [["wallet", byWallet, WALLET], ["credential", byCred, "a402_secretcreditskey0123456789"], ["client address", byIp, "203.0.113.77"]]) {
    ok(/^a402:[0-9a-f]{32}$/.test(id || "") && !String(id).toLowerCase().includes(String(raw).toLowerCase().replace(/^0x/, "").slice(0, 12)) && !String(id).includes(raw), `the id derived from a ${label} is a digest that does not hold it (${id})`);
  }
  ok(byWallet === upstreamUserId(reqOf({ pay: payment })) && new Set([byWallet, byCred, byIp]).size === 3, "it is the same for one buyer and different for another");
  const before = byWallet;
  process.env.POW_SECRET = "another-secret-0123456789abcdef0123";
  ok(upstreamUserId(reqOf({ pay: payment })) !== before, "it is keyed: another server secret gives another id for the same wallet");
  process.env.POW_SECRET = "identity-test-secret-0123456789abcdef";
  ok(upstreamUserId(null) === null && upstreamUserId(reqOf()) === null, "no request, or one with nothing to derive from, gives none");
}

// 2b. No id secret set: never an unkeyed hash of a wallet or an address (one
// anybody could recompute from a public wallet or by walking IPv4), and still
// one stable id per buyer in this process. CONTROL: with a secret, the id is
// the HMAC under that secret, the same on every call.
{
  const { createHash, createHmac } = await import("node:crypto");
  const unkeyed = (basis) => `a402:${createHash("sha256").update(basis).digest("hex").slice(0, 32)}`;
  const keyed = (secret, basis) => `a402:${createHmac("sha256", secret).update(basis).digest("hex").slice(0, 32)}`;
  const saved = Object.fromEntries(["TELEMETRY_ID_SECRET", "POW_SECRET", "MPP_SECRET_KEY"].map((k) => [k, process.env[k]]));
  for (const k of Object.keys(saved)) delete process.env[k];
  try {
    const w = upstreamUserId(reqOf({ pay: payment }));
    const ip = upstreamUserId(reqOf({ ip: "203.0.113.77" }));
    const reversible = new Set([unkeyed(`payer:${WALLET}`), unkeyed(`payer:${WALLET.toLowerCase()}`), unkeyed("trial:203.0.113.77")]);
    ok(/^a402:[0-9a-f]{32}$/.test(w || "") && !reversible.has(w) && !reversible.has(ip), `with no id secret the id is not an unkeyed hash of the wallet or the address (${w})`);
    ok(w === upstreamUserId(reqOf({ pay: payment })) && w !== ip, "with no id secret one buyer still has one id in this process, another buyer another");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  const secret = process.env.POW_SECRET;
  const w = upstreamUserId(reqOf({ pay: payment }));
  ok(w === upstreamUserId(reqOf({ pay: payment })) && (w === keyed(secret, `payer:${WALLET}`) || w === keyed(secret, `payer:${WALLET.toLowerCase()}`)), "CONTROL: with an id secret the id is the stable HMAC under it");
}

// 1. A buyer's own identity fields are not forwarded.
{
  const tool = LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-chat-nano") || LLM_GATEWAY_TOOLS.find((t) => /^v1-chat/.test(t.slug));
  let seen = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (_u, init) => { seen = JSON.parse(init.body); return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ id: "g", model: seen.model, choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cost: 0.000001 } }) }; };
  const req = reqOf({ pay: payment, ip: "203.0.113.77" });
  try { await tool.handler({ messages: [{ role: "user", content: "hi" }], max_tokens: 5, user: "buyer@example.com", safety_identifier: "sid-buyer", session_id: "buyer-session", metadata: { user_id: "u-1", email: "buyer@example.com" } }, req); } catch (e) { ok(false, `the stubbed call ran (${e.message})`); }
  globalThis.fetch = real;
  const sent = JSON.stringify(seen || {});
  ok(seen && !sent.includes("buyer@example.com") && !sent.includes("sid-buyer") && !sent.includes("buyer-session") && !sent.includes("u-1") && !("metadata" in seen) && !("safety_identifier" in seen), `a chat body's own user, safety_identifier, session_id and metadata are not forwarded (${Object.keys(seen || {}).join(",")})`);
  ok(seen?.user === upstreamUserId(req) && seen.session_id === seen.user, "the outbound user and session id are the keyed digest, nothing the buyer sent");
  ok(!sent.toLowerCase().includes(WALLET.toLowerCase().slice(2, 14)) && !sent.includes("203.0.113.77"), "the outbound body holds neither the wallet nor the client address");
}

// 3. The direct upstream and the source tree.
{
  const direct = readFileSync(new URL("../src/gateway-direct-upstream.js", import.meta.url), "utf8");
  const dropped = (/const DROPPED = new Set\(\[([^\]]+)\]\)/.exec(direct) || [])[1] || "";
  ok(/"user"/.test(dropped) && /"session_id"/.test(dropped), "the direct inference upstream drops user and session_id");
  const files = [...readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => `../src/${f}`), ...readdirSync(new URL("../src/tools/", import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => `../src/tools/${f}`)];
  const naming = files.filter((f) => /safety_identifier|prompt_cache_key/.test(readFileSync(new URL(f, import.meta.url), "utf8")));
  const images = readFileSync(new URL("../src/tools/image-gen-kit.js", import.meta.url), "utf8");
  ok(naming.join() === "../src/tools/image-gen-kit.js" && !/prompt_cache_key/.test(images) && (images.match(/safety_identifier/g) || []).length === 1
    && /\{ safety_identifier: buyer \}/.test(images) && /callOpenAI\(prompt, size, tierSlug, moderation, upstreamUserId\(req\)\)/.test(images),
  `only image generation sends a safety_identifier, the keyed digest, and nothing sends a prompt_cache_key (${naming.join(", ") || "none"})`);
  // Every `user` a kit puts in an outbound body is the digest: a kit that
  // builds one any other way is named here.
  const odd = [];
  for (const f of files.filter((x) => x.includes("/tools/"))) {
    const t = readFileSync(new URL(f, import.meta.url), "utf8");
    if (!/\buser \? \{ |\{ \.\.\.body, user \}|\(user \? \{ user/.test(t) && !/user: (?:safeUser|userOf)\(/.test(t)) continue;
    if (!/upstreamUserId\(/.test(t)) odd.push(f);
  }
  ok(odd.length === 0, `every kit that sends a user derives it with upstreamUserId (${odd.join(", ") || "all"})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
