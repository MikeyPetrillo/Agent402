// Solana chain fixtures for the offline suites: accounts in the shapes a
// Solana RPC answers them (a parsed mint, a metadata account, a mint's bytes,
// a concentrated pool, a constant-product pool and its vaults, a token
// account), built from the same layouts src/tools/solana-pool-price.js reads,
// and the RPC's JSON answer to one request from a table of them. No network.
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const WHIRL = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export function b58bytes(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const out = new Uint8Array(32);
  for (let k = 31; k >= 0; k--) { out[k] = Number(n & 255n); n >>= 8n; }
  return out;
}
export const putLE = (buf, off, big, len) => { let n = BigInt(big); for (let k = 0; k < len; k++) { buf[off + k] = Number(n & 255n); n >>= 8n; } };
export const b64 = (bytes) => [Buffer.from(bytes).toString("base64"), "base64"];
/** A mint account as jsonParsed answers it. */
export const MINT_PARSED = ({ decimals = 6, supply = "1000000000000", mintAuthority = null, freezeAuthority = null, extensions } = {}) => ({ owner: TOKEN_PROGRAM, data: { program: "spl-token", parsed: { type: "mint", info: { decimals, supply, mintAuthority, freezeAuthority, isInitialized: true, ...(extensions ? { extensions } : {}) } } } });
/** A metadata account's bytes: key, update authority, mint, name, symbol. */
export function METADATA(mint, name, symbol) {
  const d = new Uint8Array(1 + 32 + 32 + 4 + 32 + 4 + 10 + 4);
  d[0] = 4; d.set(b58bytes(USDC), 1); d.set(b58bytes(mint), 33);
  putLE(d, 65, 32, 4); d.set(new TextEncoder().encode(name).subarray(0, 32), 69);
  putLE(d, 101, 10, 4); d.set(new TextEncoder().encode(symbol).subarray(0, 10), 105);
  return { owner: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", data: b64(d) };
}
/** A mint account's bytes (the base layout): decimals and the initialized flag. */
export function MINT_BYTES(decimals) { const d = new Uint8Array(82); d[44] = decimals; d[45] = 1; return { owner: TOKEN_PROGRAM, data: b64(d) }; }
/** A concentrated pool: `raw` is the price of one raw unit of A in raw units of B. */
export function SQRT_POOL(mintA, mintB, raw, owner = WHIRL) {
  const d = new Uint8Array(653);
  putLE(d, 65, BigInt(Math.floor(Math.sqrt(raw) * 2 ** 64)), 16);
  d.set(b58bytes(mintA), 101); d.set(b58bytes(mintB), 181);
  return { owner, data: b64(d) };
}
/** A constant-product pool naming its two vaults. */
export function VAULT_POOL(mintA, mintB, vaultA, vaultB) {
  const d = new Uint8Array(637);
  d.set(b58bytes(vaultA), 72); d.set(b58bytes(vaultB), 104); d.set(b58bytes(mintA), 168); d.set(b58bytes(mintB), 200);
  return { owner: CPMM, data: b64(d) };
}
export function TOKEN_ACCOUNT(amountRaw) { const d = new Uint8Array(165); putLE(d, 64, amountRaw, 8); return { owner: TOKEN_PROGRAM, data: b64(d) }; }
/** The RPC's JSON answer to one request body, from a table: `accounts` maps
 *  an address (or is a function of address, index and body) to an account;
 *  `largest` is the largest-accounts answer (absent: the read is refused). */
export function rpcResult(body, { accounts = {}, largest = null, slot = 440919037 } = {}) {
  if (body.method === "getMultipleAccounts") return { jsonrpc: "2.0", id: 1, result: { context: { slot }, value: body.params[0].map((k, idx) => (typeof accounts === "function" ? accounts(k, idx, body) : accounts[k]) ?? null) } };
  if (body.method === "getTokenLargestAccounts" && largest) return { jsonrpc: "2.0", id: 1, result: { context: { slot }, value: largest } };
  return { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Request blocked" } };
}
