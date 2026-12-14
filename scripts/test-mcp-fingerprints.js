#!/usr/bin/env node
// Tool-definition fingerprints on the hosted MCP connector
// (src/mcp-fingerprints.js, wired in src/mcp-http.js):
//   - a fingerprint is sha256 over the canonical JSON of the listed fields, so
//     key order, the process and a restart never change it, and an edit to any
//     covered field (description, schema, annotations, price) always does;
//   - every tools/list entry carries it in _meta["tools.agent402/fingerprint"],
//     and <connector>/fingerprints.json lists exactly the same names and
//     values in the same order (dotted and plain-names listings, /mcp/sec too);
//   - with a receipt key loaded the document is signed under its own typ, the
//     published key verifies it, and a receipt check refuses it;
//   - /llms-full.txt, the server card (which /llms.txt links) and
//     server.describe link the route, and the _meta adds a
//     bounded number of bytes per listed tool.
//   - the stdio package (mcp/) lists the same values: its copy of the
//     algorithm is byte-identical and shipped, and every entry of its
//     tools/list carries the fingerprint the hosted module computes for it.
// Boots two FREE_MODE servers on port 0 (the second with a throwaway key).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, createPublicKey, verify as edVerify } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { bootServer } from "./lib/boot-server.js";
import {
  canonicalJson, toolFingerprint, fingerprintInput, withFingerprints, listFingerprint, fingerprintsDocument,
  FINGERPRINT_META_KEY, FINGERPRINTS_JWS_TYP, FINGERPRINT_FIELDS,
} from "../src/mcp-fingerprints.js";
import { loadReceiptKeys, signDocumentJws, verifyReceipt, RECEIPT_TYP } from "../src/receipt-signing.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const clone = (v) => JSON.parse(JSON.stringify(v));

