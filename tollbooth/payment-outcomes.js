// What the gate does when a payment service does not answer in time.
//
// Two very different moments:
//   checking a payment: nothing has moved. The client is told 503, not
//   charged, and sends the same payment again.
//   settling a payment: the transfer may have landed. Nobody can say "not
//   charged", so the client is told the outcome is not known yet, and this
//   record remembers the payment. The same payment sent again is then served
//   if it landed, told to wait while the settlement is still running, and is
//   never sent for settlement a second time while the first may still land.
//
// Once nobody can say whether a payment was taken, it stays that way until
// there is proof: a settlement that says so, a refusal that says its nonce is
// used (that settlement used it), or the owner's own word. Another refusal is
// no proof that nothing was taken before.
//
// The record is this process's (or isolate's) own memory, bounded in size and
// time. The Node gate also keeps the payments that are not finished in its
// stats file, written before each one is sent for settlement (file-stats.js),
// so a restart in the middle loses none of this. Without that file another
// process does not see it; there the payment goes the ordinary way, and the
// chain itself accepts one signed payment once.
//
// The same record is what makes one signed payment buy one page. A payment is
// known by its own nonce (payment-id.js) and taken up at once, before anything
// is asked, so copies sent together wait for the first. When its page has been
// sent whole it is used, and buys nothing more. When the connection closed
// before that, the page is still owed, and the same request with the same
// payment gets it without a second settlement.
//
// No node:* imports: the edge gate uses this file too.

export const VERIFY_TIMEOUT_DEFAULT_MS = 10_000;
export const SETTLE_TIMEOUT_DEFAULT_MS = 20_000;

/** Wait for `work` at most `ms`: { timedOut: false, value } or { timedOut:
 *  true }. A rejection of `work` in time is thrown; one that comes later is
 *  swallowed (the caller has already answered). */
export function withTimeLimit(work, ms) {
  let timer;
  const p = Promise.resolve(work);
  p.catch(() => {});
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), ms); });
  return Promise.race([p.then((value) => ({ timedOut: false, value })), limit]).finally(() => clearTimeout(timer));
}

/** Whether a failure text reads as "no answer" (a dropped or refused
 *  connection, a time limit, a 5xx) in place of a verdict on the payment. */
export const readsAsNoAnswer = (text) => /fetch failed|timed? ?-?out|timeout|aborted|ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|socket|network error|terminated|unreachable|failed \((429|5\d\d)\)|HTTP 5\d\d/i.test(String(text || ""));

/** Whether a refusal says this payment was already used: with a settlement of
 *  the same payment outstanding, that settlement is what used it. */
export const readsAsAlreadyUsed = (text) => /nonce.{0,24}(used|spent)|nonce_reused|already.{0,12}(used|settled|spent|collected|processed)|authorization.{0,12}used/i.test(String(text || ""));

const NOTHING_SENT = /insufficient|exceeds.balance|allowance|signature|valid_?before|valid_?after|expired|deadline|not.yet.valid|mismatch|simulation|unsupported|not.supported|not.allowed|denied|blocked|unauthori[sz]ed|authorization_value|required_amount|missing_eip712|invalid_(scheme|network|payload|x402_version|payment_requirements|amount|recipient)|_(scheme|payload)$/i;
const MAYBE_SENT = /transaction_failed|transaction_state|revert|broadcast|submission|confirm|pending|duplicate|event|unexpected|unknown/i;
/**
 * What the answer to a settlement proves, from its reason:
 *   "none"     no answer, or no verdict: the transfer may land
 *   "used"     the payment was already used: by this settlement or by another
 *   "refused"  a reason given before a transfer is sent: nothing was taken
 *   "unclear"  anything else, a transfer that was sent and failed included
 */
export function readRefusal(reason) {
  const r = String(reason || "");
  if (!r || readsAsNoAnswer(r)) return "none";
  if (readsAsAlreadyUsed(r)) return "used";
  return NOTHING_SENT.test(r) && !MAYBE_SENT.test(r) ? "refused" : "unclear";
}

/**
 * The record of payments this process has taken up. States:
 *   checking the payment is being checked, or its page made, or it is settled
 *   pending  the client was told to come back: the settlement is still running
 *   settled  it landed and the content is still owed
 *   serving  the paid content is being sent
 *   used     it bought its page, and the page was sent: it buys nothing more
 *   unknown  its settlement ended with no verdict
 *   unsent   nothing was sent for settlement: the payment may be tried again
 *   done     it ended in an ordinary answer: nothing is owed
 * `entry.done` resolves when a running state (checking, pending, serving) ends.
 * An entry holds what it was for (`request`) and the signature it came with
 * (`proof`); a used one, and one that is not finished, is kept until
 * `keepUntil`. Three marks say what may have happened to its money:
 *   doubt   it may have been taken, and there is no proof yet either way
 *   lost    it was sent for settlement and no verdict came back, so a refusal
 *           that says "already used" means that settlement landed
 *   flight  it is being sent for settlement now
 * And one that this gate never sent, as far as it knows:
 *   unproven  the payment service said, at the first check, that it was used
 *             before. Kept for the owner, and the first to go when space is short
 */
