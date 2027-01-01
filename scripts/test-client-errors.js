#!/usr/bin/env node
// Every failure of agent402-client and of each framework adapter is a member
// of one error family with a stable code, and an unfunded wallet costs the
// spending caps nothing on the built-in host.
//
// Offline:
//   - client/errors.js is the one error file: the adapters that do not depend
//     on agent402-client ship an identical copy (and identical declarations),
//     and an error made by one copy is an instance of another copy's classes;
//   - a payment the built-in host refuses for the wallet's balance (HTTP 402,
//     reason insufficient-funds) holds nothing against the caps, with the
//     payment fetch alone and with the x402Client; another host's same answer,
//     and the built-in host's other refusals, stay held;
//   - the meta-tool adapters' own ledger follows the same rule.
// On a paid boot (port 0, a stub facilitator whose verify answers
// insufficient_funds, loopback-only fetch) with a throwaway key:
//   - the client throws InsufficientFundsError (code, status 402, reason and
//     the server's body) for an empty wallet, BadInputError for an input the
//     server refuses (its 400 comes before the 402, so no payment is signed
//     and the facilitator is never asked), WalletRequiredError with no wallet,
//     UnknownToolError for a slug the catalog lacks: five codes, no two alike;
//   - a refused input on a free tool solves no proof-of-work;
//   - find() rows name the free path (free, freeVia) beside what they had;
//   - every adapter throws the same classes with the same codes, hands the
//     failure back as a tool result with returnErrors, and a slugs list says
//     which slug it left out and why.
//   node scripts/test-client-errors.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootPaidServer } from "./lib/paid-boot.js";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client as X402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import * as sdk from "../client/index.js";
import { oursMs } from "./lib/ours-clock.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { Agent402, Agent402Error, InsufficientFundsError, BadInputError, WalletRequiredError, UnknownToolError, ServerError, SpendingLimitError } = sdk;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const read = (p) => readFileSync(join(ROOT, p), "utf8");

const STANDALONE = ["ai-sdk", "google-adk", "langchain", "openai-agents"];
const CLIENT_BASED = {
  "anthropic-tools": null,
  "openai-tools": null,
  strands: ["@strands-agents/sdk", "export function tool(spec) { return { ...spec }; }"],
  llamaindex: ["llamaindex", "export function tool(fn, meta) { return { ...meta, call: fn }; }"],
  agentkit: null,
  eliza: null,
  "virtuals-game": null,
};

// ------------------------------------------------------------ one error file
{
  const canon = read("client/errors.js");
  for (const a of STANDALONE) {
    ok(read(`adapters/${a}/errors.js`) === canon, `adapters/${a}/errors.js is client/errors.js, byte for byte`);
    ok(read(`adapters/${a}/errors.d.ts`) === read(`adapters/${STANDALONE[0]}/errors.d.ts`), `adapters/${a}/errors.d.ts is the shared declaration file`);
    const files = JSON.parse(read(`adapters/${a}/package.json`)).files;
    ok(files.includes("errors.js") && files.includes("errors.d.ts"), `adapters/${a} ships errors.js and errors.d.ts`);
  }
  for (const f of ["settings.js", "async-job.js", "whole-answer.js"]) for (const a of STANDALONE) {
    ok(read(`adapters/${a}/${f}`) === read(`client/${f}`) && JSON.parse(read(`adapters/${a}/package.json`)).files.includes(f), `adapters/${a}/${f} is client/${f}, byte for byte, and ships`);
  }
  for (const d of ["mcp", "openclaw"]) ok(read(`${d}/whole-answer.js`) === read("client/whole-answer.js") && JSON.parse(read(`${d}/package.json`)).files.includes("whole-answer.js"), `${d}/whole-answer.js is client/whole-answer.js, byte for byte, and ships`);
  ok(!/^import /m.test(canon), "errors.js imports nothing, so a copy stands alone");
  ok(JSON.parse(read("client/package.json")).files.includes("errors.js"), "agent402-client ships errors.js");
  // A network failure's message loses one closing full stop (or colon, before the host) and the white space after it, read off the end with no pattern.
  {
    const { agent402ErrorOf } = await import("../client/errors.js");
    const down = (message, withHost = true) => Object.assign(new TypeError(message), withHost ? { cause: { code: "ECONNREFUSED", hostname: "h.example" } } : {});
    const said = (message, withHost = true) => agent402ErrorOf(down(message, withHost), { unpaid: true }).message;
    const tail = ": no answer from h.example (ECONNREFUSED). No payment was sent, so nothing was paid.";
    const cases = [
      ["fetch failed", `fetch failed${tail}`],
      ["fetch failed.", `fetch failed${tail}`],
      ["fetch failed. \t\n\u00a0\u2003\u3000\ufeff", `fetch failed${tail}`],
      ["fetch failed:  ", `fetch failed${tail}`],
      ["fetch failed.. ", `fetch failed.${tail}`],
      ["fetch failed.: ", `fetch failed.${tail}`],
      ["fetch failed.x", `fetch failed.x${tail}`],
      ["fetch failed. x ", `fetch failed. x ${tail}`],
      ["fetch failed.\u200b", `fetch failed.\u200b${tail}`], // a zero-width space is not white space to a pattern either
    ];
    const bad = cases.filter(([m, want]) => said(m) !== want).map(([m]) => JSON.stringify(m));
    ok(bad.length === 0, `a network failure's closing full stop or colon and the space after it are dropped once, before the host (${bad.join(", ") || "all as before"})`);
    const bare = [["fetch failed.  ", "fetch failed. No payment was sent, so nothing was paid."], ["fetch failed", "fetch failed. No payment was sent, so nothing was paid."], ["fetch failed:", "fetch failed:. No payment was sent, so nothing was paid."], ["fetch failed..", "fetch failed.. No payment was sent, so nothing was paid."]];
    ok(bare.every(([m, want]) => said(m, false) === want), "with no host or code to add, only a closing full stop is dropped before the line that nothing was paid");
    const t0 = oursMs();
    const long = said(`fetch failed.${" ".repeat(300_000)}`), inner = said(`fetch failed${" .".repeat(100_000)}x`);
    ok(long === `fetch failed${tail}` && inner.endsWith(`x${tail}`) && oursMs() - t0 < 1000, "a long run of spaces or full stops costs its length and no more");
  }
  const codes = Object.values(sdk.ERROR_CODES);
  ok(new Set(codes).size === codes.length && codes.every((c) => /^[A-Z0-9_]+$/.test(c)), `the codes are distinct upper-case words (${codes.length})`);
  // Every code the declarations name is a code the runtime has, and the reverse.
  const declared = new Set([...read("client/index.d.ts").matchAll(/^\s+code: "([A-Z_0-9]+)";/gm)].map((m) => m[1]));
  ok(codes.every((c) => declared.has(c)) && [...declared].every((c) => codes.includes(c)), `index.d.ts declares one class per code (${[...declared].filter((c) => !codes.includes(c)).concat(codes.filter((c) => !declared.has(c))).join(", ") || "all"})`);
}

