// --import preload for scripts/test-solana-intel-deadline.js: RugCheck and
// the chain lane answer in-process, nothing leaves the machine for them. A RugCheck
// read for the STALL mint never answers and rejects only when the signal the
// tool passed aborts, the way undici ends a stalled request at
// AbortSignal.timeout; any other mint gets a small fixture, the control that
// proves the route serves through this stub.
const realFetch = globalThis.fetch;
const STALL = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
const stall = (init) => new Promise((_, reject) => {
  const sig = init?.signal;
  if (!sig) return reject(new Error("stub: the read carries no AbortSignal"));
  sig.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), { once: true });
});
const report = (mint) => ({
  mint, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", creator: null, creatorBalance: 0,
  token: { mintAuthority: null, supply: 1000000000000, decimals: 6, isInitialized: true, freezeAuthority: null },
  tokenMeta: { name: "Fixture", symbol: "FIX", uri: "", mutable: false, updateAuthority: "11111111111111111111111111111111" },
  topHolders: Array.from({ length: 20 }, (_, k) => ({ address: `A${k}`, owner: `O${k}`, amount: 1, decimals: 6, pct: 2, uiAmount: 1, insider: false })),
  knownAccounts: {}, risks: [], score: 1, score_normalised: 1, rugged: false, lockers: {},
  markets: [{ pubkey: "M1", marketType: "raydium", mintA: mint, mintB: "So11111111111111111111111111111111111111112", lp: { lpLockedPct: 100, lpLockedUSD: 10, baseUSD: 5, quoteUSD: 5, holders: 1 } }],
  totalMarketLiquidity: 10, totalLPProviders: 1, totalHolders: 1000, price: 1, graphInsidersDetected: 0,
});
globalThis.fetch = async (input, init) => {
  const url = String(typeof input === "string" ? input : input?.url || "");
  const rc = /^https:\/\/api\.rugcheck\.xyz\/v1\/tokens\/([1-9A-HJ-NP-Za-km-z]+)\/report(\/summary)?$/.exec(url);
  if (rc) {
    if (rc[1] === STALL) return stall(init);
    return json(rc[2] ? { tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", score: 1, score_normalised: 1, lpLockedPct: 100, risks: [] } : report(rc[1]));
  }
  // The chain lane: the mint account (authorities revoked, named by its own
  // metadata extension) for any mint.
  if (/^https:\/\/solana-rpc\.publicnode\.com\/?$/.test(url)) {
    const body = JSON.parse(init?.body || "{}");
    const mint = { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { program: "spl-token", parsed: { type: "mint", info: { decimals: 6, supply: "1000000000000", mintAuthority: null, freezeAuthority: null, isInitialized: true, extensions: [{ extension: "tokenMetadata", state: { name: "Fixture", symbol: "FIX" } }] } } } };
    return json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: (body.params?.[0] || []).map((_, k) => (k === 0 ? mint : null)) } });
  }
  return realFetch(input, init);
};
