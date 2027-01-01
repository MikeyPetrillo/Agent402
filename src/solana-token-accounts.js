// An owner's SPL token accounts, read in one place.
//
// Agave 4.5 deprecates the validator's account-scan RPC methods
// (getTokenAccountsByOwner, getProgramAccounts, getTokenAccountsByDelegate,
// getTokenLargestAccounts, getLargestAccounts, getSupply) and Agave 5.0
// removes them; the release notes name no successor method and point clients
// at an indexer. Every read of an owner's token accounts goes through this
// module, so the day a lane stops serving the scan is handled here and not at
// each call site.
//
// While a lane serves getTokenAccountsByOwner the read is that call, with the
// same parameters and its own answer, the owner's associated account first.
// When a lane answers that it does not serve the method (JSON-RPC -32601, "Method not found", or a public
// lane's own refusal of indexed requests: read on 2026-12-25, the permitted
// public mainnet lane, on Agave 4.5.2, answers the scan with -32602 "Indexed
// requests require a personal token"), a read filtered by a
// mint becomes a getAccountInfo of the owner's associated token account of
// that mint, which every validator serves, and the answer keeps the list
// shape ({ value: [{ pubkey, account }] }, or an empty list when the account
// does not exist). That reading holds the associated account only: a second
// token account of the same mint under the same owner is not in it, which is
// why it is the fallback and never the first read. A read filtered by a
// program (an owner's whole portfolio) has no such single address; it needs
// an indexed read, and here it fails as the lane's own refusal does.

/** The classic SPL Token program and Token-2022. */
export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SPL_TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** The scan method's name: the one place it is written for a request. */
export const TOKEN_ACCOUNTS_METHOD = "getTokenAccountsByOwner";

/** The JSON-RPC method and params of the scan read: for a site that writes its own request body. */
export function tokenAccountsRequest(owner, filter, { encoding = "jsonParsed" } = {}) {
  return { method: TOKEN_ACCOUNTS_METHOD, params: [owner, filter, { encoding }] };
}

/** Whether an error (thrown by a site's caller, or a JSON-RPC error object) says the lane does not serve the
 *  method: the code -32601, its standard message, or a lane's refusal of indexed requests. A timeout, a rate
 *  limit or any other refusal is not that. */
export function scanMethodGone(e) {
  if (!e) return false;
  if (e.code === -32601 || e.rpcCode === -32601) return true;
  const text = typeof e === "string" ? e : String(e.message || "");
  return /-32601\b/.test(text) || /\bmethod not found\b/i.test(text) || /\bindexed requests? require\b/i.test(text);
}

// The associated token account is a program derived address: the first hash of
// (owner, token program, mint, bump, associated token program, "ProgramDerivedAddress"),
// counting the bump down from 255, that is no point on the ed25519 curve.
// Written with node:crypto alone, so a script in a job that installs no
// package can import this module (scripts/test-solana-token-accounts.js holds
// it equal to the token program library's own derivation).
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX = new Map([...B58].map((c, i) => [c, BigInt(i)]));
function base58To32(s) {
  const text = String(s || "");
  if (text.length < 32 || text.length > 44) throw new Error("not a Solana address");
  let n = 0n;
  for (const c of text) { const d = B58_INDEX.get(c); if (d === undefined) throw new Error("not a Solana address"); n = n * 58n + d; }
  if (n >> 256n) throw new Error("not a Solana address");
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
}
function base58Of(bytes) {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`), out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = `1${out}`; }
  return out;
}
const P = 2n ** 255n - 19n, D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const mod = (a) => ((a % P) + P) % P;
function pow(base, e) { let r = 1n, b = mod(base); for (; e > 0n; e >>= 1n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; } return r; }
/** Whether 32 bytes are a compressed point on the ed25519 curve: x^2 = (y^2 - 1) / (d y^2 + 1) has a root. */
function onCurve(bytes) {
  const le = Buffer.from(bytes); le[31] &= 0x7f;
  const y = BigInt(`0x${Buffer.from(le).reverse().toString("hex")}`);
  if (y >= P) return false;
  const y2 = (y * y) % P, u = mod(y2 - 1n), v = mod(D * y2 + 1n);
  // The candidate root of u/v (p = 5 mod 8): x = u v^3 (u v^7)^((p-5)/8); a root exists when v x^2 is u or -u.
  const v3 = (v * v * v) % P, x = (u * v3 % P) * pow(u * v3 % P * v3 % P * v, (P - 5n) / 8n) % P;
  const vx2 = (v * x % P) * x % P;
  return vx2 === u || vx2 === mod(-u);
}
/** The owner's associated token account of a mint, as a base58 address. */
export async function associatedTokenAccount(owner, mint, tokenProgram = SPL_TOKEN_PROGRAM) {
  const { createHash } = await import("node:crypto");
  const seeds = [base58To32(owner), base58To32(tokenProgram), base58To32(mint)], program = base58To32(ASSOCIATED_TOKEN_PROGRAM);
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash("sha256").update(Buffer.concat([...seeds, Buffer.from([bump]), program, Buffer.from("ProgramDerivedAddress")])).digest();
    if (!onCurve(hash)) return base58Of(hash);
  }
  throw new Error("no associated token account address for this owner and mint");
}

/**
 * An owner's token accounts, through a site's own caller.
 *   call(method, params) -> the JSON-RPC result; throws on a transport or JSON-RPC error
 *   filter: { mint } or { programId }
 * Returns what getTokenAccountsByOwner returns ({ context?, value: [...] }). On a lane where the method is
 * gone and the filter is a mint, the value is the associated account alone and `associatedOnly` is true.
 */
export async function tokenAccountsByOwner(call, owner, filter, { encoding = "jsonParsed", tokenProgram = SPL_TOKEN_PROGRAM } = {}) {
  const { method, params } = tokenAccountsRequest(owner, filter, { encoding });
  let res;
  try { res = await call(method, params); }
  catch (e) {
    if (typeof filter?.mint !== "string" || !scanMethodGone(e)) throw e;
    const pubkey = await associatedTokenAccount(owner, filter.mint, tokenProgram);
    const info = await call("getAccountInfo", [pubkey, { encoding }]);
    const account = info?.value ?? null;
    // An address that holds no account, or one that is not this owner's account of this mint, is no token account.
    const parsed = account?.data?.parsed?.info;
    const ours = account !== null && (encoding !== "jsonParsed" || (parsed?.mint === filter.mint && parsed?.owner === owner));
    return { ...(info?.context ? { context: info.context } : {}), value: ours ? [{ pubkey, account }] : [], associatedOnly: true };
  }
  // Anyone may open another account of the mint in this owner's name, and a
  // node may list that one first. Payments go to the associated account, and
  // most sites read the first entry, so it comes first.
  if (typeof filter?.mint === "string" && Array.isArray(res?.value) && res.value.length > 1) {
    const own = await associatedTokenAccount(owner, filter.mint, tokenProgram).catch(() => null);
    const i = res.value.findIndex((a) => a?.pubkey === own);
    if (i > 0) return { ...res, value: [res.value[i], ...res.value.slice(0, i), ...res.value.slice(i + 1)] };
  }
  return res;
}