// --------------------------------------------- the hold on an unfunded wallet
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const FUNDING = { reason: "insufficient-funds", retry: "fund-wallet", hint: "0xabc...def holds less of the asset than this call costs ($0.0100) on Base.", needs: { network: "eip155:8453", asset: USDC_BASE, amount: "10000", usd: 0.01 } };
/** A seller that asks $0.01 and answers a paid request with `refusal`. */
function seller(refusal, { status = 402, required = null, said = null } = {}) {
  const st = { paid: 0 };
  const xc = new X402Client();
  registerExactEvmScheme(xc, { signer: privateKeyToAccount(generatePrivateKey()) });
  const plain = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const h = new Headers(input instanceof Request ? input.headers : init.headers);
    if (url.endsWith("/api/pricing")) return json(200, { endpoints: [{ slug: "cheap", method: "POST", path: "/api/cheap", computePayable: false, price: "$0.01" }] });
    const accepts = [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: USDC_BASE, payTo: `0x${"2".repeat(40)}`, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    const challenge = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url }, accepts, ...(required ? { extensions: { bazaar: { schema: { properties: { input: { properties: { body: { type: "object", properties: { url: { type: "string" }, n: { type: "number" } }, required } } } } } } } } : {}) })).toString("base64");
    const refused = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url }, accepts, error: said })).toString("base64");
    if (h.get("payment-signature")) { st.paid++; return json(status, refusal, { "payment-required": said ? refused : challenge }); }
    return json(402, { error: "Payment required" }, { "payment-required": challenge });
  };
  return { st, x402Client: xc, fetch: wrapFetchWithPayment(plain, xc), plain };
}
{
  const BUILT_IN = "https://agent402.tools";
  for (const [label, opts] of [
    ["the x402Client", (s) => ({ fetch: s.fetch, x402Client: s.x402Client })],
    ["the payment fetch alone, caps off", (s) => ({ fetch: s.fetch, maxPerCallUsd: "off" })],
  ]) {
    const s = seller(FUNDING);
    const c = new Agent402({ baseUrl: BUILT_IN, cache: false, fetchImpl: s.plain, maxTotalUsd: label.includes("alone") ? undefined : 0.025, ...opts(s) });
    const errs = [];
    for (let i = 0; i < 3; i++) errs.push(await errOf(() => c.call("cheap", { n: i })));
    const sum = c.spendingSummary(), run = c.runSpend();
    ok(s.st.paid === 3 && errs.every((e) => e instanceof InsufficientFundsError && e.code === "INSUFFICIENT_FUNDS" && e.status === 402 && e.reason === "insufficient-funds" && e.paid === false && e.heldUsd === undefined),
      `${label}: three unfunded attempts on the built-in host are InsufficientFundsError, paid false (${errs.map((e) => `${e?.name}/${e?.paid}`).join(", ")})`);
    ok(sum.heldUsd === 0 && sum.heldCalls === 0 && sum.dailyUsd === 0 && run.heldUsd === 0 && run.totalUsd === 0, `${label}: nothing is held or spent after them (${JSON.stringify({ sum: sum.heldUsd, calls: sum.heldCalls, run })})`);
    ok(errs[0].body?.reason === "insufficient-funds" && errs[0].needs?.usd === 0.01 && errs[0].retry === "fund-wallet" && /holds less/.test(errs[0].message) && !/spending caps/.test(errs[0].message),
      `${label}: the error carries the server's body, needs and retry word, and says nothing about a hold`);
  }
  // A $0.025 total cap: three unfunded $0.01 attempts would have filled it. A fourth is still tried.
  {
    const s = seller(FUNDING);
    const c = new Agent402({ baseUrl: BUILT_IN, cache: false, fetchImpl: s.plain, fetch: s.fetch, x402Client: s.x402Client, maxTotalUsd: 0.025 });
    for (let i = 0; i < 3; i++) await errOf(() => c.call("cheap", { n: i }));
    const fourth = await errOf(() => c.call("cheap", { n: 4 }));
    ok(fourth instanceof InsufficientFundsError && s.st.paid === 4 && c.runSpend().remainingUsd === 0.025, `unfunded attempts leave maxTotalUsd whole: a fourth is still sent (${fourth?.name}, remaining ${c.runSpend().remainingUsd})`);
  }
  // A field the route's 402 lists as required is missing: refused before
  // anything is signed. A given one, or one the schema does not list, goes on.
  for (const [label, opts] of [
    ["the x402Client", (s) => ({ fetch: s.fetch, x402Client: s.x402Client })],
    ["the x402Client, caps off", (s) => ({ fetch: s.fetch, x402Client: s.x402Client, maxPerCallUsd: "off" })],
  ]) {
    const s = seller(FUNDING, { required: ["url"] });
    const c = new Agent402({ baseUrl: BUILT_IN, cache: false, fetchImpl: s.plain, ...opts(s) });
    const e = await errOf(() => c.call("cheap", {}));
    ok(e instanceof BadInputError && e.code === "BAD_INPUT" && e.paid === false && e.missing?.join() === "url" && /Nothing was signed or paid/.test(e.message) && s.st.paid === 0 && c.spendingSummary().heldUsd === 0, `${label}: an input without its required "url" is BAD_INPUT and nothing is signed (${e?.code}: ${e?.message})`);
    await errOf(() => c.call("cheap", { url: "https://example.com/" }));
    await errOf(() => c.call("cheap", { link: "https://example.com/" }));
    ok(s.st.paid === 2, `${label}: control: with the field, or with one the schema does not list, the call goes on (${s.st.paid} paid requests)`);
  }
  // A refusal that says the balance is short, by its own words: named so, and
  // still held, because only the built-in host's reason proves it unsettled.
  for (const [label, refusal, opts] of [["in its body", { error: "insufficient_funds" }, {}], ["in its PAYMENT-REQUIRED header", {}, { said: "Payment verification failed: insufficient balance" }]]) {
    const s = seller(refusal, opts);
    const c = new Agent402({ baseUrl: "https://seller.example", cache: false, fetchImpl: s.plain, fetch: s.fetch, x402Client: s.x402Client });
    const e = await errOf(() => c.call("cheap"));
    const told = sdk.toolErrorResult(e).error;
    ok(e instanceof InsufficientFundsError && /insufficient/.test(e.message) && /wallet does not hold enough/.test(told.nextStep) && e.paid === "unknown" && c.spendingSummary().heldUsd === 0.01, `a refusal that says the balance is short ${label} is INSUFFICIENT_FUNDS, and stays held (${e?.code}, ${e?.paid}: ${e?.message?.slice(0, 90)})`);
    for (const a of STANDALONE) {
      const mod = await import(join(ROOT, "adapters", a, "index.js"));
      const s2 = seller(refusal, opts);
      const e2 = await errOf(() => mod.agent402ToolSpecs({ baseUrl: "https://seller.example", fetchImpl: s2.plain, fetch: s2.fetch, x402Client: s2.x402Client }).find((t) => t.name === "agent402_call").execute({ slug: "cheap", params: {} }));
      ok(e2?.code === "INSUFFICIENT_FUNDS" && e2.paid === "unknown", `${a}: the same refusal reads the same (${e2?.code}, ${e2?.paid})`);
    }
  }
  {
    const s = seller({ error: "payment rejected" });
    const c = new Agent402({ baseUrl: BUILT_IN, cache: false, fetchImpl: s.plain, fetch: s.fetch, x402Client: s.x402Client });
    const e = await errOf(() => c.call("cheap"));
    const step = sdk.toolErrorResult(e).error.nextStep;
    ok(e?.code === "PAYMENT_REFUSED" && /First check that the paying wallet holds enough/.test(step), `any other refusal's nextStep starts with the wallet's balance (${step})`);
    const over = await errOf(() => new Agent402({ baseUrl: BUILT_IN, cache: false, maxPerCallUsd: 0.001, fetchImpl: s.plain, fetch: s.fetch, x402Client: s.x402Client }).call("cheap"));
    ok(over instanceof SpendingLimitError && over.paid === false, `SPENDING_LIMIT carries paid: false (${over?.paid})`);
  }
  // Controls: the hold stays wherever the answer does not prove the payment unsettled.
  {
    const other = seller(FUNDING);
    const c = new Agent402({ baseUrl: "https://seller.example", cache: false, fetchImpl: other.plain, fetch: other.fetch, x402Client: other.x402Client });
    const e = await errOf(() => c.call("cheap"));
    ok(e instanceof InsufficientFundsError && e.paid === "unknown" && e.heldUsd === 0.01 && c.spendingSummary().heldUsd === 0.01, `control: another host's insufficient-funds answer stays held (${e?.paid}, ${c.spendingSummary().heldUsd})`);
    const unconfirmed = seller({ reason: "settlement-unconfirmed", retry: "watch-transaction", hint: "the transfer may still land" });
    const c2 = new Agent402({ baseUrl: BUILT_IN, cache: false, fetchImpl: unconfirmed.plain, fetch: unconfirmed.fetch, x402Client: unconfirmed.x402Client });
    const e2 = await errOf(() => c2.call("cheap"));
    ok(e2 instanceof sdk.PaymentRefusedError && e2.code === "PAYMENT_REFUSED" && e2.reason === "settlement-unconfirmed" && e2.paid === "unknown" && c2.spendingSummary().heldUsd === 0.01, `control: the built-in host's other 402s stay held (${e2?.code}, ${e2?.paid})`);
    const failing = seller({ error: "boom" }, { status: 500 });
    const c3 = new Agent402({ baseUrl: BUILT_IN, cache: false, fetchImpl: failing.plain, fetch: failing.fetch, x402Client: failing.x402Client });
    const e3 = await errOf(() => c3.call("cheap"));
    ok(e3 instanceof ServerError && e3.code === "SERVER_ERROR" && e3.status === 500 && e3.body?.error === "boom" && e3.paid === "unknown" && c3.spendingSummary().heldUsd === 0.01, `control: a 500 after a sent payment is a ServerError and stays held (${e3?.code}, ${e3?.paid})`);
  }
  // The meta-tool adapters keep a ledger of their own: the same rule.
  for (const a of STANDALONE) {
    const mod = await import(join(ROOT, "adapters", a, "index.js"));
    const ledgerOf = (spec) => spec[Symbol.for("agent402.spendLedger")]();
    const run = async (baseUrl) => {
      const s = seller(FUNDING);
      const call = mod.agent402ToolSpecs({ baseUrl, fetchImpl: s.plain, fetch: s.fetch, x402Client: s.x402Client, dailyLimitUsd: 0.025 }).find((t) => t.name === "agent402_call");
      const errs = [];
      for (let i = 0; i < 3; i++) errs.push(await errOf(() => call.execute({ slug: "cheap", params: { n: i } })));
      return { errs, ledger: ledgerOf(call), paid: s.st.paid };
    };
    const own = await run(BUILT_IN);
    ok(own.paid === 3 && own.ledger.length === 0 && own.errs.every((e) => e instanceof InsufficientFundsError && e.code === "INSUFFICIENT_FUNDS" && e.body?.reason === "insufficient-funds" && /holds less/.test(e.message)),
      `${a}: three unfunded attempts on the built-in host leave its ledger empty and throw InsufficientFundsError (${own.paid} sent, ${own.ledger.length} held, ${own.errs.map((e) => e?.code).join(",")})`);
    const out = await run("https://seller.example");
    ok(out.ledger.length > 0 && out.errs.some((e) => e instanceof SpendingLimitError), `${a}: control: on another host the attempts count, and the daily limit refuses the third (${out.ledger.length} held, ${out.errs.map((e) => e?.code).join(",")})`);
  }
}