export function createOutcomes({ max = 20_000, ttlMs = 60 * 60_000, pendingMs = 5 * 60_000, runningMs = 60 * 60_000, now = () => Date.now() } = {}) {
  const map = new Map();
  const running = (e) => e.state === "pending" || e.state === "checking" || e.state === "serving";
  /** Whether its money, or its page, is still to be accounted for. */
  const open = (e) => Boolean(e.doubt || e.flight) || e.state === "pending" || e.state === "settled" || e.state === "serving";
  const drop = () => {
    const t = now();
    for (const [k, e] of map) if (e.expires <= t && !running(e)) map.delete(k);
    // Full: the ones nobody is waiting for go first, the oldest first.
    if (map.size >= max) for (const [k, e] of map) { if (map.size < max) break; if (!open(e)) map.delete(k); }
    while (map.size >= max) map.delete(map.keys().next().value);
  };
  /** Only known from a payment service's word: a record that says more takes its place. */
  const replaceable = (key) => { const e = map.get(key); return Boolean(e?.unproven) && !running(e); };
  const start = (entry, state) => { entry.finished?.(); entry.state = state; entry.opened = now(); entry.turn++; entry.done = new Promise((r) => { entry.finished = r; }); };
  return {
    get size() { return map.size; },
    /** The first of `keys` that is remembered, or the first of them. */
    known(keys) { return keys.find((k) => this.get(k)) ?? keys[0]; },
    /** Where a payment that carries `proof` is remembered. Its names can be
     *  read by anyone (a channel's next total can be guessed), so a claim that
     *  no check has said yes to holds them only against the same signature:
     *  another one is kept `beside` it until a check says yes. */
    place(names, beside, proof) {
      const e = this.get(this.known(names));
      if (e && (e.won || e.proof === proof || ["used", "settled", "serving"].includes(e.state))) return names[0];
      return this.get(beside) || e ? beside : names[0];
    },
    /** A check said yes to it: it takes its names (`entry.names`) from any claim
     *  that has no yes. False when another copy had one first. */
    take(entry) {
      if (!entry?.names || entry.won) return true;
      const held = entry.names.map((k) => map.get(k)).filter((e) => e && e !== entry);
      if (held.some((e) => e.won || ["used", "settled", "serving"].includes(e.state))) return false;
      for (const e of held) this.forget(e.key, e);
      if (map.get(entry.key) === entry) map.delete(entry.key);
      entry.won = true;
      [entry.key, ...entry.also] = entry.names;
      for (const k of entry.names) map.set(k, entry);
      return true;
    },
    get(key) {
      const e = map.get(key);
      if (e && e.expires <= now() && !running(e)) { map.delete(key); return undefined; }
      // A settlement that never reported back is not waited for without end.
      if (e && running(e) && e.opened + (e.state === "pending" ? pendingMs : runningMs) <= now()) e.end(e.state === "serving" ? "settled" : e.state === "pending" || e.flight || e.doubt ? "unknown" : "unsent");
      return e;
    },
    /** Remember a payment. `more.also` holds further keys it goes by: found
     *  under any of them, it is this one entry. Returns the entry; `entry.end(state, receipt)` closes a running one. */
    open(key, state = "pending", more = {}) {
      if (!map.has(key) && map.size >= max) drop();
      const entry = { state, receipt: null, turn: 0, key, doubt: false, lost: false, flight: false, unproven: false, landed: false, expires: now() + ttlMs, ...more };
      start(entry, state);
      /** Take it up again after it ended unknown or unsent (`was` keeps which). */
      entry.again = () => { entry.was = entry.state === "unsent" ? "unsent" : "unknown"; start(entry, "checking"); };
      /** Its settlement is taking too long: the client was told to come back. */
      entry.pend = () => { entry.state = "pending"; entry.opened = now(); entry.doubt = true; entry.lost = true; entry.unproven = false; };
      /** Its page is on its way. */
      entry.serve = () => { entry.doubt = entry.lost = entry.flight = entry.unproven = entry.landed = false; start(entry, "serving"); };
      entry.end = (next, receipt) => {
        entry.state = next;
        if (receipt) entry.receipt = receipt;
        entry.flight = false;
        if (next === "unknown" && (entry.lost || !entry.unproven)) { entry.doubt = true; entry.unproven = false; }
        if (next === "settled" || next === "used") entry.doubt = entry.lost = entry.unproven = entry.landed = false;
        entry.expires = Math.max(now() + ttlMs, next === "used" || entry.unproven || open(entry) ? entry.keepUntil || 0 : 0);
        entry.finished();
      };
      map.set(key, entry);
      for (const k of entry.also || []) if (!map.has(k) || replaceable(k)) map.set(k, entry);
      return entry;
    },
    /** Let a payment go: it bought nothing and may be tried again. */
    forget(key, entry) { const e = map.get(key); if (!e || (entry && e !== entry)) return; for (const k of [key, ...(e.also || []), ...(e.key ? [e.key] : [])]) if (map.get(k) === e) map.delete(k); if (running(e)) e.end("done"); },
    /** The [key, entry] whose key passes `test`, or null. */
    find(test) { for (const pair of map) if (test(pair[0])) return pair; return null; },
    /** The payments that bought their page, as [key, until], the newest last. */
    used(limit) { const t = now(), out = []; for (const [k, e] of map) if (e.state === "used" && e.expires > t) out.push([k, e.expires]); return out.slice(-limit); },
    /** Read back what used() gave (a stats file: any text). */
    loadUsed(rows) {
      for (const r of Array.isArray(rows) ? rows.slice(-max) : []) {
        if (!Array.isArray(r) || typeof r[0] !== "string" || r[0].length > 80 || !(Number(r[1]) > now()) || (map.has(r[0]) && !replaceable(r[0]))) continue;
        const e = this.open(r[0], "used");
        e.expires = Number(r[1]);
      }
    },
    /** The payments that are not finished, for a restart: what may have been
     *  taken, and what was and still owes its page. */
    unfinished(limit) {
      const out = [], unproven = [];
      for (const [key, e] of map) {
        if (e.key !== key) continue; // written once, with its other keys
        if (!open(e)) { if (e.unproven) unproven.push({ key, also: e.also, state: "unknown", unproven: true, request: e.request, proof: e.proof, until: Math.max(e.expires, e.keepUntil || 0), row: e.payment?.base }); continue; }
        const paid = e.landed || (!e.doubt && !e.flight && e.state !== "pending"); // landed: settled while it was being checked again
        out.push({ key, also: e.also, names: e.names, state: paid ? "settled" : "unknown", lost: Boolean(e.lost || e.flight), request: e.request, proof: e.proof, until: Math.max(e.expires, e.keepUntil || 0), receipt: e.receipt, sent: e.sent || 0, shared: Boolean(e.shared), row: e.payment?.base });
      }
      return [...unproven.slice(-50), ...out].slice(-limit);
    },
    /** Read back what unfinished() gave (a stats file: any text). Answers the entries, each with its saved row. */
    loadUnfinished(rows) {
      const back = [];
      for (const r of Array.isArray(rows) ? rows.slice(-max) : []) {
        if (!r || typeof r !== "object" || typeof r.key !== "string" || r.key.length > 80 || !(Number(r.until) > now()) || (map.has(r.key) && !replaceable(r.key))) continue;
        if (r.state !== "settled" && r.state !== "unknown") continue;
        const receipt = r.receipt && typeof r.receipt === "object" ? Object.fromEntries(Object.entries(r.receipt).filter(([k, v]) => /^(PAYMENT-RESPONSE|Payment-Receipt)$/.test(k) && typeof v === "string" && /^[\x21-\x7e]{1,16000}$/.test(v))) : null;
        const e = this.open(r.key, "checking", { names: Array.isArray(r.names) && r.names.length && r.names.every((k) => typeof k === "string" && k.length <= 80) ? r.names.slice(0, 17) : undefined, also: Array.isArray(r.also) ? r.also.filter((k) => typeof k === "string" && k.length <= 80).slice(0, 16) : undefined, request: String(r.request ?? ""), proof: String(r.proof ?? ""), keepUntil: Number(r.until), sent: Number(r.sent) || 0, shared: r.shared === true });
        e.lost = r.state === "unknown" && r.lost === true;
        e.unproven = r.state === "unknown" && r.unproven === true && !e.lost;
        e.end(r.state, receipt && Object.keys(receipt).length ? receipt : undefined);
        back.push({ key: r.key, entry: e, row: r.row && typeof r.row === "object" ? r.row : {} });
      }
      return back;
    },
  };
}
