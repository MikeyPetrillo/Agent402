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

/** The receipt in a `Payment-Receipt` value, as a seller sent it. Throws when it is not one. */
export function readReceipt(header) {
  return Receipt.fromResponse({ headers: new Headers({ "payment-receipt": String(header) }) });
}
