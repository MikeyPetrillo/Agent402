// The Lightning wallet service, offline:
//
//   node services/lightning-wallet/test.js
//
// The HTTP surface (app.js) booted on port 0 over a stub wallet, driven by
// the main server's own client (src/lightning-wallet-remote.js), so the two
// copies of the signature shape are proven to agree. Covers:
//   - an unsigned, forged (another secret), tampered (body changed after
//     signing), stale and replayed (same nonce again) request is refused 401,
//     and the wallet is never called for it;
//   - an answer that is not signed for its request's nonce is not read by the
//     client (a body changed on the way, or an answer replayed onto another
//     request), and the client then reads the wallet as unavailable;
//   - bodies are bounded (413), JSON only, OPTIONS refused, and no answer
//     ever carries a CORS header;
//   - sends are held to the per-send and 24-hour ceilings;
//   - the entry (server.js) refuses to start without its settings, and never
//     prints the seed or the secret; /health is public and names no secret.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createWalletService, invoiceSats, MAX_BODY_BYTES } from "./app.js";
import { requestSignature, verifyRequest, createNonceBook } from "./auth.js";
import { createRemoteLightningWallet } from "../../src/lightning-wallet-remote.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const HERE = dirname(fileURLToPath(import.meta.url));
const SECRET = randomBytes(32).toString("hex");
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${srv.address().port}`)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

// The stub wallet: records every call.
const calls = [];
const wallet = {
  async createInvoice(a) { calls.push(["create", a]); return { id: "inv-1", invoice: "lnbcrt210n1stub", paymentHash: "ab".repeat(32), amountSats: a.amountSats, createdAt: 1, expiresAt: 2 }; },
  async invoiceStatus(id) { calls.push(["status", id]); return id === "inv-1" ? "paid" : "unknown"; },
  async payInvoice(a) { calls.push(["pay", a]); return { status: "paid", preimage: "cd".repeat(32), feeSats: 1, id: "send-1" }; },
  async balanceSats() { calls.push(["balance"]); return { available: 1234, incoming: 5 }; },
};
let walletUp = true;
const logs = [];
const handler = createWalletService({ secret: SECRET, network: "regtest", walletOf: async () => (walletUp ? wallet : null), walletState: () => (walletUp ? "ok" : "init-failed"), payMaxSats: 1_000, payDayMaxSats: 1_500, log: (l) => logs.push(l) });
const srv = createServer(handler);
const URL_ = await listen(srv);

// A raw signed request, with knobs to break it.
async function raw(method, path, { body = "", secret = SECRET, ts = Date.now(), nonce = randomBytes(16).toString("base64url"), sign = true, sendBody = body, headers = {} } = {}) {
  const h = { ...headers };
  if (sign) Object.assign(h, { "X-Wallet-Timestamp": String(ts), "X-Wallet-Nonce": nonce, "X-Wallet-Signature": requestSignature(secret, { method, path, timestamp: String(ts), nonce, body }) });
  if (sendBody) h["Content-Type"] = h["Content-Type"] || "application/json";
  const r = await fetch(`${URL_}${path}`, { method, headers: h, body: sendBody || undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, headers: r.headers, text, nonce };
}
const corsFree = (h) => ![...h.keys()].some((k) => k.toLowerCase().startsWith("access-control-"));

// ---- Authentication.
{
  const n0 = calls.length;
  const body = JSON.stringify({ amountSats: 21 });
  const unsigned = await raw("POST", "/v1/invoices", { body, sign: false });
  ok(unsigned.status === 401 && unsigned.json.reason === "unsigned", "an unsigned request is refused 401");
  const forged = await raw("POST", "/v1/invoices", { body, secret: randomBytes(32).toString("hex") });
  ok(forged.status === 401 && forged.json.reason === "forged", "a request signed with another secret is refused 401");
  const tampered = await raw("POST", "/v1/invoices", { body, sendBody: JSON.stringify({ amountSats: 2100 }) });
  ok(tampered.status === 401 && tampered.json.reason === "forged", "a body changed after signing is refused 401");
  const pathSwap = await raw("GET", "/v1/balance", { headers: {}, sign: false });
  ok(pathSwap.status === 401, "an unsigned read is refused 401 too");
  const stale = await raw("POST", "/v1/invoices", { body, ts: Date.now() - 60_000 });
  ok(stale.status === 401 && stale.json.reason === "stale", "a request signed outside the replay window is refused 401");
  ok(calls.length === n0, "the wallet was never called for a refused request");
  const nonce = randomBytes(16).toString("base64url");
  const first = await raw("POST", "/v1/invoices", { body, nonce });
  const again = await raw("POST", "/v1/invoices", { body, nonce, ts: Date.now() });
  ok(first.status === 200 && again.status === 401 && again.json.reason === "replayed", "the same signed request sent twice: served once, the replay refused 401");
  ok(calls.filter((c) => c[0] === "create").length === 1, "the replay never reached the wallet");
  // Unit: the nonce book is bounded and refuses when full.
  const book = createNonceBook({ windowMs: 1000, max: 2 });
  ok(book.take("a".repeat(16), 0) && book.take("b".repeat(16), 0) && !book.take("c".repeat(16), 0) && book.take("c".repeat(16), 5_000), "the nonce book is bounded (full refuses) and forgets past the window");
  const v = verifyRequest(SECRET, { method: "GET", path: "/v1/balance", headers: { "x-wallet-timestamp": String(Date.now()), "x-wallet-nonce": "short", "x-wallet-signature": "00" }, body: Buffer.alloc(0), nonces: createNonceBook() });
  ok(v === "malformed", "a malformed nonce is refused");
}

// ---- Surface hygiene.
{
  const h = await fetch(`${URL_}/health`);
  const hb = await h.text();
  ok(h.status === 200 && JSON.parse(hb).wallet === "ok" && !hb.includes(SECRET) && corsFree(h.headers), "/health is public, one word, no secret, no CORS header");
  const o = await fetch(`${URL_}/v1/invoices`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
  ok(o.status === 405 && corsFree(o.headers), "OPTIONS is refused, with no CORS header");
  const big = await raw("POST", "/v1/invoices", { body: JSON.stringify({ memo: "x".repeat(MAX_BODY_BYTES + 10) }) });
  ok(big.status === 413, "a body over the bound is refused 413");
  const form = await raw("POST", "/v1/invoices", { body: "amountSats=21", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  ok(form.status === 415, "a body that is not JSON is refused");
  const bad = await raw("POST", "/v1/invoices", { body: JSON.stringify({ amountSats: -1 }) });
  ok(bad.status === 400 && bad.json.error === "amountSats" && corsFree(bad.headers), "a bad field is named, with no CORS header");
  const nf = await raw("GET", "/v1/nothing");
  ok(nf.status === 404, "an unknown signed path is 404");
}

// ---- The main server's client against the service.
{
  const client = createRemoteLightningWallet({ url: URL_, secret: SECRET, network: "regtest" });
  ok(client.available() === null && client.state() === "starting", "the client hands out no wallet before its first status read");
  ok(await client.probe() === "ok" && client.available() === client.receive, "a signed status read brings the wallet up");
  ok(!("payInvoice" in client.receive) && typeof client.send.payInvoice === "function", "the receive view (the rail's) has no send; the send view is separate");
  const inv = await client.receive.createInvoice({ amountSats: 21, memo: "m", expirySeconds: 600 });
  ok(inv.id === "inv-1" && inv.paymentHash === "ab".repeat(32) && inv.invoice === "lnbcrt210n1stub", "create invoice through the client");
  ok(await client.receive.invoiceStatus("inv-1") === "paid" && (await client.receive.balanceSats()).available === 1234, "status and balance through the client");
  const paid = await client.send.payInvoice({ invoice: "lnbcrt2500n1stub", maxFeeSats: 10, idempotencyKey: "refund:1:x" });
  ok(paid.status === "paid" && paid.preimage === "cd".repeat(32), "a send within the ceilings goes through");
  let e1 = null;
  try { await client.send.payInvoice({ invoice: "lnbcrt20u1stub", maxFeeSats: 0, idempotencyKey: "refund:2:x" }); } catch (e) { e1 = e; }
  ok(e1?.name === "WalletRefused", "a send over the per-send ceiling is refused (2000 sats > 1000)");
  let e2 = null;
  try { await client.send.payInvoice({ invoice: "lnbcrt9u1stub", maxFeeSats: 0, idempotencyKey: "refund:3:x" }); await client.send.payInvoice({ invoice: "lnbcrt9u1stub", maxFeeSats: 0, idempotencyKey: "refund:4:x" }); } catch (e) { e2 = e; }
  ok(e2?.name === "WalletRefused" && calls.filter((c) => c[0] === "pay").length === 2, "sends past the 24-hour ceiling are refused before the wallet is called");
  // Wallet not loaded in the service: unavailable.
  walletUp = false;
  let e3 = null;
  try { await client.receive.balanceSats(); } catch (e) { e3 = e; }
  ok(e3?.name === "WalletUnavailable" && client.available() === null && client.state() === "unavailable", "a service whose wallet is not loaded reads unavailable, and the rail is handed no wallet");
  walletUp = true;
  ok(await client.probe() === "ok", "and comes back on the next status read");
  // Wrong secret on the client: the 401 is unsigned, so nothing is read.
  const wrong = createRemoteLightningWallet({ url: URL_, secret: randomBytes(32).toString("hex"), network: "regtest" });
  ok(await wrong.probe() === "unavailable", "a client with the wrong secret reads the wallet unavailable");
  ok(await createRemoteLightningWallet({ url: URL_, secret: SECRET, network: "mainnet" }).probe() === "unavailable", "a service on another network reads unavailable");
}

// ---- Answers must be signed for the request they answer.
{
  // A relay that changes the answer's body, and one that replays an earlier answer.
  let mode = "tamper";
  let kept = null;
  const relay = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await fetch(`${URL_}${req.url}`, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith("x-wallet") || k === "content-type")), body: chunks.length ? Buffer.concat(chunks) : undefined });
    let text = await r.text();
    const sig = r.headers.get("x-wallet-signature") || "";
    if (mode === "tamper") text = text.replace("ab".repeat(32), "ef".repeat(32));
    if (mode === "replay") { if (!kept) kept = { text, sig, status: r.status }; else { res.writeHead(kept.status, { "x-wallet-signature": kept.sig }); return res.end(kept.text); } }
    res.writeHead(r.status, { "x-wallet-signature": sig, "content-type": "application/json" });
    res.end(text);
  });
  const RELAY = await listen(relay);
  const c = createRemoteLightningWallet({ url: RELAY, secret: SECRET, network: "regtest" });
  let e1 = null;
  try { await c.receive.createInvoice({ amountSats: 21 }); } catch (e) { e1 = e; }
  ok(e1?.name === "WalletUnsignedAnswer" && c.state() === "unavailable", "an answer whose body was changed on the way is not read, and the wallet reads unavailable");
  mode = "replay";
  await c.receive.balanceSats().catch(() => null);
  let e2 = null;
  try { await c.receive.balanceSats(); } catch (e) { e2 = e; }
  ok(e2?.name === "WalletUnsignedAnswer", "an earlier answer replayed onto a new request is not read");
  await close(relay);
  // Unreachable: a closed port.
  const dead = createServer(); const DEAD = await listen(dead); await close(dead);
  const d = createRemoteLightningWallet({ url: DEAD, secret: SECRET, network: "regtest" });
  let e3 = null;
  try { await d.receive.balanceSats(); } catch (e) { e3 = e; }
  ok(e3?.name === "WalletUnreachable" && d.available() === null, "an unreachable service: WalletUnreachable, no wallet handed out");
}

// ---- invoiceSats.
ok(invoiceSats("lnbcrt2500n1x", "regtest") === 250 && invoiceSats("lnbc10u1x", "mainnet") === 1000 && invoiceSats("lnbc1x", "mainnet") === null, "invoice amounts are read from the human-readable part");
ok(Number.isNaN(invoiceSats("lnbc10u1x", "regtest")) && Number.isNaN(invoiceSats("lnbcrt10u1x", "mainnet")) && Number.isNaN(invoiceSats("lnbc1p1x", "mainnet")), "another network's invoice, or a sub-sat amount, is refused");

// ---- The entry: refuses without settings; never prints the seed or the secret.
async function runEntry(env, { waitFor = null, ms = 4000 } = {}) {
  const child = spawn(process.execPath, [join(HERE, "server.js")], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  const code = await new Promise((r) => {
    const t = setTimeout(() => r(null), ms);
    child.on("exit", (c) => { clearTimeout(t); r(c); });
    if (waitFor) { const iv = setInterval(() => { if (waitFor.test(out)) { clearInterval(iv); clearTimeout(t); r("ready"); } }, 50); child.on("exit", () => clearInterval(iv)); }
  });
  return { code, out: () => out, child };
}
{
  const SEED = "abandon ".repeat(11) + "zoo";
  const short = await runEntry({ LIGHTNING_WALLET_SECRET: "short", LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_MNEMONIC: SEED, PORT: "0", HOST: "127.0.0.1" });
  ok(short.code === 1 && /LIGHTNING_WALLET_SECRET/.test(short.out()) && !short.out().includes(SEED), "the entry refuses a short secret, and never prints the seed");
  const noSeed = await runEntry({ LIGHTNING_WALLET_SECRET: SECRET, LIGHTNING_NETWORK: "regtest", PORT: "0", HOST: "127.0.0.1" });
  ok(noSeed.code === 1 && /LIGHTNING_WALLET_MNEMONIC is missing/.test(noSeed.out()) && !noSeed.out().includes(SECRET), "the entry refuses to start without a seed, and never prints the secret");
  const up = await runEntry({ LIGHTNING_WALLET_SECRET: SECRET, LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_MNEMONIC: SEED, PORT: "0", HOST: "127.0.0.1" }, { waitFor: /listening on \d+/ });
  const port = Number(/listening on (\d+)/.exec(up.out())?.[1]);
  let health = null;
  for (let i = 0; i < 40 && port; i++) { health = await (await fetch(`http://127.0.0.1:${port}/health`)).json().catch(() => null); if (health && health.wallet !== "starting") break; await new Promise((r) => setTimeout(r, 100)); }
  ok(up.code === "ready" && health?.status === "ok" && typeof health.wallet === "string", `the entry listens on the port it was given (0: any) and answers /health (${health?.wallet})`);
  const unsigned = await fetch(`http://127.0.0.1:${port}/v1/balance`);
  ok(unsigned.status === 401, "the entry's /v1 routes refuse an unsigned request");
  up.child.kill("SIGTERM");
  await new Promise((r) => up.child.on("exit", r));
  ok(!up.out().includes(SEED) && !up.out().includes(SECRET) && !logs.join("\n").includes(SECRET), "no log line carries the seed or the secret");
}

await close(srv);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
