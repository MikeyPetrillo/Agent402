// The tax fields every card report and monitor checkout carries.
//
// Prices are tax-included and the same everywhere. A checkout collects the
// buyer's billing address (where a consumer lives, for the tax records, and
// the address a sale is sourced to) and offers a business tax ID field (a
// business buyer abroad is reverse charged when its number is verified). A
// payment-mode checkout saves a Customer, so a tax ID the buyer gives is
// checked with the authority and the result is on file.
//
// Each line carries a tax code for an automatically delivered digital service
// and an inclusive tax behavior, so a computed tax is taken out of the price,
// never added on top. The tax itself is computed only while
// STRIPE_AUTOMATIC_TAX=true (unset: no tax line, as before), which is turned
// on once the registrations are in place.
//
// North Carolina: a report is built per buyer query to deliver processed
// information, an information service (G.S. 105-164.3(103)) and not taxed
// there; North Carolina tax stays on our own report (src/nc-sales-tax.js).

/** The tax code on report and monitor lines (an automatically delivered digital service, personal use). */
export const REPORT_TAX_CODE = "txcd_10105001";

/** True while the computed tax is applied (STRIPE_AUTOMATIC_TAX=true). */
export const automaticTaxOn = (env = process.env) => String(env.STRIPE_AUTOMATIC_TAX || "").trim().toLowerCase() === "true";

/** The session-level fields: billing address, tax ID, a saved Customer (payment mode) and the switch. */
export function checkoutTaxFields({ mode = "payment", env = process.env } = {}) {
  return {
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    ...(mode === "payment" ? { customer_creation: "always" } : {}),
    ...(automaticTaxOn(env) ? { automatic_tax: { enabled: true } } : {}),
  };
}

/** The line-level fields: the price is tax-included. Spread into price_data. */
export const lineTaxFields = () => ({ tax_behavior: "inclusive" });
/** The product-level field: the tax code. Spread into product_data. */
export const productTaxFields = () => ({ tax_code: REPORT_TAX_CODE });