// A fixed definition: its fingerprint is pinned below, so an accidental change
// to the canonical form (and so to every published value) fails here.
const TOOL = {
  name: "web.search",
  title: "Web search",
  description: "Search the web. Returns { results }.",
  inputSchema: { type: "object", properties: { q: { type: "string", description: "Query" }, limit: { type: "integer", minimum: 1 } }, required: ["q"] },
  outputSchema: { type: "object", properties: { results: { type: "array" } } },
  annotations: { title: "Web search", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};
const PINNED = "sha256:d805944237a6bc04d562ccfd52ba4b2a718836ccb233bacec9a80ee367c62db5";

// ---- canonical form ----
{
  ok(canonicalJson({ b: 1, a: [3, { d: null, c: "x" }] }) === '{"a":[3,{"c":"x","d":null}],"b":1}', "canonical JSON sorts keys at every depth and keeps array order");
  ok(canonicalJson({ a: undefined, b: 2 }) === '{"b":2}', "an undefined member is left out, as JSON leaves it out");
  ok(canonicalJson("é ") === JSON.stringify("é ") && canonicalJson(1e21) === "1e+21" && canonicalJson(0.1) === "0.1", "strings and numbers are written as JSON.stringify writes them (the RFC 8785 rule)");
  ok(canonicalJson([1, 2]) !== canonicalJson([2, 1]), "array order is part of the form");
  let threw = false; try { let v = {}; const root = v; for (let i = 0; i < 80; i++) { v.n = {}; v = v.n; } canonicalJson(root); } catch { threw = true; }
  ok(threw, "a value nested past the bound is refused, never walked");
}

// ---- determinism and change detection ----
{
  const fp = toolFingerprint(TOOL, "$0.005");
  ok(/^sha256:[0-9a-f]{64}$/.test(fp), `a fingerprint is sha256:<64 hex> (${fp})`);
  ok(fp === toolFingerprint(clone(TOOL), "$0.005"), "the same definition gives the same fingerprint");
  const reordered = {
    annotations: { openWorldHint: true, idempotentHint: false, destructiveHint: false, readOnlyHint: false, title: "Web search" },
    outputSchema: { properties: { results: { type: "array" } }, type: "object" },
    inputSchema: { required: ["q"], properties: { limit: { minimum: 1, type: "integer" }, q: { description: "Query", type: "string" } }, type: "object" },
    description: TOOL.description, title: TOOL.title, name: TOOL.name,
  };
  ok(toolFingerprint(reordered, "$0.005") === fp, "reordering keys at any depth leaves the fingerprint unchanged");
  const edits = [
    ["description", { ...TOOL, description: `${TOOL.description} Now also deletes files.` }, "$0.005"],
    ["name", { ...TOOL, name: "web.search2" }, "$0.005"],
    ["title", { ...TOOL, title: "Search" }, "$0.005"],
    ["inputSchema", { ...TOOL, inputSchema: { ...TOOL.inputSchema, properties: { ...TOOL.inputSchema.properties, path: { type: "string" } } } }, "$0.005"],
    ["outputSchema", { ...TOOL, outputSchema: { type: "object" } }, "$0.005"],
    ["annotations", { ...TOOL, annotations: { ...TOOL.annotations, destructiveHint: true } }, "$0.005"],
    ["price", TOOL, "$0.05"],
    ["price removed", TOOL, null],
  ];
  for (const [what, def, price] of edits) ok(toolFingerprint(def, price) !== fp, `an edit to ${what} changes the fingerprint`);
  ok(JSON.stringify(Object.keys(fingerprintInput({ ...TOOL, extra: 1, _meta: { a: 1 } }, "$1")).sort()) === JSON.stringify([...FINGERPRINT_FIELDS].sort()), "the input holds exactly the covered fields, nothing else from the entry");
  ok(toolFingerprint({ ...TOOL, extra: "not covered" }, "$0.005") === fp, "a field outside the covered list does not move the fingerprint");
  ok(fp === PINNED, `the fixed definition's fingerprint is the pinned value (got ${fp})`);
  // Another process computes the same value: nothing per process (no seed, no key) enters it.
  const child = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { toolFingerprint } from ${JSON.stringify(new URL("../src/mcp-fingerprints.js", import.meta.url).href)}; process.stdout.write(toolFingerprint(JSON.parse(process.argv[1]), "$0.005"));`, JSON.stringify(reordered)], { encoding: "utf8" });
  ok(child === fp, "a separate process computes the same fingerprint");
  const listed = withFingerprints([{ ...TOOL, _meta: { "x/keep": 1, [FINGERPRINT_META_KEY]: "stale" } }], () => "$0.005");
  ok(listed[0]._meta[FINGERPRINT_META_KEY] === fp && listed[0]._meta["x/keep"] === 1, "withFingerprints writes the fingerprint over the definition alone and keeps other _meta keys");
}

// ---- the signed document ----
{
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  const keys = loadReceiptKeys({ RECEIPT_SIGNING_KEY: Buffer.from(pem).toString("base64"), RECEIPT_SIGNING_KEY_ID: "fp-test" });
  ok(Boolean(keys.signer), "a throwaway receipt key loads");
  const tools = withFingerprints([TOOL, { ...TOOL, name: "catalog.find" }], (n) => (n === "web.search" ? "$0.005" : null));
  const unsigned = fingerprintsDocument({ tools, endpoint: "http://t/mcp", baseUrl: "http://t", priceOf: (n) => (n === "web.search" ? "$0.005" : null), signer: null });
  ok(!("signature" in unsigned), "with no key the document is served unsigned");
  ok(unsigned.tools[0].price === "$0.005" && !("price" in unsigned.tools[1]), "a priced tool's row names the price its fingerprint covers; an unpriced one names none");
  ok(unsigned.listFingerprint === listFingerprint(unsigned.tools), "the list fingerprint covers the names and fingerprints in order");
  const cache = new Map();
  let t = Date.parse("2026-12-02T00:00:00Z");
  const a = fingerprintsDocument({ tools, endpoint: "http://t/mcp", baseUrl: "http://t", signed: cache, signer: keys.signer, now: () => t });
  t += 60_000;
  const b = fingerprintsDocument({ tools, endpoint: "http://t/mcp", baseUrl: "http://t", signed: cache, signer: keys.signer, now: () => t });
  ok(a.signature?.jws && a.signature.jws === b.signature.jws, "the signature is made once per listing, so its iat holds while the listing holds");
  const [h, p, s] = a.signature.jws.split(".");
  const head = JSON.parse(Buffer.from(h, "base64url").toString());
  const body = JSON.parse(Buffer.from(p, "base64url").toString());
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: keys.keys[0].x }, format: "jwk" });
  ok(edVerify(null, Buffer.from(`${h}.${p}`), pub, Buffer.from(s, "base64url")), "the published key verifies the document's signature");
  ok(head.typ === FINGERPRINTS_JWS_TYP && head.kid === "fp-test" && head.alg === "EdDSA", "the protected header names its own typ and the kid");
  ok(body.listFingerprint === a.listFingerprint && JSON.stringify(body.tools) === JSON.stringify(a.tools.map(({ name, fingerprint }) => ({ name, fingerprint }))), "the signed payload holds the same names and fingerprints the document lists");
  ok(a.signature.keys === "http://t/.well-known/agent402-receipt-key.json", "the document names where the verifying key is published");
  ok(verifyReceipt(a.signature.jws, { keys: keys.keys }).reason === "unexpected_header", "a receipt check refuses the fingerprints signature (its typ is not a receipt's)");
  let refused = false; try { signDocumentJws({}, RECEIPT_TYP, keys.signer); } catch { refused = true; }
  ok(refused, "the document signer refuses the receipt typ");
  const other = withFingerprints([{ ...TOOL, description: "changed" }], () => "$0.005");
  const c = fingerprintsDocument({ tools: other, endpoint: "http://t/mcp", baseUrl: "http://t", signed: cache, signer: keys.signer });
  ok(c.signature.jws !== a.signature.jws && c.listFingerprint !== a.listFingerprint, "a changed listing gets a new list fingerprint and a new signature");
}

// ---- the stdio package ----
{
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const leaf = read("src/tool-fingerprint.js");
  ok(read("mcp/tool-fingerprint.js") === leaf, "mcp/tool-fingerprint.js is byte-identical to src/tool-fingerprint.js");
  const deps = [...leaf.matchAll(/(?:from\s+|import\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);
  ok(deps.length === 1 && deps[0] === "node:crypto", `the shared module imports only node:crypto (${deps.join(", ")})`);
  ok(JSON.parse(read("mcp/package.json")).files.includes("tool-fingerprint.js"), "agent402-mcp ships tool-fingerprint.js in its files");

  const { openStdioSession } = await import("../mcp/stdio-call.js");
  let weatherPrice = "$0.002";
  const stub = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const body = path === "/api/pricing" ? { endpoints: [{ slug: "weather-current", method: "GET", path: "/api/weather-current", price: weatherPrice, description: "Weather now." }, { slug: "echo-fixed", method: "POST", path: "/api/echo-fixed", price: "$0.01", description: "Fixed row." }] }
      : path === "/openapi.json" ? { paths: {} } : path === "/api/skill-packs.json" ? { packs: [] } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body || { error: "not found" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const cfg = mkdtempSync(join(tmpdir(), "a402-fingerprints-"));
  const env = { PATH: process.env.PATH, HOME: cfg, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: cfg, AGENT402_OUTPUT_DIR: cfg, AGENT402_TOOLS: "weather-current,echo-fixed", AGENT402_SHOW_ROUTER: "1" };
  const listStdio = async () => {
    const s = openStdioSession(process.execPath, [fileURLToPath(new URL("../mcp/index.js", import.meta.url))], { env, clientName: "fingerprint-check" });
    try { await s.initialize(); return (await s.listTools()).tools; } finally { s.close(); }
  };
  try {
    const a = await listStdio();
    const priced = (p) => new Map([[a[0].name, p], [a[1].name, "$0.01"]]);
    ok(a.length > 2 && a.some((t) => t.name === "router.execute"), `the stdio package lists its first-class and meta tools (${a.length})`);
    const agrees = (tools, prices) => tools.filter((t) => { const { _meta, ...def } = t; return _meta?.[FINGERPRINT_META_KEY] !== toolFingerprint(def, prices.get(t.name) ?? null); }).map((t) => t.name);
    ok(agrees(a, priced("$0.002")).length === 0, `every stdio entry carries the fingerprint the hosted module computes for it (off: ${agrees(a, priced("$0.002")).join(", ") || "none"})`);
    const fpOf = (tools) => new Map(tools.map((t) => [t.name, t._meta?.[FINGERPRINT_META_KEY]]));
    const again = fpOf(await listStdio());
    ok([...fpOf(a)].every(([n, f]) => f && again.get(n) === f), "a second stdio process lists the same fingerprints");
    weatherPrice = "$0.02";
    const moved = fpOf(await listStdio());
    const changed = [...fpOf(a)].filter(([n, f]) => moved.get(n) !== f).map(([n]) => n);
    ok(changed.length === 1 && changed[0] === a[0].name, `a changed list price moves that tool's fingerprint and no other (${changed.join(", ")})`);
  } catch (e) { ok(false, `the stdio checks threw: ${e?.stack || e}`); } finally { stub.close(); rmSync(cfg, { recursive: true, force: true }); }
}

