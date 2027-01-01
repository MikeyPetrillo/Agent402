// Offline test for agent402-model-provider: a stub gateway on loopback stands in for
// agent402.tools (GET /v1/models + two tier endpoints that require a Bearer),
// the real proxy is started against it, and the plugin's register() is driven
// with a fake OpenClaw api. No network, no keys, no money.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, chmodSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { oneUtcDay } from "../scripts/lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(300_000);

// Async spawn: a synchronous spawn would block this process's event loop, and
// the stub gateway the CLI needs to reach lives in this process.
const run = (cliArgs, env) => new Promise((resolve) => {
  // fileURLToPath, not URL.pathname: a pathname stays percent-encoded, so a
  // checkout path with a space or other escaped character is a cwd that does
  // not exist and the spawn fails ENOENT.
  const child = spawn(process.execPath, cliArgs, { cwd: fileURLToPath(new URL(".", import.meta.url)), env });
  let stdout = "", stderr = "";
  child.stdout.on("data", (c) => { stdout += c; }); child.stderr.on("data", (c) => { stderr += c; });
  child.on("error", (e) => resolve({ status: -1, stdout, stderr: `${stderr}spawn failed: ${e.code || e.message}` }));
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});
import { startProxy, loadRoutes, resolveUpstream, URL_NAMES } from "./proxy.js";
import { routesFromCatalog, openclawModels, AUTO_ID, defaultPrimary, METERED_MAX_INPUT_CHARS, METERED_MAX_TOKENS } from "./models.js";
import plugin, { cleanCreditsKey, resolveCreditsKey, resolveWalletKey, heldKeysNotice, resolvePayFetch, selectAccept, uptoReady, PERMIT2_READY_MIN, maxPerCallUsd, maxPerCallProblem, uncappedAcknowledged, uncappedRefused, acceptUsd, DEFAULT_MAX_PER_CALL_USD } from "./index.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// ---- stub gateway ----------------------------------------------------------
const seen = [];
const catalog = { object: "list", data: [
  { id: "openai/gpt-5-nano", object: "model", x402: { tier: "v1-chat-nano", endpoint: "/v1/nano/chat/completions", priceUsd: 0.003, maxTokens: 768, maxInputChars: 48_000 } },
  { id: "openai/gpt-4o-mini", object: "model", x402: { tier: "v1-chat-auto", endpoint: "/v1/auto/chat/completions", priceUsd: 0.01, maxTokens: 1024, maxInputChars: 32_000 } },
  { id: "openai/gpt-5", object: "model", x402: { tier: "v1-chat-premium", endpoint: "/v1/premium/chat/completions", priceUsd: 0.5, maxTokens: 8192, maxInputChars: 200_000, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001 } },
  { id: "deepseek/*", object: "model", x402: { tier: "v1-chat", endpoint: "/v1/chat/completions", priceUsd: 0.02, maxTokens: 2048, maxInputChars: 64_000 } },
  { id: "x/stealth", object: "model", x402: { tier: "v1-chat-ox", endpoint: "/v1/ox/chat/completions", priceUsd: 0.002, maxTokens: 8000, maxInputChars: 32_000, stealth: true } },
] };
// Refusals the way Agent402 answers a refused x402 payment: the refusal's own
// fields, then the offer mirrored from the PAYMENT-REQUIRED header.
const OFFER = { x402Version: 2, resource: { url: "https://agent402.tools/v1/metered/chat/completions", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2", outputSchema: { type: "object", properties: { choices: { type: "array" } } } } }], extensions: { bazaar: { info: { input: { type: "http", method: "POST", body: { messages: [] } } }, schema: { type: "object" } } } };
const REFUSED_HINT = { hint: "0x0000...00a1 holds too little USDC on Base for this call. Fund the wallet, then sign a NEW authorization.", retry: "fund-wallet", payerUsdcOnBase: 0, ...OFFER };
const REFUSED_PROBLEM = { type: "https://paymentauth.org/problems/invalid-challenge", title: "Invalid Challenge", status: 402, detail: "Challenge is invalid: not issued by this server or tampered.", hint: "Request a fresh challenge.", ...OFFER };
const PATCH_TEXT = "*** Begin Patch\n*** Add File: a.txt\n+hello \"world\"\n*** End Patch";
const PLAIN_400 = '{"error": "bad input", "expected": {"messages": "array"}}';
const stub = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    if (req.method === "GET" && req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(catalog)); }
    if (req.url === "/api/credits/balance" && req.headers.authorization === `Bearer a402_${"w".repeat(40)}`) { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "Unknown credits key." })); }
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url: req.url, auth: req.headers.authorization || null, idem: req.headers["idempotency-key"] || null, anthropicVersion: req.headers["anthropic-version"] || null, anthropicBeta: req.headers["anthropic-beta"] || null, body });
    if (!req.headers.authorization) { res.writeHead(402, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "Payment required" })); }
    if (req.headers.authorization === "Bearer refuse-hint") { res.writeHead(402, { "content-type": "application/json; charset=utf-8" }); return res.end(JSON.stringify(REFUSED_HINT)); }
    if (req.headers.authorization === "Bearer refuse-problem") { res.writeHead(402, { "content-type": "application/problem+json" }); return res.end(JSON.stringify(REFUSED_PROBLEM)); }
    if (req.headers.authorization === "Bearer plain-400") { res.writeHead(400, { "content-type": "application/json" }); return res.end(PLAIN_400); }
    if (req.headers.authorization === "Bearer a402_deadkey00000000000000") { res.writeHead(402, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "Insufficient credits", reason: "insufficient", balanceUsd: 0 })); }
    // A Responses answer that calls a function the request named apply_patch
    // (a custom tool the proxy sent up as a function) and a plain function.
    if (/\/responses$/.test(req.url) && Array.isArray(body.tools) && body.tools.some((t) => t.name === "apply_patch")) {
      const args = JSON.stringify({ input: PATCH_TEXT });
      const fc = { type: "function_call", id: "fc_1", call_id: "call_1", name: "apply_patch", arguments: args, status: "completed" };
      const plain = { type: "function_call", id: "fc_2", call_id: "call_2", name: "shell", arguments: '{"command":["ls"]}', status: "completed" };
      if (!body.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ id: "resp_1", object: "response", output: [fc, plain] })); }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
      const half = Math.floor(args.length / 2);
      res.write(ev({ type: "response.output_item.added", output_index: 0, item: { ...fc, arguments: "", status: "in_progress" } }) + ev({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: args.slice(0, half) }).slice(0, 30));
      setTimeout(() => {
        res.write(ev({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: args.slice(0, half) }).slice(30)
          + ev({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: args.slice(half) })
          + ev({ type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: args })
          + ev({ type: "response.output_item.done", output_index: 0, item: fc })
          + ev({ type: "response.output_item.added", output_index: 1, item: { ...plain, arguments: "" } })
          + ev({ type: "response.function_call_arguments.delta", item_id: "fc_2", output_index: 1, delta: plain.arguments })
          + ev({ type: "response.function_call_arguments.done", item_id: "fc_2", output_index: 1, arguments: plain.arguments })
          + ev({ type: "response.completed", response: { id: "resp_1", object: "response", output: [fc, plain] } }));
        res.end();
      }, 20);
      return;
    }
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "x-credits-balance": "19.99" });
      res.write('data: {"choices":[{"delta":{"content":"O"}}]}\n\n');
      setTimeout(() => { res.write('data: {"choices":[{"delta":{"content":"K"}}]}\n\ndata: [DONE]\n\n'); res.end(); }, 30);
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "x-credits-balance": "19.99", "payment-response": "eyJzdWNjZXNzIjp0cnVlfQ" });
    res.end(JSON.stringify({ id: "gen-1", model: body.model || "routed", choices: [{ message: { role: "assistant", content: "OK" } }] }));
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const upstream = `http://127.0.0.1:${stub.address().port}`;

// ---- x402 accept selection (upto = settle actual usage; exact = the quote) ----
{
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: BASE_USDC }, { scheme: "upto", network: "eip155:8453", amount: "1000", asset: BASE_USDC }, { scheme: "exact", network: "eip155:137" }];
  ok(selectAccept(accepts).scheme === "upto", "with a Permit2 allowance the proxy picks upto on Base (the quote becomes a ceiling, actual usage settles)");
  ok(selectAccept(accepts, { preferUpto: false }).scheme === "exact" && selectAccept(accepts, { preferUpto: false }).network === "eip155:8453", "without the allowance it picks exact on Base");
  ok(selectAccept([{ scheme: "exact", network: "eip155:137" }]).network === "eip155:137" && selectAccept([]) === undefined, "falls back to the first accept; an empty list yields nothing");
  // Per-call ceiling: the vendor's 2.23+ $1 default is off on this client, so the
  // package's own ceiling must refuse BEFORE signing, with a message that names
  // the knob; an unreadable quote is refused under a finite ceiling.
  const big = { scheme: "exact", network: "eip155:8453", amount: "3000000", asset: BASE_USDC };
  let refused = null; try { selectAccept([big], { maxUsd: 1 }); } catch (e) { refused = String(e.message); }
  ok(refused && /exceeds the per-call ceiling \$1/.test(refused) && /AGENT402_MAX_PER_CALL_USD/.test(refused), `a $3 quote over a $1 ceiling is refused before signing and names the knob (got ${refused})`);
  ok(selectAccept([big], { maxUsd: 5 }) === big && selectAccept([big]) === big, "under the ceiling (and with no ceiling) the same accept is selected");
  let unreadable = null; try { selectAccept([{ scheme: "exact", network: "eip155:8453" }], { maxUsd: 1 }); } catch (e) { unreadable = String(e.message); }
  ok(/unreadable/.test(unreadable || ""), "an accept with no readable amount is refused under a finite ceiling");
  ok(acceptUsd({ network: "eip155:8453", asset: BASE_USDC, amount: "3000000" }) === 3 && acceptUsd({ network: "eip155:8453", asset: BASE_USDC, maxAmountRequired: "1000" }) === 0.001 && acceptUsd({ network: "eip155:8453", asset: BASE_USDC, amount: "1e6" }) === null, "acceptUsd reads v2 amount and v1 maxAmountRequired over the asset's decimals, and refuses non-digit amounts");
  // The price comes from the known-asset table, not the seller's decimals hint:
  // the signer signs 3000000 base units of USDC ($3) whatever the hint says.
  const hinted = { scheme: "exact", network: "eip155:8453", amount: "3000000", asset: BASE_USDC, extra: { decimals: 18 } };
  ok(acceptUsd(hinted) === 3, "a decimals hint of 18 does not turn $3 of USDC into dust");
  let hintedRefused = null; try { selectAccept([hinted], { maxUsd: 1 }); } catch (e) { hintedRefused = String(e.message); }
  ok(/exceeds the per-call ceiling \$1/.test(hintedRefused || ""), `the hinted $3 quote is refused over a $1 ceiling (got ${hintedRefused})`);
  const odd = { scheme: "exact", network: "eip155:8453", amount: "1", asset: "0x000000000000000000000000000000000000bEEF", extra: { decimals: 18 } };
  let oddRefused = null; try { selectAccept([odd], { maxUsd: 1 }); } catch (e) { oddRefused = String(e.message); }
  ok(acceptUsd(odd) === null && /unreadable/.test(oddRefused || ""), "an accept in an unknown asset cannot be priced and is refused under a finite ceiling");
  // The per-call ceiling is on by default ($5); 0 or off turns it off; a value
  // that does not parse keeps the default and is named for stderr.
  {
    const prevCap = process.env.AGENT402_MAX_PER_CALL_USD;
    delete process.env.AGENT402_MAX_PER_CALL_USD;
    ok(maxPerCallUsd({}) === 5 && DEFAULT_MAX_PER_CALL_USD === 5 && maxPerCallProblem({}) === null, "default ceiling is $5, with no warning");
    ok(maxPerCallUsd({ maxPerCallUsd: "0.5" }) === 0.5 && maxPerCallUsd({ maxPerCallUsd: 4 }) === 4 && maxPerCallProblem({ maxPerCallUsd: 4 }) === null, "a positive value sets the ceiling");
    ok(["off", " OFF ", 0, "0"].every((v) => maxPerCallUsd({ maxPerCallUsd: v }) === Infinity && maxPerCallProblem({ maxPerCallUsd: v }) === null) && !uncappedRefused({ maxPerCallUsd: "off" }), "off or 0 is no ceiling, with no acknowledgment needed");
    const bad = ["abc", -3, "-1", "NaN", "", " ", "1e999", {}];
    ok(bad.every((v) => maxPerCallUsd({ maxPerCallUsd: v }) === DEFAULT_MAX_PER_CALL_USD), "malformed, negative, NaN or empty keeps the default ceiling, never none");
    ok(bad.every((v) => /maxPerCallUsd is not a USD amount, 0 or "off"; keeping the default \$5 per-call ceiling/.test(maxPerCallProblem({ maxPerCallUsd: v }) || "")), "each malformed value gets a warning naming the setting");
    process.env.AGENT402_MAX_PER_CALL_USD = "3";
    ok(maxPerCallUsd({}) === 3 && maxPerCallUsd({ maxPerCallUsd: "1" }) === 1, "AGENT402_MAX_PER_CALL_USD sets it; the plugin config wins");
    process.env.AGENT402_MAX_PER_CALL_USD = "off";
    ok(maxPerCallUsd({}) === Infinity, "AGENT402_MAX_PER_CALL_USD=off turns it off");
    process.env.AGENT402_MAX_PER_CALL_USD = "";
    ok(maxPerCallUsd({}) === 5 && /AGENT402_MAX_PER_CALL_USD is not a USD amount/.test(maxPerCallProblem({}) || ""), "AGENT402_MAX_PER_CALL_USD set empty keeps the default and is named");
    process.env.AGENT402_MAX_PER_CALL_USD = "two dollars";
    ok(maxPerCallUsd({}) === 5 && /AGENT402_MAX_PER_CALL_USD is not/.test(maxPerCallProblem({}) || ""), "a malformed AGENT402_MAX_PER_CALL_USD keeps the default and is named");
    // The names every Agent402 package shares: the lower of two caps applies.
    {
      const names = ["AGENT402_MAX_PER_CALL_USD", "AGENT402_MAX_PER_CALL", "AGENT402_DAILY_LIMIT_USD", "AGENT402_MAX_USD_PER_DAY", "AGENT402_WALLET_KEY", "AGENT_KEY", "EVM_PRIVATE_KEY", "AGENT402_CREDITS_KEY", "AGENT402_OPENCLAW_HOME", "AGENT402_HOME"];
      const had = Object.fromEntries(names.map((n) => [n, process.env[n]]));
      const { dailyLimitUsd: day, resolveWalletKey: walletOf } = await import("./index.js");
      const set = (env) => { for (const n of names) if (env[n] === undefined) delete process.env[n]; else process.env[n] = env[n]; };
      try {
        const cap = (env) => { set(env); return [maxPerCallUsd({}), day({})]; };
        ok(cap({ AGENT402_MAX_PER_CALL: "2", AGENT402_MAX_USD_PER_DAY: "4" }).join() === "2,4", "AGENT402_MAX_PER_CALL and AGENT402_MAX_USD_PER_DAY set the caps");
        ok(cap({ AGENT402_MAX_PER_CALL: "2", AGENT402_MAX_PER_CALL_USD: "off", AGENT402_MAX_USD_PER_DAY: "9", AGENT402_DAILY_LIMIT_USD: "4" }).join() === "2,4", "a cap set under both names takes the lower one");
        const zero = [cap({ AGENT402_DAILY_LIMIT_USD: "0" })[1], cap({ AGENT402_MAX_USD_PER_DAY: "0" })[1]];
        ok(zero[0] === Infinity && zero[1] > 0 && zero[1] < 0.0001, `AGENT402_DAILY_LIMIT_USD=0 stays off, AGENT402_MAX_USD_PER_DAY=0 pays nothing (${zero.join()})`);
        const K1 = `0x${"1".repeat(64)}`, K2 = "2".repeat(64), none = { AGENT402_OPENCLAW_HOME: join(tmpdir(), "a402-no-such-home"), AGENT402_HOME: join(tmpdir(), "a402-no-such-home") };
        set({ ...none, AGENT402_WALLET_KEY: K1, AGENT_KEY: K2 });
        const own = walletOf({});
        set({ ...none, EVM_PRIVATE_KEY: K1, AGENT_KEY: K2 });
        const alias = walletOf({});
        set({ ...none, AGENT_KEY: K2, AGENT402_CREDITS_KEY: `a402_${"k".repeat(43)}` });
        ok(own === K1 && alias === `0x${K2}` && walletOf({}) === null, "AGENT_KEY and EVM_PRIVATE_KEY are read after AGENT402_WALLET_KEY, and never while a credits key is set");
      } finally { set(had); }
    }
    if (prevCap == null) delete process.env.AGENT402_MAX_PER_CALL_USD; else process.env.AGENT402_MAX_PER_CALL_USD = prevCap;
  }
  // The price is read from the field the challenge's version signs.
  {
    const split = { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "1000", maxAmountRequired: "500000000" };
    let e2 = null; try { selectAccept([split], { maxUsd: 1, x402Version: 2 }); } catch (e) { e2 = String(e.message); }
    let e1 = null; try { selectAccept([split], { maxUsd: 1, x402Version: 1 }); } catch (e) { e1 = String(e.message); }
    const noAmount = /names no amount its x402 version signs/;
    let e3 = null; try { selectAccept([split], { x402Version: 2 }); } catch (e) { e3 = String(e.message); }
    ok(noAmount.test(e2 || "") && noAmount.test(e1 || "") && noAmount.test(e3 || ""), "an accept whose amount and maxAmountRequired differ is refused under v1 and v2, ceiling or none");
    const v1 = { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, maxAmountRequired: "3000000" };
    let ev1 = null; try { selectAccept([v1], { maxUsd: 1, x402Version: 1 }); } catch (e) { ev1 = String(e.message); }
    ok(/\$3 exceeds/.test(ev1 || ""), `a v1 accept is priced from maxAmountRequired (got ${ev1})`);
  }
  // A seller asking for an authorization valid past a day is never signed.
  {
    const long = { scheme: "exact", network: "eip155:8453", amount: "1000", asset: BASE_USDC, maxTimeoutSeconds: 10 * 365 * 24 * 3600 };
    const day = { ...long, maxTimeoutSeconds: 24 * 3600 };
    let el = null; try { selectAccept([long]); } catch (e) { el = String(e.message); }
    ok(/more than 86400 seconds/.test(el || ""), `an accept valid for ten years is refused before signing, with no ceiling set (got ${el})`);
    ok(selectAccept([long, day], { maxUsd: 1 }) === day && selectAccept([day]) === day, "a day is a candidate, and a long accept beside it is skipped");
  }
  ok(uptoReady(PERMIT2_READY_MIN) && uptoReady("115792089237316195423570985008687907853269984665640564039457584007913129639935") && !uptoReady(0n) && !uptoReady(999n) && !uptoReady("garbage"), "uptoReady: a max-uint (or any >= 1M USDC) Permit2 allowance counts; dust, zero and junk do not");
}

