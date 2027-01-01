// The seller check's path and body bound, in a leaf module (no imports) so a
// page module reads them without loading the index.
export const INDEX_VALIDATE_PATH = "/api/index/validate";
/** The live check: the same words, read from the origin itself. */
export const INDEX_CHECK_PATH = "/api/index/check";
/** The largest body the route reads. */
export const VALIDATE_BODY_MAX_BYTES = 512 * 1024;
/** Registrations one caller may send in an hour (server.js's limiters, /sell's sentence). */
export const REGISTER_PER_HOUR = 5;
