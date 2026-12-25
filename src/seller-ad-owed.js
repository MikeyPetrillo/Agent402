// What a seller ad still owes on a payment: one book for each payment, counted
// again from the start whenever anything about the payment is learned.
//
//   owed = what we came to owe on it
//          - every refund of it that stands at the processor, each id once
//          - what closed disputes are known to have taken
//          - what a person recorded that neither of those shows (`rec.extra`)
//
// A refund that failed counts for nothing. The refunds an ad lists (`refunds`,
// its rows) are written from the book: a row whose own approved refund stands
// is that refund, and at most one other row holds all that is left.
//
// Where the facts allow more than one reading nothing is guessed: the row is
// marked (`bankUnread`, `ask`), no approval can send it, and it stays listed
// until a person records the total that went back. Pure: no clock, no network.
import { maxOf, pushAll } from "./spread-safe.js";
export const GONE = new Set(["failed", "canceled"]);
const iso = (ms) => new Date(ms).toISOString();
const sum = (list) => list.reduce((n, x) => n + x.cents, 0);
export const rowsAt = (a, pi) => (a.refunds || []).filter((r) => r.pi === pi);
export const bookOf = (a, pi) => (a.books && Object.hasOwn(a.books, String(pi)) ? a.books[String(pi)] : null);
const standing = (b) => b.refunds.filter((x) => !x.gone);
const ours = (b) => standing(b).filter((x) => x.key);
const others = (b) => standing(b).filter((x) => !x.key);
const closed = (b) => Object.entries(b.disputes).map(([id, d]) => ({ id, ...d }));
const taken = (b) => closed(b).reduce((n, d) => n + (d.took || 0), 0);
/** Is all we came to owe on a payment known to have gone back by the bank alone? */
export const bankCovers = (a, pi) => { const b = bookOf(a, pi); return Boolean(b) && b.due > 0 && taken(b) >= b.due; };
const unread = (b) => closed(b).filter((d) => d.state === "unread");
const disputeOpen = (b) => closed(b).some((d) => d.state === "open");
const held = (a, pi) => sum(rowsAt(a, pi).filter((r) => r.state === "held"));
const extraOf = (b) => b.rec?.extra || 0;
/** What went back, all counted, and what the buyer paid: more than that cannot go back. */
const back = (b) => taken(b) + extraOf(b) + sum(standing(b));
const paid = (a, pi, b) => Math.max(b.due, maxOf(Object.values(a.sessions || {}).filter((x) => x?.pi === pi).map((x) => Number(x.cents) || 0)));
const left = (a, pi, b) => b.due - back(b) - held(a, pi);

