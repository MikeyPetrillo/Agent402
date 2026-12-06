// The tax fields every card report and monitor checkout carries.
//
// Prices are tax-included and the same everywhere. A checkout collects the
// least location (billing_address_collection "auto": the country, and the
// postal code where it is needed; never a street address). With the computed
// tax on, "auto" collects exactly the fields Stripe Tax needs: a US postal
// code (the tax is placed at the ZIP code's center), and the country (plus
// the postal code where a territory is excluded) elsewhere
// (docs.stripe.com/tax/customer-locations, "Minimal address collection"), so
// turning the tax on never needs the full address back. A US sale's state is
// derived from its ZIP code (src/us-zip-state.js).
//
// A checkout offers a business tax ID field (a business buyer abroad is
// reverse charged). Stripe reports a VAT number's verification only for a
// number saved to a Customer (docs.stripe.com/tax/checkout/tax-ids,
// "Validation"), and only the computed tax applies a reverse charge, so a
// payment-mode checkout saves a Customer only while the computed tax is on
// (the verification is the evidence on file for that reverse charge);
// otherwise it saves one only when Stripe requires it ("if_required").
// A subscription-mode checkout always saves one (Stripe requires it).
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

/** The session-level fields: the least billing location, tax ID, a saved Customer (payment mode, computed tax on) and the switch. */
export function checkoutTaxFields({ mode = "payment", env = process.env } = {}) {
  const taxOn = automaticTaxOn(env);
  return {
    billing_address_collection: "auto",
    tax_id_collection: { enabled: true },
    ...(mode === "payment" ? { customer_creation: taxOn ? "always" : "if_required" } : {}),
    ...(taxOn ? { automatic_tax: { enabled: true } } : {}),
  };
}

/** The line-level fields: the price is tax-included. Spread into price_data. */
export const lineTaxFields = () => ({ tax_behavior: "inclusive" });
/** The product-level field: the tax code. Spread into product_data. */
export const productTaxFields = () => ({ tax_code: REPORT_TAX_CODE });