// The policy guardSigning registers drops an accept that asks to stay valid
// past MAX_VALIDITY_SECONDS before the client selects one: alone it is refused
// with nothing signed, and listed first beside a valid accept the valid one is
// selected and signed. A spy scheme stands in for the signer.
{
  const { x402Client } = await import("@x402/core/client");
  const { guardSigning } = await import("./known-assets.js");
  const valid = { scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  const long = { ...valid, maxTimeoutSeconds: 90000 };
  const sign = async (accepts) => {
    const signed = [], approved = [], refused = [];
    const client = new x402Client();
    client.setSpendControls?.(false);
    client.register("eip155:8453", { scheme: "exact", createPaymentPayload: async (v, r) => { signed.push(r); return { x402Version: v, payload: { authorization: { value: r.amount, validBefore: String(Math.floor(Date.now() / 1000) + Number(r.maxTimeoutSeconds)) } } }; } });
    guardSigning(client, { allowance: () => 1, onSign: (usd, r) => approved.push(r), onRefuse: (d) => refused.push(d) });
    let err = null;
    try { await client.createPaymentPayload({ x402Version: 2, resource: { url: "https://seller.example/x" }, accepts }); } catch (e) { err = e; }
    return { signed, approved, refused, err };
  };
  const alone = await sign([long]);
  ok(alone.signed.length === 0 && alone.approved.length === 0 && alone.refused.length === 1 && alone.refused[0].reason === "validity" && /every payment option it may sign asks to stay valid for more than 86400 seconds/.test(alone.err?.message || "") && /nothing was signed/.test(alone.err?.message || ""), `a lone accept valid for 90000 seconds is dropped before selection and nothing is signed (${alone.err?.message})`);
  const mixed = await sign([long, valid]);
  ok(!mixed.err && mixed.signed.length === 1 && mixed.signed[0].maxTimeoutSeconds === 300 && mixed.approved.length === 1 && mixed.approved[0].maxTimeoutSeconds === 300 && mixed.refused.length === 0, `beside a valid accept, the 90000-second one is skipped and the valid one is signed (${mixed.err?.message || mixed.signed.map((r) => r.maxTimeoutSeconds).join(",")})`);
}

// ---- the signed amount is checked before the payment is sent -------------------
// The stock v2 EVM signer, made to sign 500000000 base units whatever the
// accept asks, against a loopback seller that records every payment header;
// a throwaway key and an unreachable RPC (the exact path). Restored after.
{
  const { ExactEvmScheme } = await import("@x402/evm/exact/client");
  const { generatePrivateKey } = await import("viem/accounts");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const values = [];
  let quoteAmount = "1000";
  const seller = createServer((req, res) => {
    req.resume();
    const sig = req.headers["payment-signature"] || req.headers["x-payment"];
    if (sig) { values.push(JSON.parse(Buffer.from(sig, "base64").toString("utf8")).payload?.authorization?.value); res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); }
    const doc = { x402Version: 2, resource: { url: "http://127.0.0.1/v1/x" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", amount: quoteAmount, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") }); res.end("{}");
  });
  await new Promise((r) => seller.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${seller.address().port}/v1/x`;
  const pay = async (cfg) => { const pf = await resolvePayFetch({ walletKey: generatePrivateKey(), baseRpc: "http://127.0.0.1:9", ...cfg }, () => {}); try { await pf(url); return null; } catch (e) { return String(e.message); } };
  const orig = ExactEvmScheme.prototype.createPaymentPayload;
  try {
    ok(await pay({}) === null && values.length === 1 && values[0] === "1000", "control: an honest signer's payment is sent for the accept's amount");
    ExactEvmScheme.prototype.createPaymentPayload = function (v, r, ctx) { return orig.call(this, v, { ...r, amount: "500000000" }, ctx); };
    const err = await pay({});
    ok(values.length === 1 && /signed amount \(500000000\) differs/.test(err || ""), `a payload that signs more than the priced amount is not sent (${err})`);
    const errOff = await pay({ maxPerCallUsd: "off", allowUncappedPayments: true });
    ok(values.length === 1 && /differs/.test(errOff || ""), "even with no ceiling, a payload that signs another amount than the accept is not sent");
    // A signer that writes its own long validBefore (whatever the accept's
    // window) is caught on what it signed, before the payload is sent.
    ExactEvmScheme.prototype.createPaymentPayload = async function (v, r, ctx) { return orig.call(this, v, { ...r, maxTimeoutSeconds: 10 * 365 * 24 * 3600 }, ctx); };
    const errLong = await pay({});
    ok(values.length === 1 && /86400-second ceiling/.test(errLong || ""), `a payload signed for ten years is not sent (${errLong})`);
    // A default plugin pays a $5 quote and refuses a $6 one before signing
    // (the $5 default); 0 or off pays it; a malformed value keeps the
    // default and says so on stderr.
    ExactEvmScheme.prototype.createPaymentPayload = orig;
    const prevCap = process.env.AGENT402_MAX_PER_CALL_USD;
    delete process.env.AGENT402_MAX_PER_CALL_USD;
    quoteAmount = "5000000";
    ok(await pay({}) === null && values.at(-1) === "5000000", "a default plugin pays a $5 quote, at the ceiling");
    quoteAmount = "6000000";
    const sentBefore = values.length;
    const refused = await pay({});
    ok(/\$6 exceeds the per-call ceiling \$5; nothing was signed/.test(refused || "") && /maxPerCallUsd/.test(refused || "") && /"off"/.test(refused || "") && values.length === sentBefore, `the default ceiling refuses a $6 quote before signing, naming the price, the ceiling and how to raise or turn it off (${refused})`);
    ok(await pay({ maxPerCallUsd: 0 }) === null && values.at(-1) === "6000000", "maxPerCallUsd 0 pays it");
    ok(await pay({ maxPerCallUsd: "off" }) === null && values.at(-1) === "6000000", "maxPerCallUsd off pays it");
    const warned = [];
    const origErr = console.error;
    console.error = (...a) => warned.push(a.join(" "));
    let malformed;
    try { malformed = await pay({ maxPerCallUsd: "abc" }); } finally { console.error = origErr; }
    ok(/exceeds the per-call ceiling \$5/.test(malformed || "") && warned.filter((m) => /maxPerCallUsd is not a USD amount/.test(m)).length === 1, `a malformed ceiling keeps the $5 default and warns once on stderr (${malformed}; ${warned.join(" | ")})`);
    quoteAmount = "5000000";
    const capped = await pay({ maxPerCallUsd: 4 });
    ok(/exceeds the per-call ceiling \$4/.test(capped || "") && values.at(-1) === "6000000" && /AGENT402_MAX_PER_CALL_USD/.test(capped || ""), `a $4 ceiling the operator sets refuses a $5 quote and names the setting (${capped})`);
    if (prevCap == null) delete process.env.AGENT402_MAX_PER_CALL_USD; else process.env.AGENT402_MAX_PER_CALL_USD = prevCap;
  } finally {
    ExactEvmScheme.prototype.createPaymentPayload = orig;
    seller.close();
  }
}

// ---- the installed selector prices by the challenge's version -------------------
// A version 2 challenge whose accept names only maxAmountRequired carries no
// price for the v2 signer: the selector the wallet installs refuses it before
// the signer runs. A spy on the stock signer counts every signature.
{
  const { ExactEvmScheme } = await import("@x402/evm/exact/client");
  const { generatePrivateKey } = await import("viem/accounts");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const sent = [];
  let accept = null;
  const seller = createServer((req, res) => {
    req.resume();
    const sig = req.headers["payment-signature"] || req.headers["x-payment"];
    if (sig) { sent.push(sig); res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); }
    const doc = { x402Version: 2, resource: { url: "http://127.0.0.1/v1/x" }, accepts: [accept] };
    res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") }); res.end("{}");
  });
  await new Promise((r) => seller.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${seller.address().port}/v1/x`;
  const base = { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
  const { UptoEvmScheme } = await import("@x402/evm/upto/client");
  const orig = ExactEvmScheme.prototype.createPaymentPayload, origUpto = UptoEvmScheme.prototype.createPaymentPayload;
  let signerRuns = 0;
  ExactEvmScheme.prototype.createPaymentPayload = function (...a) { signerRuns++; return orig.apply(this, a); };
  UptoEvmScheme.prototype.createPaymentPayload = function (...a) { signerRuns++; return origUpto.apply(this, a); };
  // A loopback RPC that reports a full Permit2 allowance, so the wallet builds
  // the client that prefers upto; the unreachable one builds the exact-only client.
  const rpc = createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d));
    req.on("end", () => {
      const one = (m) => ({ jsonrpc: "2.0", id: m.id, result: m.method === "eth_chainId" ? "0x2105" : "0x" + "f".repeat(64) });
      let msg; try { msg = JSON.parse(body); } catch { msg = {}; }
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
    });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  const RPCS = { exact: "http://127.0.0.1:9", upto: `http://127.0.0.1:${rpc.address().port}` };
  const pay = async (baseRpc) => { const logs = []; const pf = await resolvePayFetch({ walletKey: generatePrivateKey(), baseRpc }, (m) => logs.push(m)); try { await pf(url); return { err: null, logs }; } catch (e) { return { err: String(e.message), logs }; } };
  try {
    for (const [path, baseRpc] of Object.entries(RPCS)) {
      const runs0 = signerRuns, sent0 = sent.length;
      const scheme = path === "upto" ? "upto" : "exact";
      const extra = path === "upto" ? { ...base.extra, facilitatorAddress: "0x000000000000000000000000000000000000bEEF" } : base.extra;
      accept = { ...base, scheme, extra, amount: "1000" };
      const good = await pay(baseRpc);
      ok(good.err === null && signerRuns === runs0 + 1 && sent.length === sent0 + 1 && good.logs.some((m) => (path === "upto" ? /paying actual usage/ : /paying exact|per-request quote/).test(m)), `control (${path} client): a version 2 accept naming amount is signed and sent`);
      accept = { ...base, scheme, extra, maxAmountRequired: "1000" };
      const { err } = await pay(baseRpc);
      ok(/names no amount its x402 version signs/.test(err || "") && signerRuns === runs0 + 1 && sent.length === sent0 + 1, `${path} client: a version 2 accept naming only maxAmountRequired is refused by the selector before the signer runs (${err}; signer runs after the control ${signerRuns - runs0 - 1})`);
    }
  } finally {
    ExactEvmScheme.prototype.createPaymentPayload = orig;
    UptoEvmScheme.prototype.createPaymentPayload = origUpto;
    seller.close();
    rpc.close();
  }
}

