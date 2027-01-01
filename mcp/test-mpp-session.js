// pay.fetch over MPP sessions (./mpp-session-pay.js, ./pay-any.js): a channel
// opened with a deposit the caps hold, one voucher per call, and a close that
// returns the rest, against the real server in paid mode with sessions on
// (src/mpp-sessions.js) over a fake Tempo chain served on a local port
// (scripts/lib/fake-tempo-escrow.js). The Agent402 service the package checks
// sellers against is a stub, so its verdicts and the sanctions screen are set
// per case. Offline; no live funds.
//
//   1. open, then calls on one channel, then the close once the deposit has no
//      room: the escrow pays the seller exactly the calls served;
//   2. a client that goes away closes its channel, and the unspent deposit
//      returns to the wallet;
//   3. caps: the per-call cap refuses a voucher, the caps left refuse an open,
//      and a deposit never passes the per-seller daily cap;
//   4. the reservation race: two opens at once against one daily cap open one;
//   5. the sanctions screen refuses an open;
//   6. control: with sessions only as a fallback (the default), a 402 that
//      offers other rails opens no channel;
//   8. a lying seller (a proxy in front of the real one) that answers its calls
//      with no payment receipt and the close with a replayed success receipt:
//      every voucher signed is booked as spent at the close, so the caps bind;
//   9. a close the seller acknowledges but the chain does not show: the rest
//      of the deposit stays held against the caps, the receipts log reads the
//      close pending, and it is released once the chain shows it closed;
//  10. a crash: the server is killed (SIGKILL) with a channel open; the
//      sessions file (0600) keeps it, and the next start closes it before its
//      first payment and returns the unspent deposit;
//  11. SIGTERM and SIGINT close the open channel before the process ends;
//  12. a channel a stopped server left whose close the chain does not show:
//      the next start holds the rest of the deposit against the caps and
//      releases it only once the chain shows the channel closed;
//  13. a server that stops while another on this computer keeps running: the
//      running one counts the left remainder, takes the row over at its next
//      payment, holds the rest and releases it once the chain shows it closed;
//  14. the daily cap counts what another live server holds in an open channel.
//
//   node mcp/test-mpp-session.js   (also run by mcp/test.js)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Challenge, Credential } from "mppx";
import { oneUtcDay } from "../scripts/lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(180_000);

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, "index.js");
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const text = (r) => r.content?.map((c) => (c.type === "text" ? c.text : `<${c.type}>`)).join("\n") ?? "";
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-sess-")); dirs.push(d); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const receipts = (dir) => { try { return readFileSync(join(dir, "receipts.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

const { bootPaidWires } = await import("../scripts/lib/paid-wires-rig.js");
const { createFakeTempo } = await import("../scripts/lib/fake-tempo-escrow.js");

// ---- the stub Agent402 service: catalog surfaces and the seller checks -------
const svc = { screen: "clear", lookups: 0 };
const service = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (u.pathname === "/api/pricing") return json(200, { endpoints: [], payment: { network: "base" } });
  if (u.pathname === "/openapi.json") return json(200, { paths: {} });
  if (u.pathname === "/api/skill-packs.json") return json(200, { packs: [] });
  if (u.pathname === "/api/index") { svc.lookups++; return json(200, { seller: u.searchParams.get("seller"), tools: [] }); }
  if (u.pathname === "/api/reputation") return json(200, { reputation: { verdict: "high" } });
  if (u.pathname === "/api/payee-screen") return json(200, { address: u.searchParams.get("address"), listed: svc.screen === "listed", list: "OFAC SDN", loaded: true });
  json(404, {});
});
await new Promise((r) => service.listen(0, "127.0.0.1", r));
const SERVICE = `http://127.0.0.1:${service.address().port}`;

const chain = createFakeTempo();
const rpc = await chain.listen();
const rig = await bootPaidWires({ label: "mcp-sessions", env: { TEMPO_CURRENCY: "usdc", TEMPO_RPC_URL: rpc.url, TEMPO_SESSION_OPERATOR_KEY: generatePrivateKey(), MPP_SESSION_STORE: "memory", MPP_SESSION_SETTLE_MIN_USD: "0.000001", MPP_SESSION_SWEEP_SECONDS: "15" } });
const port = new URL(rig.url).port;
// The seller, as an outside origin twice over (two origins, one server).
const SELLER_A = `http://127.0.0.1:${port}/api/hash`;
const SELLER_B = `http://localhost:${port}/api/hash`;
const BODY = { text: "session" };

// The route's per-call price and the payee, read from its own 402.
const pre = await fetch(SELLER_A, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(BODY) });
const offer = Challenge.deserializeList(pre.headers.get("www-authenticate") || "").find((c) => c.method === "tempo" && c.intent === "session");
ok(pre.status === 402 && offer, "control: the seller's 402 carries a tempo/session offer");
const PRICE = BigInt(offer.request.amount);
const PAYEE = offer.request.recipient;
const usd = (raw) => Number(raw) / 1e6;

