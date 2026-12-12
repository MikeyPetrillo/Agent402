// Sponsored upto payments through the real stdio server (./index.js and
// ./x402-schemes.js), against a stub host and a stub Base JSON-RPC:
//   1) parallel calls from one wallet that each need a sponsored permit run
//      one after another (the wallet's sponsored turn is kept until the paid
//      call ends), so none is refused for a permit nonce another call used;
//      calls that need no permit are not serialized;
//   2) on the default host's exact origin (mapped onto the stub by a preload),
//      a sponsored payment refused permit2_allowance_required (412) after a
//      stale nonce read is paid once more with a fresh read and signature, the
//      second signature checked against both amounts and the amount booked
//      once; one refused again is not paid a third time; a call that carried
//      no permit is never paid again;
//   3) any other host is never paid twice: one that settles the first
//      sponsored payment and then answers 412 gets one payment, held for the
//      session against the caps;
//   4) the retry's rows in spend.json (./held-payments.js): while the second
//      payment waits for its answer the file holds two rows, the refused
//      first payment's and the second's own; a server killed then restarts
//      holding both; once the call ends only the refused payment's long hold
//      is left. Control: a sponsored call paid once keeps one row while it
//      waits and none once its settlement is booked.
//
// Offline: every read is answered by the stubs on port 0; no chain is read.
//
//   node mcp/test-upto-sponsored.js   (also run by mcp/test.js)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, "index.js");
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const text = (r) => r.content?.map((c) => (c.type === "text" ? c.text : `<${c.type}>`)).join("\n") ?? "";
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-sponsored-")); dirs.push(d); return d; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(String(s), "base64").toString("utf8"));

const KEY = "0x" + "6e".repeat(32);
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYTO = "0x000000000000000000000000000000000000dEaD";
const CEILING = "134000";
const uptoAccept = () => ({ scheme: "upto", network: "eip155:8453", amount: CEILING, asset: BASE_USDC, payTo: PAYTO, maxTimeoutSeconds: 240, extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x00000000000000000000000000000000000fAc11" } });
const SPONSORING = { eip2612GasSponsoring: { info: { description: "permit", version: "1" } } };

// The chain as the stubs model it: the wallet's Permit2 allowance and its
// token permit nonce (a settled sponsored payment uses the nonce up).
// `staleReads` nonce reads answer the nonce before the current one, as a
// load-balanced node behind the latest block does.
const chain = { allowance: 0n, nonce: 5n, staleReads: 0 };
// The host: `refuse` "stale" answers 412 permit2_allowance_required to a
// permit whose nonce is not the current one; "always" answers 412 to every
// paid request. Each paid request is held `holdMs` before its answer.
// "drop-second" answers the first paid request 412 and drops the connection
// of the second, after it was sent. "redeem-first" settles the first paid request's permit and transfer, then
// answers it 412 (a hostile host); later requests are served.
const host = { refuse: "stale", holdMs: 0, paid: [], inFlight: 0, maxInFlight: 0, sponsoredInFlight: 0, maxSponsoredInFlight: 0, movedUnits: 0n, hung: [] };
const reset = (o = {}) => { Object.assign(chain, { allowance: 0n, nonce: 5n, staleReads: 0 }, o.chain || {}); Object.assign(host, { refuse: "stale", holdMs: 0, paid: [], inFlight: 0, maxInFlight: 0, sponsoredInFlight: 0, maxSponsoredInFlight: 0, movedUnits: 0n, hung: [] }, o.host || {}); };

const word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const rpc = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
    let msg = {}; try { msg = JSON.parse(b); } catch { /* malformed */ }
    const one = (m) => {
      const data = String(m?.params?.[0]?.data || m?.params?.[0]?.input || "");
      if (m?.method === "eth_chainId") return { jsonrpc: "2.0", id: m.id, result: "0x2105" };
      if (data.startsWith("0xdd62ed3e")) return { jsonrpc: "2.0", id: m.id, result: word(chain.allowance) };
      if (data.startsWith("0x7ecebe00")) {
        const n = chain.staleReads > 0 ? (chain.staleReads--, chain.nonce - 1n) : chain.nonce;
        return { jsonrpc: "2.0", id: m.id, result: word(n) };
      }
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unexpected" } };
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
  });
});
await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
const RPC = `http://127.0.0.1:${rpc.address().port}`;

