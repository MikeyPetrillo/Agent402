// A Solana token's price read from pool accounts on chain.
//
// A pool account is public chain state: its owner program says which layout
// it has, and the layout holds either the pool's current square-root price
// (concentrated pools), its active bin (bin pools) or the two vault token
// accounts whose balances set the price (constant-product pools). This module
// decodes those layouts and computes a price from them; it makes no network
// call. The caller reads the accounts on a Solana RPC
// (src/tools/solana-intel-kit.js) and passes the bytes in.
//
// Layout offsets are the programs' own account layouts, checked against live
// accounts when this was written; a pool whose owner program is not listed, or
// whose bytes do not fit, decodes to null and the caller answers null with
// the reason.
//
// Dependency-free.

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** 32 bytes as a base58 address. */
export function base58Of(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const i32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) | 0;
function uLE(b, o, len) {
  let n = 0n;
  for (let k = len - 1; k >= 0; k--) n = (n << 8n) | BigInt(b[o + k]);
  return n;
}
const key = (b, o) => base58Of(b.subarray(o, o + 32));

export const POOL_PROGRAMS = Object.freeze({
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "sqrt-a",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "sqrt-b",
  HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq: "sqrt-b",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "bins",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "vaults-a",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "vaults-b",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "vaults-c",
});

/** Decode a pool account. Answers
 *    { kind: "sqrt", mintA, mintB, sqrtPriceX64 }        price of A in B = (sqrt / 2^64)^2
 *    { kind: "bins", mintA, mintB, activeId, binStep }   price of A in B = (1 + binStep / 10^4)^activeId
 *    { kind: "vaults", mintA, mintB, vaultA, vaultB, lessA, lessB }
 *                                                        price of A in B = (balanceB - lessB) / (balanceA - lessA)
 *  each in raw token units (no decimals applied), or null when the owner
 *  program is not one of POOL_PROGRAMS or the bytes are too short. */
export function decodePool(ownerProgram, data) {
  const layout = POOL_PROGRAMS[ownerProgram];
  if (!layout || !(data instanceof Uint8Array)) return null;
  const need = { "sqrt-a": 245, "sqrt-b": 269, bins: 152, "vaults-a": 464, "vaults-b": 232, "vaults-c": 203 }[layout];
  if (data.length < need) return null;
  if (layout === "sqrt-a") return { kind: "sqrt", mintA: key(data, 101), mintB: key(data, 181), sqrtPriceX64: uLE(data, 65, 16) };
  if (layout === "sqrt-b") return { kind: "sqrt", mintA: key(data, 73), mintB: key(data, 105), sqrtPriceX64: uLE(data, 253, 16) };
  if (layout === "bins") return { kind: "bins", mintA: key(data, 88), mintB: key(data, 120), activeId: i32(data, 76), binStep: u16(data, 80) };
  if (layout === "vaults-a") {
    // Amounts owed to the pool's operator sit in the vaults and are not the
    // pool's: the layout names them and the price leaves them out.
    return { kind: "vaults", mintA: key(data, 400), mintB: key(data, 432), vaultA: key(data, 336), vaultB: key(data, 368), lessA: uLE(data, 192, 8), lessB: uLE(data, 200, 8) };
  }
  if (layout === "vaults-b") return { kind: "vaults", mintA: key(data, 168), mintB: key(data, 200), vaultA: key(data, 72), vaultB: key(data, 104), lessA: 0n, lessB: 0n };
  return { kind: "vaults", mintA: key(data, 43), mintB: key(data, 75), vaultA: key(data, 139), vaultB: key(data, 171), lessA: 0n, lessB: 0n };
}

/** A token account's balance in raw units (the amount field of the SPL token
 *  account layout, the same in both token programs), or null. */
export function tokenAccountAmount(data) {
  return data instanceof Uint8Array && data.length >= 72 ? uLE(data, 64, 8) : null;
}

/** A mint account's fields (the base layout both token programs share):
 *  { decimals, supply (raw, BigInt), mintAuthority, freezeAuthority }, an
 *  authority being an address or null when it is revoked. Null when the bytes
 *  are not an initialized mint. */
export function decodeMint(data) {
  if (!(data instanceof Uint8Array) || data.length < 82 || data[45] !== 1) return null;
  const opt = (o) => (uLE(data, o, 4) === 1n ? key(data, o + 4) : null);
  return { decimals: data[44], supply: uLE(data, 36, 8), mintAuthority: opt(0), freezeAuthority: opt(46) };
}

/** The name and symbol in a token metadata account (the metadata program's
 *  layout: a key byte, the update authority, the mint, then three
 *  length-prefixed strings padded with NUL bytes), or null. */
export function decodeTokenMetadata(data) {
  if (!(data instanceof Uint8Array) || data.length < 69) return null;
  const text = (o) => {
    if (o + 4 > data.length) return null;
    const len = Number(uLE(data, o, 4));
    if (len > 256 || o + 4 + len > data.length) return null;
    const s = new TextDecoder("utf-8", { fatal: false }).decode(data.subarray(o + 4, o + 4 + len)).replace(/(?<!\0)\0+$/g, "").trim();
    return { s, next: o + 4 + len };
  };
  const name = text(65);
  if (!name) return null;
  const symbol = text(name.next);
  if (!symbol) return null;
  return { updateAuthority: key(data, 1), mint: key(data, 33), name: name.s || null, symbol: symbol.s || null };
}

const TWO_64 = 2 ** 64;
const sig = (x) => (Number.isFinite(x) && x > 0 ? Number(x.toPrecision(10)) : null);

/** The price of one whole token A in whole tokens B for a decoded pool.
 *  `decimalsA` / `decimalsB` are the mints' decimals; `balances` maps a vault
 *  address to its raw balance (BigInt) for a vaults pool. Null when a needed
 *  input is missing or the pool is empty. */
export function poolPriceAinB(pool, decimalsA, decimalsB, balances = new Map()) {
  if (!pool || !Number.isInteger(decimalsA) || !Number.isInteger(decimalsB)) return null;
  const scale = 10 ** (decimalsA - decimalsB);
  if (pool.kind === "sqrt") {
    const r = Number(pool.sqrtPriceX64) / TWO_64;
    return sig(r * r * scale);
  }
  if (pool.kind === "bins") return sig((1 + pool.binStep / 10_000) ** pool.activeId * scale);
  if (pool.kind === "vaults") {
    const a = balances.get(pool.vaultA), b = balances.get(pool.vaultB);
    if (typeof a !== "bigint" || typeof b !== "bigint") return null;
    const netA = a - pool.lessA, netB = b - pool.lessB;
    if (netA <= 0n || netB <= 0n) return null;
    return sig((Number(netB) / Number(netA)) * scale);
  }
  return null;
}

/** For a vaults pool, the whole-token amount of side B it holds (its depth on
 *  that side), or null. */
export function poolDepthB(pool, decimalsB, balances = new Map()) {
  if (pool?.kind !== "vaults" || !Number.isInteger(decimalsB)) return null;
  const b = balances.get(pool.vaultB);
  if (typeof b !== "bigint") return null;
  const net = b - pool.lessB;
  return net > 0n ? Number(net) / 10 ** decimalsB : null;
}
