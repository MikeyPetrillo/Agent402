// A report sold by card or subscription is written by a model some places are
// not served (src/provider-regions.js). Each door that sells one asserts it on
// the product it resolved itself, before it takes or promises a payment, so no
// spelling of the request reaches a sale this has not read.
import { REPORT_TIERS } from "./report-tiers.js";
import { reportSynthModel } from "./report-synth-model.js";
import { modelRefusal } from "./provider-regions.js";

/** Throws a 403 when the report `slug` cannot be sold where the buyer is. */
export function assertReportSoldHere(slug) {
  if (!Object.hasOwn(REPORT_TIERS, String(slug))) return;
  const refusal = modelRefusal({ slug, modelsFor: () => [reportSynthModel()] }, {});
  if (refusal) throw Object.assign(new Error(refusal.message), { statusCode: refusal.status });
}
