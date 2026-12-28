#!/usr/bin/env node
// agent402-mcp with a wallet that really signs, against a paid-mode server on
// local stubs, through a relay that can lose an answer on its way back:
//   - a paid catalog.call carries the signed receipt, with how to check it,
//     and that receipt verifies;
//   - an answer lost on the way is fetched again by the same call with the
//     payment already sent: one payment, counted once;
//   - a run that fails before any charge is said to be uncharged and is not
//     held against the budget; an answer that does not say so is held.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootPaidWires } from "./lib/paid-wires-rig.js";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const RECEIPT = "tools.agent402/receipt";
const signingKey = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64");
const rig = await bootPaidWires({ label: "mcp-wallet-paid", env: { RECEIPT_SIGNING_KEY: signingKey, RECEIPT_SIGNING_KEY_ID: "mcp-wallet", RECEIPT_RETIRED_KEYS: "" } });
rig.st.settleDelayMs = 20;

const net = { mode: null, sent: [] };
const relay = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    try {
      const headers = { ...req.headers }; delete headers.host; delete headers.connection; delete headers["content-length"]; delete headers["accept-encoding"];
      const paid = req.headers["payment-signature"];
      if (paid) net.sent.push(paid);
      if (paid && net.mode === "blank") { res.writeHead(502, { "content-type": "application/json" }); return res.end("{\"error\":\"bad gateway\"}"); }
      const r = await fetch(rig.url + req.url, { method: req.method, headers, ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }) });
      const body = Buffer.from(await r.arrayBuffer());
      if (paid && net.mode === "lose") return req.socket.destroy();
      const out = Object.fromEntries(r.headers); delete out["content-encoding"]; delete out["content-length"]; delete out["transfer-encoding"]; delete out.connection;
      res.writeHead(r.status, out); res.end(body);
    } catch { req.socket.destroy(); }
  });
});
await new Promise((r) => relay.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${relay.address().port}`;
const dirs = [];
const connect = async () => {
  const key = generatePrivateKey();
  const w = { id: `evm:${privateKeyToAccount(key).address.toLowerCase()}` };
  rig.fund(w, 10n ** 12n);
  const dir = mkdtempSync(join(tmpdir(), "a402-mcp-paid-")); dirs.push(dir);
  const c = new Client({ name: "wallet-paid", version: "0.0.0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/index.js", import.meta.url))],
    env: { ...process.env, AGENT402_URL: URL_, AGENT402_KEY_STORE: "off", AGENT_KEY: key, SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "1", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: dir, AGENT402_TELEMETRY: "off" } }));
  const call = (slug, params) => c.callTool({ name: "catalog.call", arguments: { slug, params } });
  const spend = async () => { const s = JSON.parse((await c.callTool({ name: "payment.info", arguments: {} })).content[0].text).spendControls; return { spent: s.spentThisSessionUsd, held: s.heldThisSessionUsd }; };
  return { c, call, spend, settled: () => rig.outcomesOf(w).settled };
};
const textOf = (r) => r.content.map((x) => x.text || "").join("\n");

try {
  const a = await connect();
  const first = await a.call("uuid", { count: 2 });
  const jws = first._meta?.[RECEIPT];
  ok(!first.isError && a.settled() === 1 && typeof jws === "string", `a paid call carries its signed receipt in _meta (${typeof jws})`);
  ok(/Signed receipt/.test(textOf(first)) && /\/api\/receipts\/verify/.test(textOf(first)), "and says where it is and how to check it");
  if (jws) {
    const v = await (await fetch(`${rig.url}/api/receipts/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receipt: jws }) })).json();
    const rec = JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString("utf8"));
    ok(v.valid === true && rec.responseSha256 === createHash("sha256").update(first.content[0].text).digest("hex"), `that check passes, and the receipt signs the answer given (${v.valid})`);
  }

  net.mode = "lose"; net.sent.length = 0;
  const lost = await a.call("uuid", { count: 3 });
  const held = await a.spend();
  ok(lost.isError && a.settled() === 2 && held.held > 0, `an answer lost after its payment settled is an error, its amount held (${JSON.stringify(held)})`);
  net.mode = null;
  const back = await a.call("uuid", { count: 3 });
  const after = await a.spend();
  ok(!back.isError && (back.structuredContent?.uuids || back.structuredContent?.result?.uuids)?.length === 3 && a.settled() === 2 && new Set(net.sent).size === 1, `the same call again gets the answer it paid for: no second payment, no second signature (${a.settled() - 1} settled, ${new Set(net.sent).size} signed, ${JSON.stringify(back.structuredContent).slice(0, 80)})`);
  ok(after.held === 0 && after.spent === 0.002, `counted once, as spent (${JSON.stringify(after)})`);
  ok(typeof back._meta?.[RECEIPT] === "string", "with its signed receipt");

  const bad = await a.call("whois", { domain: "example.com" });
  const s1 = await a.spend();
  ok(bad.isError && a.settled() === 2 && /Nothing was charged/.test(textOf(bad)) && !/unknown/.test(textOf(bad)), `a run that failed before any charge says so (${textOf(bad).slice(-200)})`);
  ok(s1.held === 0, `and nothing is held for it (${JSON.stringify(s1)})`);

  net.mode = "blank";
  const blank = await a.call("uuid", { count: 4 });
  const s2 = await a.spend();
  ok(blank.isError && s2.held > 0 && !/Nothing was charged/.test(textOf(blank)), `control: an error that does not say it is held (${JSON.stringify(s2)})`);
  net.mode = null;
  const then = await a.call("uuid", { count: 4 });
  ok(!then.isError && a.settled() === 3 && (await a.spend()).held === 0, "and the same call again uses that payment, once");
  await a.c.close();
} finally {
  relay.close(); relay.closeAllConnections?.();
  await rig.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${fail ? "FAILED" : "PASSED"} - ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