/** The book of a payment; one is begun from the rows a record already holds. */
export function openBook(a, pi) {
  const had = bookOf(a, pi);
  if (had) return had;
  const rows = rowsAt(a, pi);
  a.books = { ...(a.books || {}), [String(pi)]: { due: sum(rows), disputes: {}, refunds: rows.filter((r) => r.refundId && ["done", "pending"].includes(r.state)).map((r) => ({ id: r.refundId, cents: r.cents, key: r.key, ...(r.state === "done" ? { ok: true } : {}) })) } };
  return a.books[String(pi)];
}
/** Take in the processor's list of a payment's refunds. An id once seen is kept, and one that failed stays failed, however old the next list is. */
export function readRefundsInto(a, pi, list) {
  const b = openBook(a, pi);
  for (const x of list) {
    if (!x?.id) continue;
    let e = b.refunds.find((y) => y.id === x.id);
    if (!e) b.refunds.push(e = { id: x.id, cents: Math.max(0, Number(x.amount) || 0) });
    const tag = String(x.metadata?.seller_ad_refund || "");
    if (tag.startsWith(`${a.id}:`)) e.key = tag.slice(a.id.length + 1);
    if (x.metadata?.seller_ad_send) e.send = x.metadata.seller_ad_send;
    if (GONE.has(x.status)) e.gone = true;
    if (x.status === "succeeded") e.ok = true;
  }
  return b;
}
/** A dispute was opened: nothing is sent beside it. */
export function disputeOpened(a, pi, id) {
  const b = openBook(a, pi);
  heardOf(b);
  if (!Object.hasOwn(b.disputes, id)) b.disputes[id] = { state: "open" };
}
/** The processor says that the payment was disputed, and no word of a dispute reached us: true when that is news, and a person is asked. */
export function disputeUnheard(a, pi) {
  const b = openBook(a, pi);
  if (Object.keys(b.disputes).length || b.rec || b.asked) return false;
  b.asked = { why: "unheard", said: null };
  return true;
}
/** Word of a dispute reached us after all. A total recorded meanwhile may have counted it. */
function heardOf(b) {
  if (b.asked?.why === "unheard") delete b.asked;
  if (!b.rec?.unheard) return;
  delete b.rec.unheard;
  if (b.rec.extra > 0) askAgain(b, "dispute");
}
/** Put the question to a person again: what was recorded no longer says one thing. */
function askAgain(b, why) {
  b.asked = { why, said: b.rec?.total ?? b.asked?.said ?? null };
  delete b.rec;
  for (const d of Object.values(b.disputes)) if (d.state === "said") d.state = "unread";
}
/** A dispute closed. `took`: the cents the bank is known to have taken, 0 for none; null, not known, for the reason `why` ("prevented" or "lost"). */
export function disputeDecided(a, pi, id, { took, why = "lost" }) {
  const b = openBook(a, pi);
  heardOf(b);
  const was = Object.hasOwn(b.disputes, id) ? b.disputes[id] : null, extra = extraOf(b);
  if (took === null) {
    if (!was || was.state === "open") b.disputes[id] = { state: "unread", why };
    return;
  }
  b.disputes[id] = { state: "known", took };
  if (!(extra > 0)) return;
  if (was?.state === "said") {
    // The bank's own word on a dispute a person had answered for: it replaces that answer, where the answer was for it alone.
    if (b.rec.disputes.length === 1 && (took === 0 || took === extra)) { b.rec.extra = 0; if (!took) b.rec.total -= extra; } else askAgain(b, "dispute");
  } else if (!was && took > 0) askAgain(b, "dispute"); // never seen open: the person may have counted it already
}
/** The least and the most a person can record as gone back: what is plain to see, and all of it but what we sent. */
export const recordBounds = (a, pi, b) => ({ least: sum(others(b)) + taken(b), most: b.due - sum(ours(b)) - held(a, pi) });
/** A person read the payment and says what went back in all (`total`), refunds approved here not counted. */
export function recordReturned(a, pi, total, t) {
  const b = openBook(a, pi);
  for (const d of Object.values(b.disputes)) if (d.state === "unread") d.state = "said";
  const { least, most } = recordBounds(a, pi, b), owed = left(a, pi, b) > 0 || Boolean(b.rec?.cleared && !b.rec.told);
  // `all`: all of it went back, or more, which cannot be recorded.
  b.rec = { total, ...(total === most ? { all: true } : {}), extra: total - least, ids: others(b).map((x) => x.id), failed: b.refunds.filter((x) => x.gone).map((x) => x.id), disputes: closed(b).filter((d) => d.state === "said").map((d) => d.id), at: iso(t), ...(b.asked?.why === "unheard" || b.rec?.unheard ? { unheard: true } : {}) };
  // It cleared a debt: said once in the daily mail, so that a mistake is seen.
  if (owed && !(left(a, pi, b) > 0)) b.rec.cleared = true;
  delete b.asked;
}
/**
 * What the refunds since then say of the record. One that shows, alone, is taken for money already recorded only when it is
 * exactly that amount and both together would be more than the buyer paid; of several, one can be sent for the rest. While both can be true, a person says which.
 */