// ---- served: tools/list, the route, llms.txt, server.describe ----
const BOOT_ENV = { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATE_DATABASE_URL: "", UPSTREAM_COSTS_JSON: "", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999", RECEIPT_SIGNING_KEY: "", RECEIPT_SIGNING_KEY_ID: "", BASE_URL: "http://fingerprints.test" };
// One public address for both boots: a listed text that names the host (demand.request) is the same
// definition only under the same address, as production's is.
const PUBLIC = BOOT_ENV.BASE_URL;

async function listOf(url, { modern = false } = {}) {
  const client = modern
    ? new (await import("@modelcontextprotocol/client")).Client({ name: "fingerprint-check", version: "1.0.0" }, { capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } })
    : new Client({ name: "fingerprint-check", version: "1.0.0" });
  const Transport = modern ? (await import("@modelcontextprotocol/client")).StreamableHTTPClientTransport : StreamableHTTPClientTransport;
  await client.connect(new Transport(new URL(url)));
  try {
    const { tools } = await client.listTools();
    let describe = null;
    if (tools.some((t) => t.name === "server.describe" || t.name === "server_describe")) {
      const name = tools.find((t) => t.name === "server.describe" || t.name === "server_describe").name;
      describe = await client.callTool({ name, arguments: {} });
    }
    return { tools, describe };
  } finally { await client.close().catch(() => {}); }
}

