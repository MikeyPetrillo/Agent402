// The first purchase email: one email, once, to a listed seller that asked for
// it beside the weekly note (src/seller-weekly-note.js), after our router first
// bought from its listing for an outside buyer. Off unless
// SELLER_FIRST_SALE_MAIL=on and the weekly note is on.
//
// Rules, each enforced here:
//   - ASKED FOR. Only a confirmed signup whose own box was ticked
//     (`firstSale.state` "watching", set when the link was confirmed) is looked at.
//   - A TIME AND NOTHING ELSE. The purchase comes from `firstBought`
//     (src/listing-activity.js), which answers the time of a listing's earliest
//     qualifying row, by the rule the status page counts by. This module never
//     sees a row, a buyer, a tool, a task, an amount or a network.
//   - ONCE. The send is claimed in the store first and carries one provider key
//     for the signup, so two servers or a restart send one email. A claim is
//     repeated only while the provider still holds that key (RESEND_CLAIM_MS).
//     Every end state is final: "had" (bought from before the seller asked),
//     "sent", "late", "gave-up" and "unknown" (it may have gone out).
//   - NEVER STALE. Nothing is sent more than FIRST_SALE_MAX_AGE_MS after the
//     purchase.
//   - CHECKED LAST. The listing and the origin's proof are read before the
//     claim, and the claim reads the store again, so an unsubscribe that landed
//     meanwhile counts.
//   - NOT IN THE PAYMENT PATH. It runs in the weekly note's tick, on the server
//     that holds its lease. A call the router's record lost means no email,
//     never a wrong one.
// The choice lives on the signup's own record, so unsubscribing and erasure
// remove it with the address. DISPLAY ONLY, as the weekly note is.
import { RESEND_CLAIM_MS } from "./newsletter.js";
import { SKIP_UPDATE } from "./json-document.js";
import { buildFirstSaleEmail } from "./seller-first-sale-copy.js";

/** A purchase is mailed about once it is this old, and never once it is older than FIRST_SALE_MAX_AGE_MS. */
export const FIRST_SALE_MIN_AGE_MS = 10 * 60_000, FIRST_SALE_MAX_AGE_MS = 3 * 86_400_000;
/** A failed listing or proof check is read again no sooner than this. */
export const FIRST_SALE_CHECK_GAP_MS = 6 * 3_600_000;
export const FIRST_SALE_ENDS = Object.freeze(["had", "sent", "late", "gave-up", "unknown"]);

const watching = (x) => x?.status === "active" && x.firstSale?.state === "watching";

/**
 * @param {object} d  the weekly note's own seams, and:
 * @param {()=>boolean} d.on  firstSaleMailOn, with the note able to send
 * @param {(sellers:string[])=>Promise<Map<string,number>>} d.firstBought  the earliest qualifying purchase per seller, in ms
 * @param {()=>boolean} d.leaseHeld  this server still holds the tick's lease
 * @returns {() => Promise<{sent:number, stopped:string|null}>}
 */
