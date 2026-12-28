// Concurrent paid calls against the local spend caps of agent402-mcp: each
// paid call is checked and reserved with no await in between, and its
// reservation stays until its outcome is booked as spent or held, so a burst
// of parallel tools/call requests cannot each pass against the same total.
// Offline: a stub host on port 0, temp config folders, an unfunded throwaway
// key (signing is local); nothing is paid.
//
//   node mcp/test-spend-race.js   (also run by mcp/test.js)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(20); } return false; };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-race-")); dirs.push(d); return d; };

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const offer = (path, amount) => Buffer.from(JSON.stringify({
  x402Version: 2,
  resource: { url: `http://127.0.0.1${path}`, description: "paid", mimeType: "application/json" },
  accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(amount), asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }],
})).toString("base64");
const row = (slug) => ({ slug, method: "POST", path: `/api/${slug}`, price: "$0.01", description: slug, category: "util", computePayable: false });
const SLUGS = ["cred", "cred-drop", "cred-502", "cred-502-nc", "pay", "charged-first"];

const seen = { credDebits: 0, credDrop: 0, cred502: 0, paySigned: 0, fetchPaid: 0, chargedSigs: [], holdFetch: false, heldFetch: [] };
const SETTLED = Buffer.from(JSON.stringify({ success: true, transaction: "0x" + "cd".repeat(32), network: "eip155:8453" })).toString("base64");
let resendArrived, releaseResend;
const resetResend = () => {
  seen.chargedSigs = [];
  resendArrived = new Promise((r) => { seen.onResend = r; });
  releaseResend = null;
};
const stub = createServer((req, res) => {
  const send = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const path = req.url.split("?")[0];
  req.resume();
  if (path === "/api/pricing") return send(200, { endpoints: [...SLUGS.map(row), { ...row("by-request"), quoted: true }], payment: { network: "base" } });
  if (path === "/openapi.json") return send(200, { paths: {} });
  if (path === "/api/skill-packs.json") return send(200, { packs: [] });
  // pay.fetch to Agent402's own origin: an x402 route that answers paid after 250 ms.
  if (path.startsWith("/fetch/")) {
    if (req.headers["payment-signature"] || req.headers["x-payment"]) {
      seen.fetchPaid++;
      const answer = () => { res.writeHead(200, { "Content-Type": "application/json", "PAYMENT-RESPONSE": SETTLED }); res.end(JSON.stringify({ ok: true })); };
      // A held path answers only once the test lets it, so its payment is in
      // flight for as long as the test needs, whatever the machine's load.
      if (seen.holdFetch) { seen.heldFetch.push(answer); return; }
      return setTimeout(answer, 250);
    }
    res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": offer(path, 10000) }); return res.end("{}");
  }
  const slug = path.slice(5);
  if (slug === "by-request") { seen.quoteReads++; res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": offer(path, 70000) }); return res.end("{}"); }
  if (!SLUGS.includes(slug)) return send(404, {});
  const sig = req.headers["payment-signature"] || req.headers["x-payment"];
  const auth = req.headers.authorization;
  if (!sig && !auth) { res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": offer(path, 10000) }); return res.end("{}"); }
  if (slug === "cred") { seen.credDebits++; return setTimeout(() => send(200, { ok: true }), 250); }
  if (slug === "cred-drop") { seen.credDrop++; return setTimeout(() => req.socket.destroy(), 50); }
  if (slug === "cred-502") { seen.cred502++; return send(502, { error: "upstream failed" }); }
  if (slug === "cred-502-nc") return send(502, { error: "upstream failed", charged: false });
  if (slug === "pay") { seen.paySigned++; return send(200, { ok: true }); }
  if (slug === "charged-first") {
    const again = seen.chargedSigs.includes(sig);
    seen.chargedSigs.push(sig);
    if (!again) return send(502, { error: "Upstream error (HTTP 500)", charged: true, refundOwed: true, retry: "same-payment", transaction: "0x" + "ab".repeat(32) });
    // The resend is held open until the test releases it, so another call
    // runs while the first one's amount is between its two sends.
    seen.onResend();
    return new Promise((r) => { releaseResend = r; }).then(() => send(200, { ok: true, resent: true }));
  }
  return send(404, {});
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

const CREDITS = `a402_${"k".repeat(40)}`;
const connect = async (env) => {
  const c = new Client({ name: "agent402-mcp-racetest", version: "0.0.0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [INDEX],
    env: { ...process.env, AGENT402_URL: STUB, AGENT402_KEY_STORE: "off", AGENT_KEY: "", SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: tmp(), ...env },
  }));
  return c;
};
const call = (c, slug, t = "x") => c.callTool({ name: "catalog.call", arguments: { slug, params: { text: t } } });
const controls = async (c) => JSON.parse(text(await c.callTool({ name: "payment.info", arguments: {} }))).spendControls;
const N = 8;

try {
  // 1) Credits, session budget: a $0.03 budget serves three $0.01 calls of a
  //    parallel burst of eight and refuses the rest before the key is sent.
  {
    const c = await connect({ AGENT402_CREDITS_KEY: CREDITS, AGENT402_BUDGET: "0.03" });
    try {
      seen.credDebits = 0;
      const out = await Promise.all(Array.from({ length: N }, (_, i) => call(c, "cred", String(i))));
      const served = out.filter((r) => !r.isError).length;
      const refused = out.filter((r) => r.isError && /session budget exhausted/.test(text(r)) && /in flight/.test(text(r)));
      ok(seen.credDebits === 3 && served === 3, `a $0.03 credits budget serves exactly 3 of ${N} parallel $0.01 calls (debited ${seen.credDebits}, served ${served})`);
      ok(refused.length === N - 3, `the other ${N - 3} are refused by the budget, naming what is in flight: ${out.filter((r) => r.isError).map(text).join(" | ").slice(0, 400)}`);
      const sc = await controls(c);
      ok(sc.spentThisSessionUsd === 0.03 && sc.heldThisSessionUsd === 0, `the burst books $0.03 spent and nothing held: ${JSON.stringify(sc)}`);
      console.log("credits: a parallel burst cannot pass the session budget together ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 1b) Each answer carries the running total, and payment.info prices a list
  //     of calls without running or paying for any.
  {
    const c = await connect({ AGENT402_CREDITS_KEY: CREDITS, AGENT402_BUDGET: "0.05" });
    try {
      seen.credDebits = 0; seen.quoteReads = 0;
      const first = await call(c, "cred", "a"), second = await call(c, "cred", "b");
      const meta = second._meta?.["tools.agent402/spend"];
      ok(/Spent this session: \$0\.01; \$0\.04 left of AGENT402_BUDGET \$0\.05\./.test(text(first)) && /Spent this session: \$0\.02/.test(text(second)), `each answer says what the session has spent: ${text(second)}`);
      ok(JSON.stringify(meta) === JSON.stringify({ spentUsd: 0.02, heldUsd: 0, budgetUsd: 0.05, remainingUsd: 0.03 }) && JSON.parse(second.content[0].text).ok === true, `and carries the figures in _meta, the tool's own answer first: ${JSON.stringify(meta)}`);
      const est = async (calls) => { const r = await c.callTool({ name: "payment.info", arguments: { calls } }); return r.isError ? text(r) : JSON.parse(text(r)).estimate; };
      const e = await est([{ slug: "cred" }, { slug: "cred", params: { text: "x" } }, { slug: "by-request", params: { n: 3 } }]);
      ok(e.totalUsd === 0.09 && e.withinBudget === false && e.calls.map((x) => x.basis).join() === "list,list,quote", `a list of calls is priced: ${JSON.stringify(e)}`);
      ok((await est([{ slug: "cred" }])).withinBudget === true && seen.credDebits === 2 && seen.quoteReads === 1, `nothing was run or paid (${seen.credDebits} debits, ${seen.quoteReads} unpaid read)`);
      ok(/unknown tool slug "nope"/.test(await est([{ slug: "nope" }])) && /1 to 200/.test(await est([])), "an unknown slug and an empty list are refused by name");
      console.log("each answer carries the running total, and a list is priced unpaid ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 2) Credits, daily cap (the ledger): the same burst against a $0.03 day.
  {
    const c = await connect({ AGENT402_CREDITS_KEY: CREDITS, AGENT402_BUDGET: "off", AGENT402_MAX_USD_PER_DAY: "0.03" });
    try {
      seen.credDebits = 0;
      const out = await Promise.all(Array.from({ length: N }, (_, i) => call(c, "cred", String(i))));
      const served = out.filter((r) => !r.isError).length;
      const refused = out.filter((r) => r.isError && /daily spending cap \(AGENT402_MAX_USD_PER_DAY/.test(text(r)));
      ok(seen.credDebits === 3 && served === 3, `a $0.03 daily cap serves exactly 3 of ${N} parallel $0.01 credits calls (debited ${seen.credDebits}, served ${served})`);
      ok(refused.length === N - 3, `the other ${N - 3} are refused by the daily cap: ${out.filter((r) => r.isError).map(text).join(" | ").slice(0, 400)}`);
      console.log("credits: a parallel burst cannot pass the daily cap together ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 3) Credits, an answer that never arrives after the key was sent may stand
  //    for a debit: it is held and counts toward the caps. So is a 502 that
  //    does not say charged: false; one that does is released.
  {
    const c = await connect({ AGENT402_CREDITS_KEY: CREDITS, AGENT402_BUDGET: "0.025" });
    try {
      const dropped = await call(c, "cred-drop");
      ok(dropped.isError && seen.credDrop === 2, `a dropped credits call is sent once more under its key, then is an error (sent ${seen.credDrop}): ${text(dropped).slice(0, 200)}`);
      let sc = await controls(c);
      ok(sc.heldThisSessionUsd === 0.01 && sc.spentThisSessionUsd === 0, `a credits call whose answer never arrived is held: ${JSON.stringify(sc)}`);
      const nc = await call(c, "cred-502-nc");
      sc = await controls(c);
      ok(nc.isError && sc.heldThisSessionUsd === 0.01, `a 502 that says charged: false is not held: ${JSON.stringify(sc)}`);
      const bad = await call(c, "cred-502");
      sc = await controls(c);
      ok(bad.isError && /outcome is unknown/.test(text(bad)) && sc.heldThisSessionUsd === 0.02, `a 502 that does not say charged: false is held and says so: ${text(bad).slice(0, 200)} ${JSON.stringify(sc)}`);
      seen.credDebits = 0;
      const next = await call(c, "cred");
      ok(next.isError && /session budget exhausted/.test(text(next)) && /held/.test(text(next)) && seen.credDebits === 0, `held credits amounts count toward the budget: ${text(next).slice(0, 300)}`);
      console.log("credits: an unknown outcome is held and counts toward the caps ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 4) Wallet, settle-first resend: while the first call's same payment is
  //    being sent again, its amount still counts, so a second call that would
  //    pass the budget on spent alone is refused before anything is signed.
  {
    const c = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_BUDGET: "0.015" });
    try {
      resetResend(); seen.paySigned = 0;
      const first = call(c, "charged-first");
      const arrived = await Promise.race([resendArrived.then(() => true), sleep(15000).then(() => false)]);
      ok(arrived, "control: the settle-first call reaches its resend");
      const second = await call(c, "pay");
      releaseResend();
      const firstOut = await first;
      ok(!firstOut.isError && /"resent":true/.test(text(firstOut)), `control: the resent payment is served: ${text(firstOut).slice(0, 200)}`);
      ok(second.isError && /session budget exhausted/.test(text(second)) && seen.paySigned === 0, `a call made during another's settle-first resend is refused unsigned (signed ${seen.paySigned}): ${text(second).slice(0, 300)}`);
      const sc = await controls(c);
      ok(sc.spentThisSessionUsd === 0.01 && sc.heldThisSessionUsd === 0, `the resent payment counts once, as spent: ${JSON.stringify(sc)}`);
      console.log("wallet: a settle-first resend keeps its amount reserved until it is booked ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 5) Wallet, a parallel burst: a $0.03 budget signs exactly three.
  {
    const c = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_BUDGET: "0.03" });
    try {
      seen.paySigned = 0;
      const out = await Promise.all(Array.from({ length: N }, (_, i) => call(c, "pay", String(i))));
      ok(seen.paySigned === 3 && out.filter((r) => !r.isError).length === 3, `a $0.03 wallet budget signs exactly 3 of ${N} parallel $0.01 calls (signed ${seen.paySigned})`);
      console.log("wallet: a parallel burst cannot pass the session budget together ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 5b) pay.fetch, a parallel burst: each payment is held in flight from its
  //     check to its booking, against the session budget and the daily cap,
  //     and a catalog.call made meanwhile counts it too.
  const fetchBurst = (c) => Promise.all(Array.from({ length: N }, (_, i) => c.callTool({ name: "pay.fetch", arguments: { url: `${STUB}/fetch/${i}` } })));
  const statusOf = (r) => { try { return JSON.parse(text(r)).status; } catch { return "error"; } };
  for (const [label, env, word] of [
    ["session budget", { AGENT402_BUDGET: "0.03" }, "AGENT402_BUDGET"],
    ["daily cap", { AGENT402_BUDGET: "off", AGENT402_MAX_USD_PER_DAY: "0.03" }, "AGENT402_MAX_USD_PER_DAY"],
  ]) {
    const c = await connect({ AGENT_KEY: "0x" + "11".repeat(32), ...env });
    try {
      seen.fetchPaid = 0;
      const out = await fetchBurst(c);
      const st = out.map(statusOf);
      const refused = out.filter((r) => { try { const j = JSON.parse(text(r)); return j.status === "refused" && j.reason === "package-cap" && j.message.includes(word); } catch { return false; } });
      ok(seen.fetchPaid === 3 && st.filter((s) => s === "paid").length === 3, `a $0.03 ${label} pays exactly 3 of ${N} parallel $0.01 pay.fetch calls (seller saw ${seen.fetchPaid} paid: ${st.join(",")})`);
      ok(refused.length === N - 3, `the other ${N - 3} are refused by the package caps unsigned: ${st.join(",")}`);
      const sc = await controls(c);
      ok(sc.spentThisSessionUsd === 0.03 && sc.heldThisSessionUsd === 0, `the burst books $0.03 spent and nothing held: ${JSON.stringify(sc)}`);
      console.log(`pay.fetch: a parallel burst cannot pass the ${label} together ✓`);
    } finally { await c.close().catch(() => {}); }
  }
  {
    // A catalog.call made while pay.fetch payments are in flight counts them.
    const c = await connect({ AGENT_KEY: "0x" + "11".repeat(32), AGENT402_BUDGET: "0.02" });
    try {
      seen.fetchPaid = 0; seen.paySigned = 0; seen.holdFetch = true; seen.heldFetch = [];
      const pf = [0, 1].map((i) => c.callTool({ name: "pay.fetch", arguments: { url: `${STUB}/fetch/m${i}` } }));
      // Both payments have reached the seller, which holds its answers: both
      // are in flight when the catalog call is made.
      const inFlight = await until(() => seen.heldFetch.length === 2);
      ok(inFlight, `control: both pay.fetch payments reach the seller (${seen.heldFetch.length})`);
      const cc = await call(c, "pay");
      seen.holdFetch = false;
      for (const answer of seen.heldFetch.splice(0)) answer();
      const out = await Promise.all(pf);
      ok(out.every((r) => statusOf(r) === "paid") && seen.fetchPaid === 2, `control: both pay.fetch calls are paid (${out.map(statusOf)})`);
      ok(cc.isError && /session budget exhausted/.test(text(cc)) && seen.paySigned === 0, `a catalog.call made while pay.fetch holds the budget is refused unsigned: ${text(cc).slice(0, 200)}`);
      console.log("pay.fetch: its in-flight payments count for catalog.call ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 6) Outside-seller holds (./outside-caps.js): a hold counts before it is
  // booked, and two servers on one machine read one day total from spend.json.
  {
    const { OutsideCaps } = await import("./outside-caps.js");
    const d = tmp();
    const env = { AGENT402_OUTSIDE_MAX_PER_DAY: "0.03" };
    const a = new OutsideCaps({ file: join(d, "spend.json"), env });
    const b = new OutsideCaps({ file: join(d, "spend.json"), env });
    const seller = { payTo: "0x000000000000000000000000000000000000dEaD", host: "s.example" };
    const held = [a.reserve(0.01, seller), a.reserve(0.01, seller), a.reserve(0.01, seller), a.reserve(0.01, seller)];
    ok(held.filter((h) => h.hold).length === 3 && held[3].refusal?.setting === "AGENT402_OUTSIDE_MAX_PER_DAY", "four $0.01 holds under a $0.03 outside day: three held, the fourth refused by its setting");
    for (const h of held) if (h.hold) a.finish(h.hold, { spent: true });
    ok(b.refusal(0.01, seller)?.setting === "AGENT402_OUTSIDE_MAX_PER_DAY", "a second server on the machine reads the booked day total");
    const c = new OutsideCaps({ file: join(d, "spend.json"), env: { AGENT402_OUTSIDE_MAX_PER_DAY: "0.05" } });
    const r = c.reserve(0.01, seller); c.finish(r.hold, { spent: false });
    ok(c.refusal(0.02, seller) === null, "a released hold books nothing");
    console.log("outside sellers: holds and the shared day total hold across servers ✓");
  }
} finally {
  stub.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\nMCP spend race: ${pass} assertions passed`);