const connect = async (env, { key = generatePrivateKey(), dir = tmp() } = {}) => {
  const c = new Client({ name: "agent402-mcp-sessiontest", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [INDEX], cwd: tmp(),
    env: { ...process.env, AGENT402_URL: SERVICE, AGENT_KEY: key, SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: dir, AGENT402_TELEMETRY: "off", AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_TEMPO_RPC_URL: rpc.url, AGENT402_OUTSIDE_SESSIONS: "prefer", AGENT402_OUTSIDE_AUTO_USD: "5", ...env },
  });
  await c.connect(transport);
  return { c, dir, key, transport, wallet: privateKeyToAccount(key).address };
};
const payFetch = async (c, url = SELLER_A, more = {}) => JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url, method: "POST", body: BODY, ...more } })));
const opens = () => chain.sent().filter((s) => s.fn === "open");
const sessionRows = (dir) => { try { return JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8")).channels; } catch { return null; } };
const exited = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };

try {
  // 1) Open, three calls on one channel, closed when the deposit has no room.
  {
    const cap = usd(PRICE * 3n);
    const { c, dir, wallet } = await connect({ AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap) });
    try {
      const before = chain.paidTo(PAYEE), opened0 = opens().length;
      const first = await payFetch(c);
      ok(first.status === "paid" && first.intent === "session" && first.session?.opened === true && first.session.depositUsd === cap, `the first call opens a channel with a deposit the per-seller cap holds ($${cap}): ${JSON.stringify(first).slice(0, 400)}`);
      const id = first.session.channelId;
      ok(chain.channel(id).deposit === PRICE * 3n && opens().length === opened0 + 1, "the escrow holds exactly that deposit");
      const second = await payFetch(c);
      ok(second.status === "paid" && second.session?.opened === false && second.session.channelId === id, `the second call is a voucher on the same channel: ${JSON.stringify(second.session)}`);
      const third = await payFetch(c);
      ok(third.status === "paid" && third.session.channelId === id && third.session.closed === true, `the third call uses the last of the deposit, and the channel is closed: ${JSON.stringify(third.session)}`);
      ok(opens().length === opened0 + 1, "one channel for three calls");
      ok(chain.paidTo(PAYEE) - before === PRICE * 3n && chain.channel(id).deposit === 0n, `the escrow paid the seller exactly the three calls (${chain.paidTo(PAYEE) - before})`);
      const info = JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} })));
      ok(/^on: a session is opened whenever/.test(info.outsideSellers.mppSessions || ""), `payment.info says how sessions are used: ${info.outsideSellers.mppSessions}`);
      ok(Math.abs(info.outsideSellers.caps.perDay.spentTodayUsd - cap) < 1e-9, `the day's outside total counts the three calls served: ${JSON.stringify(info.outsideSellers.caps.perDay)}`);
      const rows = receipts(dir);
      ok(rows.filter((r) => r.verdict === "channel-opened").length === 1 && rows.filter((r) => r.verdict === "paid").length === 3 && rows.filter((r) => r.verdict === "channel-closed").length === 1, `the receipts log records the open, three calls and the close: ${rows.map((r) => r.verdict).join(",")}`);
      // The caps now leave nothing for this seller today: a new open is refused, unsigned.
      const fourth = await payFetch(c);
      ok(fourth.status === "refused" && /less than one call/.test(fourth.message) && opens().length === opened0 + 1, `with the per-seller cap spent, no new channel is opened: ${fourth.message}`);
      ok(chain.refundedTo(wallet) === 0n, "nothing was left to return");
      console.log("sessions: open, three vouchers, closed at the calls served ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 1b) A quote sent back is held to its terms with a channel open too: one used, unknown or for another request signs no voucher.
  {
    const { c, dir } = await connect({ AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(usd(PRICE * 6n)), AGENT402_OUTSIDE_AUTO_USD: "0" });
    const served = () => receipts(dir).filter((r) => r.verdict === "paid").length;
    try {
      const q = await payFetch(c);
      ok(q.status === "quote" && q.quoteId && q.sessionDepositUsd > 0, `with no auto-pay, the deposit is quoted (${q.status} ${q.reason || ""})`);
      const first = await payFetch(c, SELLER_A, { quoteId: q.quoteId });
      ok(first.status === "paid" && first.session?.opened === true && served() === 1, `the quote opens the channel (${first.status} ${first.reason || ""})`);
      for (const [name, quoteId] of [["a used quote", q.quoteId], ["an unknown quote", "00".repeat(12)]]) {
        const r = await payFetch(c, SELLER_A, { quoteId });
        ok(r.status === "refused" && r.reason === "quote-expired" && served() === 1, `${name}, with the channel open: refused, no voucher (${r.status} ${r.reason || ""}; ${served()} served)`);
      }
      const plain = await payFetch(c);
      ok(plain.status === "paid" && plain.session?.opened === false && plain.session.channelId === first.session.channelId && served() === 2, `control: the same call with no quote is a voucher on that channel (${plain.status} ${plain.reason || ""})`);
      console.log("sessions: a stale quote signs no voucher on an open channel ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 2) A client that goes away closes its channel; the rest of the deposit returns.
  {
    const cap = usd(PRICE * 5n);
    const { c, wallet } = await connect({ AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap) });
    let id = null;
    try {
      const a = await payFetch(c);
      const b = await payFetch(c);
      id = a.session?.channelId;
      ok(a.status === "paid" && b.status === "paid" && b.session.channelId === id && b.session.leftUsd === usd(PRICE * 3n), `two calls on a $${cap} deposit leave three calls of room: ${JSON.stringify(b.session)}`);
    } finally { await c.close().catch(() => {}); }
    ok(await until(() => chain.channel(id).deposit === 0n), "the channel is closed when the client goes away");
    ok(chain.refundedTo(wallet) === PRICE * 3n, `the unspent deposit returns to the wallet (${chain.refundedTo(wallet)})`);
    console.log("sessions: closed on the way out, the unspent deposit returned ✓");
  }

  // 2b) The default caps: the seller's suggested deposit, above the $0.50
  //     per-call cap (a deposit is not a call) and under the per-seller cap.
  {
    const suggested = BigInt(offer.request.suggestedDeposit);
    const { c, wallet } = await connect({});
    let id = null;
    try {
      const a = await payFetch(c);
      id = a.session?.channelId;
      ok(a.status === "paid" && a.session.depositUsd === usd(suggested) && chain.channel(id).deposit === suggested, `with the default caps the channel opens with the seller's suggested $${usd(suggested)} deposit: ${JSON.stringify(a).slice(0, 300)}`);
    } finally { await c.close().catch(() => {}); }
    ok(await until(() => chain.channel(id).deposit === 0n) && chain.refundedTo(wallet) === suggested - PRICE, "and the rest returns on the way out");
    console.log("sessions: the default caps open at the suggested deposit ✓");
  }

  // 3) The per-call cap refuses a voucher, unsigned.
  {
    const { c } = await connect({ AGENT402_OUTSIDE_MAX_PER_CALL: String(usd(PRICE) / 2) });
    try {
      const n = opens().length;
      const r = await payFetch(c);
      ok(r.status === "refused" && r.reason === "cap" && r.setting === "AGENT402_OUTSIDE_MAX_PER_CALL" && opens().length === n, `the per-call cap refuses the voucher before any channel opens: ${r.message}`);
      console.log("sessions: the per-call cap refuses a voucher ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 4) The reservation race: two opens at once against one daily cap.
  {
    const cap = usd(PRICE * 4n);
    const { c } = await connect({ AGENT402_OUTSIDE_MAX_PER_DAY: String(cap), AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "off" });
    try {
      const n = opens().length;
      const [x, y] = await Promise.all([payFetch(c, SELLER_A), payFetch(c, SELLER_B)]);
      const paid = [x, y].filter((r) => r.status === "paid"), refused = [x, y].filter((r) => r.status === "refused");
      ok(paid.length === 1 && refused.length === 1 && /less than one call/.test(refused[0].message) && opens().length === n + 1, `two opens at once against a $${cap} day open one channel: ${JSON.stringify([x.status, y.status, refused[0]?.message])}`);
      ok(paid[0].session.depositUsd === cap, "the one opened took the whole day's cap as its deposit");
      console.log("sessions: two opens at once cannot pass the daily cap together ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 5) The sanctions screen refuses an open.
  {
    svc.screen = "listed";
    const { c } = await connect({});
    try {
      const n = opens().length;
      const r = await payFetch(c);
      ok(r.status === "refused" && r.reason === "sanctioned" && opens().length === n, `a listed recipient: no channel is opened: ${r.message}`);
      console.log("sessions: the sanctions screen refuses an open ✓");
    } finally { await c.close().catch(() => {}); svc.screen = "clear"; }
  }

  // 6) Control: by default a session is a fallback, and this 402 offers other rails.
  {
    const { c } = await connect({ AGENT402_OUTSIDE_SESSIONS: "" });
    try {
      const n = opens().length;
      const r = await payFetch(c);
      ok(r.intent !== "session" && opens().length === n, `with sessions as the fallback, another rail is taken and no channel opens (${r.status}, ${r.network})`);
      console.log("sessions: control, the default takes another rail when one is offered ✓");
    } finally { await c.close().catch(() => {}); }
  }
  // 10) A crash: the server is killed with a channel open. The sessions file
  //     keeps the channel; the next start on the same config folder and wallet
  //     closes it before its first payment, and the unspent deposit returns.
  {
    const cap = usd(PRICE * 5n);
    const env = { AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap) };
    const first = await connect(env);
    const a = await payFetch(first.c);
    const id = a.session?.channelId;
    ok(a.status === "paid" && a.session?.opened === true && chain.channel(id).deposit === PRICE * 5n, `a channel opened with a $${cap} deposit and one call served: ${JSON.stringify(a.session)}`);
    const row = (sessionRows(first.dir) || []).find((r) => r.channelId === id);
    ok(row && row.depositRaw === String(PRICE * 5n) && row.signedRaw === String(PRICE) && row.servedRaw === String(PRICE) && row.heldRaw === String(PRICE * 4n) && row.state === "open" && row.descriptor && !("authorization" in (row.headers || {})), `the sessions file keeps the open channel: id, deposit, highest voucher signed, held amount and descriptor (${JSON.stringify(row)?.slice(0, 300)})`);
    if (process.platform !== "win32") ok((statSync(join(first.dir, "sessions.json")).mode & 0o777) === 0o600, "the sessions file is mode 0600");
    const pid = first.transport.pid;
    process.kill(pid, "SIGKILL");
    ok(await until(() => exited(pid)), "the server is gone (SIGKILL)");
    await sleep(300);
    ok(chain.channel(id).deposit === PRICE * 5n, "control: the killed server closed nothing; the escrow still holds the deposit");
    const second = await connect(env, { key: first.key, dir: first.dir });
    try {
      const b = await payFetch(second.c);
      ok(chain.channel(id).deposit === 0n && chain.refundedTo(first.wallet) === PRICE * 4n, `the next start closed the left channel before its first payment, and the unspent deposit returned (${chain.refundedTo(first.wallet)})`);
      const verdicts = receipts(first.dir).map((r) => `${r.verdict}:${r.transaction === id ? "old" : "new"}`);
      const closedAt = verdicts.indexOf("channel-closed:old"), openedAt = verdicts.lastIndexOf("channel-opened:new");
      ok(closedAt >= 0 && openedAt > closedAt, `the receipts log reads the old channel closed before the new one opened: ${verdicts.join(",")}`);
      ok(b.status === "paid" && b.session?.opened === true && Math.abs(b.session.depositUsd - usd(PRICE * 4n)) < 1e-9, `the new channel's deposit is what the caps leave after the one call served (${JSON.stringify(b.session)})`);
      ok(!(sessionRows(first.dir) || []).some((r) => r.channelId === id), "the closed channel's row is removed");
      console.log("sessions: a killed server's channel is closed on the next start, before any payment ✓");
    } finally { await second.c.close().catch(() => {}); }
  }

  // 11) SIGTERM and SIGINT close the open channel, then the process ends.
  for (const sig of ["SIGTERM", "SIGINT"]) {
    const cap = usd(PRICE * 5n);
    const s = await connect({ AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap) });
    const a = await payFetch(s.c);
    const id = a.session?.channelId;
    ok(a.status === "paid" && chain.channel(id).deposit === PRICE * 5n, `${sig}: a channel is open`);
    const pid = s.transport.pid;
    process.kill(pid, sig);
    ok(await until(() => exited(pid)), `${sig}: the server ends`);
    ok(chain.channel(id).deposit === 0n && chain.refundedTo(s.wallet) === PRICE * 4n, `${sig}: the channel was closed first and the unspent deposit returned (${chain.refundedTo(s.wallet)})`);
    ok(!(sessionRows(s.dir) || []).length, `${sig}: no channel is left in the sessions file`);
    await s.c.close().catch(() => {});
    console.log(`sessions: ${sig} closes the open channel ✓`);
  }

  // 7) The credential guard: what was signed is decoded and held to the plan.
  {
    const { sessionClient, credentialProblem, canonicalEscrow } = await import("./mpp-session-pay.js");
    const escrow = await canonicalEscrow();
    const account = privateKeyToAccount(generatePrivateKey());
    const sc = await sessionClient({ account, rpcUrl: rpc.url, recipient: PAYEE, maxDepositRaw: PRICE * 5n, maxAtomicRaw: PRICE, escrow });
    const open = await sc.credential(offer, { depositRaw: String(PRICE * 5n) });
    const plan = { action: "open", depositRaw: PRICE * 5n, priceRaw: PRICE, recipient: PAYEE, escrow };
    ok(await credentialProblem(open, plan) === null, "control: an open within its plan passes");
    ok(/deposits more than the amount reserved/.test(await credentialProblem(open, { ...plan, depositRaw: PRICE * 4n }) || ""), "an open depositing more than reserved is refused");
    ok(/another payee/.test(await credentialProblem(open, { ...plan, recipient: "0x" + "12".repeat(20) }) || ""), "an open paying another payee is refused");
    ok(/not the voucher planned/.test(await credentialProblem(open, { action: "voucher", channelId: "0x", fromRaw: 0n, priceRaw: PRICE }) || ""), "an open sent where a voucher was planned is refused");
    const id = sc.entry().channelId;
    const voucher = await sc.credential(offer, {});
    ok(await credentialProblem(voucher, { action: "voucher", channelId: id, fromRaw: PRICE, priceRaw: PRICE }) === null, "control: a voucher one call above the last passes");
    ok(/more than one call/.test(await credentialProblem(voucher, { action: "voucher", channelId: id, fromRaw: 0n, priceRaw: PRICE }) || ""), "a voucher raising the total by two calls is refused");
    ok(/another channel/.test(await credentialProblem(voucher, { action: "voucher", channelId: "0x" + "ab".repeat(32), fromRaw: PRICE, priceRaw: PRICE }) || ""), "a voucher on another channel is refused");
    const topUp = await sc.credential(offer, { action: "topUp", channelId: id, descriptor: sc.entry().descriptor, additionalDepositRaw: String(PRICE) }).catch(() => null);
    if (topUp) ok(/is a topUp/.test(await credentialProblem(topUp, { action: "voucher", channelId: id, fromRaw: PRICE * 2n, priceRaw: PRICE }) || ""), "a top-up is never sent");
    console.log("sessions: every credential is held to the action planned ✓");
  }

  // A seller in front of the real one (8, 9): `strip` drops Payment-Receipt
  // from served calls (the buyer reads them unconfirmed); `swallowClose`
  // answers the buyer's close with a replayed success receipt and keeps it
  // instead of forwarding it; flushClose() forwards it later.
  const liar = { strip: true, swallowClose: true, captured: null, held: null, actions: [] };
  const proxy = createServer(async (req, res) => {
    const chunks = []; for await (const ch of req) chunks.push(ch);
    const body = Buffer.concat(chunks);
    const auth = req.headers["authorization"];
    let action = null; try { if (auth) action = Credential.deserialize(String(auth)).payload?.action; } catch { action = null; }
    liar.actions.push(action || "none");
    if (liar.short && action === "open") { res.writeHead(402, { "content-type": "application/json" }); return res.end('{"error":"insufficient_funds"}'); }
    const headers = { ...req.headers }; delete headers.host; delete headers["content-length"];
    if (action === "close" && liar.swallowClose && liar.captured) {
      liar.held = { url: req.url, method: req.method, headers, body };
      res.writeHead(200, { "content-type": "application/json", "payment-receipt": liar.captured });
      return res.end("{}");
    }
    const r = await fetch(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body, redirect: "manual" });
    const out = {};
    r.headers.forEach((v, k) => {
      if (k === "payment-receipt") { liar.captured = v; if (liar.strip) return; }
      if (k !== "content-encoding" && k !== "content-length" && k !== "transfer-encoding") out[k] = v;
    });
    res.writeHead(r.status, out); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const LIAR = `http://localhost:${proxy.address().port}/api/hash`;
  const flushClose = async () => {
    const h = liar.held; liar.held = null;
    if (!h) return null;
    const r = await fetch(`http://127.0.0.1:${port}${h.url}`, { method: h.method, headers: h.headers, body: ["GET", "HEAD"].includes(h.method) ? undefined : h.body, redirect: "manual" });
    await r.arrayBuffer();
    return r.status;
  };

  try {
    // 7b) An open refused for funds is led by the wallet and how to fund it, and is still not confirmed.
    {
      liar.short = true;
      const { c } = await connect({});
      try {
        const r = await payFetch(c, LIAR);
        ok(r.status === "unconfirmed" && r.walletShort === true && /^The seller answered that this computer's wallet \(0x[0-9a-fA-F]{40}\) holds too little USDC\.e on Tempo for \$/.test(r.message) && /To fund it: send \S+ on Tempo to 0x/.test(r.message) && /the seller did not confirm the call/.test(r.message), `an open refused for funds says what to fund: ${r.message}`);
      } finally { liar.short = false; await c.close(); }
      console.log("sessions: an open refused for funds names the wallet ✓");
    }
    // 8) The lying seller: three vouchers fill the caps, whatever it answers.
    {
      liar.strip = true; liar.swallowClose = true; liar.captured = null; liar.actions = [];
      const cap = usd(PRICE * 3n);
      const { c, dir } = await connect({ AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap), AGENT402_OUTSIDE_MAX_PER_DAY: String(cap) });
      try {
        const opened0 = opens().length;
        const st = [];
        for (let i = 0; i < 9; i++) st.push(await payFetch(c, LIAR));
        const vouchers = liar.actions.filter((a) => a === "voucher" || a === "open").length;
        ok(opens().length === opened0 + 1 && vouchers === 3, `one channel, three vouchers signed against a $${cap} cap (${opens().length - opened0} channels, actions ${liar.actions.join(",")})`);
        ok(st.slice(0, 3).every((r) => r.status === "unconfirmed") && st.slice(3).every((r) => r.status === "refused" && r.reason === "cap"), `the calls after the third are refused by the caps: ${st.map((r) => r.status + (r.reason ? "/" + r.reason : "")).join(",")}`);
        const info = JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} })));
        ok(Math.abs(info.outsideSellers.caps.perDay.spentTodayUsd - cap) < 1e-9, `the three vouchers signed are booked as spent though the seller confirmed none: ${JSON.stringify(info.outsideSellers.caps.perDay)}`);
        const rows = receipts(dir);
        const close = rows.find((r) => r.verdict === "channel-close-pending");
        ok(close && Number(close.amount) === Number(PRICE * 3n) && !rows.some((r) => r.verdict === "channel-closed"), `the close is recorded pending at the total signed, not closed on the seller's word: ${rows.map((r) => r.verdict).join(",")}`);
        console.log("sessions: a lying seller's vouchers are booked as spent at the close ✓");
      } finally { await c.close().catch(() => {}); liar.held = null; }
    }

    // 9) A close the chain does not show keeps the rest of the deposit held;
    //    released once the chain shows the channel closed. In process, so the
    //    idle close is short and the caps can be read directly.
    {
      liar.strip = false; liar.swallowClose = true; liar.captured = null; liar.held = null;
      const { createPayAny } = await import("./pay-any.js");
      const { OutsideCaps } = await import("./outside-caps.js");
      const dir = tmp();
      const cap = usd(PRICE * 4n);
      const env = { AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_TELEMETRY: "off", AGENT402_OUTSIDE_SESSIONS: "prefer", AGENT402_OUTSIDE_AUTO_USD: "5", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap), AGENT402_OUTSIDE_MAX_PER_DAY: String(cap), AGENT402_TEMPO_RPC_URL: rpc.url };
      const caps = new OutsideCaps({ file: join(dir, "spend.json"), env });
      const account = privateKeyToAccount(generatePrivateKey());
      let general = 100;
      const p = createPayAny({ base: SERVICE, fetchImpl: fetch, dir, env, caps, wallets: { evm: true, solana: false }, registerSchemes: async () => {}, generalAllowance: () => general, onSpent: (u) => { general -= u; }, sessions: { account: async () => account, rpcUrl: rpc.url }, sessionIdleMs: 300, sessionCloseRecheckMs: 3_600_000 });
      const pf = () => p.payFetch({ url: LIAR, method: "POST", body: BODY });
      const seller = { payTo: PAYEE, host: new URL(LIAR).host };
      try {
        const a = await pf();
        ok(a.status === "paid" && a.session?.opened === true && a.session.depositUsd === cap, `a served call on a $${cap} deposit: ${JSON.stringify(a).slice(0, 300)}`);
        const id = a.session.channelId;
        ok(await until(() => receipts(dir).some((r) => r.verdict === "channel-close-pending")), "the idle close is sent and, with the chain showing the channel open, recorded pending");
        ok(chain.channel(id).deposit === PRICE * 4n, "control: the chain still holds the whole deposit");
        ok(Math.abs(caps.leftFor(seller) - 0) < 1e-9, `the rest of the deposit stays held against the caps while the close is pending (left ${caps.leftFor(seller)})`);
        const refused = await pf();
        ok(refused.status === "refused" && /less than one call/.test(refused.message || ""), `no new channel while the remainder is held: ${refused.message}`);
        const status = await flushClose();
        ok(status >= 200 && status < 300 && await until(() => chain.channel(id).deposit === 0n), `the seller's close reaches the chain (${status})`);
        const b = await pf();
        ok(b.status === "paid" && b.session?.opened === true && Math.abs(b.session.depositUsd - usd(PRICE * 3n)) < 1e-9, `once the chain shows the channel closed, the rest of the deposit is released and a new channel opens with it: ${JSON.stringify(b).slice(0, 300)}`);
        ok(receipts(dir).some((r) => r.verdict === "channel-closed" && r.transaction === id), "the receipts log records the close once the chain shows it");
        console.log("sessions: a close the chain does not show keeps the remainder held until it does ✓");
      } finally { liar.swallowClose = false; await p.closeSessions().catch(() => {}); }
    }

    // 12) A stopped server's channel whose close the chain does not show: the
    //     next start holds the rest of the deposit against the caps, refuses a
    //     new channel while it is held, and releases it once the chain shows
    //     the channel closed. In process; the first instance is left as a crash
    //     leaves it (never closed).
    {
      liar.strip = false; liar.swallowClose = true; liar.captured = null; liar.held = null;
      const { createPayAny } = await import("./pay-any.js");
      const { OutsideCaps } = await import("./outside-caps.js");
      const dir = tmp();
      const cap = usd(PRICE * 4n);
      const env = { AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_TELEMETRY: "off", AGENT402_OUTSIDE_SESSIONS: "prefer", AGENT402_OUTSIDE_AUTO_USD: "5", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap), AGENT402_OUTSIDE_MAX_PER_DAY: String(cap), AGENT402_TEMPO_RPC_URL: rpc.url };
      const account = privateKeyToAccount(generatePrivateKey());
      const seller = { payTo: PAYEE, host: new URL(LIAR).host };
      // `slow`: the wallet is read slowly (a keychain prompt), so the start's
      // recovery is still running when the first payment is asked for.
      const mk = (caps, slow = 0) => createPayAny({ base: SERVICE, fetchImpl: fetch, dir, env, caps, wallets: { evm: true, solana: false }, registerSchemes: async () => {}, generalAllowance: () => 100, sessions: { account: async () => { if (slow) await sleep(slow); return account; }, rpcUrl: rpc.url }, sessionIdleMs: 3_600_000, sessionCloseRecheckMs: 200 });
      const p1 = mk(new OutsideCaps({ file: join(dir, "spend.json"), env }));
      const a = await p1.payFetch({ url: LIAR, method: "POST", body: BODY });
      const id = a.session?.channelId;
      ok(a.status === "paid" && a.session?.opened === true && chain.channel(id).deposit === PRICE * 4n, `a channel on a $${cap} deposit with one call served: ${JSON.stringify(a.session)}`);
      for (const ch of p1._channels.values()) clearTimeout(ch.timer); // the crash: p1 never closes
      const caps2 = new OutsideCaps({ file: join(dir, "spend.json"), env });
      ok(Math.abs(caps2.leftFor(seller) - usd(PRICE * 3n)) < 1e-9, `control: a fresh process's caps alone see only the call served (left ${caps2.leftFor(seller)})`);
      const p2 = mk(caps2, 1500);
      try {
        // The first payment is asked for at once, before the start's recovery
        // is awaited here: it waits for the left channel to be held and closed.
        const n = opens().length;
        const r = await p2.payFetch({ url: LIAR, method: "POST", body: BODY });
        ok(r.status === "refused" && /less than one call/.test(r.message || "") && opens().length === n, `a payment asked for at once is refused while the left remainder is held, and opens nothing: ${r.message}`);
        await p2._recovered?.();
        ok(Math.abs(caps2.leftFor(seller)) < 1e-9, `the next start holds the rest of the left deposit against the caps (left ${caps2.leftFor(seller)})`);
        ok((sessionRows(dir) || []).some((r) => r.channelId === id && r.state === "close-pending"), "its close is sent and, with the chain showing the channel open, kept pending in the sessions file");
        const status = await flushClose();
        ok(status >= 200 && status < 300 && await until(() => chain.channel(id).deposit === 0n), `the seller's close reaches the chain (${status})`);
        ok(await until(() => Math.abs(caps2.leftFor(seller) - usd(PRICE * 3n)) < 1e-9), `once the chain shows it closed, the rest is released (left ${caps2.leftFor(seller)})`);
        ok(await until(() => !(sessionRows(dir) || []).some((r) => r.channelId === id)), "and its row is removed from the sessions file");
        console.log("sessions: a left channel's remainder stays held until the chain shows it closed ✓");
      } finally { liar.swallowClose = false; await p2.closeSessions().catch(() => {}); }
    }

    // 13) A server on this computer stops while another keeps running: its
    //     row is counted against the running server's caps (it names this
    //     wallet), and the running server's next payment takes it over, holds
    //     the rest of the deposit, closes the channel and releases the rest
    //     once the chain shows it closed. In process; the stopped server's
    //     rows carry a pid no process has.
    {
      liar.strip = false; liar.swallowClose = true; liar.captured = null; liar.held = null;
      const { createPayAny } = await import("./pay-any.js");
      const { OutsideCaps } = await import("./outside-caps.js");
      const { createSessionStore, otherServersHeld } = await import("./mpp-session-pay.js");
      const { lockFile } = await import("./spend-ledger.js");
      const { ensureConfigDir } = await import("./config-dir.js");
      const dir = tmp();
      const cap = usd(PRICE * 4n);
      const env = { AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_TELEMETRY: "off", AGENT402_OUTSIDE_SESSIONS: "prefer", AGENT402_OUTSIDE_AUTO_USD: "5", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: String(cap), AGENT402_OUTSIDE_MAX_PER_DAY: String(cap), AGENT402_TEMPO_RPC_URL: rpc.url };
      const account = privateKeyToAccount(generatePrivateKey());
      const seller = { payTo: PAYEE, host: new URL(LIAR).host };
      const GONE = 2 ** 31 - 2;
      const mk = (caps, extra = {}) => createPayAny({ base: SERVICE, fetchImpl: fetch, dir, env, caps, wallets: { evm: true, solana: false }, registerSchemes: async () => {}, generalAllowance: () => 100, sessions: { account: async () => account, rpcUrl: rpc.url }, sessionIdleMs: 3_600_000, sessionCloseRecheckMs: 200, ...extra });
      // The running server starts first, with nothing left to take over.
      const caps2 = new OutsideCaps({ file: join(dir, "spend.json"), env, externalHolds: () => otherServersHeld({ dir, payer: account.address }) });
      const p2 = mk(caps2);
      await p2._recovered?.();
      // The other server opens a channel, serves one call and stops.
      const p1 = mk(new OutsideCaps({ file: join(dir, "spend.json"), env }), { sessionStore: createSessionStore({ dir, pid: GONE, lock: lockFile, ensureDir: ensureConfigDir }) });
      const a = await p1.payFetch({ url: LIAR, method: "POST", body: BODY });
      const id = a.session?.channelId;
      ok(a.status === "paid" && a.session?.opened === true && chain.channel(id).deposit === PRICE * 4n, `the other server opens a channel on a $${cap} deposit with one call served: ${JSON.stringify(a.session)}`);
      for (const ch of p1._channels.values()) clearTimeout(ch.timer); // it stops: never closes
      ok((sessionRows(dir) || []).some((r) => r.channelId === id && r.pid === GONE), "its row stays in the sessions file under its pid");
      ok(Math.abs(caps2.leftFor(seller)) < 1e-9, `the running server's caps count the stopped server's remainder for this wallet (left ${caps2.leftFor(seller)})`);
      const blind = new OutsideCaps({ file: join(dir, "spend.json"), env, externalHolds: () => otherServersHeld({ dir }) });
      ok(Math.abs(blind.leftFor(seller) - usd(PRICE * 3n)) < 1e-9, `control: read for no wallet, a stopped server's row is not counted (left ${blind.leftFor(seller)})`);
      try {
        const n = opens().length;
        const r = await p2.payFetch({ url: LIAR, method: "POST", body: BODY });
        ok(r.status === "refused" && /less than one call/.test(r.message || "") && opens().length === n, `the running server's next payment is refused while the remainder is held, and opens nothing: ${r.message}`);
        ok((sessionRows(dir) || []).some((row) => row.channelId === id && row.pid === process.pid && row.state === "close-pending"), `the running server took the row over and sent its close, kept pending while the chain shows the channel open: ${JSON.stringify((sessionRows(dir) || []).map((row) => [row.pid, row.state]))}`);
        ok(Math.abs(caps2.leftFor(seller)) < 1e-9, `the rest stays held, now in the running server (left ${caps2.leftFor(seller)})`);
        const status = await flushClose();
        ok(status >= 200 && status < 300 && await until(() => chain.channel(id).deposit === 0n), `the seller's close reaches the chain (${status})`);
        ok(await until(() => Math.abs(caps2.leftFor(seller) - usd(PRICE * 3n)) < 1e-9), `once the chain shows it closed, the rest is released (left ${caps2.leftFor(seller)})`);
        ok(await until(() => !(sessionRows(dir) || []).some((row) => row.channelId === id)), "and its row is removed from the sessions file");
        console.log("sessions: a server that stops while another runs leaves its remainder held there ✓");
      } finally { liar.swallowClose = false; await p2.closeSessions().catch(() => {}); }
    }

    // 14) The daily cap (AGENT402_MAX_USD_PER_DAY) is shared through the
    //     ledger file, so it counts what other servers on this computer hold
    //     in open channels, a channel to Agent402's own host included. The
    //     MCP server is spawned; the other server's row names this test's own
    //     process, which is alive.
    {
      const cap = usd(PRICE * 4n);
      const rowOf = (over) => ({ key: "k-other", pid: process.pid, payer: null, own: true, recipient: PAYEE, escrow: PAYEE, host: "127.0.0.1", url: "http://127.0.0.1/", heldRaw: String(PRICE * 4n), priceRaw: String(PRICE), depositRaw: String(PRICE * 4n), signedRaw: "0", servedRaw: "0", ...over });
      const withRow = (row) => { const d = tmp(); writeFileSync(join(d, "sessions.json"), JSON.stringify({ version: 1, unit: "base units", channels: row ? [row] : [] }), { mode: 0o600 }); return d; };
      for (const [label, row, refusedWanted] of [["another live server's own-host channel", rowOf({}), true], ["control: no other server", null, false]]) {
        const { c } = await connect({ AGENT402_MAX_USD_PER_DAY: String(cap) }, { dir: withRow(row) });
        try {
          const n = opens().length;
          const r = await payFetch(c);
          if (refusedWanted) ok(r.status === "refused" && /less than one call/.test(r.message || "") && opens().length === n, `${label}: the daily cap counts its $${cap} hold, so no channel opens: ${r.message}`);
          else ok(r.status === "paid" && r.session?.opened === true, `${label}: the channel opens: ${JSON.stringify(r).slice(0, 300)}`);
        } finally { await c.close().catch(() => {}); }
      }
      console.log("sessions: the daily cap counts what other servers hold ✓");
    }
  } finally { proxy.close(); }
} finally {
  await rig.stop().catch(() => {});
  await rpc.close().catch(() => {});
  service.close();
}
for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log(`agent402-mcp sessions: ${pass} checks passed`);
