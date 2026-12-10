#!/usr/bin/env node
// agent402-model-provider's local proxy against a booted PAID server: the
// path a coding agent takes when it points its base URL at the proxy.
//
// A stub facilitator (verify and settle, the pattern of
// scripts/test-gateway-cache-paid-path.js) and a stub model upstream (chat,
// Messages, Responses and the live model list) stand in for the outside
// world; the proxy signs real x402 payments from a wallet file made by the
// package's own createWalletFile (0600), through the stock x402 client that
// resolvePayFetch installs. No request leaves the machine.
//
//   - each wire (OpenAI chat, OpenAI Responses, Anthropic Messages) is paid
//     and answered 200 through the proxy, one settlement each;
//   - the "default" alias reaches the metered route with a listed model;
//   - a per-call cap under the route's quote refuses the call before any
//     payment is sent: the facilitator is asked to verify nothing;
//   - a daily cap stops the next payment once the day's signed total would
//     pass it, and the refusal is a 402 that says so;
//   - a payment fetch handed over without its x402 client, with a cap set,
//     is refused before any payment (the adapters' rule).
//
//   node scripts/test-model-provider-paid.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { createWalletFile, resolvePayFetch } from "../openclaw/index.js";
import { startProxy } from "../openclaw/proxy.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`NOT OK - ${m}`); } };

// ---- stub facilitator ------------------------------------------------------
const fac = { verifies: 0, settles: 0 };
const facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    let auth = null; try { auth = JSON.parse(body)?.paymentPayload?.payload?.authorization || null; } catch { /* not a payment body */ }
    const payer = auth?.from || "0x0000000000000000000000000000000000000000";
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") { fac.verifies++; return reply(200, auth ? { isValid: true, payer } : { isValid: false, invalidReason: "malformed authorization" }); }
    if (req.url === "/settle") { fac.settles++; return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(String(auth?.nonce)).digest("hex"), network: "eip155:8453", payer }); }
    // The proxy's Permit2 allowance read: zero, so the wallet pays exact.
    if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
    return reply(404, {});
  });
});

