// The refundsOwed word on /api/gateway-status: one word for every refund a
// buyer is owed, from the refund ledger (src/refund-ledger.js
// refundAlarmStatus), the card report refunds (src/human-checkout.js
// owedRefunds) and, while the /aws gate is built, the AWS Marketplace record.
//
//   ok       nothing owed past the notice
//   owed     a debt past the notice (REFUND_OWED_NOTICE_MINUTES)
//   aging    a debt past REFUND_OWED_ALARM_HOURS (default 48)
//   overdue  a buyer's debt owed longer than OWED_REFUND_OVERDUE_DAYS (5):
//            the failed-call copy promises a review within
//            OWED_REFUND_REVIEW_DAYS (7, src/settle-first-copy.js), so the
//            word pages before that promise is broken. A card refund Stripe
//            holds and has not finished (pending) is on its way back and is
//            not overdue.
//   stuck    a refund row in "sending" past 30 minutes
//   unknown  a source could not be read
// The status Worker and the heartbeat page on owed, aging, overdue and stuck.

/** Days a buyer's owed refund waits before the word reads overdue. */
export const OWED_REFUND_OVERDUE_DAYS = 5;

const DAY_MS = 86_400_000;

/**
 * The word and the card counts. `ledger` is refundAlarmStatus's answer;
 * `card` the card report refunds owed ([{ at, pending }]) or null when
 * unread; `aws` the AWS record's word or null when the gate is off. Pure.
 */
export function refundsOwedWord({ ledger, card, aws = null, noticeMinutes = 15, owedHours = 48, overdueDays = OWED_REFUND_OVERDUE_DAYS, now = Date.now() } = {}) {
  const r = ledger || { status: "unknown" };
  const aged = (card || []).map((x) => ({ age: now - Date.parse(x?.at), pending: x?.pending === true })).filter((x) => Number.isFinite(x.age));
  const noticed = aged.filter((x) => x.age >= noticeMinutes * 60_000);
  const cardOwed = noticed.length;
  const cardPending = noticed.filter((x) => x.pending).length;
  const cardAging = aged.filter((x) => x.age >= owedHours * 3600_000).length;
  const cardOverdue = aged.filter((x) => !x.pending && x.age >= overdueDays * DAY_MS).length;
  const status = r.status === "stuck" ? "stuck"
    : r.status === "overdue" || cardOverdue ? "overdue"
      : r.status === "aging" || cardAging || aws?.status === "aging" ? "aging"
        : r.status === "owed" || cardOwed || aws?.status === "owed" ? "owed"
          : card === null || aws?.status === "unknown" ? "unknown" : r.status;
  const cardWord = card === null ? "unknown" : !cardOwed ? "none" : cardPending === cardOwed ? "pending" : "refused";
  return { status, cardWord, cardOwed, cardPending, cardAging, cardOverdue };
}