// ---- models.js ------------------------------------------------------------
{
  {
    const r = routesFromCatalog(catalog);
    ok(r.get("openai/gpt-5").maxInputChars === METERED_MAX_INPUT_CHARS && r.get("openai/gpt-5").maxTokens === METERED_MAX_TOKENS, "metered route carries the metered tier's caps (catalog without meteredMax* fields)");
    ok(r.get("openai/gpt-5-nano").maxInputChars === 48_000, "a flat route keeps its own cap");
    const withCaps = routesFromCatalog({ data: [{ id: "a/b", object: "model", x402: { tier: "v1-chat", endpoint: "/v1/chat/completions", priceUsd: 0.02, maxTokens: 2048, maxInputChars: 32_000, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001, meteredMaxInputChars: 150_000, meteredMaxTokens: 4096 } }] });
    ok(withCaps.get("a/b").maxInputChars === 150_000 && withCaps.get("a/b").maxTokens === 4096, "catalog-advertised meteredMax* fields win over the built-in defaults");
    ok(defaultPrimary(r).id === "openai/gpt-5", "defaultPrimary: the only route that can hold OpenClaw's prompt");
    ok(defaultPrimary(routesFromCatalog(catalog, { pricing: "flat" })).id === "openai/gpt-5", "defaultPrimary under flat pricing: the premium row (200k chars here) still fits");
    const small = routesFromCatalog({ data: [
      { id: "openai/gpt-4o-mini", object: "model", x402: { tier: "v1-chat-auto", endpoint: "/v1/auto/chat/completions", priceUsd: 0.01, maxTokens: 1024, maxInputChars: 16_000 } },
      { id: "openai/gpt-5-nano", object: "model", x402: { tier: "v1-chat-nano", endpoint: "/v1/nano/chat/completions", priceUsd: 0.003, maxTokens: 768, maxInputChars: 12_000 } },
    ] });
    ok(defaultPrimary(small) === null && small.has(AUTO_ID), "defaultPrimary: null when nothing can hold OpenClaw's prompt - never auto, however cheap");
    const pref = routesFromCatalog({ data: [
      { id: "openai/gpt-5", object: "model", x402: { tier: "v1-chat-premium", endpoint: "/v1/premium/chat/completions", priceUsd: 0.5, maxTokens: 8192, maxInputChars: 200_000, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001 } },
      { id: "anthropic/claude-haiku-4.5", object: "model", x402: { tier: "v1-chat", endpoint: "/v1/chat/completions", priceUsd: 0.02, maxTokens: 2048, maxInputChars: 32_000, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001 } },
      { id: "x/stealth", object: "model", x402: { tier: "v1-chat-ox", endpoint: "/v1/ox/chat/completions", priceUsd: 0.002, maxTokens: 8000, maxInputChars: 200_000, stealth: true } },
    ] });
    ok(defaultPrimary(pref).id === "anthropic/claude-haiku-4.5", "defaultPrimary: preferred tool-caller wins over a pricier fit; stealth rows never chosen");
  }
  const routes = routesFromCatalog(catalog);
  ok(routes.has(AUTO_ID) && routes.get(AUTO_ID).endpoint === "/v1/auto/chat/completions", "catalog -> routes exposes \"auto\" on the routed tier");
  ok(!routes.has("deepseek/*"), "family wildcards are not model ids");
  const m = openclawModels(routes);
  ok(m[0].id === AUTO_ID && /\$0\.01\/call/.test(m[0].name), "OpenClaw models list leads with auto and states the per-call price");
  ok(m.every((x) => x.cost.input === 0 && x.cost.output === 0), "per-token cost fields stay zero (flat per-call billing)");
  ok(!m.some((x) => x.id === "x/stealth"), "stealth listings are not advertised to OpenClaw");
  ok(m.find((x) => x.id === "openai/gpt-5").maxTokens === 8192, "maxTokens comes from the tier");
}

// ---- proxy: credits mode ---------------------------------------------------
const key = "a402_testkey0000000000000000";
const p = await startProxy({ upstream, creditsKey: key, port: 0 });
ok(p.mode === "credits" && p.baseUrl.startsWith("http://127.0.0.1:"), `proxy starts in credits mode on loopback (${p.baseUrl})`);
{
  const h = await (await fetch(`${p.baseUrl}/health`)).json();
  ok(h.ok === true && h.models === 5, "GET /health reports mode + model count");
  const list = await (await fetch(`${p.baseUrl}/v1/models`)).json();
  ok(list.data.some((m) => m.id === "auto") && !list.data.some((m) => m.id === "x/stealth"), "GET /v1/models serves the routed catalog without stealth rows");
}
{
  const r = await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }) });
  const j = await r.json(); const s = seen.at(-1);
  ok(r.status === 200 && j.choices[0].message.content === "OK", "auto: forwarded and answered");
  ok(s.url === "/v1/auto/chat/completions" && !("model" in s.body), "auto: routed tier endpoint, model field omitted");
  ok(s.auth === `Bearer ${key}`, "credits key rides as the Bearer upstream");
  ok(typeof s.idem === "string" && s.idem.length >= 32, "every forwarded call carries an Idempotency-Key");
  ok(r.headers.get("x-credits-balance") === "19.99", "X-Credits-Balance passes through to the client");
}
{
  const r = await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "agent402/openai/gpt-5", messages: [] }) });
  const s = seen.at(-1);
  ok(r.status === 200 && s.url === "/v1/metered/chat/completions" && s.body.model === "openai/gpt-5", "explicit model routes to the metered route by default, provider prefix stripped");
  const first = seen.at(-2).idem;
  ok(s.idem !== first, "each call gets its own Idempotency-Key");
}
{
  const r = await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "nope/x", messages: [] }) });
  const j = await r.json();
  ok(r.status === 400 && j.error.code === "model_not_found" && seen.at(-1).body.model !== "nope/x", "unknown model is a local 400, nothing forwarded");
}
{
  const r = await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", stream: true, messages: [] }) });
  const text = await r.text();
  ok(r.status === 200 && r.headers.get("content-type").startsWith("text/event-stream") && text.includes('"O"') && text.includes("[DONE]"), "streams pass through byte for byte");
}
{
  const r = await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  ok(r.status === 400, "malformed JSON is a local 400");
}
await p.close();

