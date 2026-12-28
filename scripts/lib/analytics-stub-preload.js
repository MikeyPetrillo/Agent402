// Test-only preload (node --import): the analytics host the relay (/e/*,
// src/server.js) forwards to, answered here so a suite sends nothing off the
// machine. A query with stub=500 answers 500. It refuses to load without
// ANALYTICS_STUB=1, so it can never ride a real boot by accident.
if (process.env.ANALYTICS_STUB !== "1") throw new Error("analytics-stub-preload: ANALYTICS_STUB is not 1; this preload is for suites only");
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (!url.hostname.endsWith(".posthog.com")) return real(input, init);
  const bad = url.searchParams.get("stub") === "500";
  return new Response(JSON.stringify(bad ? { error: "stub" } : { status: 1, bytes: init?.body?.length ?? 0 }), { status: bad ? 500 : 200, headers: { "content-type": "application/json" } });
};
