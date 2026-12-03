// A retired route answers 410 before any Tempo credential is checked with
// the relay, claimed or broadcast: the server finds that the resource is gone
// first, so a credential sent there is neither settled nor consumed.
//
// Through the real server in paid mode with Tempo on and a stub relay that
// counts every call. The credential is built from a challenge this server
// minted (so the gate would accept its binding) around a real signed Tempo
// transaction (a pull credential, the kind the server broadcasts).
//   - control: on a live route that credential reaches the relay;
//   - on a retired /api tool, a retired skill pack and a retired /v1 route it
//     is answered 410 with no relay call, no receipt and no payment challenge;
//   - control: the same credential, sent to the live route afterwards, still
//     reaches the relay, so the 410 did not consume it.
// A push credential names a transfer already made before the request; the
// gate's own rule for one on a route it refuses (confirm, then record as owed)
// is covered by scripts/test-tempo-push-debts.js.
//
//   node scripts/test-retired-route-tempo.js      (offline: local stubs only)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { Challenge, Credential } from "mppx";
import { Transaction as TempoTransaction } from "viem/tempo";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bootServer } from "./lib/boot-server.js";
import { RETIRED_TOOLS, RETIRED_PACKS } from "../src/retired-tools.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const SECRET = "test-mpp-secret-not-real";
const TREASURY = "0x000000000000000000000000000000000000dEaD";
const TEMPO_CURRENCY = "0x2000000000000000000000000000000000000000";
const signer = privateKeyToAccount(generatePrivateKey());
const SIGNED_TX = await signer.signTransaction({ chainId: 4217, type: "tempo", calls: [{ to: TEMPO_CURRENCY, data: "0x" }], nonce: 0, gas: 100000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }, { serializer: TempoTransaction.serialize });

// The boot /supported guard needs a facilitator that answers; nothing here pays over x402.
const facilitator = createServer((req, res) => {
  if (req.url === "/supported") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} })); }
  res.writeHead(404); res.end();
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
// The relay: every call is counted, and each is refused, so no test call is ever served as paid.
const relayHits = [];
const relay = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => { relayHits.push(req.url); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ success: false, error: { code: "invalid_payment", message: "stub relay" } })); });
});
await new Promise((r) => relay.listen(0, "127.0.0.1", r));

let srv = null;
const cleanup = async () => { try { await srv?.stop(); } catch { /* gone */ } facilitator.close(); relay.close(); };
try {
  srv = await bootServer({
    stores: "retired-route-tempo", timeoutMs: 180_000,
    env: {
      FREE_MODE: "", WALLET_ADDRESS: TREASURY, NETWORK: "base", PAYMENT_NETWORKS: "base", FACILITATOR_URL: `http://127.0.0.1:${facilitator.address().port}`,
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: SECRET, SLOW_SYNC_WINDOW_SECONDS: "off",
      TEMPO_API_KEY: "test-tempo-key", TEMPO_RECIPIENT_ADDRESS: TREASURY, TEMPO_CURRENCY, TEMPO_API_BASE_URL: `http://127.0.0.1:${relay.address().port}`, TEMPO_RELAY: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off",
    },
  });
} catch (e) { console.error(String(e?.message || e).slice(0, 1500)); }
ok(Boolean(srv), "the paid-mode server booted with Tempo on");
if (!srv) { await cleanup(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(1); }
const B = srv.url;

// A pull credential answering a challenge this server minted for a live route.
const mintedCredential = async () => {
  const r = await fetch(`${B}/api/uuid`);
  const header = r.headers.get("www-authenticate") || "";
  const ch = r.status === 402 ? Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": header })).find((c) => c.method === "tempo" && c.intent === "charge") : null;
  return ch ? Credential.serialize({ challenge: ch, payload: { signature: SIGNED_TX, type: "transaction" } }) : null;
};
const send = (path, method, credential) => fetch(`${B}${path}`, { method, headers: { Authorization: credential, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) } : {}) });

try {
  const control = await mintedCredential();
  ok(typeof control === "string", "the live route's 402 offers a Tempo challenge to answer");
  let before = relayHits.length;
  const live = await send("/api/uuid", "GET", control);
  await live.arrayBuffer();
  ok(relayHits.length > before && live.status === 402, `control: on a live route the credential reaches the relay (${relayHits.length - before} call(s); the stub refuses it, ${live.status})`);

  const RETIRED = [
    ["GET", "/api/coins-list", "coins-list", RETIRED_TOOLS["coins-list"]],
    ["POST", "/api/options-chain", "options-chain", RETIRED_TOOLS["options-chain"]],
    ["GET", "/api/skill/market-open", "market-open", RETIRED_PACKS["market-open"]],
    ["POST", "/v1/ox/chat/completions", "v1-chat-ox", RETIRED_TOOLS["v1-chat-ox"]],
    ["POST", "/v1/judge/vision", "judge-vision", RETIRED_TOOLS["judge-vision"]],
  ];
  ok(RETIRED.every(([, , , e]) => e && /^\d{4}-\d{2}-\d{2}$/.test(e.retiredAt)), "control: each path below is in the retirement registry");
  const credential = await mintedCredential();
  before = relayHits.length;
  for (const [method, path, slug] of RETIRED) {
    const hits = relayHits.length;
    const r = await send(path, method, credential);
    const body = await r.json().catch(() => null);
    ok(r.status === 410 && body?.error === "gone" && body?.slug === slug, `${method} ${path} with a Tempo credential is 410 gone (got ${r.status} ${JSON.stringify(body).slice(0, 80)})`);
    ok(relayHits.length === hits, `...and the relay was not asked to check or broadcast it (${relayHits.length - hits} call(s))`);
    ok(r.headers.get("payment-receipt") === null && r.headers.get("payment-response") === null && r.headers.get("www-authenticate") === null, "...with no receipt and no payment challenge on the answer");
  }
  ok(relayHits.length === before, "no retired route reached the relay at all");
  // Not consumed: the same credential on the live route is still the gate's to judge.
  const after = await send("/api/uuid", "GET", credential);
  await after.arrayBuffer();
  ok(relayHits.length > before && after.status === 402, `control: sent to the live route afterwards, the same credential still reaches the relay (${relayHits.length - before} call(s))`);
} finally {
  await cleanup();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
