// What /privacy says about the receipt log (src/receipt-log.js), printed only
// while it applies: RECEIPT_LOG is on, or it is off and per-receipt hashes
// from an earlier run are still held (the deleting pass keeps running until
// none is, src/receipt-log-wiring.js receiptLogLeftoverPass). The text is
// dated by ONE constant, RECEIPT_LOG_LEGAL_DATE in src/receipt-log-switch.js:
// change these words and move that date with them. The page prints the latest
// of its own date, that date and the day the switch moved
// (src/legal-switch-days.js), never a date after today.
import { receiptLogEnabled, RECEIPT_LOG_LEGAL_DATE } from "./receipt-log-switch.js";
import { RECEIPT_STORE_DAYS } from "./receipt-store.js";
import { legalSwitchDate } from "./legal-switch-days.js";

let dataHeld = false;
/** Set by the wiring: are per-receipt hashes still held while the switch is off? */
export function noteReceiptLogDataHeld(held) { dataHeld = held === true; }
/** Does the text apply? The switch is on, or hashes are still held. */
export function receiptLogLegalOn(env = process.env) { return receiptLogEnabled(env) || dataHeld; }

/** The /privacy item in the list of what a tool call stores, or "". */
export const receiptLogPrivacyItem = (env = process.env) => (receiptLogLegalOn(env) ? `
    <li>for the receipt log we keep a hash of each receipt we log. It is made from the whole receipt, which can name the
    paying wallet, the tool and the amount, but the hash shows none of them and cannot be turned back into the receipt.
    We delete it, and the data proofs are made from, after ${RECEIPT_STORE_DAYS} days (see Backups below). From each day's
    hashes we make one value, the daily root, which we keep, publish in our public repository and may also publish on a
    public blockchain. It names no one and does not show how many receipts there were. A request to erase your data does
    not remove these hashes before the ${RECEIPT_STORE_DAYS} days end, and we cannot erase a root from a blockchain or from
    copies others made;</li>` : "");

/** A rendered /privacy page, dated by those words while they print. */
export function withReceiptLogDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(/last updated (\d{4}-\d{2}-\d{2})\./, (m, own) => `last updated ${legalSwitchDate(own, "RECEIPT_LOG", { on: receiptLogLegalOn(env), textDate: RECEIPT_LOG_LEGAL_DATE, today })}.`);
}
