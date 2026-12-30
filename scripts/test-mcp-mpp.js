// Native MPP on the hosted MCP connector (/mcp) - end to end, offline.
//
// Boots the REAL server with the MPP shim mounted (MPP_SECRET_KEY) against a
// stub x402 facilitator, connects a stock @modelcontextprotocol/sdk client
// over Streamable HTTP, and proves:
//   1. an unpaid call to a wallet-only tool is a JSON-RPC error -32042 whose
//      data carries our HMAC-bound challenges (mppx's MCP wire);
//   2. mppx's McpClient.wrap() pays it out of the box - the result comes back
//      with a receipt in _meta, and the stub facilitator saw exactly ONE
//      verify + ONE settle (settlement authority = the real gates, via the
//      loopback to our own paid route);
//   3. the paid write is readable by the same wallet (payer attribution
//      survived the loopback);
//   4. a free tool is untouched (runs free, no challenge);
//   5. a tampered credential is a -32043 (verification failed) with an RFC 9457 `problem`.
// /api/stats deltas (one paid call is one served call) and the memory store are
// read from the booted server: each server gets stores of its own, so another
// suite's server beside this one, or an exported MEMORY_DB_FILE or state
// database, cannot add calls to the count or hold its SQLite write lock.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { bootServer } from "./lib/boot-server.js";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpClient } from "mppx/mcp/client";
import { evm } from "mppx/client";
import { Credential } from "mppx";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { credentialHeaderFromMeta, challengesFromHeader, receiptFromHeader, MCP_PAYMENT_REQUIRED_CODE, MCP_CREDENTIAL_META } from "../src/mcp-mpp.js";
import { generateKeyPairSync } from "node:crypto";
import { verifyReceipt as verifySignedReceipt } from "../client/receipt.js";
import { MCP_SIGNED_RECEIPT_META } from "../src/mcp-http.js";
import { serverSource } from "./lib/server-source.js";

// A receipt signing key for this boot: a paid result relays the route's
// signed receipt in _meta (src/mcp-http.js withSignedReceipt).
const RECEIPT_KEY = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64");

let B = "";
const SECRET = "test-mcp-mpp-secret";
const TREASURY = "0x000000000000000000000000000000000000dEaD";
const TX = `0x${"cd".repeat(32)}`;
const OP = "test-mcp-mpp-operator-token-0123456789";
const REFUND_DIR = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "mcp-mpp-refunds-"));