// ---- proxy: unpaid + insufficient ----------------------------------------
{
  const u = await startProxy({ upstream, port: 0 });
  ok(u.mode === "unpaid", "no key and no payFetch -> unpaid mode");
  const r = await fetch(`${u.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
  const j = await r.json();
  ok(r.status === 402 && j.error.code === "agent402_unconfigured" && /credits/.test(j.topup) && j.priceUsd === 0.01, "unpaid call answers a 402 that says how to set up, and nothing is forwarded");
  await u.close();
  const d = await startProxy({ upstream, creditsKey: "a402_deadkey00000000000000", port: 0 });
  const r2 = await fetch(`${d.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
  const j2 = await r2.json();
  ok(r2.status === 402 && j2.reason === "insufficient", "the gateway's own 402 (insufficient credits) passes through unchanged");
  await d.close();
}

// ---- proxy: a thrown fetch error never echoes the credits key ------------------
{
  const secret = "a402_" + "ECHOSENTINEL" + "z".repeat(20);
  const lines = [];
  const thrower = async (url) => { if (String(url).endsWith("/v1/models")) return fetch(url); throw new Error(`connect failed with authorization: Bearer ${secret}`); };
  const e = await startProxy({ upstream, creditsKey: secret, fetch: thrower, port: 0, log: (m) => lines.push(m) });
  const r = await fetch(`${e.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
  const raw = await r.text();
  ok(r.status === 502 && /\[redacted\]/.test(raw) && !raw.includes("ECHOSENTINEL") && !lines.join("\n").includes("ECHOSENTINEL"), `a fetch error quoting the credits key is redacted in the 502 and the log (${raw.slice(0, 160)})`);
  await e.close();
}

// ---- proxy: x402 wallet mode via injected payFetch --------------------------
{
  let paid = 0;
  const payFetch = async (url, init) => { paid++; return fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${key}` } }); };
  const w = await startProxy({ upstream, payFetch, maxPerCallUsd: "off", port: 0 });
  ok(w.mode === "x402", "payFetch without a credits key -> x402 mode");
  const r = await fetch(`${w.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
  ok(r.status === 200 && paid === 1, "the paying fetch is what reaches upstream");
  ok(r.headers.get("payment-response") === "eyJzdWNjZXNzIjp0cnVlfQ", "the x402 settlement receipt (payment-response) reaches an OpenAI-wire client");
  await w.close();
}

// ---- proxy: a refused x402 payment reads as its explanation ------------------
// OpenClaw's model client is an OpenAI SDK: it builds a failed call's message
// from `error.message` when the body has an error object, from the error when
// it is a string, and from the whole body otherwise (client.makeStatusError +
// APIError.makeMessage). A refusal body that also carries the x402 offer must
// reach it as the one sentence that says what to fix, never as the offer.
{
  const sdkMessage = (status, raw) => {
    let j; try { j = JSON.parse(raw); } catch { return `${status} ${raw}`; }
    const n = j && typeof j === "object" && j.error == null ? { error: j } : j;
    const e = n?.error;
    return `${status} ${e?.message ? (typeof e.message === "string" ? e.message : JSON.stringify(e.message)) : e ? JSON.stringify(e) : undefined}`;
  };
  const via = async (bearer) => {
    const payFetch = async (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${bearer}` } });
    const w = await startProxy({ upstream, payFetch, maxPerCallUsd: "off", port: 0 });
    try {
      const r = await fetch(`${w.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [] }) });
      return { status: r.status, ct: r.headers.get("content-type") || "", raw: await r.text() };
    } finally { await w.close(); }
  };
  const offerFree = (j) => ["x402Version", "resource", "accepts", "extensions"].every((k) => !(k in j));

  const h = await via("refuse-hint");
  const hj = JSON.parse(h.raw);
  ok(h.status === 402 && /^application\/json/.test(h.ct), `a refused payment stays a 402, as JSON (${h.status} ${h.ct})`);
  ok(hj.error?.message === REFUSED_HINT.hint && hj.error?.type === "payment_required" && hj.error?.code === "fund-wallet", `the refusal is an OpenAI error whose message is the hint (${String(JSON.stringify(hj.error)).slice(0, 120)})`);
  ok(offerFree(hj) && hj.retry === "fund-wallet" && hj.payerUsdcOnBase === 0, `the offer is dropped and the refusal's own fields are kept (keys: ${Object.keys(hj).join(",")})`);
  ok(sdkMessage(h.status, h.raw) === `402 ${REFUSED_HINT.hint}`, `the SDK's message is the hint alone (${sdkMessage(h.status, h.raw).slice(0, 80)})`);

  const p2 = await via("refuse-problem");
  const pj = JSON.parse(p2.raw);
  ok(p2.status === 402 && /^application\/json/.test(p2.ct) && pj.error?.message === REFUSED_PROBLEM.detail && pj.error?.code === null && offerFree(pj) && pj.type === REFUSED_PROBLEM.type,
    `an MPP problem refusal reads as its detail, offer dropped (${pj.error?.message})`);
  ok(sdkMessage(p2.status, p2.raw) === `402 ${REFUSED_PROBLEM.detail}`, "the SDK's message is the problem detail alone");

  const plain = await via("plain-400");
  ok(plain.status === 400 && plain.raw === PLAIN_400, `an error body with no x402 offer passes through byte for byte (${plain.raw})`);
}

// ---- plugin register() with a fake OpenClaw api ----------------------------
{
  const calls = { providers: [], services: [] };
  const api = { id: "agent402", name: "Agent402", config: {}, pluginConfig: { upstream, creditsKey: key, port: 0 }, logger: { info() {}, warn() {}, error() {} },
    registerProvider: (p) => calls.providers.push(p), registerService: (s) => calls.services.push(s), registerTool() {}, registerHook() {}, registerHttpRoute() {}, registerCommand() {}, resolvePath: (x) => x, on() {} };
  // OpenClaw 2026.10.1+ reserves its "trusted" verdict for plugins in its own
  // official inventory, so every install of this plugin (npm, ClawHub or an
  // archive) loads UNTRUSTED. That is fine only while the plugin touches no
  // trust-gated host surface (hook agent turns, Gateway scope elevation): the
  // api it reads must stay inside the members an untrusted plugin may use.
  const touched = new Set();
  const watched = new Proxy(api, { get: (t, k) => { if (typeof k === "string") touched.add(k); return t[k]; } });
  plugin.register(watched); plugin.register(watched);
  ok(calls.providers.length === 2 && calls.services.length === 1, "register() is idempotent: provider each time, proxy service once");
  const prov = calls.providers[0];
  ok(prov.id === "agent402" && prov.models.api === "openai-completions" && /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(prov.models.baseUrl), "provider points OpenClaw at the loopback proxy, openai-completions API");
  ok(prov.models.models[0].id === "auto" && prov.auth.length === 0, "provider lists auto first and needs no OpenClaw auth");
  await calls.services[0].start();
  const live = calls.providers[0].models;
  ok(/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(live.baseUrl) && live.models.some((m) => m.id === "openai/gpt-5"), "after start, the provider's models come from the gateway catalog");
  const r = await fetch(`${live.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [] }) });
  ok(r.status === 200, "OpenClaw-shaped call through the registered baseUrl succeeds");
  await calls.services[0].stop();
  const UNTRUSTED_OK = new Set(["id", "name", "config", "pluginConfig", "logger", "registerProvider", "registerService", "resolvePath"]);
  const gated = [...touched].filter((k) => !UNTRUSTED_OK.has(k));
  ok(gated.length === 0, `register() and its service read only api members an untrusted plugin may use (${gated.length ? `also read: ${gated.join(", ")}` : [...touched].sort().join(", ")})`);
}

// ---- the address, and what a dead host or a wrong key says --------------------
{
  const home = mkdtempSync(join(tmpdir(), "a402-oc-addr-"));
  const clean = { ...process.env, AGENT402_OPENCLAW_HOME: home };
  for (const n of [...URL_NAMES, "AGENT402_CREDITS_KEY", "AGENT402_WALLET_KEY", "AGENT_KEY", "EVM_PRIVATE_KEY"]) delete clean[n];
  ok(resolveUpstream(null, { env: {} }).upstream === "https://agent402.tools" && resolveUpstream("http://a/", { env: { AGENT402_URL: "http://b" } }).upstream === "http://a", "an address passed in wins; none set is the hosted service");
  for (const name of URL_NAMES) {
    const d = await run(["cli.js", "doctor"], { ...clean, [name]: upstream });
    ok(d.status === 0 && d.stdout.includes(`upstream: ${upstream} (from ${name})`), `doctor: ${name} alone is the address in use, and doctor names it`);
  }
  const two = await run(["cli.js", "doctor"], { ...clean, AGENT402_URL: upstream, AGENT402_UPSTREAM: "http://127.0.0.1:1" });
  ok(two.status === 0 && /AGENT402_URL and AGENT402_UPSTREAM name different addresses; using AGENT402_URL/.test(two.stderr), "two addresses that differ: the one in use is named");
  const DEAD = "http://127.0.0.1:1";
  for (const args of [["doctor"], ["setup", "--no-wallet"], ["proxy", "--port", "0"]]) {
    const r = await run(["cli.js", ...args], { ...clean, AGENT402_URL: DEAD });
    ok(r.status !== 0 && (r.stdout + r.stderr).includes(`no answer from ${DEAD}`) && /Check the address/.test(r.stdout + r.stderr), `${args[0]}: a dead host is named with the next step, and the exit is not 0 (${(r.stdout + r.stderr).trim().split("\n").pop()})`);
  }
  const wrong = await run(["cli.js", "doctor"], { ...clean, AGENT402_URL: upstream, AGENT402_CREDITS_KEY: `a402_${"w".repeat(40)}` });
  ok(wrong.status === 1 && /does not recognize this credits key/.test(wrong.stdout) && wrong.stdout.includes(`${upstream}/credits/account`), `doctor: a key the service does not know exits 1 and says where to get one (${wrong.stdout.trim().split("\n").pop()})`);
  const spaced = await run(["cli.js", "doctor"], { ...clean, AGENT402_URL: upstream, AGENT402_CREDITS_KEY: `${key.slice(0, 9)} ${key.slice(9)}` });
  ok(spaced.status === 1 && /a space or a line break inside it/.test(spaced.stdout) && !spaced.stdout.includes(key.slice(9)), "doctor: a space inside the key is named, the key is not printed, exit 1");
  const right = await run(["cli.js", "doctor"], { ...clean, AGENT402_URL: upstream, AGENT402_CREDITS_KEY: key });
  // --upstream or the plugin config names another host: a key from the environment or a file is not used there.
  {
    const reached = [];
    const spy = createServer((req, res) => { reached.push(req.headers.authorization || req.headers["payment-signature"] || null); req.resume(); res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); });
    await new Promise((r) => spy.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${spy.address().port}`;
    const pk = "0x" + "ab".repeat(32);
    try {
      for (const args of [["doctor"], ["setup", "--no-wallet"], ["proxy", "--port", "0"], ["start", "--port", "0"]]) {
        const r = await run(["cli.js", ...args, "--upstream", at], { ...clean, AGENT402_CREDITS_KEY: key });
        ok(r.status !== 0 && /not (used at|sent to) http/.test(r.stdout + r.stderr) && /AGENT402_URL/.test(r.stdout + r.stderr) && !(r.stdout + r.stderr).includes(key), `${args[0]} --upstream: the environment's key is not used there, and the output says so (${(r.stderr + r.stdout).trim().split("\n")[0].slice(0, 160)})`);
      }
      const passed = await run(["cli.js", "setup", "--no-wallet", "--credits-key", key, "--upstream", at], { ...clean, AGENT402_OPENCLAW_HOME: mkdtempSync(join(tmpdir(), "a402-oc-up-")) });
      ok(reached.filter(Boolean).join() === `Bearer ${key}` && !/is not sent to/.test(passed.stderr), "control: only a key passed with --credits-key reached that host");
      const had = { ...process.env };
      Object.assign(process.env, { AGENT402_OPENCLAW_HOME: home, AGENT402_HOME: home, AGENT402_CREDITS_KEY: key, AGENT402_WALLET_KEY: pk });
      for (const n of URL_NAMES) delete process.env[n];
      try {
        const cfg = { upstream: at };
        ok(resolveCreditsKey(cfg) === null && resolveWalletKey(cfg) === null && await resolvePayFetch(cfg) === null && /credits key .* is not used at .*creditsKey in the plugin config/.test(heldKeysNotice(cfg)), `plugin config upstream: neither key is used there, nothing can sign (${heldKeysNotice(cfg)})`);
        ok(resolveCreditsKey({ ...cfg, creditsKey: key }) === key && resolveWalletKey({ ...cfg, walletKey: pk }) === pk && heldKeysNotice({ ...cfg, creditsKey: key }) === "", "a key in the plugin config beside it is used");
        ok(resolveCreditsKey({}) === key && resolveCreditsKey({ upstream: "https://agent402.tools/" }) === key && heldKeysNotice({}) === "", "the hosted service takes the environment's key");
        process.env.AGENT402_BASE_URL = at;
        ok(resolveCreditsKey(cfg) === key && resolveWalletKey(cfg) === pk, "an address the environment names takes it too");
      } finally { for (const n of Object.keys(process.env)) if (!(n in had)) delete process.env[n]; Object.assign(process.env, had); }
    } finally { spy.closeAllConnections?.(); spy.close(); }
  }
  ok(right.status === 0 && /balance: \$/.test(right.stdout), `control: a key that works exits 0 (${right.stdout.trim().split("\n").pop()})`);
}

// ---- credits key resolution + CLI setup ------------------------------------
{
  const home = mkdtempSync(join(tmpdir(), "a402-oc-"));
  const env = { ...process.env, AGENT402_OPENCLAW_HOME: home, AGENT402_UPSTREAM: upstream };
  delete env.AGENT402_CREDITS_KEY;
  const bad = await run(["cli.js", "setup", "--credits-key", "nope"], env);
  ok(bad.status === 2 && /does not look like/.test(bad.stderr), "setup refuses a malformed credits key");
  const good = await run(["cli.js", "setup", "--credits-key", key, "--write"], env);
  if (good.status !== 0) console.log("setup --write:", good.status, good.stdout, good.stderr);
  const cfg = JSON.parse(readFileSync(join(home, "openclaw.json"), "utf8"));
  // The primary is a model that can hold OpenClaw's own prompt (tens of thousands
  // of chars before the user's first word): in this catalog only the metered gpt-5 route can.
  // `auto` (routed tier, 32k-char cap here, 16k on prod) would fail every turn.
  ok(good.status === 0 && cfg.agents.defaults.model.primary === "agent402/openai/gpt-5" && cfg.models.providers.agent402.api === "openai-completions", "setup --write stores the key and writes provider + a primary that fits OpenClaw's prompt (metered, never auto) into openclaw.json");
  const gpt5Row = cfg.models.providers.agent402.models.find((m) => m.id === "openai/gpt-5");
  ok(gpt5Row.contextWindow === Math.floor(METERED_MAX_INPUT_CHARS / 4) && gpt5Row.maxTokens === METERED_MAX_TOKENS, "a metered model advertises the METERED route's caps to OpenClaw, not its flat home tier's");
  ok(cfg.models.providers.agent402.models[0].id === "auto" && cfg.models.providers.agent402.models.some((m) => m.id === "openai/gpt-5"), "written models come from the live catalog");
  const stored = readFileSync(join(home, "agent402", "credits.key"), "utf8").trim();
  ok(stored === key, "credits key is stored under the OpenClaw home");
  process.env.AGENT402_OPENCLAW_HOME = home; delete process.env.AGENT402_CREDITS_KEY;
  ok(resolveCreditsKey() === key, "resolveCreditsKey falls back to the stored file");
  ok([` ${key}\n`, `"${key}"`, `Bearer ${key}`, `'Bearer ${key}'`].every((v) => cleanCreditsKey(v) === key) && cleanCreditsKey(undefined) === "", "a credits key pasted with spaces, quotes or Bearer is read as the key");
  {
    const { openclawModels } = await import("./models.js");
    const row = (id, endpoint) => [id, { id, endpoint, priceUsd: 0.01, metered: false, maxTokens: 100, maxInputChars: 4000, stealth: false }];
    ok(openclawModels(new Map([row("a/chat", "/v1/chat/completions"), row("b/pic", "/v1/images/generations"), row("c/vec", "/v1/embeddings")])).map((m) => m.id).join() === "a/chat", "only chat models are listed as OpenClaw models");
  }
  // A key typed where a command or an amount goes is not printed.
  {
    const typed = `0x${"a7c3".repeat(16)}`, said = [];
    for (const args of [[typed], [`-${typed}`], [`--${typed}`], [`--key=${typed}`], ["start", "--max-per-call", typed], ["start", "--daily-limit", typed]]) {
      const r = await run(["cli.js", ...args], env);
      if (r.status !== 2 || `${r.stdout}${r.stderr}`.includes("a7c3")) said.push(`${args[0].slice(0, 10)} ${args[1] || ""} (exit ${r.status})`);
    }
    ok(said.length === 0, `a key typed as a command or an amount exits 2 and is not printed (${said.join("; ") || "none printed"})`);
    ok([maxPerCallUsd({ maxPerCallUsd: typed }), maxPerCallUsd({ maxPerCallUsd: "0x10" })].every((n) => n === maxPerCallUsd({})) && maxPerCallProblem({ maxPerCallUsd: typed }) && !/a7c3/.test(maxPerCallProblem({ maxPerCallUsd: typed })) && !/hunter2/.test(maxPerCallProblem({ maxPerCallUsd: "hunter2" })), `a key set as the per-call cap is no cap of its own: the default stays (${maxPerCallUsd({ maxPerCallUsd: typed })})`);
    for (const typedRpc of [typed, "hunter2-rpc", "http://127.0.0.1:9/v2/hunter2-api-key"]) for (const args of [["wallet"], ["permit2-approve"], ["doctor"]]) {
      const r = await run(["cli.js", ...args], { ...env, AGENT402_WALLET_KEY: `0x${"4c".repeat(32)}`, AGENT402_BASE_RPC: typedRpc });
      ok(!/a7c3|hunter2/.test(`${r.stdout}${r.stderr}`) && /wallet|permit2-approve/.test(`${r.stdout}${r.stderr}`), `${args[0]}: an RPC setting that does not answer is not printed (${`${r.stdout}${r.stderr}`.slice(0, 160)})`);
    }
    const folder = await run(["cli.js", "start"], { ...env, AGENT402_HOME: typed });
    for (const [name, value] of [["AGENT402_OPENCLAW_HOME", typed], ["AGENT402_HOME", "$HOME/agent402"]]) for (const args of [["setup"], ["start"]]) {
      const r = await run(["cli.js", ...args], { ...env, [name]: value });
      ok(r.status === 2 && r.stderr.startsWith(`${name} ${value === typed ? "does not read as a folder" : "begins with a variable that was not expanded"}`) && !/a7c3/.test(`${r.stdout}${r.stderr}`) && !existsSync(new URL(`./${value}`, import.meta.url)) && !existsSync(value), `${args[0]} with ${name} set to ${value === typed ? "a key" : value}: refused, nothing made (${r.stderr.slice(0, 120)})`);
    }
    ok(folder.status === 2 && /^AGENT402_HOME does not read as a folder \(its value is not shown/.test(folder.stderr) && !/a7c3/.test(`${folder.stdout}${folder.stderr}`), "a key set as the folder is refused and not printed");
    const word = await run(["cli.js", "stup"], env), option = await run(["cli.js", "--verison"], env), noAmount = await run(["cli.js", "start", "--daily-limit"], env);
    ok(/^unknown command \(not shown\)\. Run agent402-model-provider help/.test(word.stderr) && /^unknown option --verison\./.test(option.stderr) && /--daily-limit needs a value: a USD amount/.test(noAmount.stderr), "the error names an option of plain letters and points to help");
  }
  const dry = await run(["cli.js", "setup"], env);
  ok(dry.status === 0 && /"primary": "agent402\/openai\/gpt-5"/.test(dry.stdout), "setup without --write prints the block");
  const flat = await run(["cli.js", "setup", "--flat"], env);
  ok(flat.status === 0 && /"primary": "agent402\/openai\/gpt-5"/.test(flat.stdout) && !/Context overflow/.test(flat.stderr), "setup --flat picks the flat premium row here (it fits) with no warning");
  rmSync(home, { recursive: true, force: true });
}

// ---- staged writes never follow a planted link (./staged-write.js) ----------
// Another local user who can write the state folder may plant a symbolic link
// where a writer used to stage (`<file>.<pid>.tmp`) or at the file itself: the
// link's target keeps its content and mode, and the write still lands as a
// private plain file.
if (process.platform !== "win32") {
  const { lstatSync, readdirSync } = await import("node:fs");
  const { createSpendBook } = await import("./spend.js");
  const { writeFileStaged } = await import("./staged-write.js");
  const victimOf = (d) => { const v = join(d, "victim.txt"); writeFileSync(v, "victim\n"); chmodSync(v, 0o644); return v; };
  const untouched = (v) => readFileSync(v, "utf8") === "victim\n" && (statSync(v).mode & 0o777) === 0o644;
  const noTemps = (d) => readdirSync(d).filter((n) => n.endsWith(".tmp") && !lstatSync(join(d, n)).isSymbolicLink()).length === 0;
  // The day's spend record, with a link at the old staging name.
  {
    const d = mkdtempSync(join(tmpdir(), "a402-oc-stage-"));
    const v = victimOf(d);
    const sf = join(d, "spend.json");
    symlinkSync(v, `${sf}.${process.pid}.tmp`);
    const r = createSpendBook({ file: sf }).reserve(0.25, 10);
    const doc = JSON.parse(readFileSync(sf, "utf8"));
    ok(r.ok && untouched(v) && !lstatSync(sf).isSymbolicLink() && doc.signedUsd === 0.25 && (statSync(sf).mode & 0o777) === 0o600 && noTemps(d), "the spend record is written as a private plain file; a link at <file>.<pid>.tmp is not followed (its target keeps content and mode)");
    rmSync(d, { recursive: true, force: true });
  }
  // A guessed staging name that already exists is refused; nothing is written through it.
  {
    const d = mkdtempSync(join(tmpdir(), "a402-oc-stage-"));
    const v = victimOf(d);
    const f = join(d, "f.json");
    writeFileSync(f, "old\n", { mode: 0o600 });
    symlinkSync(v, join(d, "guessed.tmp"));
    let code = null;
    try { writeFileStaged(f, "new\n", { stagingName: "guessed.tmp" }); } catch (e) { code = e?.code; }
    ok(code === "EEXIST" && untouched(v) && readFileSync(f, "utf8") === "old\n" && lstatSync(join(d, "guessed.tmp")).isSymbolicLink(), "a staging name that already exists (a guessed name) is refused: the target and the file keep their content, and the planted link is left as it was");
    writeFileStaged(f, "new\n");
    ok(readFileSync(f, "utf8") === "new\n" && (statSync(f).mode & 0o777) === 0o600 && noTemps(d), "control: a plain staged write replaces the file at 0600 and leaves no temp file");
    writeFileStaged(f, "kept mode\n", { mode: 0o640 });
    ok((statSync(f).mode & 0o777) === 0o640, "control: a staged write keeps the mode it is given");
    rmSync(d, { recursive: true, force: true });
  }
  // `setup --credits-key`: a link planted at credits.key is replaced, not written through.
  {
    const home = mkdtempSync(join(tmpdir(), "a402-oc-stage-"));
    const v = victimOf(home);
    mkdirSync(join(home, "agent402"), { recursive: true });
    symlinkSync(v, join(home, "agent402", "credits.key"));
    const env = { ...process.env, AGENT402_OPENCLAW_HOME: home, AGENT402_UPSTREAM: upstream };
    delete env.AGENT402_CREDITS_KEY;
    const r = await run(["cli.js", "setup", "--credits-key", key, "--write"], env);
    const kf = join(home, "agent402", "credits.key");
    ok(r.status === 0 && untouched(v) && !lstatSync(kf).isSymbolicLink() && readFileSync(kf, "utf8").trim() === key && (statSync(kf).mode & 0o777) === 0o600 && (statSync(join(home, "openclaw.json")).mode & 0o777) === 0o600 && noTemps(join(home, "agent402")) && noTemps(home), `setup stores the credits key as a private plain file over a planted link, whose target keeps content and mode (${r.status} ${r.stderr.slice(0, 200)})`);
    rmSync(home, { recursive: true, force: true });
  }
}


// ---- proxy: browser-hostile on loopback, Idempotency-Key passthrough ----------
{
  const b = await startProxy({ upstream, creditsKey: key, port: 0 });
  const before = seen.length;
  const r1 = await fetch(`${b.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "text/plain", origin: "https://evil.example" }, body: JSON.stringify({ model: "auto", messages: [] }) });
  ok(r1.status === 403 && seen.length === before, "a request carrying a browser Origin header is refused and nothing is forwarded");
  // fetch() refuses to set Host, so this probe goes through node:http (which is
  // also what a DNS-rebinding request looks like on the wire: loopback socket,
  // foreign Host).
  const r2 = await new Promise((resolve, reject) => {
    const { request } = createRequire(import.meta.url)("node:http");
    const rq = request({ host: "127.0.0.1", port: b.port, method: "POST", path: "/v1/chat/completions", headers: { "content-type": "application/json", host: "attacker.example:8412" } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    rq.on("error", reject); rq.end(JSON.stringify({ model: "auto", messages: [] }));
  });
  ok(r2 === 403 && seen.length === before, "a non-loopback Host is refused and nothing is forwarded");
  const r3 = await fetch(`${b.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "client-key-0001" }, body: JSON.stringify({ model: "auto", messages: [] }) });
  ok(r3.status === 200 && seen.at(-1).idem === "client-key-0001", "a client-supplied Idempotency-Key is passed through unchanged");
  const r4 = await fetch(`${b.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "bad key with spaces" }, body: JSON.stringify({ model: "auto", messages: [] }) });
  ok(r4.status === 200 && /^[0-9a-f-]{36}$/.test(seen.at(-1).idem), "a malformed client key is replaced by a fresh UUID, never forwarded verbatim");
  await b.close();
}

// ---- CLI reachable through npm's bin symlink (0.1.0/0.1.1 shipped a no-op) ----
{
  const home = mkdtempSync(join(tmpdir(), "a402-oc-bin-"));
  const bin = join(home, "node_modules", ".bin"); mkdirSync(bin, { recursive: true });
  const link = join(bin, "agent402-model-provider");
  symlinkSync(fileURLToPath(new URL("./cli.js", import.meta.url)), link);
  const viaLink = await run([link, "help"], { ...process.env, AGENT402_OPENCLAW_HOME: home });
  ok(viaLink.status === 0 && /setup/.test(viaLink.stdout), `the CLI runs when invoked through a bin symlink (got status ${viaLink.status}, stdout ${JSON.stringify(viaLink.stdout.slice(0, 40))})`);
  const spaced = join(home, "sp ace"); mkdirSync(spaced, { recursive: true });
  const copy = join(spaced, "cli.js"); writeFileSync(copy, readFileSync(new URL("./cli.js", import.meta.url)));
  // Every module the package ships (its "files" list), so a new one is copied too.
  const shipped = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).files.filter((f) => f.endsWith(".js") && f !== "cli.js");
  for (const f of [...shipped, "package.json"]) writeFileSync(join(spaced, f), readFileSync(new URL(`./${f}`, import.meta.url)));
  const viaSpace = await run([copy, "help"], { ...process.env, AGENT402_OPENCLAW_HOME: home });
  ok(viaSpace.status === 0 && /setup/.test(viaSpace.stdout), "the CLI runs from a path containing a space");
  rmSync(home, { recursive: true, force: true });
}

// ---- setup with NO payment method mints a wallet ------------------------------
{
  const home = mkdtempSync(join(tmpdir(), "a402-oc-w-"));
  const env = { ...process.env, AGENT402_OPENCLAW_HOME: home, AGENT402_UPSTREAM: upstream };
  delete env.AGENT402_CREDITS_KEY; delete env.AGENT402_WALLET_KEY;
  const r = await run(["cli.js", "setup"], env);
  const addr = (r.stdout.match(/address: (0x[0-9a-fA-F]{40})/) || [])[1];
  ok(r.status === 0 && addr && /fund it with USDC on Base/.test(r.stdout), `setup with no credits key generates a wallet and prints its address (got ${addr})`);
  const keyFile = join(home, "agent402", "wallet.key");
  const pk = readFileSync(keyFile, "utf8").trim();
  ok(/^0x[0-9a-fA-F]{64}$/.test(pk) && (statSync(keyFile).mode & 0o777) === 0o600, "the private key lands in ~/.openclaw/agent402/wallet.key at 0600");
  ok(!r.stdout.includes(pk) && !r.stderr.includes(pk), "the private key is never printed");
  const again = await run(["cli.js", "setup"], env);
  const addr2 = (again.stdout.match(/address: (0x[0-9a-fA-F]{40})/) || [])[1];
  ok(again.status === 0 && readFileSync(keyFile, "utf8").trim() === pk && (addr2 === undefined || addr2 === addr), "a second setup never overwrites or rotates the wallet");
  const prev = process.env.AGENT402_OPENCLAW_HOME; process.env.AGENT402_OPENCLAW_HOME = home; delete process.env.AGENT402_WALLET_KEY;
  ok(resolveWalletKey() === pk, "resolveWalletKey reads the generated key file (proxy + doctor + permit2-approve see it)");
  ok(resolveWalletKey({ walletKey: "0x" + "ab".repeat(32) }) === "0x" + "ab".repeat(32), "plugin config walletKey takes precedence over the file");
  process.env.AGENT402_WALLET_KEY = "0x" + "cd".repeat(32);
  ok(resolveWalletKey() === "0x" + "cd".repeat(32), "AGENT402_WALLET_KEY takes precedence over the file");
  delete process.env.AGENT402_WALLET_KEY;
  if (prev == null) delete process.env.AGENT402_OPENCLAW_HOME; else process.env.AGENT402_OPENCLAW_HOME = prev;
  const home2 = mkdtempSync(join(tmpdir(), "a402-oc-nw-"));
  const nw = await run(["cli.js", "setup", "--no-wallet"], { ...env, AGENT402_OPENCLAW_HOME: home2 });
  ok(nw.status === 0 && !existsSync(join(home2, "agent402", "wallet.key")) && /no payment method yet/.test(nw.stdout), "--no-wallet keeps the old behaviour (no key generated)");
  const withKey = await run(["cli.js", "setup", "--credits-key", key], { ...env, AGENT402_OPENCLAW_HOME: mkdtempSync(join(tmpdir(), "a402-oc-ck-")) });
  ok(withKey.status === 0 && !/address: 0x/.test(withKey.stdout), "a credits key on the command line means no wallet is generated");
}

// ---- setup: key by env, config mode preserved ---------------------------------
{
  const home = mkdtempSync(join(tmpdir(), "a402-oc-mode-"));
  const cfg = join(home, "openclaw.json");
  writeFileSync(cfg, JSON.stringify({ models: { providers: { other: { apiKey: "sk-secret" } } } }) + "\n", { mode: 0o600 });
  const env = { ...process.env, AGENT402_OPENCLAW_HOME: home, AGENT402_UPSTREAM: upstream, AGENT402_CREDITS_KEY: key };
  const r = await run(["cli.js", "setup", "--write"], env);
  const mode = statSync(cfg).mode & 0o777;
  const out = JSON.parse(readFileSync(cfg, "utf8"));
  ok(r.status === 0 && mode === 0o600, `setup --write preserves the config file mode (got ${mode.toString(8)})`);
  ok(out.models.providers.other.apiKey === "sk-secret" && out.models.providers.agent402, "existing providers survive the merge");
  ok(readFileSync(join(home, "agent402", "credits.key"), "utf8").trim() === key, "the key is taken from AGENT402_CREDITS_KEY when no flag is given");
  ok(!/a402_testkey/.test(r.stdout), "the key is never echoed to stdout");
  rmSync(home, { recursive: true, force: true });
}


// ---- metered routing (0.2.0): explicit models go to the metered route by default ----
{
  const m = routesFromCatalog(catalog);
  ok(m.get("openai/gpt-5").endpoint === "/v1/metered/chat/completions" && m.get("openai/gpt-5").metered === true && m.get("openai/gpt-5").priceUsd === 0.001, "a model whose catalog row advertises meteredEndpoint routes there by default, priced from the metered floor");
  ok(m.get("openai/gpt-5-nano").endpoint === "/v1/nano/chat/completions" && !m.get("openai/gpt-5-nano").metered, "a row without meteredEndpoint keeps its home tier");
  ok(m.get(AUTO_ID).endpoint === "/v1/auto/chat/completions" && !m.get(AUTO_ID).metered, "auto stays on the routed tier (the metered route needs an explicit model)");
  const flat = routesFromCatalog(catalog, { pricing: "flat" });
  ok(flat.get("openai/gpt-5").endpoint === "/v1/premium/chat/completions" && flat.get("openai/gpt-5").priceUsd === 0.5, "pricing: flat keeps every model on its home tier");
  ok(/metered, from \$0\.001\/call/.test(openclawModels(m).find((x) => x.id === "openai/gpt-5").name), "the OpenClaw display name says metered and the floor");
  const p2 = await startProxy({ upstream, creditsKey: key, port: 0 });
  const r = await fetch(`${p2.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-5", messages: [] }) });
  ok(r.status === 200 && seen.at(-1).url === "/v1/metered/chat/completions" && seen.at(-1).body.model === "openai/gpt-5", "the proxy forwards an explicit model to the metered route with the model set");
  const h = await (await fetch(`${p2.baseUrl}/health`)).json();
  ok(h.pricing === "metered", "health reports the pricing mode");
  await p2.close();
  const p3 = await startProxy({ upstream, creditsKey: key, port: 0, pricing: "flat" });
  await fetch(`${p3.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-5", messages: [] }) });
  ok(seen.at(-1).url === "/v1/premium/chat/completions", "pricing: flat forwards to the home tier");
  await p3.close();
}

// ---- Anthropic wire (0.5.0): POST /v1/messages pays and forwards ------------
// Claude Code and the Anthropic SDK send Messages requests; the proxy forwards
// them to the gateway's metered Messages route and pays from the wallet, so an
// Anthropic-wire client needs no credits key.
{
  let paid = 0;
  const payFetch = async (url, init) => { paid++; return fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${key}` } }); };
  const w = await startProxy({ upstream, payFetch, maxPerCallUsd: "off", port: 0 });
  const post = (body, headers = {}) => fetch(`${w.baseUrl}/v1/messages?beta=true`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "fine-grained-tool-streaming-2025-05-14", ...headers }, body: JSON.stringify(body) });
  const r = await post({ model: "claude-sonnet-5", max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
  const last = seen.at(-1);
  ok(r.status === 200 && paid === 1 && last.url === "/v1/metered/messages", `a Messages call is paid and forwarded to the metered Messages route (got ${r.status}, ${last.url})`);
  ok(last.body.model === "claude-sonnet-5" && last.body.max_tokens === 64, "the model id and body pass through unchanged");
  ok(r.headers.get("payment-response") === "eyJzdWNjZXNzIjp0cnVlfQ", "the x402 settlement receipt (payment-response) reaches an Anthropic-wire client");

  ok(last.anthropicVersion === "2023-06-01" && last.anthropicBeta === "fine-grained-tool-streaming-2025-05-14", "anthropic-version and anthropic-beta are passed through");
  ok(/^[\w-]{8,}$/.test(last.idem || ""), "a forwarded call carries an idempotency key");
  const prefixed = await post({ model: "agent402/claude-sonnet-5", max_tokens: 8, messages: [] });
  ok(prefixed.status === 200 && seen.at(-1).body.model === "claude-sonnet-5", "an agent402/ prefix on the model id is stripped, as on the OpenAI wire");

  const s = await post({ model: "claude-sonnet-5", max_tokens: 8, stream: true, messages: [] });
  const streamed = await s.text();
  ok(s.status === 200 && /text\/event-stream/.test(s.headers.get("content-type") || "") && streamed.includes('"O"') && streamed.includes('"K"'), "a streamed reply passes through byte for byte");

  const noModel = await post({ max_tokens: 8, messages: [] });
  const nm = await noModel.json();
  ok(noModel.status === 400 && nm.type === "error" && nm.error?.type === "invalid_request_error" && /model/.test(nm.error.message), "a request with no model is refused in the Anthropic error shape");
  const bad = await fetch(`${w.baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  ok(bad.status === 400 && (await bad.json()).type === "error", "a non-JSON body is refused in the Anthropic error shape");
  const browser = await post({ model: "claude-sonnet-5", messages: [] }, { origin: "https://evil.example" });
  ok(browser.status === 403, "a browser-origin Messages request is refused before anything is forwarded");
  await w.close();

  const u = await startProxy({ upstream, port: 0 });
  const un = await fetch(`${u.baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }) });
  const uj = await un.json();
  ok(un.status === 402 && uj.type === "error" && uj.error?.type === "payment_required" && /AGENT402_WALLET_KEY/.test(uj.error.message), "with no payment method the Messages route answers a 402 that says how to set one up");
  await u.close();

  const viaRefusal = async (bearer) => {
    const pf = async (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${bearer}` } });
    const x = await startProxy({ upstream, payFetch: pf, maxPerCallUsd: "off", port: 0 });
    try { const rr = await fetch(`${x.baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }) }); return { status: rr.status, j: await rr.json() }; }
    finally { await x.close(); }
  };
  const rf = await viaRefusal("refuse-hint");
  ok(rf.status === 402 && rf.j.type === "error" && rf.j.error?.type === "payment_required" && rf.j.error.message === REFUSED_HINT.hint, "a refused payment reads as its hint in the Anthropic error shape");
  ok(["x402Version", "resource", "accepts", "extensions"].every((k) => !(k in rf.j)), "...and the payment offer is not relayed to the client");
  const pl = await viaRefusal("plain-400");
  ok(pl.status === 400 && pl.j.error === "bad input", "an upstream error with no offer is relayed as sent");

  // An upstream the payment fetch cannot reach answers a 502 in each wire's
  // own error shape: Anthropic on /v1/messages, OpenAI on chat completions.
  const down = await startProxy({ upstream, payFetch: async () => { throw new Error("connect ECONNREFUSED"); }, maxPerCallUsd: "off", port: 0 });
  try {
    const am = await fetch(`${down.baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }) });
    const aj = await am.json();
    ok(am.status === 502 && aj.type === "error" && aj.error?.type === "upstream_error" && /ECONNREFUSED/.test(aj.error.message) && Object.keys(aj).sort().join() === "error,type",
      `an unreachable upstream answers a Messages call with a 502 in the Anthropic error shape (${am.status} ${JSON.stringify(aj).slice(0, 160)})`);
    const oc = await fetch(`${down.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [] }) });
    const oj = await oc.json();
    ok(oc.status === 502 && !("type" in oj) && oj.error?.type === "upstream_error" && /ECONNREFUSED/.test(oj.error.message),
      `...and a chat completions call with a 502 in the OpenAI error shape (${oc.status} ${JSON.stringify(oj).slice(0, 160)})`);
  } finally { await down.close(); }
}