// ---- stub model upstream ------------------------------------------------------
// Ids this build's /v1/models lists, so the proxy routes them; the stub's live
// list carries them, so the metered routes serve them.
const MODEL = "deepseek/deepseek-chat";
const CLAUDE = "anthropic/claude-haiku-5.5";
const LISTED = [MODEL, CLAUDE, "anthropic/claude-haiku-4.5", "openai/gpt-6-luna", "google/gemini-3.1-flash-lite"];
for (let i = 0; i < 120; i++) LISTED.push(`filler/model-${i}`); // the live list is read only at a plausible size
const upCalls = [];
const upstream = createServer((req, res) => {
  let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
    const json = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "GET" && req.url.startsWith("/api/v1/models")) return json(200, { data: LISTED.map((id) => ({ id, context_length: 128_000 })) });
    let b = {}; try { b = JSON.parse(raw || "{}"); } catch { /* empty */ }
    upCalls.push({ url: req.url, model: b.model });
    if (req.url === "/api/v1/chat/completions") return json(200, { id: "gen-c", object: "chat.completion", model: b.model, choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cost: 0.000001 } });
    if (req.url === "/api/v1/messages") return json(200, { id: "msg_x", type: "message", role: "assistant", model: b.model, content: [{ type: "text", text: "answer" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1, cost: 0.000001 } });
    if (req.url === "/api/v1/responses") return json(200, { id: "resp_x", object: "response", model: b.model, status: "completed", output: [{ id: "msg_x", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "answer", annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, cost: 0.000001 } });
    return json(404, { error: { message: "not stubbed" } });
  });
});
await Promise.all([facilitator, upstream].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const UP = `http://127.0.0.1:${upstream.address().port}`;

const home = mkdtempSync(join(tmpdir(), "a402-mp-paid-"));
let srv = null;
const proxies = [];
try {
  srv = await bootServer({
    stores: "model-provider-paid",
    args: ["--import", "./scripts/lib/openrouter-stub-preload.js"],
    env: {
      FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: FAC, PAYMENT_SETTLE_FALLBACK: "",
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
      MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
      REDIS_URL: "", STATE_DATABASE_URL: "", DATABASE_URL: "", ANALYTICS_DATABASE_URL: "",
      OPENROUTER_API_KEY: "test-key-never-used", OPENROUTER_MANAGEMENT_KEY: "", OPENROUTER_FLEX: "off", OPENAI_API_KEY: "",
      OPENROUTER_STUB_URL: UP, MODEL_CATALOG_URL: `${UP}/api/v1/models`,
      DIRECT_UPSTREAM_URL: "", DIRECT_UPSTREAM_KEY: "", DIRECT_UPSTREAM_MODELS: "",
      FIRST_CALL_ALLOWANCE: "", TRIAL_MODE: "", GATEWAY_SETTLE_FIRST: "off",
      LEADERBOARD_FIRST_REFRESH_DELAY_MS: "600000",
      FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      STATS_ALLOW_EPHEMERAL: "true", NODE_ENV: "test",
      UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url)),
    },
  });
  const B = srv.url;
  const ready = await waitUntil(async () => (await fetch(`${B}/v1/metered/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] }) })).status === 402, { stepMs: 250 });
  if (!ready) throw new Error("the metered route did not answer a 402");

  // The wallet, made by the package itself.
  const keyFile = join(home, "cfg", "wallet.key");
  const w = await createWalletFile(keyFile);
  ok(w?.created && (statSync(keyFile).mode & 0o777) === 0o600, "the spending wallet is a 0600 file made on this machine");
  const walletKey = readFileSync(keyFile, "utf8").trim();
  const payFetch = () => resolvePayFetch({ walletKey, baseRpc: `${FAC}/rpc` }, () => {});
  const proxy = async (opts) => { const p = await startProxy({ upstream: B, payFetch: await payFetch(), port: 0, ...opts }); proxies.push(p); return p; };
  const post = (p, path, body, headers = {}) => fetch(`${p.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, j: await r.json().catch(() => null), receipt: r.headers.get("payment-response") }));

  const CHAT = { model: MODEL, messages: [{ role: "user", content: "Reply OK" }], max_tokens: 16 };
  const RESP = { model: MODEL, input: "Reply OK", max_output_tokens: 16 };
  const MSG = { model: CLAUDE, max_tokens: 16, messages: [{ role: "user", content: "Reply OK" }] };

  // Each wire, paid through the proxy.
  const p = await proxy({ dailyLimitUsd: 1 });
  ok(p.mode === "x402" && !p.refusingPaid, "a wallet from resolvePayFetch hands its x402 client to the proxy");
  let chatSigned = 0;
  for (const [name, path, body, model] of [["chat", "/v1/chat/completions", CHAT, MODEL], ["Responses", "/v1/responses", RESP, MODEL], ["Messages", "/v1/messages", MSG, CLAUDE]]) {
    const s0 = fac.settles, u0 = upCalls.length, t0 = p.signedTodayUsd();
    const r = await post(p, path, body, name === "Messages" ? { "anthropic-version": "2023-06-01" } : {});
    ok(r.status === 200 && fac.settles === s0 + 1 && r.receipt && upCalls.length === u0 + 1 && upCalls.at(-1).model === model, `${name}: paid through the proxy, one settlement, the receipt reaches the client (${r.status} ${JSON.stringify(r.j).slice(0, 160)})`);
    if (name === "chat") chatSigned = p.signedTodayUsd() - t0;
  }
  ok(p.signedTodayUsd() > 0, `the day's signed total counts the three payments ($${p.signedTodayUsd()})`);
  const d0 = fac.settles;
  const dr = await post(p, "/v1/chat/completions", { ...CHAT, model: "default" });
  const defaultId = p.defaultModel();
  ok(dr.status === 200 && fac.settles === d0 + 1 && defaultId && upCalls.at(-1).model === defaultId, `"default" is paid on the metered route as the model the catalog names (${defaultId}, sent ${upCalls.at(-1).model})`);

  // A per-call cap under the quote: refused before anything is sent.
  const v0 = fac.verifies, s1 = fac.settles;
  const tight = await proxy({ maxPerCallUsd: 0.000001 });
  const tr = await post(tight, "/v1/chat/completions", CHAT);
  ok(tr.status === 402 && tr.j?.error?.code === "spending_cap" && fac.verifies === v0 && fac.settles === s1, `a per-call cap under the quote is a 402 and no payment reaches the server (${JSON.stringify(tr.j).slice(0, 200)})`);

  // A daily cap: the first call fits, the next does not.
  // The same body quotes the same amount, so one call's signed amount is known.
  ok(chatSigned > 0, `one chat call's signed amount was counted ($${chatSigned})`);
  const daily = await proxy({ dailyLimitUsd: chatSigned * 1.5 });
  const a = await post(daily, "/v1/chat/completions", CHAT);
  const v1 = fac.verifies;
  const b = await post(daily, "/v1/chat/completions", CHAT);
  ok(a.status === 200 && b.status === 402 && b.j?.error?.code === "spending_cap" && /daily cap/.test(b.j.error.message) && fac.verifies === v1, `a daily cap lets the first call through and refuses the next before it is sent (${a.status}, ${b.status})`);

  // No x402 client handed over, a cap set: refused, nothing sent.
  const bare = await payFetch();
  delete bare.x402Client;
  const v2 = fac.verifies;
  const nc = await startProxy({ upstream: B, payFetch: bare, port: 0 }); proxies.push(nc);
  const nr = await post(nc, "/v1/chat/completions", CHAT);
  ok(nr.status === 402 && nr.j?.error?.code === "x402_client_required" && fac.verifies === v2, "a payment fetch without its x402 client under a cap is refused before any payment");
  const ctl = await startProxy({ upstream: B, payFetch: bare, port: 0, maxPerCallUsd: "off" }); proxies.push(ctl);
  const cr = await post(ctl, "/v1/chat/completions", CHAT);
  ok(cr.status === 200 && fac.verifies === v2 + 1, `control: the same fetch with the caps off pays (${cr.status} ${JSON.stringify(cr.j).slice(0, 200)})`);
} catch (e) {
  failed++; console.error(`NOT OK - ${e.message}${srv ? `\n${srv.log().slice(-2000)}` : ""}`);
} finally {
  for (const p of proxies) await p.close().catch(() => {});
  await srv?.stop();
  facilitator.close(); upstream.close();
  rmSync(home, { recursive: true, force: true });
}
console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
