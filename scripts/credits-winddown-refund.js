#!/usr/bin/env node
// The wind-down refund run (src/credits-winddown.js), driven from outside the
// server through its operator routes. Human-run only, like refund.yml: never
// on a schedule.
//
//   node scripts/credits-winddown-refund.js          dry run: prints the plan
//   node scripts/credits-winddown-refund.js --live   refunds, one bounded pass at a time
//
// Env: AGENT402_OPERATOR_TOKEN (required), TARGET_URL (default
// https://agent402.tools), WINDDOWN_PASS_LIMIT (items per pass, default 20),
// WINDDOWN_MAX_PASSES (default 100).
//
// What it prints: counts and totals only, never a key id, a subscription id,
// an email or a payer. Under PUBLIC_LOG=1 (the workflow sets it) the totals
// are withheld too (scripts/lib/public-log.js). The ids of what could not be
// refunded are read by the operator from
// GET /__operator/wind-down.json?list=needs-other-method.
//
// A live run is refused by the server unless the wind-down switch is on
// (POST /__operator/wind-down {"on": true}), so nothing new is sold while
// balances are refunded. Every pass is safe to repeat: a balance already
// refunded reads done, a part already sent is read back from Stripe before
// anything is sent again, and a refused card is listed, never retried here.
import { pathToFileURL } from "node:url";
import { installPublicLog } from "./lib/public-log.js";

const money = (n) => `$${(Number(n) || 0).toFixed(2)}`;

/** The plan as printed lines: counts and totals, no ids. */
export function planLines(p) {
  const c = p?.credits || {};
  const b = (x) => `${Number(x?.count) || 0} (${money(x?.usd)})`;
  return [
    `credits: to refund ${b(c.refund)}, unfinished requests ${b(c.pending)}, in flight ${b(c.held)}, skipped (refund, dispute or review) ${b(c.skipped)}, needs another method ${b(c.needsOtherMethod)}, done ${b(c.done)}, owed by hand to the wallet that paid ${b(c.owedByHand)}, wallet top-ups still settling ${b(c.settling)}`,
    `card monitors: to refund ${Number(p?.cardMonitors?.toRefund) || 0}, disputed skipped ${Number(p?.cardMonitors?.disputedSkipped) || 0}, refunded ${b(p?.cardMonitors?.refunded)}, needs another method ${Number(p?.cardMonitors?.needsOtherMethod) || 0}`,
    ...(Number(p?.cardMonitors?.waiting?.count) > 0 ? [`card monitors tried and not settled yet: ${Number(p.cardMonitors.waiting.count)} (${Object.entries(p.cardMonitors.waiting.why || {}).map(([k, n]) => `${String(k).replace(/[^a-z0-9_]/gi, "").slice(0, 60)} ${Number(n) || 0}`).join(", ")})`] : []),
    `wallet monitors: to book ${Number(p?.walletMonitors?.toBook) || 0} (${money(p?.walletMonitors?.usd)}), booked owed ${Number(p?.walletMonitors?.booked) || 0}, needs another method ${Number(p?.walletMonitors?.needsOtherMethod) || 0}`,
    `needs another method in all: ${b(p?.needsOtherMethod)}; remaining: ${Number(p?.remaining) || 0}`,
    `monitor periods priced from: ${p?.pricedFrom?.source === "wind-down-start" ? "the stored wind-down start" : "now (no live pass has stamped a wind-down start)"}`,
  ];
}

/** Dry run, or live passes until nothing is left or a pass moves nothing. Resolves an exit code. */
export async function windDownMain({ target, token, live = false, limit = 20, maxPasses = 100, fetchImpl = fetch, log = console.log }) {
  if (!token) { log("AGENT402_OPERATOR_TOKEN is not set; nothing read."); return 2; }
  const base = String(target || "https://agent402.tools").replace(/\/+$/, "");
  const headers = { "X-Operator-Token": token, "content-type": "application/json" };
  const read = async () => {
    const r = await fetchImpl(`${base}/__operator/wind-down.json`, { headers });
    if (!r.ok) throw new Error(`the wind-down plan could not be read (HTTP ${r.status})`);
    return r.json();
  };
  const st = await read();
  log(`wind-down switch: ${st.on ? "on" : "off"} (${st.source})`);
  for (const l of planLines(st.plan)) log(l);
  if (!live) { log("dry run: nothing moved. Run again with --live to refund."); return 0; }
  if (!st.on) { log("refused: the wind-down switch is off. Turn it on first (POST /__operator/wind-down)."); return 3; }
  for (let pass = 1; pass <= maxPasses; pass++) {
    const r = await fetchImpl(`${base}/__operator/wind-down/refunds`, { method: "POST", headers, body: JSON.stringify({ live: true, limit }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) { log(`pass ${pass} refused (HTTP ${r.status}): ${String(body?.error || "").slice(0, 200)}`); return 1; }
    const c = body.credits || {}, m = body.cardMonitors || {}, w = body.walletMonitors || {};
    log(`pass ${pass}: credits refunded ${Number(c.refunded) || 0} (${money(c.usd)}), sent and pending ${Number(c.pending) || 0}, skipped ${Number(c.skipped) || 0}, in flight ${Number(c.inFlight) || 0}, waiting on the sanctions screen ${Number(c.waiting) || 0}, errors ${Number(c.errors) || 0}; card monitors ${Number(m.done) || 0}, their refunds pending ${Number(m.pending) || 0}, their errors ${Number(m.errors) || 0}, wallet periods booked ${Number(w.booked) || 0}, needs another method ${(Number(m.needsOtherMethod) || 0) + (Number(w.needsOtherMethod) || 0)}`);
    const moved = (Number(c.refunded) || 0) + (Number(c.pending) || 0) + (Number(c.bookedOwed) || 0) + (Number(c.skipped) || 0) + (Number(m.done) || 0) + (Number(m.sent) || 0) + (Number(m.skipped) || 0) + (Number(m.needsOtherMethod) || 0) + (Number(w.booked) || 0) + (Number(w.needsOtherMethod) || 0);
    if (!(Number(body.plan?.remaining) > 0) || moved === 0) {
      for (const l of planLines(body.plan)) log(l);
      log(Number(body.plan?.remaining) > 0 ? "stopped: a pass moved nothing (calls in flight, a wallet not yet screened, or errors); run again later." : "done: nothing left to refund.");
      return 0;
    }
  }
  log("stopped at the pass limit; run again to continue.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  installPublicLog();
  const live = process.argv.includes("--live") || process.env.WINDDOWN_LIVE === "true";
  windDownMain({
    target: process.env.TARGET_URL, token: process.env.AGENT402_OPERATOR_TOKEN, live,
    limit: Math.max(1, Math.min(50, Number(process.env.WINDDOWN_PASS_LIMIT) || 20)),
    maxPasses: Math.max(1, Number(process.env.WINDDOWN_MAX_PASSES) || 100),
  }).then((code) => { process.exitCode = code; }, (e) => { console.error(String(e?.message || e).slice(0, 300)); process.exitCode = 1; });
}
