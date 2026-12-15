// A settled USDC/Tempo call paid by OUR OWN wallets (signed heartbeat token on
// a paid request: the daily canary, the Tempo volume runner at ~1,000 buys a
// day) is real on-chain settlement but NOT external demand. Before 2026-08-19
// the heartbeat class was recognised only on the PoW path, so such a call was
// booked as a paid external call: viaUSDC (the homepage "paid calls" counter),
// viaMPPWire (the MPP-adoption signal), the per-chain split and the paid-tool
// ranks. This pins that an internal settled call lands in viaUSDCInternal /
// viaMPPWireInternal only, and that an EXTERNAL settled call still books as
// before. Runs against the module's /tmp ephemeral DB (no /data here).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
process.env.STATS_ALLOW_EPHEMERAL = "true";
const { recordServedCall, getStats } = await import("../src/stats.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const snap = () => getStats({ wallet: "0x0", walletName: null, network: "base", toolCount: 1, baseUrl: "http://x", prices: {} }).toolCallsServed;

const before = snap();
recordServedCall("uuid", "usdc", "tempo", "mpp", { internal: true });
const a = snap();
ok(a.viaUSDC === before.viaUSDC, `internal settled call does NOT bump viaUSDC (${before.viaUSDC} -> ${a.viaUSDC})`);
ok(a.viaMPPWire === before.viaMPPWire, "internal settled MPP call does NOT bump viaMPPWire");
ok((a.viaUSDCByNetwork?.tempo ?? 0) === (before.viaUSDCByNetwork?.tempo ?? 0), "internal settled call does NOT bump the per-chain split");
ok(a.viaUSDCInternal === (before.viaUSDCInternal ?? 0) + 1 && a.viaMPPWireInternal === (before.viaMPPWireInternal ?? 0) + 1, `...it lands in viaUSDCInternal/viaMPPWireInternal (${a.viaUSDCInternal}/${a.viaMPPWireInternal})`);
ok(a.total === before.total + 1, "...and still counts as a served call");

recordServedCall("uuid", "usdc", "tempo", "mpp"); // external: no internal flag
const b = snap();
ok(b.viaUSDC === a.viaUSDC + 1 && b.viaMPPWire === a.viaMPPWire + 1 && (b.viaUSDCByNetwork?.tempo ?? 0) === (a.viaUSDCByNetwork?.tempo ?? 0) + 1, "an external settled MPP call still bumps viaUSDC, viaMPPWire and the chain split");
ok(b.viaUSDCInternal === a.viaUSDCInternal, "...and not the internal counter");

recordServedCall("uuid", "pow", null, null, { internal: true });
const c = snap();
ok(c.viaProofOfWork === b.viaProofOfWork + 1 && c.viaUSDCInternal === b.viaUSDCInternal, "the internal flag only reclassifies usdc (a PoW call is unaffected)");

// A credits call on our own credits key (the caller passes internal: true,
// decided from OWN_CREDITS_KEY_IDS) is internal; another key's call is a paid
// credits call as before (control).
{
  const { getDailyCalls } = await import("../src/stats.js");
  const todayRow = () => getDailyCalls().at(-1) || { usdc: 0, heartbeat: 0 };
  const d0 = snap(), t0 = todayRow();
  recordServedCall("uuid", "credits", null, null, { internal: true });
  const d1 = snap(), t1 = todayRow();
  const full = () => getStats({ wallet: "0x0", walletName: null, network: "base", toolCount: 1, baseUrl: "http://x", prices: {} });
  const r1 = full().recentCalls?.[0];
  ok(d1.total === d0.total + 1 && d1.viaCreditsInternal === (d0.viaCreditsInternal ?? 0) + 1 && d1.viaUSDCInternal === d0.viaUSDCInternal && d1.viaUSDC === d0.viaUSDC, `our own credits call lands in viaCreditsInternal only (${d0.viaCreditsInternal} -> ${d1.viaCreditsInternal})`);
  ok(r1 && !/credits|usdc/.test(JSON.stringify(r1)), `...and the recent feed files it as our own traffic (${JSON.stringify(r1)})`);
  recordServedCall("uuid", "credits");
  const d2 = snap();
  const r2 = full().recentCalls?.[0];
  ok(d2.viaCreditsInternal === d1.viaCreditsInternal && d2.total === d1.total + 1 && /credits/.test(JSON.stringify(r2)), "another key's credits call is a paid credits call as before (control)");
  const t2 = todayRow();
  ok(t1.usdc === t0.usdc && t1.heartbeat === t0.heartbeat + 1 && t2.usdc === t1.usdc + 1, `the paid daily series skips our own credits call and counts the other key's (${JSON.stringify([t0, t1, t2])})`);
  const srv = serverSource();
  ok(/\|\| \(method === "credits" && isOwnCreditsKey\(req\.creditsKeyId\)\) \}/.test(srv), "the odometer books a credits call on our own key internal");
}

// Our jobs that pay WITHOUT the heartbeat token (the Bazaar keep-alive, seller
// sweeps) are booked internal by payer too, and the keep-alive now signs the
// token. Pinned from source: both halves are one line each.
{
  const { readFileSync: rf } = await import("node:fs");
  const srv = serverSource();
  ok(/internal: \(method === "usdc" && \(isSyntheticRequest\(req\) \|\| isOwnWallet\(payerFromRequest\(req\)\)\)\)/.test(srv), "the odometer books an own-wallet payer as internal even without the token");
  const rb = rf(new URL("./refresh-bazaar.js", import.meta.url), "utf8");
  ok((rb.match(/headers: \{ \.\.\.heartbeatHeaders\(\)/g) || []).length === 1 && (rb.match(/buyMissingRoute\(t, \{[^}\n]*headers: heartbeatHeaders\(\)/g) || []).length === 1
    && (rb.match(/sweepRequest\(t, examples, \{ target, headers \}\)/g) || []).length === 1 && (rb.match(/await requestOf\(\)/g) || []).length === 2
    && /init: \{ method: t\.method, headers: \{ \.\.\.headers, "Content-Type": "application\/json" \}, body: JSON\.stringify\(cleanup\.body\) \}/.test(rb)
    && (rb.match(/await runCleanupSequence\(seq, \{[^}\n]*\bheaders\b/g) || []).length === 1
    && /isGet \? \{ method: "GET", headers: \{ \.\.\.headers \} \} : \{ method: row\.method, headers: \{ \.\.\.headers, /.test(rb), "both keep-alive fetch sites send the heartbeat token (the missing-route buy passes it to every request it builds: the published example, a cleanup body and every cleanup sequence step)");
  const wf = rf(new URL("../.github/workflows/bazaar-keepalive.yml", import.meta.url), "utf8");
  ok(/POW_SECRET: \$\{\{ secrets\.POW_SECRET \}\}/.test(wf), "the keep-alive job holds POW_SECRET to sign it");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