export function createFirstSalePass({ on, read, write, link, send, caps, sender, listed, indexReady, proofHeld, statusUrl, firstBought, leaseHeld, now, sleep, gapMs, log }) {
  /** Changes one watching signup; false when it is gone or no longer watching. */
  async function change(id, fn) {
    let did = false;
    await write((s) => { const x = Object.hasOwn(s.subs, id) ? s.subs[id] : null; did = watching(x) && fn(x.firstSale) !== false; return did ? undefined : SKIP_UPDATE; });
    return did;
  }
  const end = (id, state) => change(id, (f) => { f.state = state; f.endedAt = now(); delete f.claim; delete f.hold; });

  async function one(x0, boughtAt) {
    const { id, seller, digest, firstSale: f0 } = x0, t = now();
    // A claim too old to repeat: the email may have gone out, so it is never sent again.
    if (f0.claim && t - f0.claim.at > RESEND_CLAIM_MS) { await end(id, "unknown"); return "unknown"; }
    if (!Number.isFinite(boughtAt)) return "none";
    if (boughtAt < f0.since) { await end(id, "had"); return "had"; }
    if (t - boughtAt < FIRST_SALE_MIN_AGE_MS) return "wait";
    if (t - boughtAt > FIRST_SALE_MAX_AGE_MS) { const state = f0.claim ? "unknown" : "late"; await end(id, state); return state; }
    if (f0.hold > t) return "wait";
    let fit = false;
    try { fit = listed(seller) && await proofHeld(seller, digest) === true; } catch { fit = false; }
    if (!fit) { await change(id, (f) => { f.hold = t + FIRST_SALE_CHECK_GAP_MS; }); return "wait"; }
    // One place of the day's cap a claim, not an attempt.
    const counted = Boolean(f0.claim);
    if (!counted && !await caps.takeDaily()) return "cap";
    let mine = false;
    try { mine = on() && await change(id, (f) => { delete f.hold; f.claim ||= { at: now() }; }); }
    catch (e) { if (!counted) await caps.returnDaily(); throw e; }
    if (!mine) { if (!counted) await caps.returnDaily(); return "gone"; }
    if (!leaseHeld()) return "lease"; // the claim and its place stand for the next try
    const unsub = link(id, "unsubscribe");
    const r = await send({ to: x0.email, ...buildFirstSaleEmail({ seller, boughtAt, statusUrl: statusUrl(seller), unsubscribeUrl: unsub, sender: sender() }), replyTo: sender().contact, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, idempotencyKey: `snf-${id}` });
    if (r.ok || (r.status === 409 && r.code === "invalid_idempotent_request")) { await end(id, "sent"); return "sent"; }
    // Refused before the provider took it. With no earlier try under this claim nothing can have gone out. A claim
    // found already made (`counted`) was tried, or may have been: a server that died after the provider took the
    // email wrote nothing down. Its claim stays, so it is repeated only under a key the provider still holds.
    const limit = [401, 403, 429].includes(r.status);
    if (limit || (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 409)) {
      let untried = false;
      await change(id, (f) => { untried = !counted && !f.claim?.tried; if (!limit) { f.state = untried ? "gave-up" : "unknown"; f.endedAt = now(); } if (untried || !limit) delete f.claim; return untried || !limit; });
      if (untried) await caps.returnDaily();
      return limit ? "limit" : "gave-up";
    }
    // No answer, or a 5xx: the claim stays, and a later tick repeats it under the same key.
    await change(id, (f) => { if (!f.claim || f.claim.tried) return false; f.claim.tried = true; return undefined; });
    return "wait";
  }

  return async function pass() {
    const out = { sent: 0, stopped: null };
    if (!on() || !indexReady()) return out;
    const list = Object.values((await read()).subs).filter(watching);
    if (!list.length) return out;
    const bought = await firstBought(list.map((x) => x.seller));
    // A claimed one first, then the oldest wait.
    for (const x of list.sort((a, b) => Number(Boolean(b.firstSale.claim)) - Number(Boolean(a.firstSale.claim)) || a.firstSale.since - b.firstSale.since)) {
      if (!leaseHeld()) { out.stopped = "lease"; break; }
      const r = await one(x, bought.get(x.seller));
      if (r === "sent") { out.sent++; await sleep(gapMs); }
      if (r === "cap" || r === "limit" || r === "lease") { out.stopped = r; break; }
    }
    if (out.sent) log(`[seller-weekly-note] first purchase emails sent: ${out.sent}`);
    return out;
  };
}

/** Counts for the operator, never an address or a seller. */
export function firstSaleCounts(subs) {
  const n = { watching: 0, sent: 0, had: 0, late: 0, gaveUp: 0, unknown: 0 };
  for (const x of subs) if (x.status === "active" && x.firstSale) { const k = x.firstSale.state === "gave-up" ? "gaveUp" : x.firstSale.state; if (Object.hasOwn(n, k)) n[k]++; }
  return n;
}
