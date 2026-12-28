// A2A_ENDPOINT=on (any case, spaces trimmed) turns on the A2A 1.0 endpoint
// (POST /a2a, src/a2a-http.js). Unset (the default) or any other value: /a2a is
// the ordinary 404, no agent card is served, and the registration file, the
// API catalog and every page name no A2A endpoint.
//
// Kept apart from src/a2a-http.js, with no imports, so the card, the pages and
// the changelog can read the switch without the endpoint's modules.
export const a2aEnabled = (env = process.env) => String(env.A2A_ENDPOINT || "").trim().toLowerCase() === "on";

/** The day the words /privacy and /terms print while it is on were last written
 *  (src/a2a-legal.js); the terms version a credits checkout records reads it too. */
export const A2A_LEGAL_DATE = "2026-12-28";

/** The one address the endpoint answers at, and the version it speaks. */
export const A2A_PATH = "/a2a";
export const A2A_VERSION = "1.0";
/** /a2a in any spelling express routes to it (case, trailing slash). */
export const isA2aPath = (path) => /^\/a2a\/?$/i.test(String(path || ""));
/** The published x402 extension for A2A: payment inside a task. */
export const A2A_X402_EXTENSION = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
/** How long a task is kept, in minutes (the endpoint and /docs read it here). */
export const A2A_TASK_MINUTES = 30;
/** An expired task's row leaves the database within this long. */
export const A2A_SWEEP_MINUTES = 5;
/** The largest finished answer a task keeps, in megabytes. */
export const A2A_KEPT_ANSWER_MB = 8;