let pass = 0;
let proc = null;
let facilitator = null;
const fail = (m) => { console.error("FAIL:", m); proc?.kill("SIGKILL"); facilitator?.close(); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- pure helpers first (no server) ----
ok(credentialHeaderFromMeta(null) === null && credentialHeaderFromMeta({}) === null && credentialHeaderFromMeta({ [MCP_CREDENTIAL_META]: { nope: 1 } }) === null, "credentialHeaderFromMeta: absent/unusable -> null (unpaid call)");
ok(credentialHeaderFromMeta({ [MCP_CREDENTIAL_META]: "Payment abc" }) === "Payment abc" && credentialHeaderFromMeta({ [MCP_CREDENTIAL_META]: "abc" }) === "Payment abc", "credentialHeaderFromMeta: string forms normalise to an Authorization value");
{
  // Cut-off text: "nothing to charge" only when no credential rode along.
  const { connectorCutoffText } = await import("../src/mcp-http.js");
  const paid = connectorCutoffText({ label: "Agent402 (x)", seconds: 27, paid: true, route: "POST /v1/x" });
  const unpaid = connectorCutoffText({ label: "Agent402 (x)", seconds: 27, paid: false, route: "POST /v1/x" });
  const paidErr = connectorCutoffText({ label: "Agent402 (x)", seconds: 27, paid: true, error: "socket hang up" });
  ok(/may still have completed and been charged/.test(paid) && /recorded as owed in our refund ledger and repaid after review/.test(paid) && /Do not retry blindly/.test(paid) && !/nothing was charged|not charged/.test(paid), "paid cut-off text: may have been charged, owed back after review, do not retry blindly");
  // Repayment on these rails runs through the reviewed refund job, so the text
  // must not promise that it happens by itself.
  ok(!/automatic|auto-refund/i.test(paid) && !/automatic|auto-refund/i.test(paidErr), "paid cut-off text says the charge is repaid after review, not automatically");
  ok(/No payment was presented, so there was nothing to charge/.test(unpaid) && !/may still have/.test(unpaid) && /Retry/.test(unpaid), "unpaid cut-off text: no payment presented, nothing to charge, retry is fine");
  ok(/could not be completed/.test(paidErr) && /may still have completed and been charged/.test(paidErr), "a paid loopback error is told the same money story");
}
{
  // One binary-result rule for the direct and the paid loopback path: audio is
  // an audio block, and the dub translation header survives either way.
  const { mcpBinaryResult } = await import("../src/mcp-mpp.js");
  const bytes = Buffer.from("ID3audio");
  const viaLoopback = mcpBinaryResult({ slug: "dub", bytes, contentType: "audio/mpeg", headers: new Headers({ "x-dub-translation": "eyJ0In0=", "content-type": "audio/mpeg" }) });
  const viaDirect = mcpBinaryResult({ slug: "dub", bytes, contentType: "audio/mpeg", headers: { "X-Dub-Translation": "eyJ0In0=" } });
  for (const [label, out] of [["loopback", viaLoopback], ["direct", viaDirect]]) {
    ok(out.content[0].type === "audio" && out.content[0].mimeType === "audio/mpeg" && Buffer.from(out.content[0].data, "base64").equals(bytes), `${label}: audio bytes are an audio block`);
    ok(out.structuredContent.result.headers?.["X-Dub-Translation"] === "eyJ0In0=" && !("content-type" in out.structuredContent.result.headers), `${label}: the dub translation header is kept, nothing else`);
  }
  // The dub's translation, read from its header, is shown beside the audio.
  const dubHeader = Buffer.from(JSON.stringify({ translation: "Hola", targetLanguage: "es" })).toString("base64");
  const dub = mcpBinaryResult({ slug: "dub", bytes, contentType: "audio/mpeg", headers: { "X-Dub-Translation": dubHeader } });
  ok(dub.structuredContent.result.translation === "Hola" && dub.content[1]?.text === "Translation (es): Hola" && dub.structuredContent.result.headers["X-Dub-Translation"] === dubHeader, "dub: the translated text is a text block and a translation field, the header kept as it was");
  ok(!("translation" in viaDirect.structuredContent.result) && viaDirect.content.length === 1, "a header that is not the dub's JSON adds no text");
  const img = mcpBinaryResult({ slug: "x", bytes, contentType: "image/png; q=1", headers: new Headers() });
  ok(img.content[0].type === "image" && img.content[0].mimeType === "image/png" && !("headers" in img.structuredContent.result), "an image stays an image block with no headers field");
  // Only the image types a model request takes are image blocks, each within
  // the inline cap; another image type, or a larger image, is a resource
  // holding the same bytes (src/mcp-mpp.js INLINE_IMAGE_TYPES).
  const { INLINE_IMAGE_TYPES, INLINE_IMAGE_MAX_BYTES } = await import("../src/mcp-mpp.js");
  ok(INLINE_IMAGE_TYPES.join() === "image/png,image/jpeg,image/gif,image/webp" && Math.ceil(INLINE_IMAGE_MAX_BYTES / 3) * 4 <= 5 * 1024 * 1024, "image blocks: png, jpeg, gif and webp, base64 within 5 MB");
  for (const type of INLINE_IMAGE_TYPES) ok(mcpBinaryResult({ slug: "x", bytes, contentType: type, headers: null }).content[0].type === "image", `control: ${type} is an image block`);
  for (const type of ["image/bmp", "image/x-icon", "image/svg+xml", "image/tiff", "image/heic"]) {
    const r = mcpBinaryResult({ slug: "x", bytes, contentType: type, headers: null });
    ok(r.content[0].type === "resource" && r.content[0].resource.mimeType === type && Buffer.from(r.content[0].resource.blob, "base64").equals(bytes) && r.structuredContent.result.size === bytes.length, `${type} is an embedded resource holding the bytes, never an image block`);
  }
  const atCap = Buffer.alloc(INLINE_IMAGE_MAX_BYTES, 1), overCap = Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 1, 1);
  ok(mcpBinaryResult({ slug: "x", bytes: atCap, contentType: "image/png", headers: null }).content[0].type === "image", "control: a png at the cap is an image block");
  const big = mcpBinaryResult({ slug: "x", bytes: overCap, contentType: "image/png", headers: null });
  ok(big.content[0].type === "resource" && /\.png$/.test(big.content[0].resource.uri) && big.content[0].resource.blob.length === Math.ceil(overCap.length / 3) * 4, "a png over the cap is a resource, delivered whole");
  // Anything not image or audio is an embedded resource with its own type, never an image block.
  for (const [type, label] of [["application/zip", "a zip"], ["video/mp4", "a video"], ["application/pdf", "a PDF"], ["application/octet-stream", "octet-stream"], ["", "no type"]]) {
    const r = mcpBinaryResult({ slug: "x", bytes, contentType: type, headers: null });
    ok(r.content[0].type === "resource" && r.content[0].resource.mimeType === (type || "application/octet-stream") && Buffer.from(r.content[0].resource.blob, "base64").equals(Buffer.from(bytes)), `${label} is an embedded resource whose blob holds the bytes`);
  }
  const { isTextualContentType } = await import("../src/answer-content-type.js");
  ok(["application/json", "application/problem+json", "text/csv; charset=utf-8", "application/xml", "application/x-ndjson", ""].every(isTextualContentType), "JSON, text, XML and no type are read as text");
  ok(!["application/zip", "application/pdf", "image/png", "audio/mpeg", "video/mp4", "application/octet-stream", "application/gzip", "image/svg+xml"].some(isTextualContentType), "a zip, a PDF and media (an SVG included, as before) are read as bytes");
}
ok(Array.isArray(challengesFromHeader(null)) && challengesFromHeader("garbage").length === 0 && receiptFromHeader("garbage") === null, "challenges/receipt parsers never throw on junk");
{
  // The loopback forwards our own signed probe marker (so a synthetic check over
  // the connector is booked as internal) and nothing a caller could not send.
  const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
  let seen = null;
  const loop = createMcpMppLoopback({ port: 1, fetchImpl: async (_u, init) => { seen = init.headers; return new Response("{}", { headers: { "content-type": "application/json" } }); } });
  await loop({ def: { route: "GET /api/x" }, params: {}, heartbeatToken: "tok-123" });
  ok(seen?.["X-Heartbeat-Token"] === "tok-123", "the loopback forwards the heartbeat token");
  await loop({ def: { route: "GET /api/x" }, params: {}, heartbeatToken: "x".repeat(65) });
  ok(!("X-Heartbeat-Token" in seen), "an oversized token is not forwarded");
}
{
  // The loopback marker carries this process's secret (src/mcp-loopback.js).
  // A route on a real local socket reads the connector's own replay as ours
  // and a client-sent marker (as a same-host proxy would pass it) as not; the
  // first read removes the header, so no handler sees the secret.
  const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
  const { isMcpLoopback, stripMcpMarker } = await import("../src/mcp-loopback.js");
  const seenBy = [];
  const srv = createServer((req, res) => {
    stripMcpMarker(req, res, () => {
      seenBy.push({ path: req.url.split("?")[0], exempt: isMcpLoopback(req), again: isMcpLoopback(req), header: req.headers["x-agent402-via"] });
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const lp = srv.address().port;
  const replay = createMcpMppLoopback({ port: lp });
  await replay({ def: { route: "GET /api/replay" }, params: {}, ip: "203.0.113.9" });
  for (const via of ["mcp", "MCP", "mcp;k=" + "0".repeat(48)]) {
    await fetch(`http://127.0.0.1:${lp}/api/forged`, { headers: { "X-Forwarded-For": "203.0.113.9", "X-Agent402-Via": via } });
  }
  srv.close();
  const real = seenBy.find((s) => s.path === "/api/replay");
  const forged = seenBy.filter((s) => s.path === "/api/forged");
  ok(real?.exempt === true && real.again === true, "the connector's real loopback replay is read as ours");
  ok(forged.length === 3 && forged.every((s) => s.exempt === false && s.again === false), `a client-sent marker on a loopback socket is not (${forged.map((s) => s.exempt).join(",")})`);
  ok(seenBy.every((s) => s.header === undefined), "the marker header is removed before the route runs, the genuine one included");
  // The server reads the marker in its first middleware, before any route.
  const serverSrc = serverSource();
  const firstUse = serverSrc.search(/^app\.use\(/m);
  ok(firstUse >= 0 && serverSrc.slice(firstUse).startsWith("app.use(stripMcpMarker);"), "server.js mounts stripMcpMarker as its first middleware");
}

// ---- stub facilitator ----
const facCalls = { verify: 0, settle: 0 };
let slowVerifyMs = 0;   // flipped on to make a paid call outlive the connector's bounds
facilitator = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", async () => {
    if (req.url === "/verify" && slowVerifyMs) await sleep(slowVerifyMs);
    const reply = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    const parsed = body ? JSON.parse(body) : {};
    if (req.url === "/verify") { facCalls.verify++; return reply({ isValid: true, payer: parsed.paymentPayload?.payload?.authorization?.from }); }
    if (req.url === "/settle") { facCalls.settle++; return reply({ success: true, transaction: TX, network: "eip155:8453", payer: parsed.paymentPayload?.payload?.authorization?.from }); }
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

const booting = bootServer({
  stores: "mcp-mpp",
  timeoutMs: 30_000,
  env: {
    TRUST_PROXY_HOPS: "1", FREE_MODE: "",
    WALLET_ADDRESS: TREASURY, NETWORK: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`,
    MPP_SECRET_KEY: SECRET,
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
    AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
    // 6 s deadline -> the paid loopback is bounded at 3.5 s (case 6).
    AGENT402_MCP_REQ_DEADLINE_MS: "6000",
    AGENT402_OPERATOR_TOKEN: OP, REFUND_DB_DIR: REFUND_DIR,
    // The connector's free-answer ceiling at its floor: a paid answer past it
    // must still come back whole (case 3), a free one is cut (case 4).
    AGENT402_MCP_MAX_ANSWER_BYTES: "1024",
    RECEIPT_SIGNING_KEY: RECEIPT_KEY, RECEIPT_SIGNING_KEY_ID: "r1-mcp-mpp", RECEIPT_RETIRED_KEYS: "",
  },
});

try {
  const first = await booting;
  proc = first.child;
  B = first.url;

  const connect = async () => {
    const client = new Client({ name: "test-mcp-mpp", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${B}/mcp`)));
    return client;
  };

  // 1. Unpaid call to a wallet-only tool -> -32042 with our challenges
  const plain = await connect();
  const pay = plain.getServerCapabilities()?.experimental?.payment;
  ok(pay?.methods?.evm?.intents?.includes("charge"), `initialize advertises experimental.payment with evm charge (${JSON.stringify(pay)})`);
  const key = `mcp-mpp-${Date.now()}`;
  // 1. A first ask gets a readable tool result
  //     (hosts that do not speak MPP show a bare error for -32042) carrying the
  //     challenges in _meta, which mppx's McpClient pays as well.
  const soft = await plain.callTool({ name: "catalog.call", arguments: { slug: "memory-write", params: { key, value: { hello: "mpp" } } } });
  const softText = JSON.stringify(soft.content || "");
  ok(soft.isError === true && /credits|agent402-mcp/.test(softText), "a first ask gets an isError result whose text names the ways to pay (not a bare -32042)");
  const challenges = soft._meta?.["org.paymentauth/payment-required"]?.challenges;
  ok(Array.isArray(challenges) && challenges.length >= 1 && challenges.some((c) => c.method === "evm" && c.intent === "charge") && soft._meta["org.paymentauth/payment-required"].httpStatus === 402, `the result carries _meta payment-required with httpStatus 402 + challenges (${(challenges || []).map((c) => c.method).join(",")})`);
  ok(challenges.every((c) => typeof c.id === "string" && c.realm && c.request?.amount), "each challenge is a full MPP challenge object (id, realm, request.amount)");
  // The loopback 402's body now mirrors the PAYMENT-REQUIRED offer; a plain
  // unpaid 402 is still not a problem document, so a first ask carries none.
  ok(soft._meta["org.paymentauth/payment-required"].problem === undefined, "a first ask's _meta carries no problem (a plain unpaid 402 is not a problem document)");
  // The connector docs describe the first ask the way this boot just answered
  // it: an isError tool result with the challenges in _meta, never "a paid
  // call answers JSON-RPC error -32042" (the tasks path's ask only).
  {
    const { readFileSync } = await import("node:fs");
    const metaKey = "org.paymentauth/payment-required";
    const askIsResult = soft.isError === true && Array.isArray(soft._meta?.[metaKey]?.challenges) && soft.error === undefined;
    for (const f of ["mcp/README.md", "docs/cloudflare-agents.md", "docs/base-mcp-plugin.md", "wiki/MCP-Connector.md"]) {
      const t = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
      ok(askIsResult && t.includes(`_meta["${metaKey}"]`) && t.includes("`isError`") && !/(?:paid )?call answers JSON-RPC error `?-32042/.test(t),
        `${f} describes the first ask as the isError tool result with _meta challenges this server answered`);
    }
  }

  // 4. Free tool untouched
  const free = await plain.callTool({ name: "catalog.call", arguments: { slug: "uuid", params: {} } });
  ok(!free.isError && JSON.stringify(free.content).includes("uuid"), "a free tool still runs free on the connector, no challenge");
  // The live control for the paid case below: a free answer past the 1 KB
  // ceiling is cut and says so.
  const freeBig = await plain.callTool({ name: "catalog.call", arguments: { slug: "uuid", params: { count: "100" } } });
  ok(!freeBig.isError && freeBig.structuredContent?.answerBound?.truncated === true && Buffer.byteLength(freeBig.content?.[0]?.text || "") <= 1024, `a free answer past the ceiling is cut, with answerBound (${Buffer.byteLength(freeBig.content?.[0]?.text || "")} bytes)`);

  // 2. mppx McpClient pays it
  const account = privateKeyToAccount(generatePrivateKey());
  const payer = await connect();
  McpClient.wrap(payer, { methods: [evm.charge({ account, currencies: [evm.assets.base.USDC], maxAmount: "1.00" })] });
  const before = { ...facCalls };
  const served = async () => (await (await fetch(`${B}/api/stats`)).json()).toolCallsServed;
  const servedBefore = await served();
  const paid = await payer.callTool({ name: "catalog.call", arguments: { slug: "memory-write", params: { key, value: { hello: "mpp" } } } });
  ok(!paid.isError, `mppx MCP client pays the challenge and the tool answers (isError=${paid.isError})`);
  ok(paid.structuredContent?.slug === "memory-write" && paid.structuredContent?.result, "result is the catalog.call envelope {slug, result}");
  ok(paid.receipt && paid._meta?.["org.paymentauth/receipt"], `receipt rides in _meta["org.paymentauth/receipt"] (and McpClient surfaces it as result.receipt: ${JSON.stringify(paid.receipt).slice(0, 80)})`);
  {
    // The route's signed receipt rides beside it, over the route's answer
    // (the result parsed, so JSON.stringify(result) is those bytes).
    const jws = paid._meta?.[MCP_SIGNED_RECEIPT_META];
    const keys = (await (await fetch(`${B}/.well-known/agent402-receipt-key.json`)).json()).keys;
    const v = await verifySignedReceipt(jws || "", { keys, body: JSON.stringify(paid.structuredContent?.result) });
    ok(typeof jws === "string" && v.valid && v.record.slug === "memory-write" && v.record.rail === "mpp-evm" && v.record.settlement, `the route's signed receipt rides in _meta["${MCP_SIGNED_RECEIPT_META}"] and verifies against the result (${v.reason}, rail ${v.record?.rail})`);
    ok(!free._meta?.[MCP_SIGNED_RECEIPT_META], "a free result (the proof-of-work call above) carries no signed receipt");
  }
  ok(facCalls.verify - before.verify === 1 && facCalls.settle - before.settle === 1, `the REAL gates settled it: facilitator verify +${facCalls.verify - before.verify}, settle +${facCalls.settle - before.settle} (loopback, settlement authority unchanged)`);
  {
    // One paid call is ONE served call on /api/stats, booked by the paid route
    // the loopback reached, under its wire: the connector books nothing of its
    // own for it (it used to add a second, proof-of-work, count).
    const servedAfter = await served();
    ok(servedAfter.total - servedBefore.total === 1 && servedAfter.viaProofOfWork === servedBefore.viaProofOfWork && servedAfter.viaMPPWire - servedBefore.viaMPPWire === 1,
      `a paid MCP call is counted once, on the MPP wire (total +${servedAfter.total - servedBefore.total}, viaProofOfWork +${servedAfter.viaProofOfWork - servedBefore.viaProofOfWork}, viaMPPWire +${servedAfter.viaMPPWire - servedBefore.viaMPPWire})`);
  }
  {
    // The client names sessions announce at initialize are operator-only.
    const about = await payer.callTool({ name: "server.describe", arguments: {} });
    ok(!JSON.stringify(about).includes("clientsSeenSinceBoot"), "server.describe does not republish the caller-chosen client names");
    const opStats = await (await fetch(`${B}/__operator/stats`, { headers: { "X-Operator-Token": OP } })).json();
    ok(opStats.mcpClientsSeenSinceBoot && Object.keys(opStats.mcpClientsSeenSinceBoot).some((k) => k.startsWith("test-mcp-mpp@")), `the operator surface carries them (${Object.keys(opStats.mcpClientsSeenSinceBoot || {}).join(", ")})`);
  }

  // 3. Same wallet reads it back (payer attribution survived the loopback)
  const read = await payer.callTool({ name: "catalog.call", arguments: { slug: "memory-read", params: { key } } });
  ok(!read.isError && JSON.stringify(read.structuredContent?.result || read.content).includes("\"hello\""), `the paying wallet reads its own write back over MPP (${JSON.stringify(read.structuredContent?.result || "").slice(0, 80)})`);
  // A paid answer is delivered whole, past the free-answer ceiling: a 3 KB
  // value written and read back over MPP keeps every byte and no answerBound.
  {
    const bigKey = `${key}-big`, pad = "p".repeat(3000);
    const w = await payer.callTool({ name: "catalog.call", arguments: { slug: "memory-write", params: { key: bigKey, value: { pad } } } });
    const r = await payer.callTool({ name: "catalog.call", arguments: { slug: "memory-read", params: { key: bigKey } } });
    const text = r.content?.[0]?.text || "";
    ok(!w.isError && !r.isError && Buffer.byteLength(text) > 3000 && text.includes(pad) && !text.includes("answerBound") && r.structuredContent?.answerBound === undefined && JSON.stringify(r.structuredContent?.result || "").includes(pad),
      `a paid answer past the 1 KB free ceiling comes back whole, with no answerBound (${Buffer.byteLength(text)} bytes)`);
  }

  // An Idempotency-Key HEADER on the connector request is not read for a tool
  // call. A paid call that came with one and no _meta key of its own is told
  // so, in a last text block and a _meta field, and is otherwise served as it
  // was: the ask keeps its challenges, a real paying client still pays, the
  // answer and its receipt are unchanged, and the header replays nothing.
  {
    const { IDEMPOTENCY_HEADER_META, IDEMPOTENCY_KEY_META, idempotencyHeaderNotRead } = await import("../src/mcp-http.js");
    const connectWith = async (headers) => {
      const client = new Client({ name: "test-mcp-mpp", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${B}/mcp`), { requestInit: { headers } }));
      return client;
    };
    const textsOf = (out) => (out?.content || []).filter((c) => c.type === "text").map((c) => c.text);
    const notice = idempotencyHeaderNotRead(B);
    const RULES = "/guides/buying-at-volume#retries-without-paying-twice";
    const isNotice = (t) => t.startsWith(notice.slice(0, notice.indexOf(": http"))) && t.endsWith(RULES);
    const told = (out) => isNotice(textsOf(out).at(-1)) && textsOf(out).filter(isNotice).length === 1 && out._meta?.[IDEMPOTENCY_HEADER_META]?.applied === false && out._meta[IDEMPOTENCY_HEADER_META].useMeta === IDEMPOTENCY_KEY_META;
    const untold = (out) => !JSON.stringify(out).includes("Idempotency-Key header came") && out?._meta?.[IDEMPOTENCY_HEADER_META] === undefined;
    ok(notice.includes(`_meta["${IDEMPOTENCY_KEY_META}"]`) && notice.includes(`${B}/guides/buying-at-volume#retries-without-paying-twice`) && !/\u2014/.test(notice), "the notice names the _meta key to use and the page with the rule");
    const hk = `${key}-hdr`;
    const args = { slug: "memory-write", params: { key: hk, value: { n: 1 } } };
    const withHeader = await connectWith({ "Idempotency-Key": "hdr-key-1" });
    const ask = await withHeader.callTool({ name: "catalog.call", arguments: args });
    ok(ask.isError === true && told(ask) && Array.isArray(ask._meta?.["org.paymentauth/payment-required"]?.challenges) && textsOf(ask).length === textsOf(soft).length + 1, "header sent: the ask for payment says the header was not read, after its own text, and keeps its challenges");
    ok(untold(soft), "no header: the ask says nothing of it");
    const keyedAsk = await withHeader.callTool({ name: "catalog.call", arguments: args, _meta: { [IDEMPOTENCY_KEY_META]: "own-key-1" } });
    ok(keyedAsk.isError === true && untold(keyedAsk), "header and a _meta key of the call's own: nothing is added, the call's key is the one read");
    const freeWith = await withHeader.callTool({ name: "catalog.call", arguments: { slug: "uuid", params: {} } });
    ok(!freeWith.isError && untold(freeWith), "header on a free tool: nothing is added");
    McpClient.wrap(withHeader, { methods: [evm.charge({ account: privateKeyToAccount(generatePrivateKey()), currencies: [evm.assets.base.USDC], maxAmount: "1.00" })] });
    const settlesBefore = facCalls.settle;
    const paidA = await withHeader.callTool({ name: "catalog.call", arguments: args });
    ok(!paidA.isError && paidA.structuredContent?.slug === "memory-write" && paidA.structuredContent?.result && paidA._meta?.["org.paymentauth/receipt"] && paidA._meta?.[MCP_SIGNED_RECEIPT_META], `header sent: a paying client is still served, with its answer and receipts (isError=${paidA.isError})`);
    ok(told(paidA), "and the paid answer says the header was not read, in its last text block and in _meta");
    const paidB = await withHeader.callTool({ name: "catalog.call", arguments: args });
    ok(!paidB.isError && told(paidB) && facCalls.settle === settlesBefore + 2, `the same header on a repeat replays nothing: each call is paid for (${facCalls.settle - settlesBefore} settlements), as the notice says`);
  }

  // 5. Tampered credential -> -32043 (spec: verification failed, mppx 0.9.1+) with RFC 9457 problem
  const evmCh = challenges.find((c) => c.method === "evm");
  const tampered = { challenge: { ...evmCh, id: "x".repeat(evmCh.id.length) }, payload: { from: account.address, to: TREASURY, value: evmCh.request.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: `0x${"77".repeat(32)}`, signature: `0x${"11".repeat(65)}`, type: "authorization" } };
  let rejected = null;
  try {
    await plain.callTool({ name: "catalog.call", arguments: { slug: "memory-write", params: { key: "k2", value: 1 } }, _meta: { [MCP_CREDENTIAL_META]: tampered } });
  } catch (e) { rejected = e; }
  ok(rejected && rejected.code === -32043 && rejected.data?.problem?.type === "https://paymentauth.org/problems/invalid-challenge" && Array.isArray(rejected.data.challenges) && rejected.data.challenges.length >= 1, `a tampered credential -> -32043 with problem invalid-challenge + fresh challenges (got ${rejected?.data?.problem?.type})`);
  // The 402's problem body also carries the mirrored PaymentRequired offer
  // (src/payment-required-body.js). The JSON-RPC error carries the RFC 9457
  // members only: the offer reaches an MPP client as the challenges beside it.
  {
    const p = rejected?.data?.problem || {};
    ok(typeof p.title === "string" && typeof p.detail === "string" && ["x402Version", "accepts", "resource", "extensions"].every((k) => !(k in p)), `-32043 data.problem holds RFC 9457 members only (keys: ${Object.keys(p).join(",")})`);
  }
  // sanity: the test's own serializer agrees with the wire
  ok(typeof Credential.serialize(tampered) === "string", "Credential.serialize round-trips the tampered object (test harness sanity)");

  // 6. "Error occurred during tool execution": a paid call that outlived the
  //    connector's request deadline surfaced as a JSON-RPC -32603, which MCP
  //    hosts render with no reason. The paid loopback is now bounded below the
  //    deadline, so the caller gets a tool RESULT that names what happened.
  slowVerifyMs = 5000;
  const settlesBeforeSlow = facCalls.settle;
  // The connector books the cut-off itself (no route answered it): the
  // failure monitor's row for the slug, read before and after.
  const failureRow = async () => (await (await fetch(`${B}/__operator/tool-failures.json`, { headers: { Authorization: `Bearer ${OP}` } })).json()).tools.find((t) => t.slug === "memory-write") || null;
  const rowBefore = await failureRow();
  let slow = null, slowErr = null;
  try { slow = await payer.callTool({ name: "catalog.call", arguments: { slug: "memory-write", params: { key: `${key}-slow`, value: 1 } } }); }
  catch (e) { slowErr = e; }
  slowVerifyMs = 0;
  ok(!slowErr, `a slow paid call is NOT a JSON-RPC error (got ${slowErr?.code} ${slowErr?.message || ""})`);
  const slowText = JSON.stringify(slow?.content || "");
  ok(slow?.isError === true && /did not finish within \d+s/.test(slowText), `it is an isError tool result naming the timeout (${slowText.slice(0, 120)})`);
  // A credential was presented, and a close that lands while the settle call
  // itself is in flight is still charged (then booked as owed), so the
  // connector cannot promise "not charged" at the moment it stops waiting.
  ok(!/not charged|nothing was charged/i.test(slowText) && /may still have completed and been charged/.test(slowText) && /recorded as owed in our refund ledger and repaid after review/.test(slowText) && !/automatic/i.test(slowText) && /Do not retry blindly/.test(slowText),
    `a PAID cut-off says it may have been charged, that a charge is owed back, and not to retry blindly (${slowText.slice(0, 200)})`);
  // Here the loopback closed while the payment was still being VERIFIED, i.e.
  // before the first byte (src/hangup-settlement.js): once verify returns the
  // dispatcher refuses to start the handler, nothing settles, and nothing is
  // owed - the buyer was never charged for an answer that could not arrive.
  await sleep(3_000);
  ok(facCalls.settle === settlesBeforeSlow, `the cut-off paid call whose loopback closed before the first byte is NOT settled (settles +${facCalls.settle - settlesBeforeSlow})`);
  const owed = await (await fetch(`${B}/__operator/refunds.json?status=all`, { headers: { Authorization: `Bearer ${OP}` } })).json();
  const rows = (owed.refunds || []).filter((r) => r.slug === "memory-write");
  ok(rows.length === 0, `and nothing is owed for it, because nothing was charged (${JSON.stringify(rows)})`);
  {
    const rowAfter = await failureRow();
    const timeouts = (r) => r?.hour?.outside?.timeout ?? 0;
    ok(timeouts(rowAfter) === timeouts(rowBefore) + 1 && rowAfter?.lastError?.message === "paid loopback timed out" && rowAfter.lastError.status === 504,
      `the cut-off is booked ONCE on the failure monitor, as the connector's own timeout class (timeouts ${timeouts(rowBefore)} -> ${timeouts(rowAfter)}, last ${JSON.stringify(rowAfter?.lastError)})`);
  }

  // 7. The transport deadline itself, for a tools/call, is a result too. A
  //    second server whose deadline is shorter than the loopback bound makes
  //    the deadline win.
  proc.kill("SIGKILL");
  const second = await bootServer({
    stores: "mcp-mpp-deadline",
    timeoutMs: 60_000,
    env: {
      TRUST_PROXY_HOPS: "1", FREE_MODE: "",
      WALLET_ADDRESS: TREASURY, NETWORK: "base",
      FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`,
      MPP_SECRET_KEY: SECRET,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYMENT_NETWORKS: "base",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
      AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
      AGENT402_MCP_REQ_DEADLINE_MS: "800", REFUND_DB_DIR: REFUND_DIR,
    },
  });
  proc = second.child;
  const B2 = second.url;
  const c2 = new Client({ name: "test-mcp-mpp-deadline", version: "0.0.0" });
  await c2.connect(new StreamableHTTPClientTransport(new URL(`${B2}/mcp`)));
  McpClient.wrap(c2, { methods: [evm.charge({ account, currencies: [evm.assets.base.USDC], maxAmount: "1.00" })] });
  slowVerifyMs = 3000;
  let dl = null, dlErr = null;
  try { dl = await c2.callTool({ name: "catalog.call", arguments: { slug: "memory-write", params: { key: `${key}-dl`, value: 1 } } }); }
  catch (e) { dlErr = e; }
  slowVerifyMs = 0;
  ok(!dlErr, `the transport deadline on a tools/call is NOT a JSON-RPC error (got ${dlErr?.code} ${dlErr?.message || ""})`);
  ok(dl?.isError === true && /did not finish within \d+s on this connector/.test(JSON.stringify(dl.content)), `it is an isError tool result naming the deadline (${JSON.stringify(dl?.content || "").slice(0, 120)})`);
  ok(/may still have completed and been charged/.test(JSON.stringify(dl.content)) && !/nothing was charged/.test(JSON.stringify(dl.content)), "the transport deadline on a PAID call also says it may have been charged");
  await sleep(3500);   // let the stopped call's slow verify drain before teardown

  console.log(`\nPASS - ${pass} checks (native MPP on /mcp)`);
  proc.kill("SIGKILL");
  facilitator.close();
  (await import("node:fs")).rmSync(REFUND_DIR, { recursive: true, force: true });
  process.exit(0);
} catch (e) {
  fail(`unexpected: ${e?.stack || e}`);
}
