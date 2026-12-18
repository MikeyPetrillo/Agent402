// Reading an MPP credential a buyer sent, or a receipt a seller sent.
//
// mppx's own deserialize takes only the canonical spelling (one or more spaces
// after the scheme, unpadded base64url). Clients in use write padded or
// standard base64 and a tab, which earlier versions read, and turning one away
// would refuse a payment that is good. So what is received is read with the
// reader mppx keeps for it (fromRequest, fromResponse); what is sent is still
// written in the canonical form only. Nothing is trusted here: every gate
// checks the challenge's signature, the terms and the payload itself.
import { Credential, Receipt } from "mppx";

/** The credential in an `Authorization: Payment` value, as a buyer sent it.
 *  Throws when the value is not one, as Credential.deserialize does. */
export function readCredential(authorization) {
  const value = String(authorization);
  if (!/^payment\s/i.test(value)) return Credential.deserialize(value);
  return Credential.fromRequest({ headers: new Headers({ authorization: value }) });
}

/** The one canonical `Payment` value of the credential readCredential reads, or
 *  null when the value holds none (it is then left as sent). */
export function canonicalCredential(authorization) {
  if (typeof authorization !== "string" || !/^payment\s/i.test(authorization)) return null;
  try { return Credential.serialize(readCredential(authorization)); } catch { return null; }
}

/** ONE CREDENTIAL, ONE IDENTITY. A header may carry more than the credential
 *  (`Payment <credential>, x=1`) or spell it another way, and whatever reads
 *  the whole text (a capture, a replay or kept-answer key) would then judge
 *  something else than the gate did. So the header is rewritten once, before
 *  every gate, to the canonical form of the credential in it. */
export function mppCredentialIntake() {
  return (req, _res, next) => {
    const canon = canonicalCredential(req.headers?.authorization);
    if (canon) req.headers.authorization = canon;
    next();
  };
}

/** The receipt in a `Payment-Receipt` value, as a seller sent it. Throws when it is not one. */
export function readReceipt(header) {
  return Receipt.fromResponse({ headers: new Headers({ "payment-receipt": String(header) }) });
}
