// Says when payments keep failing. A gate whose wallet setting, payment
// service or page is broken turns away clients that try to pay, and the owner
// hears of it from nobody: this is one line in the log, a banner on the
// dashboard (`stats.alert`), and, only when the owner sets one, a callback or
// a webhook.
//
// Five payment attempts in a row that did not end in a page raise it. One that
// does ends it, with a line in the log. What counts: a payment refused, one
// with no answer, and a page that failed after its payment was found good. A
// payment that already bought its page does not count. Anyone can send bad
// payments, so the words say what to check, not that something is broken, and
// a callback or webhook is called at most once an hour.
//
// Nothing about a wallet or a visitor is in an alert. No node:* imports: the
// edge gate uses this file too.

export const ALERT_AFTER = 5;
const HOUR = 3_600_000;
const WHAT = {
  refused: "a payment was refused",
  unavailable: "the payment service did not answer when a payment was checked",
  unknown: "a payment was sent for settlement and no answer came back",
  page: "a payment was good but the page answered an error, so it was not taken",
};
const CHECK = {
  refused: "Check that the wallet, the network and the token are the ones your payment service settles, and read the reasons in the payment records.",
  unavailable: "Check that your payment service is up and that its address and key are right.",
  unknown: "Check that your payment service is up, then compare the payment records with the wallet.",
  page: "Check the site behind the gate: it answers errors to clients that pay.",
};

/**
 * @param {object} [o]
 * @param {(alert: object) => any} [o.onAlert] called with { text, failures, since, last, reason }
 * @param {string} [o.webhook] an address the same object is sent to (POST, JSON)
 */
export function createPaymentAlert({ onAlert, webhook, prefix = "[agent402-tollbooth]", fetchImpl, now = () => Date.now() } = {}) {
  let failures = 0, since = 0, last = "", reason = "", raised = false, told = -Infinity;
  const iso = (t) => new Date(t).toISOString();
  const state = () => (raised ? { failures, since: iso(since), last, reason, text: `${failures} payment attempts in a row did not end in a page, since ${iso(since)}. The last one: ${WHAT[last]}${reason ? ` (${reason})` : ""}. ${CHECK[last]}` } : null);
  const tell = () => {
    if ((!onAlert && !webhook) || now() - told < HOUR) return;
    told = now();
    const alert = state();
    if (onAlert) { try { Promise.resolve(onAlert({ ...alert })).catch(() => {}); } catch { /* an owner's callback never breaks an answer */ } }
    if (webhook) {
      const f = fetchImpl || globalThis.fetch;
      // The address may hold a secret, so it is never written to the log.
      Promise.resolve().then(() => f(webhook, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(alert), signal: AbortSignal.timeout(5000) }))
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); r.body?.cancel?.(); })
        .catch((e) => console.warn(`${prefix} the payment alert could not be sent to the webhook: ${String(e?.name === "Error" ? e.message : e?.name || e).slice(0, 60)}`));
    }
  };
  return {
    fail(kind, why = "") {
      try {
        if (!failures) since = now();
        failures++;
        last = WHAT[kind] ? kind : "refused";
        reason = String(why || "").replace(/[^\x20-\x7e]/g, " ").slice(0, 160);
        if (failures < ALERT_AFTER) return;
        if (!raised) { raised = true; console.error(`${prefix} ✖ PAYMENTS ARE FAILING: ${state().text}`); }
        tell();
      } catch { /* an alert never breaks an answer */ }
    },
    good() {
      if (raised) console.warn(`${prefix} payments work again, after ${failures} failed attempts since ${iso(since)}.`);
      failures = 0; raised = false;
    },
    state,
  };
}
