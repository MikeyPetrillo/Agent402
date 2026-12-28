// What /privacy and /terms say about the tasks of the A2A endpoint
// (src/a2a-http.js, src/a2a-store.js), printed only while A2A_ENDPOINT=on,
// under the text's date and the day the switch moved (src/legal-switch-days.js).
// A change to these words moves the date (scripts/test-legal-dates.js pins the
// switched-on renders).
import { a2aEnabled, A2A_LEGAL_DATE, A2A_TASK_MINUTES, A2A_SWEEP_MINUTES } from "./a2a-switch.js";
import { legalSwitchDate } from "./legal-switch-days.js";

const GONE = A2A_TASK_MINUTES + A2A_SWEEP_MINUTES;

/** The /privacy item in the list of what a tool call stores, or "". */
export const a2aPrivacyItem = () => (a2aEnabled() ? `
    <li>a task at our agent-to-agent (A2A) endpoint keeps its result or error, unless our answer says it was not kept.
    While it waits for payment it also keeps your input. If paid from a wallet, it keeps the receipt, with your wallet
    address and the transaction. If paid from a credits key, it keeps a one-way hash of the key and may show the balance
    left. A task sent with a payment or a credits key also keeps one-way hashes made from that payment or key and your
    input, so we can recognize the same message if you send it again. You can read a task for up to ${A2A_TASK_MINUTES} minutes after it is made or paid for; we delete it within ${GONE}. During those ${A2A_TASK_MINUTES} minutes
    anyone with its id, or the context id it belongs to, can open it; one paid from a credits key also needs that key. We
    count tasks by IP address in memory only, never in the task. Nightly backups leave tasks out;</li>` : "");

/** The words /terms adds where it says how long a task's result is kept, or "". */
export const a2aTermsClause = () => (a2aEnabled() ? ` (a task at the A2A endpoint: up to ${A2A_TASK_MINUTES} minutes, unless our answer says it was not kept, and deleted within ${GONE})` : "");

/** A rendered /privacy or /terms page, dated by those words. */
export function withA2aDate(html, { today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(/last updated (\d{4}-\d{2}-\d{2})\./, (m, own) => `last updated ${legalSwitchDate(own, "A2A_ENDPOINT", { on: a2aEnabled(), textDate: A2A_LEGAL_DATE, today })}.`);
}
