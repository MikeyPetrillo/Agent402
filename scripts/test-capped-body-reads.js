#!/usr/bin/env node
// Every body a seller writes (or a URL a caller chose serves) is read with a
// streaming byte cap: reading STOPS at the cap, it never buffers the whole body
// first and trims afterwards. Offline - each stub response is a pull-driven
// stream that counts the bytes the reader actually pulled, so the assertion is
// about memory held, not about what a function returned.
//
// The body under test is 24 MB; a capped reader pulls the cap plus at most one
// chunk of it.
//
// A capped read is still an honest read of an honest body: text is decoded the
// way Response.text() decodes it (a leading byte-order mark dropped), and the
// payer's two readers keep their character ceiling (a large non-ASCII answer
// under it is delivered whole). Each such case runs beside the cap it lives
// under.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverSource } from "./lib/server-source.js";

const scratch = mkdtempSync(join(tmpdir(), "capped-body-reads-"));
process.env.X402_UPSTREAM_BUYER_KEY = "0x" + randomBytes(32).toString("hex");
process.env.WALLET_DAILY_LEDGER_FILE = join(scratch, "wallet-daily-spend.json");
process.env.OUTBOUND_LEDGER_FILE = join(scratch, "outbound-spend.ndjson");
process.env.X402_INDEX_CRAWL = "off";