// Ink USDC is priced only under its token's own EIP-712 domain.
{
  const INK = { network: "eip155:57073", asset: "0x2D270e6886d130D724215A266106e6832161EAEd", amount: "1000" };
  ok(acceptUsd({ ...INK, extra: { name: "USDC", version: "2" } }) === 0.001, "an Ink USDC accept under its own domain is priced");
  ok(acceptUsd({ ...INK, extra: { name: "USD Coin", version: "2" } }) === null && acceptUsd({ ...INK, extra: { name: "USDC", version: "1" } }) === null && acceptUsd(INK) === null, "an Ink accept with a wrong or missing EIP-712 domain is not priced");
}

// ---- coding harnesses (0.9.0): config directory, first-run wallet, caps ------
{
  const { CONFIG_DIR, createWalletFile, dailyLimitUsd, dailyLimitProblem, DEFAULT_DAILY_LIMIT_USD } = await import("./index.js");
  const { createSpendBook, capValue } = await import("./spend.js");
  const { RESPONSES_PATH_BY_TIER, DEFAULT_MODEL_ALIAS } = await import("./proxy.js");
  ok(CONFIG_DIR({ AGENT402_HOME: "/x/home" }, "linux") === "/x/home", "AGENT402_HOME names the config directory");
  ok(CONFIG_DIR({ XDG_CONFIG_HOME: "/x/cfg" }, "linux") === join("/x/cfg", "agent402"), "else $XDG_CONFIG_HOME/agent402");
  ok(CONFIG_DIR({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32").endsWith("agent402") && CONFIG_DIR({ APPDATA: "C:\\Roaming" }, "win32").startsWith("C:\\Roaming"), "else %APPDATA%\\agent402 on Windows");
  ok(CONFIG_DIR({}, "linux").endsWith(join(".config", "agent402")), "else ~/.config/agent402");
  ok(capValue("off") === Infinity && capValue(0) === Infinity && capValue(null) === Infinity && capValue("2.5") === 2.5, "a cap reads a USD amount, 0 or off");
  let threw = 0; for (const bad of ["abc", "-1", "", `0x${"ab".repeat(32)}`]) { try { capValue(bad); } catch { threw++; } }
  ok(threw === 4, "a cap that is not a USD amount throws, never reads as off");
  const prevDaily = process.env.AGENT402_DAILY_LIMIT_USD;
  delete process.env.AGENT402_DAILY_LIMIT_USD;
  ok(dailyLimitUsd({}, DEFAULT_DAILY_LIMIT_USD) === DEFAULT_DAILY_LIMIT_USD && dailyLimitUsd({}) === Infinity && dailyLimitUsd({ dailyLimitUsd: 3 }) === 3 && dailyLimitUsd({ dailyLimitUsd: "off" }, 10) === Infinity, "the daily cap: the start default, off elsewhere unless set, a set value, off");
  ok(dailyLimitUsd({ dailyLimitUsd: "abc" }) === DEFAULT_DAILY_LIMIT_USD && /not a USD amount/.test(dailyLimitProblem({ dailyLimitUsd: "abc" }) || ""), "a daily cap that does not parse keeps a cap and says so");
  if (prevDaily != null) process.env.AGENT402_DAILY_LIMIT_USD = prevDaily;

  // An id listed on several tiers keeps its metered route (a later routed-tier
  // row does not replace it); the gateway's metered default leads "default",
  // and without one the cheapest by home-tier price does.
  const dupCat = { data: [
    { id: "m/cheap", x402: { tier: "v1-chat-nano", endpoint: "/v1/nano/chat/completions", priceUsd: 0.003, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001, meteredResponsesEndpoint: "/v1/metered/responses", meteredMaxInputChars: 200_000, meteredDefaultModel: "m/mid" } },
    { id: "a/dear", x402: { tier: "v1-chat-premium", endpoint: "/v1/premium/chat/completions", priceUsd: 0.5, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001, meteredMaxInputChars: 200_000 } },
    { id: "m/mid", x402: { tier: "v1-chat", endpoint: "/v1/chat/completions", priceUsd: 0.02, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001, meteredMaxInputChars: 200_000 } },
    { id: "m/cheap", x402: { tier: "v1-chat-auto", endpoint: "/v1/auto/chat/completions", priceUsd: 0.01, maxInputChars: 32_000 } },
  ] };
  const dup = routesFromCatalog(dupCat);
  ok(dup.get("m/cheap").metered === true && dup.get("m/cheap").endpoint === "/v1/metered/chat/completions" && dup.get("m/cheap").responsesEndpoint === "/v1/metered/responses", "a later routed-tier row never replaces an id's metered route");
  ok(routesFromCatalog(dupCat, { pricing: "flat" }).get("m/cheap").tier === "v1-chat-nano", "with flat pricing an id keeps its first (home) tier");
  ok(defaultPrimary(dup).id === "m/mid", "the gateway's metered default leads when it fits");
  const noDefault = routesFromCatalog({ data: dupCat.data.map((r) => ({ ...r, x402: { ...r.x402, meteredDefaultModel: undefined } })) });
  ok(defaultPrimary(noDefault).id === "m/cheap", "without one, the cheapest by home-tier price leads (never the alphabetical first)");

  // The wallet file: 0600 in a 0700 directory, never overwritten.
  const home = mkdtempSync(join(tmpdir(), "a402-cfg-"));
  const file = join(home, "nested", "wallet.key");
  const w1 = await createWalletFile(file);
  const w2 = await createWalletFile(file);
  ok(w1?.created === true && /^0x[0-9a-fA-F]{40}$/.test(w1.address) && (statSync(file).mode & 0o777) === 0o600 && (statSync(join(home, "nested")).mode & 0o777) === 0o700, `a new wallet file is mode 0600 in a 0700 directory (${(statSync(file).mode & 0o777).toString(8)})`);
  ok(w2?.created === false && w2.address === w1.address && /^0x[0-9a-fA-F]{64}$/.test(readFileSync(file, "utf8").trim()), "a second call keeps the existing key and reads its address back");

  // The spend record persists the day's total, 0600, and starts again on a new UTC day.
  let t = Date.parse("2026-12-10T12:00:00Z");
  const sf = join(home, "spend.json");
  const b1 = createSpendBook({ file: sf, now: () => t });
  b1.add(0.004); b1.add(0.004);
  const b2 = createSpendBook({ file: sf, now: () => t });
  ok(b2.spentToday() === 0.008 && (statSync(sf).mode & 0o777) === 0o600, `a restarted book reads the day's signed total (${b2.spentToday()})`);
  t = Date.parse("2026-12-11T00:00:01Z");
  ok(b2.spentToday() === 0, "a new UTC day starts at zero");

  // The record is the provider's own file, and every proxy sharing it holds one
  // day: a read-check-raise under a lock, never a rewrite from memory.
  {
    const { SPEND_FILE, CONFIG_DIR: cfgDir } = await import("./index.js");
    const { guardSpend } = await import("./spend.js");
    const { x402Client } = await import("@x402/core/client");
    const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
    const { privateKeyToAccount, generatePrivateKey: gpk } = await import("viem/accounts");
    const prevHome = process.env.AGENT402_HOME;
    const cfg = join(home, "shared-config");
    process.env.AGENT402_HOME = cfg;
    try {
      ok(SPEND_FILE() === join(cfgDir(), "model-provider-spend.json") && !/(^|[\\/])spend\.json$/.test(SPEND_FILE()), `the provider keeps its own record, never agent402-mcp's spend.json (${SPEND_FILE()})`);
      // agent402-mcp's record in the same folder is left as it was.
      mkdirSync(cfg, { recursive: true });
      const mcpDoc = JSON.stringify({ day: "2026-12-10", dayUsd: 2, month: "2026-12", monthUsd: 2, outside: { "x.example": 2 } }) + "\n";
      writeFileSync(join(cfg, "spend.json"), mcpDoc);
      const signer = privateKeyToAccount(gpk());
      const mk = () => { const c = new x402Client(); c.setSpendControls?.(false); registerExactEvmScheme(c, { signer }); guardSpend(c, { perCallUsd: 50, dailyUsd: 10, book: createSpendBook({ file: SPEND_FILE() }) }); return c; };
      const pr = { x402Version: 2, resource: { url: "https://x.example/v1" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "6000000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x" + "2".repeat(40), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
      const signed = [];
      for (const c of [mk(), mk()]) { try { const p = await c.createPaymentPayload(pr); signed.push(Number(p.payload.authorization.value) / 1e6); } catch (e) { signed.push(String(e.message)); } }
      ok(signed[0] === 6 && /daily cap/.test(String(signed[1])) && /\$6 signed so far/.test(String(signed[1])), `two proxies on one record hold one $10 day: $6 signed, the second $6 refused (${JSON.stringify(signed).slice(0, 220)})`);
      ok(readFileSync(join(cfg, "spend.json"), "utf8") === mcpDoc, "agent402-mcp's spend.json in the same folder is untouched");
      // Keys another writer put in the provider's record are kept.
      const T = Date.now();
      writeFileSync(SPEND_FILE(), JSON.stringify({ day: new Date(T).toISOString().slice(0, 10), signedUsd: 1, other: { kept: true } }));
      createSpendBook({ file: SPEND_FILE(), now: () => T }).add(0.5);
      const after = JSON.parse(readFileSync(SPEND_FILE(), "utf8"));
      ok(after.signedUsd === 1.5 && after.other?.kept === true && !existsSync(`${SPEND_FILE()}.lock`), `a raise reads the file's total, keeps other keys and releases its lock (${JSON.stringify(after)})`);
      // A record held by a live lock refuses the payment (nothing uncounted is signed).
      writeFileSync(`${SPEND_FILE()}.lock`, "");
      let lockErr = null; try { createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10); } catch (e) { lockErr = e; }
      ok(lockErr && /locked/.test(lockErr.message), `a record locked by another writer refuses (${lockErr?.message})`);
      rmSync(`${SPEND_FILE()}.lock`);
      // A lock naming a stopped holder is taken over at once; a folder at the
      // lock's name refuses at the wait's end, never a spin.
      writeFileSync(`${SPEND_FILE()}.lock`, JSON.stringify({ pid: 2 ** 31 - 2, run: "gone", token: "t" }));
      ok(createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10).ok === true && !existsSync(`${SPEND_FILE()}.lock`), "a lock naming a stopped holder is taken over and the payment counted");
      // A live holder (another proxy, paused) keeps its lock however old it is:
      // the payment is refused, nothing is written over its record, and once
      // the holder has stopped its lock is taken over and the payment counted.
      {
        const { utimesSync } = await import("node:fs");
        const lockPath = `${SPEND_FILE()}.lock`;
        const holderSrc = `import { lockBeside } from ${JSON.stringify(new URL("./staged-write.js", import.meta.url).href)};
          const r = lockBeside(${JSON.stringify(SPEND_FILE())}); process.stdout.write(r ? "locked\\n" : "no\\n"); setInterval(() => {}, 1000);`;
        const holder = spawn(process.execPath, ["--input-type=module", "-e", holderSrc], { stdio: ["ignore", "pipe", "ignore"] });
        const reap = () => { try { process.kill(holder.pid, "SIGKILL"); } catch { /* gone */ } };
        process.on("exit", reap);
        await new Promise((r) => holder.stdout.on("data", (b) => { if (String(b).includes("locked")) r(); }));
        process.kill(holder.pid, "SIGSTOP");
        const theirs = readFileSync(lockPath, "utf8");
        const recBefore = readFileSync(SPEND_FILE(), "utf8");
        const refusedHere = () => { let err = null; try { createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10); } catch (e) { err = e; } return err; };
        // Held now: refused, naming the lock file and the way out.
        const nowErr = refusedHere();
        ok(JSON.parse(theirs).pid === holder.pid && nowErr && /^the payment was not sent: the spend record is locked by another writer; if no other copy is running, delete .+\.lock$/.test(nowErr.message) && readFileSync(lockPath, "utf8") === theirs && readFileSync(SPEND_FILE(), "utf8") === recBefore, `a lock held by a live, paused proxy refuses the payment, names the lock file and leaves the record as it is (${nowErr?.message})`);
        const old = (Date.now() - 11 * 60_000) / 1000;
        utimesSync(lockPath, old, old);
        if (typeof JSON.parse(theirs).start === "string") {
          // Its start time can be read (Linux): never taken over by age.
          const pausedErr = refusedHere();
          ok(pausedErr && /locked/.test(pausedErr.message) && readFileSync(lockPath, "utf8") === theirs && readFileSync(SPEND_FILE(), "utf8") === recBefore, `a lock held eleven minutes by a live, paused proxy whose start time is read is never taken over (${pausedErr?.message})`);
        } else {
          // No start time to compare (macOS, Windows): the pid may be a later
          // process's, so past ten minutes the lock is taken over.
          const late = createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10);
          ok(late.ok === true && !existsSync(lockPath) && JSON.parse(readFileSync(SPEND_FILE(), "utf8")).signedUsd > JSON.parse(recBefore).signedUsd, "a lock naming a live pid with no start time is taken over once it is past ten minutes old");
          writeFileSync(lockPath, theirs);
        }
        process.kill(holder.pid, "SIGKILL");
        await new Promise((r) => holder.on("exit", r));
        process.off("exit", reap);
        const counted = createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10);
        ok(counted.ok === true && !existsSync(lockPath) && JSON.parse(readFileSync(SPEND_FILE(), "utf8")).signedUsd > JSON.parse(recBefore).signedUsd, "control: once that proxy has stopped, its lock is taken over and the payment counted");
      }
      mkdirSync(`${SPEND_FILE()}.lock`);
      const t0 = Date.now();
      let dirErr = null; try { createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10); } catch (e) { dirErr = e; }
      ok(dirErr && /locked/.test(dirErr.message) && Date.now() - t0 < 5_000, `a folder at the lock's name refuses within the wait (${Date.now() - t0} ms)`);
      rmSync(`${SPEND_FILE()}.lock`, { recursive: true, force: true });
      // A record that exists but cannot be read refuses; it is never counted from zero or written over.
      const before = readFileSync(SPEND_FILE(), "utf8");
      writeFileSync(SPEND_FILE(), "{ not json");
      let badErr = null; try { createSpendBook({ file: SPEND_FILE() }).reserve(0.1, 10); } catch (e) { badErr = e; }
      ok(badErr && /not valid JSON/.test(badErr.message) && readFileSync(SPEND_FILE(), "utf8") === "{ not json" && createSpendBook({ file: SPEND_FILE() }).spentToday() === null, `an unreadable record refuses the payment and is left as it is (${badErr?.message})`);
      writeFileSync(SPEND_FILE(), before);
    } finally { if (prevHome === undefined) delete process.env.AGENT402_HOME; else process.env.AGENT402_HOME = prevHome; }
  }

  // A payment fetch with no x402 client and a cap set: refused before any
  // payment on every wire. Caps off is the control (the earlier sections).
  let calls = 0;
  const bare = async (u, i) => { calls++; return fetch(u, i); };
  const nc = await startProxy({ upstream, payFetch: bare, port: 0 });
  try {
    ok(nc.refusingPaid === true, "a payment fetch without its x402 client under the default cap refuses paid calls");
    const post = (path, body) => fetch(`${nc.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
    const c = await post("/v1/chat/completions", { model: "openai/gpt-5", messages: [] });
    const r = await post("/v1/responses", { model: "openai/gpt-5", input: "hi" });
    const m = await post("/v1/messages", { model: "claude-sonnet-5", messages: [] });
    ok(c.status === 402 && c.j.error?.code === "x402_client_required" && r.status === 402 && r.j.error?.code === "x402_client_required" && m.status === 402 && m.j.type === "error" && /Nothing was paid/.test(m.j.error?.message || "") && calls === 0, `...on chat, Responses and Messages, and the payment fetch never runs (${c.status} ${r.status} ${m.status}, calls ${calls})`);
    const h = await (await fetch(`${nc.baseUrl}/health`)).json();
    ok(h.caps?.refusing === "x402_client_required" && h.caps.perCallUsd === 5 && h.caps.dailyUsd === "off", "/health says why paid calls are refused and states the caps");
  } finally { await nc.close(); }

  // The Responses wire and the "default" alias (credits mode against the stub).
  const rp = await startProxy({ upstream, creditsKey: key, port: 0 });
  try {
    const before = seen.length;
    const r1 = await fetch(`${rp.baseUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: DEFAULT_MODEL_ALIAS, input: "hi" }) });
    ok(r1.status === 200 && seen[before]?.url === RESPONSES_PATH_BY_TIER["v1-chat-metered"] && seen[before].body.model === "openai/gpt-5", `"default" on the Responses wire goes to the metered Responses route with the default model (${seen[before]?.url} ${seen[before]?.body?.model})`);
    const r2 = await fetch(`${rp.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "agent402/default", messages: [] }) });
    ok(r2.status === 200 && seen[before + 1]?.url === "/v1/metered/chat/completions" && seen[before + 1].body.model === "openai/gpt-5", "...and on chat completions, prefixed or not");
    const r3 = await fetch(`${rp.baseUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-5-nano", input: "hi" }) });
    ok(r3.status === 200 && seen[before + 2]?.url === "/v1/nano/responses", "a flat-tier model goes to its tier's Responses route");
    const r4 = await fetch(`${rp.baseUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "nope/model", input: "hi" }) });
    ok(r4.status === 400 && (await r4.json()).error?.code === "model_not_found" && seen.length === before + 3, "an unknown model on the Responses wire is refused before anything is forwarded");

    // An answer with no end in sight (./proxy.js forward, ./responses-tools.js).
    // One streamed event past its ceiling stops the stream and breaks the
    // client's; a JSON answer past 96 MB is refused as it arrives.
    {
      const { createResponsesStreamTranslator, STREAM_EVENT_MAX_CHARS } = await import("./responses-tools.js");
      const tr = createResponsesStreamTranslator(new Set(["t"]), { maxEventChars: 1000 });
      const ev = (n) => `data: {"type":"x","n":"${"a".repeat(n)}"}`;
      ok(tr.push(`${ev(900)}\r\n\r`) === "" && tr.push(`\n${ev(10)}\n\n`) === `${ev(900)}\n\n${ev(10)}\n\n`, "events under the ceiling pass, a separator split across chunks included");
      let cut = null;
      try { for (let i = 0; i < 20; i++) tr.push("a".repeat(100)); } catch (e) { cut = e; }
      ok(cut?.code === "STREAM_EVENT_TOO_LARGE", "an event that never ends is refused at the ceiling");
      let pulled = 0;
      const MB = "a".repeat(1024 * 1024);
      const endless = createServer((q, r) => {
        q.resume();
        const sse = q.url.startsWith("/sse");
        r.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" });
        pulled = 0;
        const more = () => { while (!r.destroyed) { pulled++; if (!r.write(MB)) { r.once("drain", more); return; } } };
        more();
      });
      await new Promise((r) => endless.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${endless.address().port}`;
      for (const kind of ["sse", "json"]) {
        const ep = await startProxy({ upstream: `${base}/${kind}`, creditsKey: key, port: 0, routes: await loadRoutes(upstream), log: () => {} });
        let broke = null, got = null;
        try { const a = await fetch(`${ep.baseUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-5", input: "x", stream: kind === "sse", tools: [{ type: "custom", name: "t" }] }) }); got = a.status; await a.text(); } catch (e) { broke = e; }
        const most = kind === "sse" ? STREAM_EVENT_MAX_CHARS / MB.length : 96;
        ok((kind === "sse" ? !!broke : got === 502) && pulled < most + 24, `an endless ${kind} answer is stopped at its ceiling (${pulled} MB sent, ${kind === "sse" ? "stream broken" : got})`);
        await ep.close?.();
      }
      endless.closeAllConnections?.(); endless.close();
    }

    // Tool types beyond functions (./responses-tools.js). A custom (freeform)
    // tool is served: it goes up as a one-string function, and its call comes
    // back as a custom_tool_call, streamed or not; a plain function beside it
    // is untouched.
    const postR = (body) => fetch(`${rp.baseUrl}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const CUSTOM = { type: "custom", name: "apply_patch", description: "Edit files.", format: { type: "grammar", syntax: "lark", definition: "start: begin_patch hunk+ end_patch" } };
    const SHELL = { type: "function", name: "shell", parameters: { type: "object", properties: { command: { type: "array", items: { type: "string" } } } } };
    const history = [{ type: "message", role: "user", content: "add a.txt" }, { type: "custom_tool_call", id: "ctc_0", call_id: "call_0", name: "apply_patch", input: "*** Begin Patch\n*** End Patch" }, { type: "custom_tool_call_output", call_id: "call_0", output: "Done" }];
    const at = seen.length;
    const c1 = await postR({ model: "openai/gpt-5", input: history, tools: [CUSTOM, SHELL], tool_choice: { type: "custom", name: "apply_patch" } });
    const c1j = await c1.json();
    const upT = seen[at]?.body?.tools || [];
    ok(upT[0]?.type === "function" && upT[0].name === "apply_patch" && JSON.stringify(upT[0].parameters?.required) === '["input"]' && /lark grammar:\nstart: begin_patch/.test(upT[0].description) && JSON.stringify(upT[1]) === JSON.stringify(SHELL), "a custom tool goes up as a function taking one string, its grammar in the description; a function tool beside it goes up as sent");
    const upIn = seen[at]?.body?.input || [];
    ok(upIn[1]?.type === "function_call" && upIn[1].call_id === "call_0" && JSON.parse(upIn[1].arguments).input === "*** Begin Patch\n*** End Patch" && upIn[2]?.type === "function_call_output" && upIn[2].output === "Done" && JSON.stringify(seen[at].body.tool_choice) === '{"type":"function","name":"apply_patch"}', "the custom call and its output in the history go up as their function twins, and the tool choice with them");
    ok(c1.status === 200 && c1j.output?.[0]?.type === "custom_tool_call" && c1j.output[0].input === PATCH_TEXT && c1j.output[0].call_id === "call_1" && !("arguments" in c1j.output[0]) && c1j.output[1]?.type === "function_call" && c1j.output[1].arguments === '{"command":["ls"]}', "the answer's call to the custom tool comes back as a custom_tool_call with the raw input; the function call is untouched");
    const s1 = await postR({ model: "openai/gpt-5", input: "add a.txt", stream: true, tools: [CUSTOM, SHELL] });
    const events = (await s1.text()).split("\n\n").filter(Boolean).map((b) => { const ln = b.split("\n"); return { event: (ln.find((l) => l.startsWith("event: ")) || "").slice(7), data: JSON.parse((ln.find((l) => l.startsWith("data: ")) || "data: null").slice(6)) }; });
    const types = events.map((e) => e.data?.type);
    const inDelta = events.filter((e) => e.data?.type === "response.custom_tool_call_input.delta");
    const inDone = events.find((e) => e.data?.type === "response.custom_tool_call_input.done");
    const done0 = events.find((e) => e.data?.type === "response.output_item.done" && e.data.output_index === 0);
    const completed = events.find((e) => e.data?.type === "response.completed");
    ok(s1.status === 200 && events.every((e) => e.event === e.data?.type) && !events.some((e) => /function_call_arguments/.test(e.data?.type) && e.data.item_id === "fc_1"), `streamed: the custom tool's argument events are replaced, each event line names its data's type (${types.join(",")})`);
    ok(inDelta.length === 1 && inDelta[0].data.delta === PATCH_TEXT && inDone?.data.input === PATCH_TEXT && inDone.data.item_id === "fc_1" && done0?.data.item.type === "custom_tool_call" && done0.data.item.input === PATCH_TEXT && events[0].data.item.type === "custom_tool_call" && events[0].data.item.input === "", "streamed: the input arrives as one custom input delta and its done event, and the item as a custom_tool_call (empty input when added)");
    ok(events.filter((e) => e.data?.item_id === "fc_2").map((e) => e.data.type).join() === "response.function_call_arguments.delta,response.function_call_arguments.done" && completed?.data.response.output[0].type === "custom_tool_call" && completed.data.response.output[1].type === "function_call", "streamed: the plain function's events pass as sent, and response.completed lists the custom call as a custom_tool_call");

    // A tool type the gateway has no route for: a 400 naming the type and the
    // tool, before anything is forwarded or paid. The controls above (custom,
    // function) and below (no tools) are forwarded.
    for (const t of [{ type: "web_search_preview" }, { type: "local_shell" }, { type: "image_generation" }, { type: "mcp", server_label: "x", name: "remote" }, { type: "something_new" }]) {
      const n0 = seen.length;
      const r = await postR({ model: "openai/gpt-5", input: "hi", tools: [SHELL, t] });
      const j = await r.json();
      ok(r.status === 400 && j.error?.code === "unsupported_tool_type" && j.error.message.includes(`"${t.type}"`) && j.error.message.startsWith("tools[1]") && (t.name ? j.error.message.includes(`("${t.name}")`) : true) && seen.length === n0, `a "${t.type}" tool is answered 400 naming its type, and nothing is forwarded (${j.error?.message?.slice(0, 90)})`);
    }
    const n1 = seen.length;
    const plainR = await postR({ model: "openai/gpt-5", input: "hi", tools: [SHELL] });
    ok(plainR.status === 200 && seen.length === n1 + 1 && JSON.stringify(seen[n1].body.tools) === JSON.stringify([SHELL]), "control: a request with function tools only is forwarded as sent");
    const models = await (await fetch(`${rp.baseUrl}/v1/models`)).json();
    ok(models.data[0]?.id === DEFAULT_MODEL_ALIAS && models.data[0].agent402.alias === "openai/gpt-5", "GET /v1/models lists the alias first, naming the model it stands for");
  } finally { await rp.close(); }

  // Caps on the SIGNED amount, through the stock x402 client the wallet
  // installs: a loopback seller quotes $0.004 a call.
  const { generatePrivateKey } = await import("viem/accounts");
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const signedValues = [];
  const seller = createServer((req, res) => {
    req.resume();
    const sig = req.headers["payment-signature"] || req.headers["x-payment"];
    if (sig) { signedValues.push(JSON.parse(Buffer.from(sig, "base64").toString("utf8")).payload?.authorization?.value); res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ id: "gen", choices: [{ message: { role: "assistant", content: "OK" } }] })); }
    const doc = { x402Version: 2, resource: { url: "http://127.0.0.1/v1/metered/chat/completions" }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", amount: "4000", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") }); res.end("{}");
  });
  await new Promise((r) => seller.listen(0, "127.0.0.1", r));
  const sellerUrl = `http://127.0.0.1:${seller.address().port}`;
  const routes = routesFromCatalog(catalog);
  const walletKey = generatePrivateKey();
  const proxyWith = async (caps, spendFile = null) => startProxy({ upstream: sellerUrl, routes, port: 0, spendFile, payFetch: await resolvePayFetch({ walletKey, baseRpc: "http://127.0.0.1:9", maxPerCallUsd: "off" }, () => {}), ...caps });
  const chat = (p) => fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-5", messages: [{ role: "user", content: "hi" }] }) }).then(async (r) => ({ status: r.status, j: await r.json() }));
  try {
    const spendFile = join(home, "spend-cap.json");
    const d = await proxyWith({ maxPerCallUsd: "off", dailyLimitUsd: 0.01 }, spendFile);
    const a = await chat(d), b = await chat(d), c = await chat(d);
    ok(a.status === 200 && b.status === 200 && signedValues.length === 2 && d.signedTodayUsd() === 0.008, `two $0.004 calls are signed under a $0.01 daily cap (${a.status} ${b.status}, today $${d.signedTodayUsd()})`);
    ok(c.status === 402 && c.j.error?.code === "spending_cap" && /daily cap/.test(c.j.error.message) && /not sent/.test(c.j.error.message) && signedValues.length === 2, `the third is refused as a 402 naming the daily cap, and no payment reaches the seller (${c.status} ${JSON.stringify(c.j).slice(0, 200)})`);
    await d.close();
    const d2 = await proxyWith({ maxPerCallUsd: "off", dailyLimitUsd: 0.01 }, spendFile);
    const e = await chat(d2);
    ok(e.status === 402 && signedValues.length === 2, "a restarted proxy keeps the day's total and still refuses");
    await d2.close();
    // The per-call cap read on what is signed: $0.003 refuses a $0.004 payment.
    const pc = await proxyWith({ maxPerCallUsd: 0.003 });
    const f = await chat(pc);
    ok(f.status === 402 && f.j.error?.code === "spending_cap" && /0\.003/.test(f.j.error.message) && signedValues.length === 2, `a $0.003 per-call cap refuses a $0.004 payment before it is sent (${JSON.stringify(f.j).slice(0, 200)})`);
    await pc.close();
    // Control: the same wallet and seller, caps off, pays.
    const off = await proxyWith({ maxPerCallUsd: "off", dailyLimitUsd: "off" });
    const g = await chat(off);
    ok(g.status === 200 && signedValues.length === 3 && signedValues[2] === "4000", "control: with both caps off the same call is signed and sent for the quoted amount");
    await off.close();
  } finally { seller.close(); }

  // `start` on first run: generates the wallet in the config directory (0600),
  // prints the address to fund and the caps, then serves.
  const runUntil = (cliArgs, env, done) => new Promise((resolve) => {
    const child = spawn(process.execPath, cliArgs, { cwd: fileURLToPath(new URL(".", import.meta.url)), env });
    let stdout = "", stderr = "", finished = false;
    const finish = (status) => { if (finished) return; finished = true; clearTimeout(timer); child.kill(); resolve({ status, stdout, stderr }); };
    const timer = setTimeout(() => finish("timeout"), 30_000);
    child.stdout.on("data", (x) => { stdout += x; if (done.test(stdout)) finish("ready"); });
    child.stderr.on("data", (x) => { stderr += x; });
    child.on("close", (status) => finish(status));
  });
  const cfgHome = join(home, "cfg"), ocHome = join(home, "oc");
  const env = { ...process.env, AGENT402_HOME: cfgHome, AGENT402_OPENCLAW_HOME: ocHome, AGENT402_WALLET_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BASE_RPC: "http://127.0.0.1:9", AGENT402_URL: upstream };
  delete env.AGENT402_DAILY_LIMIT_USD; delete env.AGENT402_MAX_PER_CALL_USD;
  const first = await runUntil(["cli.js", "start", "--port", "0"], env, /setup for each coding agent/);
  const keyFile = join(cfgHome, "wallet.key");
  const addr = /address: (0x[0-9a-fA-F]{40})/.exec(first.stdout)?.[1];
  ok(first.status === "ready" && existsSync(keyFile) && (statSync(keyFile).mode & 0o777) === 0o600 && addr && /small USDC balance on Base/.test(first.stdout), `start generates a spending wallet at 0600 in the config directory and prints the address to fund (${first.status}; ${first.stdout.slice(0, 200)} ${first.stderr.slice(-200)})`);
  ok(/spending cap: \$5 per call and \$10 per UTC day/.test(first.stdout) && /--max-per-call/.test(first.stdout) && /--daily-limit/.test(first.stdout), "...states the caps with their defaults and the flags that set them");
  ok(/OpenAI-compatible base URL .*http:\/\/127\.0\.0\.1:\d+\/v1/.test(first.stdout) && /Anthropic Messages base URL: http:\/\/127\.0\.0\.1:\d+/.test(first.stdout) && /model "default" is openai\/gpt-5/.test(first.stdout), "...and prints both base URLs and the model the default alias names");
  const again = await runUntil(["cli.js", "start", "--port", "0", "--max-per-call", "0.5", "--daily-limit", "off"], env, /setup for each coding agent/);
  ok(again.status === "ready" && !/generated/.test(again.stdout) && again.stdout.includes(`paying from ${addr}`) && /\$0\.5 per call and off per UTC day/.test(again.stdout), `a second start reuses the wallet and takes the flags (${again.stdout.slice(0, 300)})`);
  const badFlag = await runUntil(["cli.js", "start", "--port", "0", "--daily-limit", "ten"], env, /never/);
  ok(badFlag.status === 2 && /--daily-limit takes a USD amount/.test(badFlag.stderr), "a cap flag that does not parse stops start before anything runs");
  rmSync(home, { recursive: true, force: true });
}

{
  // A pasted key is read as people paste it; one that is not a key is named, never dropped as "no payment method".
  const chat = (px) => fetch(`${px.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }) });
  const pasted = await startProxy({ upstream, creditsKey: ` "Bearer ${key}" `, port: 0 });
  const paidCall = await chat(pasted);
  const wrong = await startProxy({ upstream, creditsKey: "a402_short", port: 0 });
  const refused = await chat(wrong), told = (await refused.json()).error?.message || "";
  ok(paidCall.status === 200, `startProxy reads a key pasted with quotes and Bearer (${paidCall.status})`);
  ok(refused.status === 402 && /credits key set here is not one/.test(told) && !/No payment method|a402_short/.test(told), `a value that is not a credits key is named, without printing it (${told.slice(0, 90)})`);
  await pasted.close?.(); await wrong.close?.();
}

stub.close();
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
