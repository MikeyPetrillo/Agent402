// The Idempotency-Key replay cache's per-answer ceilings. Read by the cache
// itself (src/idempotency.js, src/idempotency-large.js) and by the pages that
// state the bound (src/pages.js, src/how-to-pay.js, src/guides.js, src/seo.js,
// src/front-door.js), so a page cannot promise a replay the cache refuses.
//
// An answer up to IDEM_INLINE_MAX_BYTES is held in memory and in Redis (every
// container reads it); a larger one, up to IDEM_MAX_BODY_BYTES, is kept by
// reference in a private file on the serving container's disk
// (src/idempotency-large.js). IDEM_MAX_BODY_BYTES is sized at or above the
// largest JSON answer a route can produce (a 4096-pixel image or a video clip
// as base64); scripts/test-idempotency-large.js holds each route's maximum to it.
export const IDEM_INLINE_MAX_BYTES = 1024 * 1024;
export const IDEM_MAX_BODY_BYTES = 96 * 1024 * 1024;

/** "96 MB" for the prose. */
export const IDEM_MAX_BODY_LABEL = `${IDEM_MAX_BODY_BYTES / (1024 * 1024)} MB`;
