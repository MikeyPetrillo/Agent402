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
//      `session_id` are dropped there, and no module names a
//      `safety_identifier` to send.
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
  ok(naming.length === 0, `no module sends a safety_identifier or a prompt_cache_key (${naming.join(", ") || "none"})`);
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
