// The refused-credential gate's local signature check, off for the suites.
//
// Most paid suites pay a stub facilitator with made-up signatures (65 bytes
// of one value) and count its verifies, so the gate (src/refused-credential-gate.js)
// is held to the behavior from before it: no payment read as valid, none
// counted against its payer. Imported by own-stats.js (so by every suite that
// reaches src/), it sets PAYMENT_LOCAL_SIGNATURE_CHECK=off in this process's
// environment, which every server a suite starts inherits; a suite that
// exports the variable keeps its value, and
// scripts/test-refused-credential-throttle.js boots its server with it on.
if (process.env.PAYMENT_LOCAL_SIGNATURE_CHECK === undefined) process.env.PAYMENT_LOCAL_SIGNATURE_CHECK = "off";