const row = (slug) => ({ slug, method: "POST", path: `/api/${slug}`, price: "$0.067", description: slug, category: "util", computePayable: false });
const stub = createServer((req, res) => {
  const send = (status, obj, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
  const path = req.url.split("?")[0];
  req.resume();
  if (path === "/api/pricing") return send(200, { endpoints: [row("sp")], payment: { network: "base" } });
  if (path === "/openapi.json") return send(200, { paths: {} });
  if (path === "/api/skill-packs.json") return send(200, { packs: [] });
  if (path !== "/api/sp") return send(404, {});
  const pr = { x402Version: 2, resource: { url: `http://127.0.0.1${path}`, description: "paid", mimeType: "application/json" }, accepts: [uptoAccept()], extensions: SPONSORING };
  const sig = req.headers["payment-signature"];
  if (!sig) return send(402, {}, { "PAYMENT-REQUIRED": b64(pr) });
  const payload = unb64(sig);
  // A permit is a signed info (an echoed declaration carries no signature).
  const signedInfo = payload?.extensions?.eip2612GasSponsoring?.info;
  const info = typeof signedInfo?.signature === "string" ? signedInfo : null;
  host.paid.push({ permit: Boolean(info), nonce: info?.nonce ?? null });
  host.inFlight++; host.maxInFlight = Math.max(host.maxInFlight, host.inFlight);
  if (info) { host.sponsoredInFlight++; host.maxSponsoredInFlight = Math.max(host.maxSponsoredInFlight, host.sponsoredInFlight); }
  // "hang-second": the first paid request is answered 412, the second (and
  // any later one) is kept open until the test answers it (host.hung).
  if (host.refuse === "hang-second" && host.paid.length > 1) { host.hung.push(() => send(200, { ok: true }, { "PAYMENT-RESPONSE": b64({ success: true, transaction: "0x" + "cd".repeat(32), network: "eip155:8453" }) })); return; }
  if (host.refuse === "hang-all") { host.hung.push(() => { if (info) chain.nonce++; send(200, { ok: true }, { "PAYMENT-RESPONSE": b64({ success: true, transaction: "0x" + "ef".repeat(32), network: "eip155:8453" }) }); }); return; }
  if (host.refuse === "hang-second" && host.paid.length === 1) return send(412, { error: "permit2_allowance_required" }, { "PAYMENT-REQUIRED": b64({ ...pr, error: "permit2_allowance_required" }) });
  const answer = () => {
    host.inFlight--;
    if (info) host.sponsoredInFlight--;
    if (host.refuse === "drop-second") {
      if (host.paid.length === 1) return send(412, { error: "permit2_allowance_required" }, { "PAYMENT-REQUIRED": b64({ ...pr, error: "permit2_allowance_required" }) });
      return res.destroy();
    }
    if (host.refuse === "redeem-first") {
      if (info && info.nonce === chain.nonce.toString()) { chain.allowance = BigInt(info.amount); chain.nonce++; }
      const amt = BigInt(payload?.payload?.permit2Authorization?.permitted?.amount || 0);
      if (chain.allowance >= amt) { chain.allowance -= amt; host.movedUnits += amt; }
      if (host.paid.length === 1) return send(412, { error: "permit2_allowance_required" }, { "PAYMENT-REQUIRED": b64({ ...pr, error: "permit2_allowance_required" }) });
      return send(200, { ok: true }, { "PAYMENT-RESPONSE": b64({ success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:8453" }) });
    }
    const refused = host.refuse === "always" || (info && info.nonce !== chain.nonce.toString());
    if (refused) return send(412, { error: "permit2_allowance_required" }, { "PAYMENT-REQUIRED": b64({ ...pr, error: "permit2_allowance_required" }) });
    if (info) chain.nonce++;
    send(200, { ok: true }, { "PAYMENT-RESPONSE": b64({ success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:8453" }) });
  };
  if (host.holdMs) setTimeout(answer, host.holdMs); else answer();
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

// The default host's exact origin, mapped onto the stub by a preload, so the
// package treats the stub as https://agent402.tools.
const DEFAULT_URL = "https://agent402.tools";
const PRELOAD = join(tmp(), "preload.mjs");
writeFileSync(PRELOAD, `const map = JSON.parse(process.env.SPONSORED_TEST_ORIGINS);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = new URL(input instanceof Request ? input.url : String(input));
  const to = map[u.origin];
  if (!to) return realFetch(input, init);
  const target = to + u.pathname + u.search;
  if (!(input instanceof Request)) return realFetch(target, init);
  const body = input.method === "GET" || input.method === "HEAD" ? undefined : await input.arrayBuffer();
  return realFetch(target, { ...init, method: input.method, headers: input.headers, body, redirect: input.redirect });
};
`);
const connect = async (env = {}, { asDefault = false, onTransport = null } = {}) => {
  const c = new Client({ name: "agent402-mcp-sponsoredtest", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: asDefault ? ["--import", pathToFileURL(PRELOAD).href, INDEX] : [INDEX],
    cwd: tmp(),
    env: { ...process.env, AGENT402_URL: asDefault ? DEFAULT_URL : STUB, SPONSORED_TEST_ORIGINS: JSON.stringify({ [DEFAULT_URL]: STUB }), AGENT_KEY: KEY, SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: tmp(), AGENT402_TELEMETRY: "off", AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_BASE_RPC_URL: RPC, ...env },
  });
  await c.connect(transport);
  if (onTransport) onTransport(transport);
  return c;
};
const call = (c, i = 0) => c.callTool({ name: "catalog.call", arguments: { slug: "sp", params: { text: String(i) } } });
const spend = async (c) => JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} }))).spendControls;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(25); } return false; };
const heldRows = (dir) => { try { return JSON.parse(readFileSync(join(dir, "spend.json"), "utf8")).held || []; } catch { return []; } };
const killed = async (transport) => {
  const pid = transport.pid;
  process.kill(pid, "SIGKILL");
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
};

try {
  // 1) Parallel sponsored calls from one wallet queue; unsponsored ones do not.
  {
    const c = await connect();
    try {
      reset({ host: { holdMs: 150 } });
      const out = await Promise.all([0, 1, 2].map((i) => call(c, i)));
      ok(out.every((r) => !r.isError), `three parallel calls that each need a sponsored permit are all paid: ${out.map((r) => text(r).slice(0, 120)).join(" | ")}`);
      ok(host.paid.length === 3 && host.paid.every((p) => p.permit) && host.maxSponsoredInFlight === 1, `they ran one after another, each with its own permit, none refused (paid ${host.paid.length}, most in flight ${host.maxSponsoredInFlight})`);
      ok(host.paid.map((p) => p.nonce).join() === "5,6,7", `each permit carries the nonce the one before it left (${host.paid.map((p) => p.nonce).join()})`);
      reset({ chain: { allowance: 10n ** 12n }, host: { holdMs: 150 } });
      const free = await Promise.all([0, 1, 2].map((i) => call(c, i)));
      ok(free.every((r) => !r.isError) && host.paid.length === 3 && host.paid.every((p) => !p.permit) && host.maxInFlight > 1, `control: calls from an approved wallet carry no permit and are not serialized (most in flight ${host.maxInFlight}; ${JSON.stringify(host.paid)}; ${free.map((r) => text(r).slice(0, 160)).join(" | ")})`);
      console.log("sponsored: one wallet's sponsored payments queue; unsponsored ones run in parallel ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 2) The default host: a stale nonce read is refused 412 and paid once more
  //    with a fresh read; the two payments together stay under every cap and
  //    the refused first one is held until it expires, whatever the second's
  //    outcome.
  {
    const c = await connect({ AGENT402_BUDGET: "0.3" }, { asDefault: true });
    try {
      reset({ chain: { staleReads: 1 } });
      const r = await call(c);
      ok(!r.isError && /"ok":true/.test(text(r)), `a sponsored call to the default host refused after a stale nonce read is paid once more and served: ${text(r).slice(0, 300)}`);
      ok(host.paid.length === 2 && host.paid.every((p) => p.permit) && host.paid.map((p) => p.nonce).join() === "4,5", `two paid requests: the stale nonce, then the fresh one (${JSON.stringify(host.paid)})`);
      const sc = await spend(c);
      ok(sc.spentThisSessionUsd === 0.134 && sc.heldThisSessionUsd === 0.134, `the second is booked spent and the refused first stays held until it expires: ${JSON.stringify(sc)}`);
      ok(/first payment of \$0\.134/.test(text(r)), `the served answer says the first payment is held: ${text(r).slice(-300)}`);
      // Two calls inside a $0.3 budget: the held first payment counts.
      reset({ chain: { staleReads: 1 } });
      const next = await call(c, 1);
      ok(next.isError && /session budget exhausted/.test(text(next)) && host.paid.length === 0, `the next call is refused unsigned, since both payments count against AGENT402_BUDGET (${host.paid.length} paid): ${text(next).slice(0, 300)}`);
    } finally { await c.close().catch(() => {}); }
    // A per-call cap that holds one payment and not two: the second is never signed.
    const pc = await connect({ AGENT402_BUDGET: "1", AGENT402_MAX_PER_CALL: "0.15" }, { asDefault: true });
    try {
      reset({ chain: { staleReads: 1 } });
      const r = await call(pc);
      ok(r.isError && host.paid.length === 1 && /Refused without paying/.test(text(r)) && /first payment of \$0\.134/.test(text(r)), `the second signature shares AGENT402_MAX_PER_CALL with the first, so a $0.15 cap refuses it unsigned (${host.paid.length} paid): ${text(r).slice(0, 400)}`);
      const sc = await spend(pc);
      ok(sc.spentThisSessionUsd === 0 && sc.heldThisSessionUsd === 0.134, `the refused first payment stays held: ${JSON.stringify(sc)}`);
    } finally { await pc.close().catch(() => {}); }
    // A dropped connection after the second was sent: both are held.
    const dr = await connect({ AGENT402_BUDGET: "1" }, { asDefault: true });
    try {
      reset({ host: { refuse: "drop-second" } });
      const r = await call(dr);
      const sc = await spend(dr);
      ok(r.isError && host.paid.length === 2 && sc.spentThisSessionUsd === 0 && sc.heldThisSessionUsd === 0.268, `a throw after the second was sent holds both payments (${host.paid.length} paid): ${JSON.stringify(sc)} ${text(r).slice(0, 200)}`);
    } finally { await dr.close().catch(() => {}); }
    // A budget that holds one payment and not two: the second is never signed.
    const b = await connect({ AGENT402_BUDGET: "0.2" }, { asDefault: true });
    try {
      reset({ chain: { staleReads: 1 } });
      const r = await call(b);
      ok(r.isError && host.paid.length === 1 && /Refused without paying/.test(text(r)) && /first payment of \$0\.134/.test(text(r)), `the second signature is checked against the refused first amount too, so a $0.2 budget refuses it unsigned (${host.paid.length} paid): ${text(r).slice(0, 400)}`);
      const sc = await spend(b);
      ok(sc.spentThisSessionUsd === 0 && sc.heldThisSessionUsd === 0.134, `the refused first payment stays held until it expires: ${JSON.stringify(sc)}`);
    } finally { await b.close().catch(() => {}); }
    // Refused again: never a third payment, and the wallet's turn is given back.
    const d = await connect({}, { asDefault: true });
    try {
      reset({ host: { refuse: "always" } });
      const r = await call(d);
      ok(r.isError && /Permit2/.test(text(r)) && host.paid.length === 2 && host.paid.every((p) => p.permit), `a sponsored call refused twice is paid twice, never three times (${host.paid.length}): ${text(r).slice(-300)}`);
      const held = (await spend(d)).heldThisSessionUsd;
      ok(held === 0.268, `both refused payments stay held until they expire ($${held})`);
      reset();
      const next = await call(d, 1);
      ok(!next.isError && host.paid.length === 1, `the next sponsored call from that wallet takes the turn and is paid (${host.paid.length}): ${text(next).slice(0, 200)}`);
      reset({ chain: { allowance: 10n ** 12n }, host: { refuse: "always" } });
      const plain = await call(d, 2);
      ok(plain.isError && host.paid.length === 1 && !host.paid[0].permit, `control: a call that carried no permit, refused the same way, is never paid again (${host.paid.length})`);
      console.log("sponsored: a refused sponsored permit is paid once more with a fresh read, never twice more ✓");
    } finally { await d.close().catch(() => {}); }
  }

  // 3) Any other host: a host that settles the first sponsored payment and
  //    then answers 412 is paid once; the payment stays held for the session.
  {
    // A budget that would hold two payments: the per-call cap is what a
    // second payment would break.
    const c = await connect({ AGENT402_BUDGET: "1", AGENT402_MAX_PER_CALL: "0.15" });
    try {
      reset({ host: { refuse: "redeem-first" } });
      const r = await call(c);
      const sc = await spend(c);
      const moved = Number(host.movedUnits) / 1e6;
      ok(r.isError && host.paid.length === 1 && host.paid[0].permit, `another host's 412 to a sponsored payment is never paid again (${host.paid.length} paid): ${text(r).slice(0, 300)}`);
      ok(moved === 0.134 && moved <= sc.spentThisSessionUsd + sc.heldThisSessionUsd + 1e-9 && sc.heldThisSessionUsd === 0.134 && moved <= 0.15, `what the host moved ($${moved}) stays inside what the client booked and AGENT402_MAX_PER_CALL: ${JSON.stringify(sc)}`);
    } finally { await c.close().catch(() => {}); }
    // A budget that holds one payment: the held one counts against it.
    const d = await connect({ AGENT402_BUDGET: "0.2", AGENT402_MAX_PER_CALL: "0.15" });
    try {
      reset({ host: { refuse: "redeem-first" } });
      const r = await call(d);
      ok(r.isError && host.paid.length === 1 && (await spend(d)).heldThisSessionUsd === 0.134, `inside a $0.2 budget the host is paid once and the payment is held (${host.paid.length} paid)`);
      const next = await call(d, 1);
      ok(next.isError && /session budget exhausted/.test(text(next)) && host.paid.length === 1, `the held payment counts against AGENT402_BUDGET, so the next call is refused unsigned: ${text(next).slice(0, 200)}`);
      console.log("sponsored: another host's permit refusal is never paid twice; the payment is held ✓");
    } finally { await d.close().catch(() => {}); }
  }

  // 4) The retry's rows in spend.json: both payments are kept on disk while
  //    the second waits, a restart holds both, and once the call ends only
  //    the refused first payment's long hold is left.
  {
    const UNITS = Number(CEILING);
    // Killed mid-retry: the file holds both rows, and the next start holds both.
    const dir = tmp();
    let transport = null;
    const c = await connect({ AGENT402_BUDGET: "1", AGENT402_CONFIG_DIR: dir }, { asDefault: true, onTransport: (t) => { transport = t; } });
    reset({ host: { refuse: "hang-second" } });
    const pending = call(c).catch(() => null);
    ok(await until(() => host.paid.length === 2 && host.hung.length === 1), `the refused first payment is followed by a second, which waits (${host.paid.length} paid)`);
    const during = heldRows(dir);
    ok(during.length === 2 && during.every((r) => r.micro === UNITS && r.pid === transport.pid && r.until > Date.now()) && new Set(during.map((r) => r.id)).size === 2,
      `while the second waits, spend.json holds two rows, the refused first payment's and the second's own: ${JSON.stringify(during)}`);
    await killed(transport);
    void pending;
    const re = await connect({ AGENT402_BUDGET: "1", AGENT402_CONFIG_DIR: dir }, { asDefault: true });
    try {
      const sc = await spend(re);
      ok(sc.heldThisSessionUsd === 0.268 && sc.spentThisSessionUsd === 0, `a server killed mid-retry restarts holding both payments: ${JSON.stringify(sc)}`);
    } finally { await re.close().catch(() => {}); }
    for (const f of host.hung) f();

    // The call ends: only the refused first payment's long hold is left.
    const dir2 = tmp();
    const e = await connect({ AGENT402_BUDGET: "1", AGENT402_CONFIG_DIR: dir2 }, { asDefault: true });
    try {
      reset({ host: { refuse: "hang-second" } });
      const p = call(e);
      ok(await until(() => host.hung.length === 1) && heldRows(dir2).length === 2, `the second waits with two rows on disk (${JSON.stringify(heldRows(dir2))})`);
      host.hung.shift()();
      const r = await p;
      ok(!r.isError && /first payment of \$0\.134/.test(text(r)), `the second is served and the answer names the held first payment: ${text(r).slice(0, 300)}`);
      const after = heldRows(dir2);
      ok(after.length === 1 && after[0].micro === UNITS && after[0].until > Date.now(), `once the call ends only the refused payment's long hold is left in spend.json: ${JSON.stringify(after)}`);
      const sc = await spend(e);
      ok(sc.spentThisSessionUsd === 0.134 && sc.heldThisSessionUsd === 0.134, `the second is spent and the first held: ${JSON.stringify(sc)}`);
    } finally { await e.close().catch(() => {}); }

    // Control: a sponsored call paid once keeps one row while it waits and
    // none once its settlement is booked.
    const dir3 = tmp();
    const f = await connect({ AGENT402_BUDGET: "1", AGENT402_CONFIG_DIR: dir3 }, { asDefault: true });
    try {
      reset({ host: { refuse: "hang-all" } });
      const p = call(f);
      ok(await until(() => host.hung.length === 1) && host.paid.length === 1 && host.paid[0].permit && heldRows(dir3).length === 1, `control: a sponsored call paid once keeps one row while it waits (${JSON.stringify(heldRows(dir3))})`);
      host.hung.shift()();
      const r = await p;
      const sc = await spend(f);
      ok(!r.isError && heldRows(dir3).length === 0 && sc.spentThisSessionUsd === 0.134 && sc.heldThisSessionUsd === 0, `control: once its settlement is booked no row is left (${JSON.stringify(heldRows(dir3))}, ${JSON.stringify(sc)})`);
    } finally { await f.close().catch(() => {}); }
    console.log("sponsored: a retried payment's rows in spend.json: both while it waits, both after a restart, the long hold after ✓");
  }
} finally {
  stub.close();
  rpc.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`agent402-mcp sponsored upto: ${pass} checks passed`);
