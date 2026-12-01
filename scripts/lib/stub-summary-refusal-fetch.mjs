// --import preload for scripts/test-sweep-upstream-refusal.js: the token
// report summary answers what STUB_SUMMARY_MODE names and the chain lane
// answers a small mint fixture, so nothing leaves the machine for either.
// "503": the upstream's refusal; "garbage": a 200 that is not JSON (the tool
// then answers a 502 in its own words, not the upstream's).
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(typeof input === "string" ? input : input?.url || "");
  if (/^https:\/\/api\.rugcheck\.xyz\/v1\/tokens\/[^/]+\/report\/summary$/.test(url)) {
    const mode = process.env.STUB_SUMMARY_MODE || "503";
    if (mode === "503") return new Response("Service Unavailable", { status: 503 });
    return new Response("<html>not json</html>", { status: 200, headers: { "Content-Type": "text/html" } });
  }
  if (/^https:\/\/solana-rpc\.publicnode\.com\/?$/.test(url)) {
    const body = JSON.parse(init?.body || "{}");
    const mint = { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { program: "spl-token", parsed: { type: "mint", info: { decimals: 6, supply: "1000000", mintAuthority: null, freezeAuthority: null, isInitialized: true } } } };
    const value = (body.params?.[0] || []).map((_, k) => (k === 0 ? mint : null));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return realFetch(input, init);
};
