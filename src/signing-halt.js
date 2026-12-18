// ONE lever that stops every outbound signature.
//
// Before this, SOR_EXTERNAL_ENABLED gated route-execute alone while three other
// paths signed without consulting it: the paid explorer-data buys (retired
// 2026-09-22), the EAS attest write, and MPP subscription renewals. So the switch an operator reaches
// for during an incident did not stop spending, and would have looked like it
// had. Every signing path now asks this first.
//
// WHAT IT STOPS is listed once, in scripts/lib/signing-paths.js: every place
// this deployment signs with a key of its own or sends money, outside-seller
// purchases, our own settlement relayers, the Lightning refund send and the
// referral facilitator's signed requests among them.
// scripts/test-signing-halt.js fails on one the list does not name. Inbound
// sales settled by an outside facilitator go on; a card refund (Stripe) is no
// signature of ours and goes on too. The two services with a key of their own
// (facilitator/, services/lightning-wallet/) are not called to sign while this
// server is halted, and each reads the same variable from its own environment.
//
// FAILS CLOSED BY CONSTRUCTION. Only an explicit off-value ("", "0", "false",
// "no", "off") permits signing; anything else halts. A typo therefore stops
// spending rather than permitting it, because the cost of a wrong halt is a 503
// and the cost of a wrong open is money.
//
// The refusal is 503, never 4xx: a halt is OUR configuration, not the caller's
// error, and a status >= 400 already cancels settlement, so nobody is charged
// for meeting it.
import { notChargedHere } from "./not-charged.js";
const OFF = new Set(["", "0", "false", "no", "off"]);

/** True when outbound signing is halted. Call-time read: no restart needed. */
export function signingHalted() {
  const raw = String(process.env.SIGNING_HALTED ?? "").trim().toLowerCase();
  return !OFF.has(raw);
}

/** Throws 503 when signing is halted. The FIRST statement of every signing path. */
export function assertSigningAllowed(what = "this payment") {
  if (!signingHalted()) return;
  const e = new Error(
    `Outbound signing is halted on this server, so ${what} was not attempted. `
    + `Outbound signing never started.${notChargedHere()} Try again later or contact the operator if this persists.`,
  );
  e.statusCode = 503;
  throw e;
}