function readRecord(a, pi, b) {
  const extra = extraOf(b);
  if (!(extra > 0)) return;
  const since = others(b).filter((x) => !b.rec.ids.includes(x.id));
  // A refund that failed and that the record did not know can be the part seen nowhere. One it did know counts for nothing now, which says what is left only if no more than all had gone back.
  if (b.refunds.some((x) => x.gone && !x.key && !b.rec.failed.includes(x.id) && (b.rec.all || !b.rec.ids.includes(x.id)))) askAgain(b, "failed");
  else if (!since.length) return;
  else if (since.length === 1 && sum(since) === extra && back(b) > paid(a, pi, b) && !unread(b).length) { b.rec.extra = 0; pushAll(b.rec.ids, since.map((x) => x.id)); } else askAgain(b, "refund");
}
/** What we came to owe on a payment grows by `row.cents`; the rows are written again. */
export function addDue(a, t, row) {
  const b = openBook(a, row.pi), { key, pi: _p, cents, ...like } = row;
  b.due += cents; b.like = like;
  return recount(a, row.pi, t, { key });
}
const isMailed = (r) => r.refundId || (r.handIds || []).join();
/**
 * Count what is left and write the rows. `why`: the reason of a row that has to be made for it. `restart`: the time
 * we name for sending it begins now. Answers the row that holds what is left, or null.
 */