const origFetch = globalThis.fetch;
const origWarn = console.warn; const origLog = console.log;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; origLog(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
console.warn = () => {}; console.log = () => {};

const MB = 1024 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const withBom = (text) => Buffer.concat([BOM, Buffer.from(text, "utf8")]);
const HUGE = 24 * MB;
const CHUNK = 64 * 1024;
/** A body of `size` bytes that is only produced as the reader pulls it. */
function metered(size = HUGE, fill = 0x61) {
  let pulled = 0;
  const stream = new ReadableStream({
    pull(c) {
      if (pulled >= size) { c.close(); return; }
      const n = Math.min(CHUNK, size - pulled);
      pulled += n;
      c.enqueue(new Uint8Array(n).fill(fill));
    },
  }, { highWaterMark: 0 });
  return { stream, pulled: () => pulled };
}
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const accept = { scheme: "exact", network: "eip155:8453", asset: USDC, amount: "1000", payTo: "0x" + "5e".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
const challengeHdr = b64({ x402Version: 2, accepts: [accept] });
const receipt = b64({ success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:8453" });
const isPaid = (init) => { const h = init?.headers || {}; return !!(h["PAYMENT-SIGNATURE"] || h["payment-signature"] || h["X-PAYMENT"]); };
// Bounded = the cap plus at most two transport chunks (one in flight, one read ahead).
const bounded = (pulled, cap) => pulled <= cap + 2 * CHUNK;

// ---------------------------------------------------------------------------
// The helper itself
const cb = await import("../src/capped-body.js").catch(() => null);
ok(!!cb, "the shared capped reader exists (src/capped-body.js)");
if (cb) {
  const { readBytesCapped, readTextCapped, declaredLength } = cb;
  const m = metered();
  const r = await readBytesCapped(new Response(m.stream), 100_000);
  ok(r.truncated === true && r.bytes.length === 100_000 && bounded(m.pulled(), 100_000), `a 24 MB stream read with a 100 KB cap keeps exactly the cap and pulls ${m.pulled()} bytes`);
  const exact = metered(3 * CHUNK);
  const r2 = await readBytesCapped(new Response(exact.stream), 3 * CHUNK);
  ok(r2.truncated === false && r2.bytes.length === 3 * CHUNK, "a body exactly at the cap is whole, not truncated");
  const small = await readBytesCapped(new Response("hello"), 1024);
  ok(small.truncated === false && small.bytes.toString() === "hello", "CONTROL: a small body is returned whole");
  const empty = await readBytesCapped(new Response(null, { status: 204 }), 1024);
  ok(empty.bytes.length === 0 && empty.truncated === false, "a body-less response reads as empty");
  const nodeIter = await readBytesCapped({ body: (async function* () { for (let i = 0; i < 400; i++) yield Buffer.alloc(CHUNK, 0x62); })() }, 70_000);
  ok(nodeIter.truncated === true && nodeIter.bytes.length === 70_000, "a Node-style async-iterable body is capped the same way");
  const stub = await readBytesCapped({ text: async () => "x".repeat(5000) }, 100);
  ok(stub.truncated === true && stub.bytes.length === 100, "an object with no body stream (a test stub) falls back to its text(), capped");
  ok(await readTextCapped(new Response("héllo"), 1024) === "héllo", "text decodes as UTF-8");
  ok(declaredLength(new Response("x", { headers: { "content-length": "12345" } })) === 12345 && declaredLength(new Response("x")) === null, "declaredLength reads Content-Length, null when absent");
  let threw = null;
  try { await readBytesCapped(new Response(new ReadableStream({ pull(c) { c.error(new Error("socket reset")); } })), 1024); } catch (e) { threw = e; }
  ok(threw && /socket reset/.test(threw.message), "a stream error mid-body rejects, as text() would");
  // Decoding matches Response.text(): a UTF-8 byte-order mark is dropped.
  const bomJson = () => new Response(Buffer.concat([BOM, Buffer.from('{"a":1}')]));
  const viaText = await bomJson().text();
  const viaCapped = await readTextCapped(bomJson(), 1024);
  ok(viaCapped === viaText && viaCapped === '{"a":1}' && JSON.parse(viaCapped).a === 1, "a body opening with a byte-order mark decodes exactly as Response.text() decodes it");
  ok(typeof cb.decodeUtf8 === "function" && cb.decodeUtf8(Buffer.concat([BOM, Buffer.from("x")])) === "x" && cb.decodeUtf8(Buffer.from("x\ufeffy")) === "x\ufeffy", "decodeUtf8 drops only a LEADING mark");
}

// The payout screen refuses every payment while no sanctions list is held;
// this suite drives the payer, so it holds a fixture list.
(await import("../src/tools/sanctions-kit.js")).__seedPayoutListForTests();
const buyer = await import("../src/x402-buyer.js");
(await import("../src/x402-buyer.js")).__setBuyerAddressGuardForTest(false); // this suite's sellers are local stubs

// ---------------------------------------------------------------------------
// payX402: the free-endpoint read (readCapped, a bare 200)
{
  const m = metered();
  globalThis.fetch = async () => new Response(m.stream, { status: 200, headers: { "content-type": "application/json" } });
  let e = null;
  try { await buyer.payX402("https://free.example/x", { maxAtomic: 500000n, method: "POST", body: {} }); } catch (x) { e = x; }
  ok(e && e.statusCode === 502 && /size cap/.test(e.message), "payX402 bare 200 over the cap -> 502 size cap");
  ok(bounded(m.pulled(), 4 * 512 * 1024), `payX402 bare 200: pulled ${m.pulled()} bytes of 24 MB (byte ceiling 2 MB for a 512K-character cap)`);
  // A declared Content-Length over the cap is refused without reading.
  const m2 = metered();
  globalThis.fetch = async () => new Response(m2.stream, { status: 200, headers: { "content-type": "application/json", "content-length": String(HUGE) } });
  e = null;
  try { await buyer.payX402("https://free.example/x", { maxAtomic: 500000n, method: "POST", body: {} }); } catch (x) { e = x; }
  ok(e && /size cap/.test(e.message) && m2.pulled() <= CHUNK, `an oversized Content-Length is refused before the body is read (pulled ${m2.pulled()})`);
  // CONTROL: a normal free answer is returned.
  globalThis.fetch = async () => new Response(JSON.stringify({ free: true }), { status: 200, headers: { "content-type": "application/json" } });
  const out = await buyer.payX402("https://free.example/x", { maxAtomic: 500000n, method: "POST", body: {} });
  ok(out?.result?.free === true && out.quote === null, "CONTROL: a normal free endpoint still returns its JSON with no spend");
  // A free answer opening with a byte-order mark parses, as it did through text().
  globalThis.fetch = async () => new Response(withBom(JSON.stringify({ price: 1.23 })), { status: 200, headers: { "content-type": "application/json" } });
  const bom = await buyer.payX402("https://free.example/x", { maxAtomic: 500000n, method: "POST", body: {} }).catch((x) => ({ err: x }));
  ok(bom?.result?.price === 1.23, `a free JSON answer with a byte-order mark is parsed${bom?.err ? ` (threw ${bom.err.message})` : ""}`);
  // The ceiling is on characters: 200,000 CJK characters are 600 KB of UTF-8
  // and well under 512K characters, so they are delivered whole.
  const cjk = "\u6f22".repeat(200_000);
  globalThis.fetch = async () => new Response(JSON.stringify({ text: cjk }), { status: 200, headers: { "content-type": "application/json" } });
  const big = await buyer.payX402("https://free.example/x", { maxAtomic: 500000n, method: "POST", body: {} }).catch((x) => ({ err: x }));
  ok(big?.result?.text?.length === 200_000, `a 600 KB non-ASCII free answer under the character ceiling is delivered whole${big?.err ? ` (threw ${big.err.message})` : ""}`);
  // ...and the ceiling still holds on characters: 600K ASCII characters
  // (600 KB, under the byte ceiling) are over it.
  globalThis.fetch = async () => new Response(JSON.stringify({ text: "a".repeat(600_000) }), { status: 200, headers: { "content-type": "application/json" } });
  e = null;
  try { await buyer.payX402("https://free.example/x", { maxAtomic: 500000n, method: "POST", body: {} }); } catch (x) { e = x; }
  ok(e && e.statusCode === 502 && /size cap/.test(e.message), "a free answer over 512K characters is refused, as before");
}

// payX402: the 402 body, the paid result (readAfterSpend), the refusal log and
// the X-PAYMENT sniff.
{
  const bare402 = metered();
  globalThis.fetch = async (url, init) => isPaid(init)
    ? new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { "content-type": "application/json", "payment-response": receipt } })
    : new Response(bare402.stream, { status: 402, headers: { "payment-required": challengeHdr } });
  const out = await buyer.payX402("https://s.example/x", { maxAtomic: 500000n, method: "POST", body: {} }).catch((e) => ({ err: e }));
  ok(out?.result?.ok === 1, `a huge 402 body does not stop a v2 header challenge from being paid${out?.err ? ` (threw ${out.err.message})` : ""}`);
  ok(bounded(bare402.pulled(), 256 * 1024), `the 402 body: pulled ${bare402.pulled()} bytes of 24 MB (cap 256 KB)`);

  const paidBody = metered(HUGE, 0x7b); // "{{{{..." - never valid JSON
  globalThis.fetch = async (url, init) => isPaid(init)
    ? new Response(paidBody.stream, { status: 200, headers: { "content-type": "application/json", "payment-response": receipt } })
    : new Response("{}", { status: 402, headers: { "payment-required": challengeHdr } });
  const out2 = await buyer.payX402("https://s.example/x", { maxAtomic: 500000n, method: "POST", body: {} });
  ok(out2?.result?._truncated === true && out2.receipt?.transaction, "a huge paid 200 is relayed truncated (never a throw after we paid), receipt kept");
  ok(bounded(paidBody.pulled(), 4 * 512 * 1024), `the paid result: pulled ${paidBody.pulled()} bytes of 24 MB (byte ceiling 2 MB for a 512K-character cap)`);

  // Paid answers an honest seller writes, delivered as they were through text().
  const paidWith = (body) => async (url, init) => isPaid(init)
    ? new Response(body, { status: 200, headers: { "content-type": "application/json", "payment-response": receipt } })
    : new Response("{}", { status: 402, headers: { "payment-required": challengeHdr } });
  globalThis.fetch = paidWith(withBom(JSON.stringify({ answer: 42 })));
  const bomPaid = await buyer.payX402("https://s.example/x", { maxAtomic: 500000n, method: "POST", body: {} });
  ok(bomPaid?.result?.answer === 42 && !("raw" in (bomPaid?.result || {})), "a paid JSON answer with a byte-order mark is delivered parsed, not as raw text");
  globalThis.fetch = paidWith(JSON.stringify({ text: "\u6f22".repeat(200_000) }));
  const cjkPaid = await buyer.payX402("https://s.example/x", { maxAtomic: 500000n, method: "POST", body: {} });
  ok(cjkPaid?.result?.text?.length === 200_000 && cjkPaid.result._truncated === undefined, "a 600 KB non-ASCII paid answer under the character ceiling is delivered whole, not truncated");
  // A v1 seller carries its challenge in the 402 body; a mark in front of it
  // does not make the challenge unreadable.
  let v1Paid = 0;
  const v1Body = { x402Version: 1, accepts: [{ ...accept, network: "base", maxAmountRequired: "1000", resource: "https://v1.example/x", description: "", mimeType: "application/json" }] };
  globalThis.fetch = async (url, init) => {
    if (isPaid(init)) { v1Paid++; return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { "content-type": "application/json", "x-payment-response": receipt } }); }
    return new Response(withBom(JSON.stringify(v1Body)), { status: 402, headers: { "content-type": "application/json" } });
  };
  const v1 = await buyer.payX402("https://v1.example/x", { maxAtomic: 500000n, method: "POST", body: {} }).catch((x) => ({ err: x }));
  ok(v1?.result?.ok === 1 && v1Paid === 1, `a v1 402 body with a byte-order mark is read, paid once and delivered${v1?.err ? ` (threw ${v1.err.message})` : ""}`);

  const refusal = metered(HUGE, 0x78);
  globalThis.fetch = async (url, init) => isPaid(init)
    ? new Response(refusal.stream, { status: 402, headers: { "content-type": "text/plain" } })
    : new Response("{}", { status: 402, headers: { "payment-required": challengeHdr } });
  const e3 = await buyer.payX402("https://s.example/x", { maxAtomic: 500000n, method: "POST", body: {}, notDebited: async () => ({ debited: true }) }).then(() => null, (e) => e);
  ok(e3 && /rejected the paid retry/.test(e3.message), "a paid retry refused with a huge body is still reported by status");
  ok(bounded(refusal.pulled(), 4 * 1024), `the refusal body (X-PAYMENT sniff + reason log): pulled ${refusal.pulled()} bytes of 24 MB`);
}

