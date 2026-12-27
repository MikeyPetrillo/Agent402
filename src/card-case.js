// One rule for what the card network reports about a payment before or instead of a chargeback: an early fraud
// warning, or a dispute closed as "prevented". Both products paid by card read it here (prepaid credits,
// src/credits.js fraudWarning and disputeClosed; sponsored listings, src/seller-ads.js returnedBy), so neither
// can drift from the other.
//
// The rule: such an event sends nothing and takes nothing by itself. The purchase is listed for a person, who
// reads what the bank already returned and decides. The one exception is a case the card network stopped
// itself (`case_type` "block", docs.stripe.com/api/disputes/object payment_method_details.card.case_type):
// nothing went back to the buyer beyond what the payment's own refunds show, so the path that needs no person
// stays open for it. Any other kind, and an event that names no kind, may have been settled by paying the
// buyer, and is never guessed.

/** The `case_type` of a case the card network stopped itself. */
export const CARD_CASE_BLOCK = "block";

/** The kind of case an event's object names, or null (a dispute carries it; other objects are read the same way). */
export const cardCaseTypeOf = (o) => (typeof o?.payment_method_details?.card?.case_type === "string" ? o.payment_method_details.card.case_type.slice(0, 40) : null);

/**
 * What a warning or a prevented dispute does with no person: "automatic" only for a case the card network
 * stopped itself, "review" for every other kind and for none named.
 * @param {string|null|undefined} caseType
 * @returns {"automatic"|"review"}
 */
export const cardCasePath = (caseType) => (caseType === CARD_CASE_BLOCK ? "automatic" : "review");