// ----------------------------------------------------------- the paid server
const verifies = [];
const facilitator = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/supported") return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
    if (req.url === "/verify") { verifies.push(Date.now()); return res.end(JSON.stringify({ isValid: false, invalidReason: "insufficient_funds" })); }
    res.end("{}");
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${facilitator.address().port}`;
const work = mkdtempSync(join(tmpdir(), "a402-client-errors-"));
const hadKey = process.env.AGENT402_CREDITS_KEY;
delete process.env.AGENT402_CREDITS_KEY;
let srv = null;
try {
  srv = await bootPaidServer({ label: "client-errors", env: { FACILITATOR_URL: F, AGENT402_BASE_RPC: `${F}/rpc`, POW_DIFFICULTY: "12" } });
  const BASE = srv.url;
  const wallet = () => {
    const xc = new X402Client();
    registerExactEvmScheme(xc, { signer: privateKeyToAccount(generatePrivateKey()) });
    return { x402Client: xc, fetch: wrapFetchWithPayment(fetch, xc) };
  };
  const GOOD = { url: "https://example.com/" };
  const BAD = { url: "not a url" };

  // --- the client
  {
    const funded = new Agent402({ baseUrl: BASE, cache: false, ...wallet() });
    const before = verifies.length;
    const noFunds = await errOf(() => funded.call("extract", GOOD));
    ok(noFunds instanceof InsufficientFundsError && noFunds instanceof Agent402Error && noFunds.code === "INSUFFICIENT_FUNDS" && noFunds.status === 402 && noFunds.reason === "insufficient-funds" && noFunds.body?.reason === "insufficient-funds" && noFunds.slug === "extract" && verifies.length === before + 1,
      `an empty wallet: InsufficientFundsError with code, status 402, reason and the server's body (${noFunds?.name}, ${noFunds?.code}, ${noFunds?.reason}; ${String(noFunds?.message).slice(0, 90)})`);
    const at = verifies.length;
    const bad = await errOf(() => funded.call("extract", BAD));
    ok(bad instanceof BadInputError && bad.code === "BAD_INPUT" && bad.status === 400 && bad.paid === false && bad.body?.error === "Invalid URL" && bad.reason === "invalid_input" && verifies.length === at,
      `a refused input with a wallet: BadInputError from the server's 400, nothing signed, the facilitator never asked (${bad?.name}, ${bad?.status}, ${bad?.paid}, verifies +${verifies.length - at})`);
    ok(funded.spendingSummary().heldCalls === 1, `the refused input holds nothing more against the caps (${funded.spendingSummary().heldCalls} held: the unfunded attempt, to a host that is not the built-in one)`);

    const bare = new Agent402({ baseUrl: BASE, cache: false });
    const noWallet = await errOf(() => bare.call("extract", GOOD));
    ok(noWallet instanceof WalletRequiredError && noWallet.code === "PAYMENT_SETUP_REQUIRED" && noWallet.code === sdk.WALLET_REQUIRED && noWallet.legacyCode === "WALLET_REQUIRED" && noWallet.status === 402 && noWallet.paid === false && noWallet.reason === null && noWallet.body && typeof noWallet.body === "object",
      `no wallet: WalletRequiredError with the 402's body (${noWallet?.name}, ${noWallet?.status})`);
    const badBare = await errOf(() => bare.call("extract", BAD));
    ok(badBare instanceof BadInputError && !(badBare instanceof WalletRequiredError) && badBare.status === 400 && /Invalid URL/.test(badBare.message) && !/wallet-only/.test(badBare.message),
      `a refused input with no wallet is the bad input, not a missing wallet (${badBare?.name}: ${String(badBare?.message).slice(0, 80)})`);
    const unknown = await errOf(() => bare.call("no-such-tool", {}));
    ok(unknown instanceof UnknownToolError && unknown.code === "UNKNOWN_TOOL" && unknown.status === 404 && unknown.slug === "no-such-tool" && unknown.paid === false, `an unknown slug: UnknownToolError with a code and status 404 (${unknown?.name}, ${unknown?.status})`);
    const unknownEstimate = await errOf(() => bare.estimate([{ slug: "no-such-tool" }]));
    ok(unknownEstimate instanceof UnknownToolError, "estimate() names an unknown slug the same way");
    const wrong = await errOf(() => bare.call("hash", { text: "x" }, { maxUsd: "lots" }));
    ok(wrong instanceof TypeError && !(wrong instanceof Agent402Error), "control: a wrong argument stays a TypeError");
    const five = [noFunds, bad, noWallet, unknown, sdk.errorOfAnswer("boom", { status: 500 })].map((e) => e?.code);
    ok(new Set(five).size === 5 && five.every((c) => typeof c === "string"), `no funds, bad input, wallet required, unknown tool and server error are five codes (${five.join(", ")})`);

    // A refused input on a free tool: the server's 400 at once, no proof-of-work.
    const hits = [];
    const counting = new Agent402({ baseUrl: BASE, cache: false, fetchImpl: (url, init) => { hits.push(String(url)); return fetch(url, init); } });
    const badFree = await errOf(() => counting.call("hash", { algo: "sha256" }));
    ok(badFree instanceof BadInputError && /text/.test(badFree.message) && !hits.some((u) => u.includes("/api/pow/challenge")) && !/after proof-of-work/.test(badFree.message),
      `a refused input on a free tool solves no proof-of-work (${badFree?.name}; ${hits.filter((u) => u.includes("/api/pow")).length} challenge reads)`);
    const good = await counting.call("hash", { text: "hello world", algo: "sha256" });
    ok(good.hex === "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9" && hits.some((u) => u.includes("/api/pow/challenge")), "control: a good call to the same tool is still paid for by proof-of-work");
    const down = new Agent402({ baseUrl: "http://127.0.0.1:1", cache: false });
    const net = await errOf(() => down.find("hash"));
    ok(net instanceof sdk.NetworkError && net.code === "NETWORK_ERROR" && net.status === null && net.cause instanceof Error, `no answer at all is a NetworkError with its cause (${net?.name})`);

    // find(): the free path is named, and nothing a row had is gone.
    const rows = await bare.find("hash text with sha256", { k: 5 });
    const raw = (await (await fetch(`${BASE}/api/find?q=${encodeURIComponent("hash text with sha256")}&k=5`)).json()).results;
    const hash = rows.find((r) => r.slug === "hash");
    ok(hash && hash.free === true && hash.freeVia === "proof-of-work" && hash.computePayable === true && typeof hash.price === "string", `find(): hash is free via proof-of-work and keeps its price (${JSON.stringify({ free: hash?.free, freeVia: hash?.freeVia, price: hash?.price })})`);
    ok(rows.length === raw.length && rows.every((r, i) => Object.keys(raw[i]).every((k) => JSON.stringify(r[k]) === JSON.stringify(raw[i][k])) && r.free === raw[i].computePayable), "find(): every field the server sent is kept, and free follows computePayable on every row");
    const paidRow = (await bare.find("extract the article from a url", { k: 5 })).find((r) => r.slug === "extract");
    ok(paidRow && paidRow.free === false && paidRow.freeVia === null, "find(): a wallet-only tool reads free: false");
  }

  // --- the adapters
  const mods = {};
  for (const a of STANDALONE) mods[a] = await import(join(ROOT, "adapters", a, "index.js"));
  for (const [a, frameworkStub] of Object.entries(CLIENT_BASED)) {
    // Run from a copy whose node_modules holds the client (and a stub of the
    // framework package), as scripts/test-adapter-credits-key.js does.
    const dir = join(work, a);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const f of JSON.parse(read(`adapters/${a}/package.json`)).files.filter((f) => f.endsWith(".js")).concat("package.json")) cpSync(join(ROOT, "adapters", a, f), join(dir, f));
    symlinkSync(join(ROOT, "client"), join(dir, "node_modules", "agent402-client"));
    for (const dep of ["zod", "@x402", "viem"]) if (existsSync(join(ROOT, "node_modules", dep))) symlinkSync(join(ROOT, "node_modules", dep), join(dir, "node_modules", dep));
    if (frameworkStub) {
      const [name, body] = frameworkStub;
      const p = join(dir, "node_modules", ...name.split("/"));
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "package.json"), JSON.stringify({ name, version: "0.0.0-stub", type: "module", main: "index.js" }));
      writeFileSync(join(p, "index.js"), body);
    }
    mods[a] = await import(join(dir, "index.js"));
  }
  const NAMES = ["Agent402Error", "WalletRequiredError", "SpendingLimitError", "UnknownToolError", "RequestFailedError", "InsufficientFundsError", "PaymentRefusedError", "BadInputError", "RateLimitedError", "ServerError", "NetworkError", "CallFailedError"];
  for (const [a, mod] of Object.entries(mods)) {
    ok(NAMES.every((n) => typeof mod[n] === "function") && typeof mod.toolErrorResult === "function" && JSON.stringify(mod.ERROR_CODES) === JSON.stringify(sdk.ERROR_CODES), `${a} exports the error classes, the codes and toolErrorResult`);
    // The code of a paid call with no way to pay: the constant's older name
    // equals the new code, and the older code string rides on the error,
    // out of its keys and its JSON form.
    const setup = new mod.WalletRequiredError("x");
    ok(mod.PaymentSetupRequiredError === mod.WalletRequiredError && setup instanceof mod.PaymentSetupRequiredError && new mod.PaymentSetupRequiredError("x") instanceof mod.WalletRequiredError && new mod.PaymentSetupRequiredError("x").name === "WalletRequiredError" && mod.PaymentSetupRequiredError.name === "WalletRequiredError",
      `${a}: PaymentSetupRequiredError is the same class as WalletRequiredError: instanceof holds for both names and e.name does not change`);
    ok(mod.PAYMENT_SETUP_REQUIRED === "PAYMENT_SETUP_REQUIRED" && mod.WALLET_REQUIRED === mod.PAYMENT_SETUP_REQUIRED && mod.ERROR_CODES.WalletRequiredError === mod.WALLET_REQUIRED && setup.code === mod.WALLET_REQUIRED,
      `${a}: WALLET_REQUIRED is the constant PAYMENT_SETUP_REQUIRED, and the error's code (${mod.WALLET_REQUIRED}, ${setup.code})`);
    ok(setup.legacyCode === "WALLET_REQUIRED" && !Object.keys(setup).includes("legacyCode") && !/WALLET_REQUIRED/.test(JSON.stringify({ ...setup, m: setup.message })) && new mod.BadInputError("x", { status: 400 }).legacyCode === undefined,
      `${a}: the error carries legacyCode "WALLET_REQUIRED", kept out of its keys, and no other error has one`);
    const asTool = mod.toolErrorResult(setup).error;
    ok(asTool.code === "PAYMENT_SETUP_REQUIRED" && /credits key \(bought by card\)/.test(asTool.nextStep) && !("legacyCode" in asTool) && mod.toolErrorResult(Object.assign(new mod.Agent402Error("old"), { code: "WALLET_REQUIRED" })).error.nextStep === asTool.nextStep,
      `${a}: the tool result names the new code, with the same next step for an error of an older copy`);
    // The client's classes for the adapters built on it; for the others the
    // same classes by name, each an instance of the client's.
    if (a in CLIENT_BASED) ok(NAMES.every((n) => mod[n] === sdk[n]), `${a}: they are agent402-client's own classes`);
    else ok(new mod.BadInputError("x", { status: 400 }) instanceof BadInputError && new BadInputError("x", { status: 400 }) instanceof mod.BadInputError, `${a}: its copy's errors are instances of agent402-client's classes, and the reverse`);
  }

  // name -> (options) => (slug, params) => the tool's answer
  const callers = {};
  for (const a of STANDALONE) callers[a] = (opts) => { const call = mods[a].agent402ToolSpecs({ baseUrl: BASE, ...opts }).find((s) => s.name === "agent402_call"); return (slug, params) => call.execute({ slug, params }); };
  for (const a of ["anthropic-tools", "openai-tools", "strands", "llamaindex"]) callers[a] = (opts) => { const execute = mods[a].agent402Execute({ baseUrl: BASE, ...opts }); return (slug, params) => execute(slug, params); };
  for (const [a, build] of Object.entries(callers)) {
    const paying = build(wallet());
    const at = verifies.length;
    const noFunds = await errOf(() => paying("extract", GOOD));
    ok(noFunds instanceof InsufficientFundsError && noFunds.code === "INSUFFICIENT_FUNDS" && noFunds.status === 402 && noFunds.reason === "insufficient-funds" && noFunds.body?.reason === "insufficient-funds" && verifies.length === at + 1 && /holds less/.test(noFunds.message),
      `${a}: an empty wallet is InsufficientFundsError with the server's body and sentence (${noFunds?.name}, ${noFunds?.code}; ${String(noFunds?.message).slice(0, 70)})`);
    const at2 = verifies.length;
    const bad = await errOf(() => paying("extract", BAD));
    ok(bad instanceof BadInputError && bad.code === "BAD_INPUT" && bad.status === 400 && bad.body?.error === "Invalid URL" && verifies.length === at2, `${a}: a refused input is BadInputError from the server's 400, nothing signed (${bad?.name}, ${bad?.status})`);
    const bare = build({});
    const noWallet = await errOf(() => bare("extract", GOOD));
    ok(noWallet instanceof WalletRequiredError && noWallet.code === "PAYMENT_SETUP_REQUIRED" && noWallet.legacyCode === "WALLET_REQUIRED" && noWallet.status === 402, `${a}: no wallet is WalletRequiredError (${noWallet?.name}, ${noWallet?.code})`);
    const badBare = await errOf(() => bare("extract", BAD));
    ok(badBare instanceof BadInputError && badBare.status === 400, `${a}: a refused input with no wallet is the bad input (${badBare?.name})`);
    const unknown = await errOf(() => bare("no-such-tool", {}));
    ok(unknown instanceof UnknownToolError && unknown.code === "UNKNOWN_TOOL" && unknown.status === 404, `${a}: an unknown slug is UnknownToolError (${unknown?.name}, ${unknown?.code})`);
    const badFree = await errOf(() => bare("hash", { algo: "sha256" }));
    ok(badFree instanceof BadInputError && /text/.test(badFree.message), `${a}: a refused input on a free tool is BadInputError (${badFree?.name})`);
    const good = await bare("hash", { text: "hello world", algo: "sha256" });
    ok(good?.hex?.startsWith("b94d27b9"), `${a}: control: a good free call still answers`);

    // One spec by its name: the same tool, and a name that is none is refused.
    if (["ai-sdk", "google-adk", "langchain", "openai-agents"].includes(a)) ok(mods[a].agent402ToolSpec("agent402_call", { baseUrl: BASE }).name === "agent402_call" && /takes one of agent402_find/.test((await errOf(async () => mods[a].agent402ToolSpec("nope", { baseUrl: BASE })))?.message || ""), `${a}: agent402ToolSpec gives one tool by its name`);
    // returnErrors: the same failures as the tool's result.
    const soft = build({ returnErrors: true });
    const asResult = await soft("extract", GOOD);
    ok(asResult?.ok === false && asResult.error?.code === "PAYMENT_SETUP_REQUIRED" && asResult.error.status === 402 && asResult.error.slug === "extract" && typeof asResult.error.nextStep === "string" && asResult.error.nextStep.length > 20,
      `${a}: returnErrors hands the failure back as { ok: false, error: { code, nextStep } } (${JSON.stringify(asResult?.error?.code)})`);
    const softBad = await soft("extract", BAD);
    ok(softBad?.ok === false && softBad.error.code === "BAD_INPUT" && /Invalid URL/.test(softBad.error.message), `${a}: returnErrors on a refused input carries the server's message`);
    // A slug the catalog does not have: message and nextStep both name the search tool the model holds.
    const finds = STANDALONE.includes(a) ? "agent402_find" : "catalog_find";
    const softUnknown = STANDALONE.includes(a) ? await soft("no-such-tool", {}) : await soft("catalog_call", { slug: "no-such-tool", params: {} });
    ok(softUnknown?.error?.code === "UNKNOWN_TOOL" && softUnknown.error.message.includes(`use ${finds}`) && softUnknown.error.nextStep === `No tool has this slug. Search for one with ${finds}, then call it by the slug it returns.`,
      `${a}: an unknown slug's message and nextStep both point to ${finds} (${softUnknown?.error?.message} / ${softUnknown?.error?.nextStep})`);
    const softGood = await soft("hash", { text: "hello world", algo: "sha256" });
    ok(softGood?.hex?.startsWith("b94d27b9"), `${a}: returnErrors leaves a good answer as it is`);
  }

  // The meta-tool adapters' find rows name the free path too.
  for (const a of STANDALONE) {
    const found = await mods[a].agent402ToolSpecs({ baseUrl: BASE }).find((s) => s.name === "agent402_find").execute({ task: "hash text with sha256" });
    const hash = found.results.find((r) => r.slug === "hash");
    ok(hash?.free === true && hash.freeVia === "proof-of-work" && typeof found.query === "string", `${a}: agent402_find rows carry free and freeVia`);
  }

  // A slugs list says which slug it left out and why.
  for (const a of ["anthropic-tools", "openai-tools", "strands", "llamaindex"]) {
    const nameOf = (t) => t?.function?.name ?? t?.name;
    const warned = [];
    const warn = console.warn;
    console.warn = (...args) => { warned.push(args.join(" ")); };
    let kit, quiet, explicit, withWallet;
    try {
      kit = await mods[a].agent402Tools({ baseUrl: BASE, slugs: ["hash", "extract", "no-such-tool"] });
      const n = warned.length;
      quiet = await mods[a].agent402Tools({ baseUrl: BASE, slugs: ["hash", "extract"], onDroppedSlug: "ignore" });
      explicit = await mods[a].agent402Tools({ baseUrl: BASE, slugs: ["hash", "extract"], freeOnly: true });
      withWallet = await mods[a].agent402Tools({ baseUrl: BASE, slugs: ["hash", "extract"], freeOnly: false, ...wallet() });
      ok(warned.length === n, `${a}: onDroppedSlug "ignore", an explicit freeOnly: true and a list with nothing left out print nothing`);
    } finally { console.warn = warn; }
    ok(kit.tools.map(nameOf).join() === "hash" && warned.length === 1 && /"extract" was left out: it is paid and no way to pay is set/.test(warned[0]) && /AGENT402_CREDITS_KEY/.test(warned[0]) && /"no-such-tool" was left out: the catalog/.test(warned[0]),
      `${a}: a slugs list warns once, naming each slug it left out and why (${warned[0]?.slice(0, 120)})`);
    ok(JSON.stringify(kit.dropped.map((x) => [x.slug, x.reason]).sort()) === JSON.stringify([["extract", "wallet-required"], ["no-such-tool", "unknown"]]) && quiet.dropped.length === 1 && explicit.dropped.length === 0 && withWallet.dropped.length === 0 && withWallet.tools.length === 2,
      `${a}: the returned dropped list names them; with freeOnly: false nothing is left out`);
    const thrown = await errOf(() => mods[a].agent402Tools({ baseUrl: BASE, slugs: ["hash", "extract"], onDroppedSlug: "throw" }));
    ok(thrown instanceof WalletRequiredError && /"extract" was left out/.test(thrown.message) && thrown.dropped?.[0]?.slug === "extract", `${a}: onDroppedSlug "throw" is a WalletRequiredError naming the slug (${thrown?.name})`);
    const thrownUnknown = await errOf(() => mods[a].agent402Tools({ baseUrl: BASE, slugs: ["no-such-tool"], onDroppedSlug: "throw" }));
    ok(thrownUnknown instanceof UnknownToolError && thrownUnknown.slug === "no-such-tool", `${a}: an unknown slug throws UnknownToolError there`);
  }

  // The adapters that answer in their framework's own shape name the code in it.
  {
    const specs = await mods["virtuals-game"].agent402FunctionSpecs({ baseUrl: BASE, slugs: [] });
    const call = specs.specs.find((s) => s.name === "agent402_call");
    const bad = await call.executable({ slug: "extract", params: JSON.stringify(BAD) });
    ok(bad.status === "failed" && /\[BAD_INPUT\]/.test(bad.feedback) && /Invalid URL/.test(bad.feedback), `virtuals-game: a refused input is a failed function naming BAD_INPUT (${bad.feedback.slice(0, 90)})`);
    const noWallet = await call.executable({ slug: "extract", params: JSON.stringify(GOOD) });
    ok(noWallet.status === "failed" && /no way to pay/.test(noWallet.feedback), "virtuals-game: no wallet keeps its own sentence");

    const noTool = await call.executable({ slug: "no-such-tool", params: "{}" });
    ok(noTool.status === "failed" && /\[UNKNOWN_TOOL\]/.test(noTool.feedback) && /agent402_find/.test(noTool.feedback) && !/client\.find/.test(noTool.feedback), `virtuals-game: an unknown slug points to agent402_find (${noTool.feedback})`);

    const runtime = { getSetting: (k) => (k === "AGENT402_BASE_URL" ? BASE : null) };
    const res = await mods.eliza.callAction.handler(runtime, { content: {} }, null, { parameters: { slug: "extract", params: BAD } }, null);
    ok(res.success === false && res.data.errorCode === "invalid_parameters" && res.data.agent402Code === "BAD_INPUT" && res.data.status === 400, `eliza: a refused input carries agent402Code BAD_INPUT and the status (${JSON.stringify({ errorCode: res.data.errorCode, agent402Code: res.data.agent402Code })})`);
    const res2 = await mods.eliza.callAction.handler(runtime, { content: {} }, null, { parameters: { slug: "extract", params: GOOD } }, null);
    ok(res2.success === false && res2.data.errorCode === "payment_required" && res2.data.agent402Code === "PAYMENT_SETUP_REQUIRED", "eliza: no wallet is payment_required with agent402Code PAYMENT_SETUP_REQUIRED");

    const res3 = await mods.eliza.callAction.handler(runtime, { content: {} }, null, { parameters: { slug: "no-such-tool", params: {} } }, null);
    ok(res3.success === false && res3.data.agent402Code === "UNKNOWN_TOOL" && /AGENT402_FIND/.test(JSON.stringify(res3)) && !/client\.find/.test(JSON.stringify(res3)), `eliza: an unknown slug points to AGENT402_FIND (${JSON.stringify(res3).slice(0, 300)})`);

    const zod = await import("zod");
    const actions = await mods.agentkit.agent402Actions({ baseUrl: BASE, zod: zod.z, creditsKey: null });
    const invoke = actions.find((x) => x.name === "agent402_call").invoke;
    const akBad = await errOf(() => invoke(null, { slug: "extract", params: BAD }));
    ok(akBad instanceof BadInputError && akBad.code === "BAD_INPUT", `agentkit: a refused input throws BadInputError (${akBad?.name})`);
    const akNone = await errOf(() => invoke(null, { slug: "no-such-tool", params: {} }));
    ok(akNone instanceof UnknownToolError && /use agent402_find/.test(akNone.message) && sdk.toolErrorResult(akNone).error.nextStep.includes("agent402_find"), `agentkit: an unknown slug points to agent402_find (${akNone?.message})`);
  }
} catch (e) {
  fail++;
  console.error(`FAIL - the suite threw: ${e?.stack || e}`);
} finally {
  if (hadKey !== undefined) process.env.AGENT402_CREDITS_KEY = hadKey;
  rmSync(work, { recursive: true, force: true });
  if (srv) await srv.stop().catch(() => {});
  await new Promise((r) => { facilitator.closeAllConnections?.(); facilitator.close(() => r()); });
}

console.log(`\ntest-client-errors: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