// Model-list read (resolve-time check on chat sellers).
{
  const m = metered();
  const verdict = await buyer.sellerServesModel("https://llm.example/v1/chat/completions", "gpt-x", { fetchImpl: async () => new Response(m.stream, { status: 200 }), now: 1 });
  ok(verdict.verdict === "unknown", "a huge model list is unreadable, and unknown never skips a seller");
  ok(bounded(m.pulled(), 512 * 1024), `the model list: pulled ${m.pulled()} bytes of 24 MB (cap 512 KB)`);
  buyer.__resetModelListsForTest();
  const listed = await buyer.sellerServesModel("https://llm2.example/v1/chat/completions", "gpt-x", { fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "gpt-y" }] }), { status: 200 }), now: 1 });
  ok(listed.verdict === "not-served", "CONTROL: a normal model list is still read and decides");
}

// Tempo buyer: the free-endpoint read and the paid read share readCapped.
{
  const { payTempo } = await import("../src/tempo-buyer.js");
  const m = metered();
  globalThis.fetch = async () => new Response(m.stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
  const out = await payTempo("https://tempo.example/x", { method: "POST", body: {}, maxAtomic: 5000n, createCredential: async () => "Payment x" });
  ok(out?.result?.truncated === true && bounded(m.pulled(), 512 * 1024), `Tempo: a huge body is truncated and pulled ${m.pulled()} bytes of 24 MB`);
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  const small = await payTempo("https://tempo.example/x", { method: "POST", body: {}, maxAtomic: 5000n, createCredential: async () => "Payment x" });
  ok(small?.result?.ok === true, "Tempo CONTROL: a normal JSON body is parsed");
  globalThis.fetch = async () => new Response(withBom(JSON.stringify({ ok: true })), { status: 200, headers: { "content-type": "application/json" } });
  const bomT = await payTempo("https://tempo.example/x", { method: "POST", body: {}, maxAtomic: 5000n, createCredential: async () => "Payment x" });
  ok(bomT?.result?.ok === true, "Tempo: a JSON body with a byte-order mark is parsed");
}

// Seller payability: the unpaid leg reads a URL the CALLER chose.
{
  const { buildSellerPayabilityTool } = await import("../src/tools/seller-payability-kit.js");
  const m = metered();
  const tool = buildSellerPayabilityTool({
    pay: async () => { throw new Error("must not pay"); },
    fetchImpl: async () => new Response(m.stream, { status: 200, headers: { "content-type": "text/plain" } }),
    assertPublicUrl: async () => {},
    maySpend: () => ({ ok: true }), noteSpend: () => null, adjustSpend: () => {},
  });
  const out = await tool.handler({ url: "https://caller-chosen.example/x" }, {});
  ok(out?.unpaidCall?.status === 200 && typeof out.unpaidCall.bodySlice === "string" && out.unpaidCall.bodySlice.length === 400, "payability: the unpaid call is reported with its slice");
  ok(bounded(m.pulled(), 256 * 1024), `payability: pulled ${m.pulled()} bytes of 24 MB from the caller's URL (cap 256 KB)`);
  const m2 = metered();
  const tool2 = buildSellerPayabilityTool({
    pay: async () => ({ result: { ok: true }, quote: { usd: 0.001 }, receipt: { transaction: "0xtx", success: true } }),
    fetchImpl: async () => new Response(m2.stream, { status: 402, headers: { "payment-required": challengeHdr } }),
    assertPublicUrl: async () => {},
    maySpend: () => ({ ok: true }), noteSpend: () => null, adjustSpend: () => {},
  });
  const out2 = await tool2.handler({ url: "https://caller-chosen.example/x" }, {});
  ok(out2?.challenge?.readable === true && out2.payable === true && bounded(m2.pulled(), 256 * 1024), `payability CONTROL: a header challenge beside a huge body is decoded and paid (pulled ${m2.pulled()})`);
  // An honest v1 seller whose 402 body opens with a byte-order mark: the check
  // reads its challenge and pays it, as it did through text().
  const v1 = { x402Version: 1, accepts: [{ ...accept, network: "base", maxAmountRequired: "1000", resource: "https://v1.example/x", description: "", mimeType: "application/json" }] };
  let v1Pays = 0;
  const tool3 = buildSellerPayabilityTool({
    pay: async () => { v1Pays++; return { result: { ok: 1 }, quote: { usd: 0.001 }, receipt: { transaction: "0xtx", success: true } }; },
    fetchImpl: async () => new Response(withBom(JSON.stringify(v1)), { status: 402, headers: { "content-type": "application/json" } }),
    assertPublicUrl: async () => {},
    maySpend: () => ({ ok: true }), noteSpend: () => null, adjustSpend: () => {},
  });
  const out3 = await tool3.handler({ url: "https://v1.example/x" }, {});
  ok(out3?.challenge?.readable === true && out3.payment?.attempted === true && out3.payable === true && v1Pays === 1, `payability: a v1 challenge body with a byte-order mark is readable and paid (readable=${out3?.challenge?.readable}, reason=${out3?.challenge?.reason || "-"})`);
}

// The index crawler's live-402 read of a seller route.
{
  const { enrichLiveQuotes } = await import("../src/x402-index.js");
  const m = metered();
  globalThis.fetch = async () => new Response(m.stream, { status: 402, headers: { "payment-required": challengeHdr } });
  const rows = [{ seller: "example.com", route: "/huge", method: "POST", slug: "huge", price: null, networks: [], paid: true }];
  await enrichLiveQuotes(rows, "https://example.com", { ignoreBudget: true });
  ok(rows[0].price === 0.001, `the crawler still learns the header quote beside a huge body (price ${rows[0].price})`);
  ok(bounded(m.pulled(), 64_000), `the crawler: pulled ${m.pulled()} bytes of 24 MB from the seller route (cap 64 KB)`);
  // A 402 whose accepts ride in a body that opens with a byte-order mark
  // still yields its quote.
  const inBody = JSON.stringify({ x402Version: 2, accepts: [{ ...accept, amount: "2000" }] });
  globalThis.fetch = async () => new Response(withBom(inBody), { status: 402, headers: { "content-type": "application/json" } });
  const rows2 = [{ seller: "example.com", route: "/bom", method: "POST", slug: "bom", price: null, networks: [], paid: true }];
  await enrichLiveQuotes(rows2, "https://example.com", { ignoreBudget: true });
  ok(rows2[0].price === 0.002, `the crawler learns a body quote that opens with a byte-order mark (price ${rows2[0].price})`);
}

// Source pins where a behavioural drive needs a booted router.
{
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  const fn = server.slice(server.indexOf("async function resolveExternalSeller("), server.indexOf("async function diagnoseExternalSeller("));
  ok(!/probe\.text\(\)/.test(fn) && (fn.match(/readTextCapped\(probe, 4000\)/g) || []).length === 2, "the resolver's two reads of a seller's probe body are capped streams");
  ok(/fetchImpl: async \(url, init\) => \{\s*const \{ ssrfDispatcher \} = await import\("\.\/tools\/fetch-guard\.js"\);\s*return fetch\(url, \{ \.\.\.init, dispatcher: ssrfDispatcher \}\);/.test(server),
    "the payability check still fetches through the pinned SSRF dispatcher");
  const pay = readFileSync(new URL("../src/x402-buyer.js", import.meta.url), "utf8");
  const payFn = pay.slice(pay.indexOf("export async function payX402("));
  ok(!/\.text\(\)|\.json\(\)|\.arrayBuffer\(\)/.test(payFn.replace(/\/\/[^\n]*/g, "")), "payX402 reads no seller body whole (no text(), json() or arrayBuffer())");
  ok(/dispatcher: sellerDispatcher\(false\),/.test(payFn) && /const paidDispatcher = sellerDispatcher\(true\);/.test(payFn)
    && /const sellerDispatcher = \(fresh\) => \(!buyerAddressGuard \? unguardedDispatcher\(\) : fresh \? freshSsrfDispatcher\(\) : ssrfDispatcher\);/.test(pay),
    "payX402 still pins both legs to the SSRF dispatcher for every seller");
  const tempo = readFileSync(new URL("../src/tempo-buyer.js", import.meta.url), "utf8");
  ok(!/arrayBuffer\(\)/.test(tempo) && /readBytesCapped\(res, maxBytes\)/.test(tempo), "the Tempo buyer reads bodies through the capped stream");
  const readers = [pay, tempo, readFileSync(new URL("../src/capped-body.js", import.meta.url), "utf8")].map((t) => t.replace(/\/\/[^\n]*/g, "")).join("\n");
  ok(!/\.toString\(\s*["']utf-?8["']\s*\)/i.test(readers.replace(/Buffer\.from\([^)]*\)\.toString\("utf8"\)/g, "")), "no capped seller body is decoded with Buffer#toString (which keeps a byte-order mark); decodeUtf8 decodes them all");
}

// ---------------------------------------------------------------------------
// Data kits whose upstream answers carry no Content-Length: the stream stops at
// the kit's cap and the call is the same 502 a declared oversize gets.
{
  const kits = [
    ["crypto-signals-kit", "CRYPTO_SIGNALS_TOOLS", "crypto-indicators", { coin: "BTC", interval: "1h", limit: 200, points: 5 }, 2_000_000, /Hyperliquid response is larger than/],
    ["solana-intel-kit", "SOLANA_INTEL_TOOLS", "sol-token-search", { query: "JUP", limit: 5 }, HUGE, /DexScreener response is larger than the 24MB cap/],
  ];
  for (const [file, exp, slug, input, cap, msg] of kits) {
    const mod = await import(`../src/tools/${file}.js`);
    mod.__test?.resetCaches?.(); mod.__test?.resetCache?.();
    const tool = mod[exp].find((t) => t.slug === slug);
    const m = metered(HUGE + CHUNK);
    globalThis.fetch = async () => new Response(m.stream, { status: 200, headers: { "content-type": "application/json" } });
    let e = null;
    try { await tool.handler(input); } catch (x) { e = x; }
    ok(e && e.statusCode === 502 && msg.test(e.message) && bounded(m.pulled(), cap), `${slug}: a header-less oversized body is a 502 (${e?.statusCode} ${e?.message}) after ${m.pulled()} bytes pulled`);
  }
}

// The chain reads' node answers: each is read to its method's cap, and an
// oversized one hands the read to the next endpoint, which still answers.
{
  const { publicJsonRpc, RPC_BODY_MAX_BYTES } = await import("../src/tools/chain-kit.js");
  const urls = ["https://one.node.example/", "https://two.node.example/"];
  const over = RPC_BODY_MAX_BYTES + 32 * CHUNK;
  let first = null;
  globalThis.fetch = async (u) => {
    if (String(u?.url || u).includes("one.node")) { first = metered(over); return new Response(first.stream, { status: 200 }); }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x10" }), { status: 200 });
  };
  const r = await publicJsonRpc({ name: "base" }, "eth_blockNumber", [], { urls }).catch((e) => e);
  ok(r === "0x10" && bounded(first.pulled(), RPC_BODY_MAX_BYTES), `an oversized node answer stops at the cap (${first?.pulled()} of ${over} bytes pulled) and the next endpoint answers (${r?.message || r})`);
  const { RPC_SCAN_MAX_BYTES } = await import("../src/capped-body.js");
  const made = [];
  globalThis.fetch = async () => { const m = metered(RPC_SCAN_MAX_BYTES + 32 * CHUNK); made.push(m); return new Response(m.stream, { status: 200 }); };
  const e = await publicJsonRpc({ name: "base" }, "eth_getLogs", [{}], { urls }).catch((x) => x);
  ok(e?.statusCode === 502 && /the answer is too large/.test(e.message) && made.length === 1 && bounded(made[0].pulled(), RPC_SCAN_MAX_BYTES), `a log answer past the scan cap is a 502 that says so, after one read (every node holds the same logs) (${e?.statusCode} ${e?.message})`);
  const { EVENT_LOGS_SIZE_ERR } = await import("../src/tools/chain-kit.js");
  ok(EVENT_LOGS_SIZE_ERR.test(String(e?.message)), "and event-logs narrows its default range on it, as on a node's own size limit");
  ok((await import("../src/tools/wallet-pnl.js")).RANGE_REFUSAL.test(String(e?.message)), "and so does the wallet history walk");
}

// Every other read of a chain node stops at a cap too: the two kits with a
// transport of their own, driven, and then every file that speaks JSON-RPC or
// reads a chain's public index, read for a body taken whole.
{
  const { RPC_BODY_MAX_BYTES, readJsonCapped } = await import("../src/capped-body.js");
  const over = RPC_BODY_MAX_BYTES + 32 * CHUNK;
  for (const [file, exp, slug, input] of [["b20-kit", "B20_TOOLS", "b20-token-info", { address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" }], ["token-traders-kit", "TOKEN_TRADERS_TOOLS", "token-top-traders", null]]) {
    const mod = await import(`../src/tools/${file}.js`);
    const tool = (mod[exp] || Object.values(mod).find((v) => Array.isArray(v) && v.some?.((t) => t?.slug === slug))).find((t) => t.slug === slug);
    const made = [];
    globalThis.fetch = async () => { const m = metered(over); made.push(m); return new Response(m.stream, { status: 200, headers: { "content-type": "application/json" } }); };
    const keyWas = process.env.ALCHEMY_API_KEY; process.env.ALCHEMY_API_KEY = "test-not-a-key";
    let e = null;
    try { await tool.handler(input || tool.discovery.input, { headers: {}, ip: "127.0.0.1" }); } catch (x) { e = x; } finally { if (keyWas === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = keyWas; }
    ok(made.length > 0 && made.every((m) => bounded(m.pulled(), RPC_BODY_MAX_BYTES)), `${slug}: each oversized node answer stops at the cap (${e?.statusCode ?? 200}, ${made.length} read, most ${made.reduce((n, m) => Math.max(n, m.pulled()), 0)} of ${over} bytes)`);
  }

  // An honest list can pass 16 MB: each reader of one serves it, and a log range
  // past the scan cap is read in parts.
  const hex = (n) => "0x" + n.toString(16), word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
  const HEAD = 40_000_000, WHO = "0x" + "11".repeat(20), B20 = "0xb200" + "0".repeat(35) + "1";
  const keccak = (await import("js-sha3")).default.keccak256, T = "0x" + keccak("Transfer(address,address,uint256)"), M = "0x" + keccak("Memo(address,bytes32)");
  let perBlock = 0, most = 0, reads = 0;
  const log = (address, b, k) => `{"address":"${address}","topics":["${k % 2 ? M : T}","${word(1)}","${word(2)}"],"data":"${word(5)}","blockHash":"${word(b)}","blockNumber":"${hex(b)}","blockTimestamp":"0x66000000","transactionHash":"${word(b)}","transactionIndex":"0x1","logIndex":"${hex(k)}","removed":false}`;
  const node = async (u, init) => {
    const q = JSON.parse(init.body), p = q.params[0];
    let result = "null";
    if (q.method === "eth_blockNumber") result = `"${hex(HEAD)}"`;
    else if (q.method === "eth_getLogs") {
      const rows = [], a = [p.address].flat()[0], to = p.toBlock === "latest" ? HEAD : Number(p.toBlock);
      for (let b = Number(p.fromBlock); b <= to; b++) for (let k = 0; k < perBlock; k++) rows.push(log(a, b, k));
      result = `[${rows.join(",")}]`; reads++;
    } else if (q.method === "alchemy_getTransactionReceipts") result = `{"receipts":[${Array.from({ length: 900 }, (_, t) => `{"transactionHash":"${word(t)}","from":"${WHO}","to":"${WHO}","status":"0x1","gasUsed":"0x5208","effectiveGasPrice":"0x1","type":"0x2","transactionIndex":"${hex(t)}","blockNumber":"${hex(HEAD)}","logs":[${Array.from({ length: 35 }, (_, k) => log(WHO, HEAD, k)).join(",")}]}`).join(",")}]}`;
    else if (q.method === "getBalance") result = `{"value":1}`;
    else if (q.method === "getTokenAccountsByOwner") result = `{"value":[${p && q.params[1].programId.startsWith("Tokenkeg") ? Array.from({ length: 40_000 }, (_, k) => `{"pubkey":"${"A".repeat(44)}","account":{"data":{"parsed":{"info":{"isNative":false,"mint":"M${k}","owner":"${"B".repeat(44)}","state":"initialized","tokenAmount":{"amount":"5","decimals":0,"uiAmount":5,"uiAmountString":"5"}},"type":"account"},"program":"spl-token","space":165},"executable":false,"lamports":2039280,"owner":"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA","rentEpoch":18446744073709551615,"space":165}}`).join(",") : ""}]}`;
    const text = `{"jsonrpc":"2.0","id":1,"result":${result}}`;
    most = Math.max(most, text.length);
    return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
  };
  const keyed = process.env.ALCHEMY_API_KEY; process.env.ALCHEMY_API_KEY = "test-not-a-key";
  const { CHAIN_TOOLS } = await import("../src/tools/chain-kit.js"), { B20_TOOLS } = await import("../src/tools/b20-kit.js"), { ALCHEMY_DATA_TOOLS } = await import("../src/tools/alchemy-data-kit.js");
  const { readWalletBalances } = await import("../src/tools/wallet-balances-rpc.js"), { tempoInboundEvidence } = await import("../src/tempo-buyer.js");
  const tool = (list, slug) => (i) => list.find((t) => t.slug === slug).handler(i, { headers: {}, ip: "127.0.0.1" });
  const logs = tool(CHAIN_TOOLS, "event-logs"), pinned = { address: WHO, network: "base", fromBlock: HEAD - 1999, toBlock: HEAD };
  const fromFront = (r) => r.count === 200 && r.truncated === true && r.logs[0].blockNumber === HEAD - 1999 && r.fromBlock === HEAD - 1999 && r.toBlock === HEAD;
  for (const [what, per, floor, maxReads, read, right] of [
    ["event-logs, a pinned 2,000 blocks", 20, 16e6, 1, () => logs(pinned), fromFront],
    ["event-logs, the same past the scan cap", 70, 64e6, 2, () => logs(pinned), fromFront],
    ["eth-call's eth_getLogs", 20, 16e6, 1, () => tool(CHAIN_TOOLS, "eth-call")({ method: "eth_getLogs", params: [{ address: WHO, fromBlock: hex(HEAD - 1999), toBlock: hex(HEAD) }] }), (r) => r.result.length === 40_000],
    ["b20-memos, one 9,000-block chunk", 4, 16e6, 1, () => tool(B20_TOOLS, "b20-memos")({ token: B20, blocks: 9000 }), (r) => r.count === 50 && r.truncated === false],
    ["b20-memos, a chunk past the scan cap", 16, 64e6, 2, () => tool(B20_TOOLS, "b20-memos")({ token: B20, blocks: 9000 }), (r) => r.count === 50 && r.truncated === true && r.scannedFromBlock === HEAD - 4499],
    ["block-receipts, a full block", 0, 16e6, 0, () => tool(ALCHEMY_DATA_TOOLS, "block-receipts")({ network: "base", block: HEAD }), (r) => (r.txCount ?? r.summary?.txCount) === 900],
    ["wallet-balances, a wallet of 40,000 token accounts", 0, 16e6, 0, () => { process.env.SOLANA_RPC_URL = "https://solana.node.example/"; return readWalletBalances("So11111111111111111111111111111111111111112", "solana"); }, (r) => r.balances.length === 100 && r.truncated === true],
    ["a Tempo recipient's evidence", 1, 16e6, 1, () => tempoInboundEvidence(WHO, { ourWallets: new Set() }), (r) => r.count > 90_000],
  ]) {
    perBlock = per; most = 0; reads = 0; globalThis.fetch = node;
    const r = await read().catch((x) => x);
    let good = false; try { good = right(r); } catch { /* an error, not an answer */ }
    ok(good && most > floor && reads === maxReads, `${what}: an honest ${(most / 1e6).toFixed(1)} MB answer is served (${reads} log read(s); ${r?.statusCode ?? 200} ${r?.message ?? ""})`);
  }
  if (keyed === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = keyed;

  const j = await readJsonCapped(new Response('\ufeff{"result":"0x1"}')), big = await readJsonCapped(new Response("[" + "1,".repeat(50) + "1]"), 20).catch((x) => x);
  ok(j.result === "0x1" && /too large/.test(big.message), "readJsonCapped reads JSON as json() does (a byte-order mark dropped) and refuses a longer body");
  const { readdirSync, readFileSync } = await import("node:fs");
  const root = new URL("../src/", import.meta.url);
  // Files whose body read whole is no chain node's: a fixed API of ours, or sample code.
  const NOT_A_NODE = new Set(["guides.js", "mcp-http.js", "x402-index.js", "payment-verify.js", "upstream-buyer-status.js", "algorand-sellers.js", "mpp-tempo.js", "upstream-deadline.js", "tools/cdp-kit.js", "tools/x402-kit.js", "tools/onchain-identity-kit.js"]);
  const whole = [];
  for (const f of readdirSync(root, { recursive: true }).map(String).filter((x) => x.endsWith(".js"))) {
    const src = readFileSync(new URL(f, root), "utf8");
    if (NOT_A_NODE.has(f) || !/jsonrpc: "2\.0"|horizon\.stellar\.org|\/v2\/transactions\//.test(src)) continue;
    if (/\b(?:r|res|resp|response)\.(?:json|text|arrayBuffer)\(\)/.test(src.replace(/^\s*\/\/.*$/gm, ""))) whole.push(f);
  }
  ok(whole.length === 0, `no file that asks a chain node takes a body whole (${whole.join(", ") || "none"})`);
}

// Long answers arriving at once are read and parsed in turn, process-wide:
// twelve of 60 MB held 1.3 GB and the event loop for a second.
{
  const { publicJsonRpc } = await import("../src/tools/chain-kit.js");
  const SIZE = 20_000_000, LONG = 8_000_000, urls = ["https://one.node.example/"];
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  const bodies = [];
  /** A JSON answer of `size` bytes, a chunk a pull; `signal` ends it as fetch does. */
  const answer = (size, signal, slow = false) => {
    const m = { pulled: 0 }, tail = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"0x10"}');
    bodies.push(m);
    const stream = new ReadableStream({
      start(c) { signal?.addEventListener("abort", () => { try { c.error(signal.reason); } catch { /* ended */ } }); },
      async pull(c) {
        if (slow) await nap(1);
        if (m.pulled >= size) { try { c.enqueue(tail); c.close(); } catch { /* aborted */ } return; }
        const n = Math.min(CHUNK, size - m.pulled);
        m.pulled += n;
        most = Math.max(most, bodies.filter((m) => m.pulled > LONG + 4 * CHUNK).length - longParses);
        try { c.enqueue(new Uint8Array(n).fill(0x20)); } catch { /* aborted */ }
      },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: 200 });
  };
  let most = 0, turnParses = 0, worstTurn = 0, longParses = 0;
  const realParse = JSON.parse;
  JSON.parse = (t, r) => { if (typeof t === "string" && t.length > LONG) { longParses++; worstTurn = Math.max(worstTurn, ++turnParses); } return realParse(t, r); };
  let sampling = true;
  const sample = () => { turnParses = 0; if (sampling) setImmediate(sample); };
  setImmediate(sample);
  globalThis.fetch = async (u, init) => answer(init.body.includes("eth_getLogs") ? SIZE : 1000, init.signal);
  const read = (method) => publicJsonRpc({ name: "base" }, method, [{}], { urls });
  const many = Array.from({ length: 12 }, () => read("eth_getLogs"));
  let left = 12; many.forEach((p) => p.finally(() => { left--; }).catch(() => {}));
  const small = await read("eth_blockNumber").catch((e) => e), leftAtSmall = left;
  const all = await Promise.all(many.map((p) => p.catch((e) => e)));
  ok(all.every((r) => r === "0x10") && longParses === 12, `twelve long answers at once are all served (${all.filter((r) => r === "0x10").length} of 12)`);
  ok(most <= 2, `at most two long answers are held past ${LONG / 1e6} MB at once (most ${most})`);
  ok(worstTurn === 1, `one long parse a turn of the event loop (most ${worstTurn})`);
  ok(small === "0x10" && leftAtSmall > 0, `a short answer does not wait for them (${leftAtSmall} long ones left when it came)`);

  // A reader whose deadline passes while it waits leaves the line, and the turns
  // come back: the next long answer is still served.
  const { readJsonCapped, RPC_SCAN_MAX_BYTES } = await import("../src/capped-body.js");
  const holders = [1, 2].map(() => readJsonCapped(answer(SIZE, null, true), RPC_SCAN_MAX_BYTES));
  while (bodies.slice(-2).some((m) => m.pulled < LONG + 4 * CHUNK)) await nap(2);
  const gone = await readJsonCapped(answer(SIZE, AbortSignal.timeout(60)), RPC_SCAN_MAX_BYTES).then(() => "served", (e) => e.name);
  const after = await Promise.all([...holders, readJsonCapped(answer(SIZE), RPC_SCAN_MAX_BYTES)]).catch((e) => e);
  ok(gone === "TimeoutError" && after.length === 3, `a waiting read ends at its own deadline (${gone}) and the line moves on`);
  sampling = false; JSON.parse = realParse;

  // One caller's run of long reads (60 MB every 60 ms, each a second at the
  // node's pace) never keeps another caller's waiting; its own go ahead when their
  // deadline is near, and none is refused.
  const { runAsCallerOf } = await import("../src/dispatch-caller.js");
  const MEGA = 1_000_000, end = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"0x10"}');
  globalThis.fetch = async (u, init) => {
    const size = JSON.parse(init.body).params[0].size;
    let sent = 0;
    return new Response(new ReadableStream({
      start(c) { init.signal?.addEventListener("abort", () => { try { c.error(init.signal.reason); } catch { /* ended */ } }); },
      async pull(c) {
        await nap(16);
        try { if (sent >= size) { c.enqueue(end); c.close(); return; } sent += MEGA; c.enqueue(new Uint8Array(MEGA).fill(0x20)); } catch { /* aborted */ }
      },
    }));
  };
  const from = (ip, size) => runAsCallerOf({ headers: {}, ip }, () => publicJsonRpc({ name: "base" }, "eth_getLogs", [{ size }], { urls }));
  const run = [];
  let more = true;
  const flood = (async () => { while (more) { run.push(from("203.0.113.1", 60 * MEGA).catch((e) => e)); await nap(60); } })();
  const others = [];
  for (const [wait, sizes] of [[1000, [10, 12, 20, 30, 45]], [7000, [10, 12, 20, 30, 45]]]) {
    await nap(wait);
    for (const x of await Promise.all(sizes.map(async (mb, k) => {
      const at = performance.now(), r = await from(`198.51.100.${k + 1}`, mb * MEGA).catch((e) => e);
      return { mb, r, ms: Math.round(performance.now() - at) };
    }))) others.push(x);
  }
  more = false; await flood;
  const own = await Promise.all(run);
  ok(others.every((o) => o.r === "0x10" && o.ms < 4000), `another caller's long read is served beside one caller's run of them (${others.map((o) => `${o.mb} MB ${o.r === "0x10" ? "" : "FAILED "}${o.ms} ms`).join(", ")})`);
  ok(own.every((r) => r === "0x10" || r?.statusCode === 503), `and the run's own reads are served, or past their deadline a 503 to send again (${own.filter((r) => r === "0x10").length} of ${own.length} served; ${[...new Set(own.map((r) => r?.message).filter(Boolean))].join(" | ").slice(0, 160)})`);

  // Long answers hold at most LONG_ANSWERS_MAX_BYTES together, whoever sends
  // them: thirty callers of 20 MB at once, under a ceiling of 100 MB.
  const { longAnswersHeld } = await import("../src/capped-body.js");
  process.env.LONG_ANSWERS_MAX_BYTES = String(100 * MEGA);
  const open = new Map();
  let peak = 0;
  globalThis.fetch = async (u, init) => {
    const { m } = JSON.parse(init.body).params[0];
    let sent = 0;
    return new Response(new ReadableStream({
      start(c) { init.signal?.addEventListener("abort", () => { try { c.error(init.signal.reason); } catch { /* ended */ } }); },
      async pull(c) {
        await nap(4);
        try {
          if (sent >= 20 * MEGA) { c.enqueue(end); c.close(); return; }
          c.enqueue(new Uint8Array(MEGA).fill(0x20));
          sent += MEGA; open.set(m, sent);
          peak = Math.max(peak, [...open.values()].reduce((a, b) => a + b, 0));
        } catch { /* aborted */ }
      },
    }, { highWaterMark: 0 }), { headers: { "content-length": String(20 * MEGA + end.length) } });
  };
  const spread = await Promise.all(Array.from({ length: 30 }, (_, m) => runAsCallerOf({ headers: {}, ip: `192.0.2.${m + 1}` }, () => publicJsonRpc({ name: "base" }, "eth_getLogs", [{ m }], { urls })).catch((e) => e).finally(() => open.delete(m))));
  delete process.env.LONG_ANSWERS_MAX_BYTES;
  const still = longAnswersHeld?.();
  ok(spread.every((r) => r === "0x10") && peak <= 200 * MEGA, `thirty callers' 20 MB answers are all served and hold ${Math.round(peak / MEGA)} MB at most, under a ceiling of 100 MB and the reads' first megabytes (${spread.filter((r) => r === "0x10").length} served)`);
  ok(still?.turns === 0 && still?.waiting === 0 && still?.early === 0, `the room is empty again afterwards (${JSON.stringify(still)})`);
}

console.warn = origWarn; console.log = origLog;
globalThis.fetch = origFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
