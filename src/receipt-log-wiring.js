// The receipt log's wiring into the server (src/server.js calls mountReceiptLog
// once): the signing hook, the log's first day, the leased schedule and repair
// pass, and the routes. With RECEIPT_LOG unset nothing here runs. The server
// holds no key for the log and sends no transaction (src/receipt-log-switch.js).
import { receiptLogEnabled, RECEIPT_LOG_CHAIN } from "./receipt-log-switch.js";
import { noteReceiptSigned, receiptLogTick, startReceiptLog, beginReceiptLog, repairReceiptLog } from "./receipt-log.js";
import { registerReceiptLogRoutes } from "./receipt-log-page.js";
import { setReceiptSignedListener } from "./receipt-signing.js";
import { receiptLogDataHeld } from "./receipt-log-store.js";
import { noteReceiptLogDataHeld } from "./receipt-log-legal.js";
import { recordLegalSwitches } from "./legal-switch-days.js";

const LEFTOVER_EVERY_MS = 10 * 60_000;
/**
 * The switch is off. If per-receipt hashes from an earlier run are still
 * held, /privacy keeps its item and one pass of the log's schedule runs:
 * finished days are sealed and days older than the receipts' keeping period
 * are deleted, so the hashes go on the same clock as with the switch on. When
 * none is held the item goes. Answers { held } (null: the store did not read).
 */
export async function receiptLogLeftoverPass({ held = receiptLogDataHeld, tick = receiptLogTick, log = console.log } = {}) {
  let any;
  try { any = (await held()) === true; } catch { return { held: null }; }
  noteReceiptLogDataHeld(any);
  if (!any) return { held: false };
  try { await tick(); } catch (e) { log(`[receipt-log] off, with hashes still held: the deleting pass failed (${String(e?.message || e).slice(0, 120)})`); }
  return { held: true };
}
function startLeftover({ leased, log }) {
  const pass = leased("receipt-log-tick", { ttlMs: 10 * 60_000 }, async () => receiptLogTick());
  let told = false, timer = null;
  const run = async () => {
    const r = await receiptLogLeftoverPass({ tick: pass, log });
    if (r.held && !told) { told = true; log("[receipt-log] off, with hashes from an earlier run still held: /privacy keeps its item and the deleting pass runs until none is held"); }
    void recordLegalSwitches({ RECEIPT_LOG: r.held === true });
    if (r.held === false && timer) { clearInterval(timer); timer = null; }
  };
  timer = setInterval(() => { void run(); }, LEFTOVER_EVERY_MS);
  timer.unref?.();
  const first = setTimeout(() => { void run(); }, 20_000);
  first.unref?.();
}

/** Mount the log. Answers true when it is on. `deps`: { baseUrl, limiter, clientIp, leased, eligible, freeMode } (eligible: receipts are signed here and this is not FREE_MODE; freeMode only picks the words of the log line). */
export function mountReceiptLog(app, { baseUrl, limiter, clientIp, leased, eligible = true, freeMode = false, env = process.env, log = console.log }) {
  // Asked for but not possible here: say so once, or the operator sees only routes that do not exist.
  if (!eligible && receiptLogEnabled(env)) log(`[receipt-log] RECEIPT_LOG=on is ignored: ${freeMode ? "FREE_MODE is on, so no receipt is signed" : "receipts are not signed here (set RECEIPT_SIGNING_KEY and RECEIPT_SIGNING_KEY_ID)"}; the log's routes are not served`);
  if (!eligible || !receiptLogEnabled(env)) { startLeftover({ leased, log }); return false; }
  void recordLegalSwitches({ RECEIPT_LOG: true });
  void beginReceiptLog().catch((e) => console.warn(`[receipt-log] the first day is not read yet (${String(e?.message || e).slice(0, 120)}); nothing is written until it is`));
  setReceiptSignedListener(noteReceiptSigned);
  startReceiptLog(
    leased("receipt-log-tick", { ttlMs: 10 * 60_000 }, async () => receiptLogTick()),
    leased("receipt-log-repair", { ttlMs: 10 * 60_000 }, async () => { await beginReceiptLog(); return repairReceiptLog(); }),
  );
  registerReceiptLogRoutes(app, { baseUrl, limiter, clientIp });
  log(`[receipt-log] on; each day's root is served here and copied by the daily job to the repository and, with the job's switch, to ${RECEIPT_LOG_CHAIN.name}`);
  return true;
}
