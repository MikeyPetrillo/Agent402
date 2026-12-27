// The suites assert what the hosted service serves: its legal pages, its
// mailboxes, its claims. A suite renders pages in its own process with
// whatever base URL its fixtures use, so this pins the test seam
// (src/operator-identity.js TEST_RENDER_AS_HOSTED) for the process and the
// children it spawns, unless the caller already chose. Imported by
// scripts/lib/own-stats.js, the import every suite that reaches src/ has, so
// it runs before any page module reads who operates the server. The self-host
// suites (scripts/test-operator-identity.js) pass their own environment
// instead and boot with the seam blank.
process.env.TEST_RENDER_AS_HOSTED ??= "1";