export function recount(a, pi, t, { key = null, why = null, restart = false } = {}) {
  const b = bookOf(a, pi);
  if (!b) return null;
  readRecord(a, pi, b);
  const rows = rowsAt(a, pi), before = new Map(rows.map((r) => [r, r.state])), rest = left(a, pi, b), free = [], hand = others(b), open = disputeOpen(b);
  for (const r of rows) {
    if (r.state === "held") continue;
    const failed = b.refunds.filter((x) => x.gone && (x.key === r.key || (!x.key && (r.handIds || []).includes(x.id))));
    if (failed.length) r.failedIds = [...new Set([...(r.failedIds || []), ...failed.map((x) => x.id)])].slice(-50);
    if (r.send && b.refunds.some((x) => x.gone && x.send === r.send.key)) delete r.send; // that send is over: the next is a new one
    const own = ours(b).filter((x) => x.key === r.key);
    if (!own.length) { free.push(r); continue; }
    const done = own.every((x) => x.ok);
    Object.assign(r, { state: done ? "done" : "pending", refundId: own[0].id, cents: sum(own), doneAt: done ? r.doneAt ?? iso(t) : null });
    for (const k of ["byHand", "handIds", "sentCents", "byBank", "unsure", "send", "bankUnread", "ask", "recorded", ...(done ? ["error", "disputedAt"] : [])]) delete r[k];
    if (!done) { if (open) r.disputedAt ??= iso(t); else delete r.disputedAt; }
  }
  if (rest > 0 && b.rec) delete b.rec.cleared; // owed again: the record did not clear it after all
  // One row holds what is left: one whose send has no answer yet, else the oldest. Another is written off into it, with its codes, and its key is never used again.
  let r = free.find((x) => x.send) ?? free[0] ?? null;
  for (const x of free) if (x !== r) {
    a.nextRow = Math.max(a.nextRow || 0, a.refunds.length + 1);
    r.oldCodes = [...(r.oldCodes || []), ...(x.oldCodes || []), ...(x.code ? [x.code] : [])].slice(-5);
    a.refunds = a.refunds.filter((y) => y !== x);
  }
  // By hand, as far as we can say: where a dispute's outcome is open, not known or a person's word, a refund can be the bank's own.
  const byHand = open || b.asked || b.rec || closed(b).some((d) => d.state !== "known") ? [] : hand;
  if (!r && (rest > 0 || byHand.length) && b.due > 0) {
    const n = Math.max((a.refunds || []).length + 1, a.nextRow || 0), like = b.like || (({ method, currency, coin, why: w }) => ({ ...(method ? { method } : {}), ...(currency ? { currency } : {}), ...(coin ? { coin } : {}), why: w }))(rows.at(-1) || {});
    r = { key: key || `e${n}`, pi, cents: Math.max(0, rest), ...like, ...(why ? { why } : {}), state: "approval", at: iso(t), attempts: 0 };
    (a.refunds ||= []).push(r);
  }
  if (r && rest > 0) {
    const was = r.state, fell = [r.refundId, ...(r.handIds || [])].some((x) => x && (r.failedIds || []).includes(x));
    if (was !== "approval") { Object.assign(r, { state: "approval", refundId: null, doneAt: null, from: iso(t), ...(fell ? { error: `refund ${r.failedIds.at(-1)} came back` } : {}) }); for (const k of ["byHand", "handIds", "sentCents", "byBank", "unsure"]) delete r[k]; }
    if (r.cents !== rest) { r.cents = rest; if (r.send) r.send.at = iso(0); } // another amount is another request: a new key, once the last try is an hour old and not in the list
    if (open) r.disputedAt ??= iso(t); else if (r.disputedAt) { delete r.disputedAt; r.from = iso(t); }
    if (restart) r.from = iso(t);
    const asks = unread(b);
    if (asks.length || b.asked) {
      r.bankUnread = asks[0]?.id ?? "recorded";
      const { least, most } = recordBounds(a, pi, b);
      r.ask = { why: b.asked?.why ?? (asks.some((d) => d.why === "lost") ? "lost" : "prevented"), said: b.asked?.said ?? b.rec?.total ?? null, least, most };
    } else { delete r.bankUnread; delete r.ask; }
  } else if (r) {
    // Nothing is left. What we came to owe went back by hand, by the bank, or both; by hand it is done once it has succeeded.
    const waits = rest + sum(hand.filter((x) => !x.ok)) > 0;
    Object.assign(r, { state: waits ? "pending" : "done", refundId: null, doneAt: waits ? null : r.doneAt ?? iso(t) });
    for (const k of ["byHand", "handIds", "sentCents", "byBank", "unsure", "disputedAt", "bankUnread", "ask", ...(waits ? [] : ["error"])]) delete r[k];
    if (byHand.length || waits) Object.assign(r, { byHand: true, handIds: byHand.map((x) => x.id), sentCents: sum(byHand.filter((x) => x.ok)) }); else r.byBank = true;
    if (byHand.length) r.cents = sum(byHand);
    if (r.byBank && hand.length) r.unsure = true; // by the bank or by hand: said as neither
    if (waits && open) r.disputedAt = iso(t);
  }
  if (r) {
    if (b.rec) r.recorded = { cents: b.rec.total, at: b.rec.at }; else delete r.recorded;
    const byBank = taken(b) + extraOf(b) + sum(hand.filter((x) => !byHand.includes(x)));
    if (byBank > 0 && !r.byBank) r.returnedCents = byBank; else delete r.returnedCents;
  }
  // More went back than we came to owe, and part of it was sent from here: said once in the daily mail.
  if (rest < 0 && ours(b).length) { if (b.over?.cents !== -rest) b.over = { cents: -rest, at: iso(t) }; } else delete b.over;
  // Its seller is told that a refund was sent once it succeeded, once for each, and only while nothing else is owed on the payment.
  const now = rowsAt(a, pi), all = rest <= 0 && !now.some((x) => x.state === "approval" || x.state === "pending");
  for (const x of now) {
    if (x.state !== "done" || x.byBank) { delete x.tell; delete x.owedMail; continue; }
    if (before.get(x) !== "done") x.tell = true;
    if (!all) delete x.owedMail;
    else if (x.tell) { delete x.tell; const ref = isMailed(x); if (a.email && x.mailed !== ref) x.owedMail = { kind: "refunded", ref, at: iso(t), tries: 0 }; }
  }
  return rest > 0 ? r : null;
}
