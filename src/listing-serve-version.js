// The version of the rules a served listing row is built by: the listing
// screen and the values we build (src/listing-text.js, src/listing-screen.js,
// the field-name and payee rules, the contracts) and the directory projection
// (flatRowOf in src/x402-index.js). The state database's directory
// (src/index-listings-pg.js) stores columns computed from that projection and
// skips an origin whose content hash is unchanged, so the version is part of
// that hash: a build that changes the rules rewrites every origin once, and a
// column an older build wrote never keeps serving words the new rules refuse.
// scripts/test-listing-serve-version.js pins a digest of the rule sources
// beside the version, so a change to them fails there until this is raised.
// 41: each row keeps a price column (src/tool-directory-price.js), read by the directory price filter and sort.
// 42: the offer tokens of a seller envelope are read together (src/listing-text.js); one that reads as an instruction carries no offers.
// 43: no rule changed (a source's comment did); the rows it rewrites come out the same.
// 44: no rule changed (src/listing-screen.js gained readableSentences, which no row reads); the rows it rewrites come out the same.
export const LISTING_SERVE_VERSION = 44;
// The sources the version stands for (scripts/test-listing-serve-version.js).
export const LISTING_SERVE_SOURCES = Object.freeze([
  "src/listing-text.js",
  "src/listing-screen.js",
  "src/field-name.js",
  "src/payee-address.js",
  "src/request-contract.js",
  "src/response-contract.js",
  "src/x402-index.js#flatRowOf",
  "src/x402-index.js#screenListingForServe",
  "src/x402-index.js#servableNetwork",
]);