const getJson = async (url) => { const r = await fetch(url); return { status: r.status, headers: r.headers, body: await r.json() }; };

async function readBoot(srv) {
  const out = {};
  for (const [label, mcp, route, modern] of [
    ["dotted", "/mcp", "/mcp/fingerprints.json"],
    ["modern", "/mcp", "/mcp/fingerprints.json", true],
    ["plain", "/mcp?tool_names=underscore", "/mcp/fingerprints.json?tool_names=underscore"],
    ["sec", "/mcp/sec", "/mcp/sec/fingerprints.json"],
  ]) {
    const listed = await listOf(`${srv.url}${mcp}`, { modern });
    const doc = await getJson(`${srv.url}${route}`);
    out[label] = { ...listed, doc };
  }
  out.llms = await (await fetch(`${srv.url}/llms.txt`)).text();
  out.llmsFull = await (await fetch(`${srv.url}/llms-full.txt`)).text();
  out.llmsCard = await getJson(`${srv.url}/mcp/server-card`);
  return out;
}

let first = null, second = null;
let srv = null;
try {
  srv = await bootServer({ stores: "mcp-fingerprints-1", timeoutMs: 120_000, env: BOOT_ENV });
  first = await readBoot(srv);
  const base = PUBLIC;
  await srv.stop(); srv = null;

  for (const [label, r] of Object.entries(first).filter(([k]) => !k.startsWith("llms"))) {
    const { tools, doc } = r;
    ok(doc.status === 200 && /public/.test(doc.headers.get("cache-control") || ""), `${label}: the fingerprints route answers 200, publicly cacheable`);
    ok(tools.length > 0 && tools.every((t) => /^sha256:[0-9a-f]{64}$/.test(t._meta?.[FINGERPRINT_META_KEY] || "")), `${label}: every tools/list entry carries its fingerprint in _meta (${tools.length} tools)`);
    ok(JSON.stringify(doc.body.tools.map((x) => [x.name, x.fingerprint])) === JSON.stringify(tools.map((t) => [t.name, t._meta[FINGERPRINT_META_KEY]])), `${label}: the route lists exactly the tools/list names and fingerprints, in order`);
    const priceOf = new Map(doc.body.tools.map((x) => [x.name, x.price ?? null]));
    const recomputed = tools.every((t) => { const { _meta, ...def } = t; return toolFingerprint(def, priceOf.get(t.name)) === _meta[FINGERPRINT_META_KEY]; });
    ok(recomputed, `${label}: a client recomputes each fingerprint from the listed entry and the route's price`);
    ok(!("signature" in doc.body), `${label}: with no receipt key the document is unsigned`);
    const metaBytes = tools.reduce((n, t) => n + Buffer.byteLength(JSON.stringify({ _meta: { [FINGERPRINT_META_KEY]: t._meta[FINGERPRINT_META_KEY] } })), 0);
    ok(metaBytes <= tools.length * 120, `${label}: the fingerprints add at most 120 bytes per listed tool (${metaBytes} bytes for ${tools.length})`);
  }
  ok(first.plain.tools.every((t) => !t.name.includes(".")) && first.plain.doc.body.toolNames === "plain" && first.dotted.doc.body.toolNames === "dotted", "the plain-names route fingerprints the plain-names listing");
  ok(first.dotted.doc.body.endpoint === `${base}/mcp` && first.sec.doc.body.endpoint === `${base}/mcp/sec`, "each document names its own connector endpoint");
  const describeData = first.dotted.describe?.structuredContent || JSON.parse(first.dotted.describe?.content?.[0]?.text || "{}");
  ok(describeData.toolFingerprints === `${base}/mcp/fingerprints.json`, `server.describe links the fingerprints route (${describeData.toolFingerprints})`);
  const cardLine = first.llmsFull.split("\n").find((l) => l.startsWith("- [/mcp/server-card]("));
  ok(Boolean(cardLine) && cardLine.includes(`[/mcp/fingerprints.json](${base}/mcp/fingerprints.json)`) && cardLine.includes(FINGERPRINT_META_KEY), "/llms-full.txt's server card line links the fingerprints route and names the _meta key");
  ok(first.llms.includes("- [/mcp/server-card](/mcp/server-card)") && first.llmsCard.body?._meta?.["tools.agent402/catalog"]?.fingerprints === `${base}/mcp/fingerprints.json`, "the short /llms.txt links the server card, and the card links the fingerprints route");
  ok(Buffer.byteLength(first.llms) < 16_384, `/llms.txt stays under its 16,384-byte bound (${Buffer.byteLength(first.llms)})`);

  // A restart with a receipt key: the same fingerprints, now signed.
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  srv = await bootServer({ stores: "mcp-fingerprints-2", timeoutMs: 120_000, env: { ...BOOT_ENV, RECEIPT_SIGNING_KEY: Buffer.from(pem).toString("base64"), RECEIPT_SIGNING_KEY_ID: "fp-boot" } });
  second = await readBoot(srv);
  const keyDoc = await getJson(`${srv.url}/.well-known/agent402-receipt-key.json`);
  await srv.stop(); srv = null;
  for (const label of ["dotted", "modern", "plain", "sec"]) {
    const moved = first[label].doc.body.tools.filter((x, i) => JSON.stringify(x) !== JSON.stringify(second[label].doc.body.tools[i])).map((x) => x.name);
    ok(first[label].doc.body.listFingerprint === second[label].doc.body.listFingerprint && moved.length === 0, `${label}: a restart (another process, another key) gives the same fingerprints${moved.length ? ` (moved: ${moved.join(", ")})` : ""}`);
  }
  const sig = second.dotted.doc.body.signature;
  const key = keyDoc.body.keys?.find((k) => k.kid === "fp-boot");
  let verified = false;
  if (sig?.jws && key) {
    const [h, p, s] = sig.jws.split(".");
    verified = edVerify(null, Buffer.from(`${h}.${p}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" }), Buffer.from(s, "base64url"))
      && JSON.parse(Buffer.from(p, "base64url").toString()).listFingerprint === second.dotted.doc.body.listFingerprint;
  }
  ok(verified, "with a receipt key the served document is signed and the published key verifies it");
} catch (e) {
  fail++;
  console.error(`FAIL - served checks threw: ${e?.stack || e}`);
} finally {
  if (srv) await srv.stop().catch(() => {});
}

console.log(`\ntest-mcp-fingerprints: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
