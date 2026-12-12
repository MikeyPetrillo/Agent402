// The UK company register tools (src/tools/companies-house-kit.js) are
// offered while the Companies House API key (COMPANIES_HOUSE_API_KEY) is set.
// Unset: the tools are absent from every listing surface, their routes answer
// a free 503 not-offered ahead of every payment gate, and the kit makes no
// upstream read. Kept apart from the kit so the server, the route lists and
// the tests read it without importing a tool kit.

/** Every catalog tool that reads the Companies House API. */
export const COMPANIES_HOUSE_SLUGS = Object.freeze(new Set(["uk-company", "uk-company-search", "uk-company-officers", "uk-company-psc", "uk-company-filings"]));

/** The key, trimmed, or "" when unset. Never logged or printed. */
export const companiesHouseKey = (env = process.env) => String(env.COMPANIES_HOUSE_API_KEY || "").trim();

/** True while the key is set. */
export const companiesHouseEnabled = (env = process.env) => companiesHouseKey(env) !== "";

/** The refusal every read gives with no key. Never charged (a status >= 400
 *  cancels settlement). The same words as the other switches'. */
export function companiesHouseNotOffered() {
  return Object.assign(new Error("This tool is not currently offered on this server."), { statusCode: 503, notOffered: true });
}
