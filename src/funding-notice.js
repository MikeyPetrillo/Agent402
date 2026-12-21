// One early mail to the operator per wallet that is running low: the funding
// runway's low-soon word (src/funding-runway.js), so a wallet is topped up by
// hand before its low-water alarm opens an issue. It names the wallet, its
// balance, its line and the days left. It moves no money and changes no word.
//
// It goes the way the operator sign-in notice does (src/operator-sign-in-watch.js):
// to our own mailbox, from our own site only, never to a public issue. Started
// by a read of /api/gateway-status and never awaited there; at most one look
// every CHECK_MS. A wallet is mailed once until its runway reads ok again. The
// mark is written to one shared document before the send, so two containers
// send one mail, and taken back when the send failed, so the next look tries again.
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { emailEnabled, sendEmail } from "./email.js";
import { COMPANY_MAILBOXES } from "./company-mailboxes.js";
import { fundingRunwayStatus } from "./funding-runway.js";

export const FUNDING_NOTICE_CHECK_MS = 10 * 60_000;
const OWN_SITE = "https://agent402.tools";
const onOwnSite = () => { try { return new URL(String(process.env.BASE_URL || "")).origin === OWN_SITE; } catch { return false; } };

const defaults = () => ({
  enabled: () => emailEnabled() && onOwnSite(),
  send: (m) => sendEmail({ to: COMPANY_MAILBOXES.operator, ...m }),
  doc: () => createJsonDocument({ name: "funding-notice", file: null, log: () => {}, importFromFile: false }),
});
let deps = defaults(), doc = null, nextAt = 0, running = null;

/** The mail for wallets running low: [{ key, balance, line, unit, daysLeft, spendPerDay }]. */
export function fundingNoticeMail(wallets) {
  const n = (v) => Number(Number(v).toFixed(4)).toString();
  const lines = wallets.map((w) => `Wallet "${w.key}": balance ${n(w.balance)} ${w.unit}. At the current spend of ${n(w.spendPerDay)} ${w.unit} a day it reaches its low mark of ${n(w.line)} ${w.unit}. Days left before then: about ${n(w.daysLeft)}.`);
  const text = `${lines.join("\n\n")}\n\nNothing has stopped. Top it up by hand when you can; no other mail is sent for a wallet until it has recovered.\n`;
  return { subject: `Agent402 wallet running low: ${wallets.map((w) => w.key).join(", ")}`.slice(0, 150), text, html: `<p>${text.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n\n/g, "</p><p>")}</p>` };
}

/** Look, and mail what newly reads low-soon. Never rejects. Resolves to the wallets mailed. */
export function sendFundingNotice({ now = Date.now() } = {}) {
  if (running) return running;
  if (now < nextAt || !deps.enabled()) return Promise.resolve([]);
  nextAt = now + FUNDING_NOTICE_CHECK_MS;
  running = (async () => {
    try {
      const { wallets } = await fundingRunwayStatus({ now });
      const soon = Object.entries(wallets).filter(([, w]) => w.status === "low-soon" && Number.isFinite(w.daysLeft)).map(([key, w]) => ({ key, ...w }));
      const recovered = Object.keys(wallets).filter((k) => wallets[k].status === "ok");
      doc ||= deps.doc();
      let mine = [];
      const claim = await doc.update((b) => {
        const mailed = b && typeof b === "object" && b.mailed && typeof b.mailed === "object" ? { ...b.mailed } : {};
        const had = recovered.filter((k) => Object.hasOwn(mailed, k));
        for (const k of had) delete mailed[k];
        mine = soon.filter((w) => !Object.hasOwn(mailed, w.key));
        for (const w of mine) mailed[w.key] = now;
        return mine.length || had.length ? { v: 1, mailed } : SKIP_UPDATE;
      }, { fallback: null });
      if (!claim?.ok || !mine.length) return [];
      if ((await deps.send(fundingNoticeMail(mine))) === true) return mine.map((w) => w.key);
      await doc.update((b) => {
        const mailed = { ...(b?.mailed || {}) };
        for (const w of mine) if (mailed[w.key] === now) delete mailed[w.key];
        return { v: 1, mailed };
      }, { fallback: null });
      console.warn("[funding-notice] the wallet notice was not sent; the next look tries again");
      return [];
    } catch { return []; } finally { running = null; }
  })();
  return running;
}

export function __resetFundingNoticeForTest(over = null) { deps = { ...defaults(), ...(over || {}) }; doc = null; nextAt = 0; running = null; }
