// A Lightning proof the region block refuses is HELD, never refunded
// automatically (owner decision): the payment was final before the request,
// so the region block (src/sanctioned-regions.js) cannot say nothing was
// charged, and the invoice it paid is held in the invoice table
// (src/lightning-invoices.js hold) for the operator to see
// (GET /__operator/lightning/held.json) and decide on. A held invoice pays for
// nothing afterwards, is never booked owed by the read-back of unspent
// invoices, cannot be claimed for a refund, and the refund run leaves it out.
//
// This file reads the preimage out of a request's Lightning credential, on
// any of the three surfaces, without verifying anything: only the preimage's
// sha256 is used, to find an invoice this server issued (a preimage of no
// invoice of ours holds nothing). The preimage is never stored or logged.
import { createHash } from "node:crypto";

const HEX64 = /^[0-9a-f]{64}$/;
const sha256Hex = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const json64 = (v, enc) => { try { return JSON.parse(Buffer.from(String(v), enc).toString("utf8")); } catch { return null; } };

/** { paymentHash, surface } for a request carrying a Lightning proof, else null. Never throws. */
export function lightningProofOf(req) {
  try {
    const auth = String(req?.headers?.authorization ?? "").trim();
    if (auth.length <= 16_384) {
      const l402 = /^(?:L402|LSAT)\s+[A-Za-z0-9+/=_-]{8,4096}:([0-9a-fA-F]{64})$/i.exec(auth);
      if (l402) return { paymentHash: sha256Hex(l402[1].toLowerCase()), surface: "l402" };
      const mpp = /^payment\s+([A-Za-z0-9_\-+/=]{1,12000})$/i.exec(auth);
      if (mpp) {
        const c = json64(mpp[1], "base64url");
        const p = c?.payload?.preimage;
        if (c?.challenge?.method === "lightning" && typeof p === "string" && HEX64.test(p)) return { paymentHash: sha256Hex(p), surface: "mpp" };
      }
    }
    for (const h of ["payment-signature", "x-payment"]) {
      const v = req?.headers?.[h];
      if (typeof v !== "string" || !v || v.length > 16_384) continue;
      const x = json64(v.trim(), "base64");
      const p = x?.payload?.preimage;
      if (typeof p === "string" && HEX64.test(p) && /lnbtc/.test(String(x?.accepted?.network || ""))) return { paymentHash: sha256Hex(p), surface: "lnbtc" };
    }
  } catch { /* not a Lightning proof */ }
  return null;
}
