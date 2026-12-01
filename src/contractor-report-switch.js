// CONTRACTOR_REPORT=on offers the federal contractor report
// (src/tools/contractor-report-kit.js). Unset (the default) or any other
// value: the report is absent from every listing surface and from the card
// storefront, its route answers a free 503 not-offered ahead of every payment
// gate, and the kit makes no upstream read. Kept apart from the kit so the
// product tables, the sweeps and the tests can read it without importing a
// tool kit.

/** Every catalog slug the switch covers. */
export const CONTRACTOR_REPORT_SLUGS = Object.freeze(new Set(["contractor-report"]));

/** True only with CONTRACTOR_REPORT=on (trimmed, any case). */
export function contractorReportEnabled(env = process.env) {
  return String(env.CONTRACTOR_REPORT || "").trim().toLowerCase() === "on";
}

/** The refusal the report gives with the switch off. Never charged (a status
 *  >= 400 cancels settlement). The same words as the other product switches'. */
export function contractorReportNotOffered() {
  return Object.assign(new Error("This tool is not currently offered on this server."), { statusCode: 503, notOffered: true });
}
