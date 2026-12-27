// A bounded record of payments, so an owner can match what arrived in the
// wallet to who paid for what. Node gate and CLI only.
//
// A row: its id (a hash that names the payment, for `payments mark`), when,
// the agent's name, the path (never the query, which may hold
// personal data), the amount, the paying wallet, the transaction, and the
// outcome. No address of a visitor, no user-agent text beyond the name, and
// nothing about a request that made no payment.
//
//   settled   the money arrived
//   unknown   sent for settlement with no answer: it may have arrived
//             (it stays so until there is proof, or the owner marks it).
//             With `unproven`: the payment service said it was used before,
//             and this gate has no record of sending it. Anyone can copy a
//             used payment from the chain, so at most 50 of these are kept
//             and they are never counted as payments
//   refused   the settlement was refused: nothing was taken
//   not taken the payment was good but the page answered an error, so it was
//             never sent for settlement
//
// Bounded two ways, whichever comes first: the newest `max` rows (default
// 500) and 90 days. When it is full the oldest row that took no money goes
// first, so repeating payments that are not taken cannot push out real ones.
import { cleanAgentText } from "./agents.js";

export const PAYMENT_LOG_DEFAULT = 500;
export const PAYMENT_LOG_MAX = 5000;
export const PAYMENT_LOG_DAYS = 90;
export const PAYMENT_OUTCOMES = Object.freeze(["settled", "unknown", "refused", "not taken"]);
const FIELDS = { id: 24, agent: 60, path: 200, amount: 60, network: 40, payer: 100, transaction: 140, rail: 20, note: 160, unproven: 4, marked: 10 };
const UNPROVEN_MAX = 50;

const clean = (row) => {
  const at = Date.parse(row?.at);
  if (Number.isNaN(at) || !PAYMENT_OUTCOMES.includes(row.outcome)) return null;
  const out = { at: new Date(at).toISOString(), outcome: row.outcome };
  for (const [k, max] of Object.entries(FIELDS)) { const v = cleanAgentText(row[k] ?? "", max); if (v) out[k] = v; }
  return out;
};

export function createPaymentLog({ max = PAYMENT_LOG_DEFAULT, saved = null, now = () => Date.now() } = {}) {
  let rows = max > 0 && Array.isArray(saved) ? saved.slice(-PAYMENT_LOG_MAX).map(clean).filter(Boolean).slice(-max) : [];
  const prune = () => {
    const oldest = now() - PAYMENT_LOG_DAYS * 86_400_000;
    if (rows.length && Date.parse(rows[0].at) < oldest) rows = rows.filter((r) => Date.parse(r.at) >= oldest);
    for (let over = rows.reduce((n, r) => n + (r.unproven ? 1 : 0), 0) - UNPROVEN_MAX; over > 0; over--) rows.splice(rows.findIndex((r) => r.unproven), 1);
    while (rows.length > max) {
      let i = rows.findIndex((r) => r.outcome === "refused" || r.outcome === "not taken");
      if (i < 0) i = rows.findIndex((r) => r.unproven);
      if (i < 0) i = rows.findIndex((r) => r.outcome !== "unknown"); // one that waits for an answer goes last
      rows.splice(i >= 0 ? i : 0, 1);
    }
  };
  return {
    /** Add a row. Answers it, so a later verdict can be written to it (`update`). */
    add(row) {
      if (max <= 0) return null;
      const r = clean({ at: new Date(now()).toISOString(), ...row });
      if (!r) return null;
      rows.push(r);
      prune();
      return r;
    },
    /** The row of the payment with this id, the newest first. */
    find(id) { if (!id) return null; for (let i = rows.length - 1; i >= 0; i--) if (rows[i].id === id) return rows[i]; return null; },
    holds(row) { return rows.includes(row); },
    /** Add another record's rows (a stats file taken over): `both(theirs, ours)`
     *  is told of a payment that is in the two of them. */
    merge(more, both = () => {}) {
      if (max <= 0 || !Array.isArray(more)) return;
      const mine = new Map(rows.filter((r) => r.id).map((r) => [r.id, r]));
      for (const r of more.slice(-PAYMENT_LOG_MAX).map(clean).filter(Boolean)) { const ours = r.id && mine.get(r.id); if (ours) both(r, ours); else rows.push(r); }
      rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      prune();
    },
    update(row, change) { if (row) { const r = clean({ ...row, ...change }); if (r) { for (const k of Object.keys(row)) delete row[k]; Object.assign(row, r); } } },
    /** The newest first, at most `limit`. */
    list(limit = max) { prune(); return rows.slice(-Math.max(0, limit) || rows.length).reverse().map((r) => ({ ...r })); },
    dump() { prune(); return rows.map((r) => ({ ...r })); },
  };
}

// The dollar tokens whose units are known to be millionths, by address.
const MILLIONTHS = new Map([
  ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "USDC"], ["0x036cbd53842c5426634e7929541ec2318f3dcf7e", "USDC"],
  ["0x3c499c542cef5e3811e1192ce70d8cc03d5c3359", "USDC"], ["0xaf88d065e77c8cc2239327c5edb3a432268e5831", "USDC"],
  ["0x0b2c639c533813f4aa9d7837caf62653d097ff85", "USDC"], ["0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e", "USDC"],
  ["0xceba9300f2b948710d2653dd7b07f33a8b32118c", "USDC"], ["0xe15fc38f6d8c56af07bbcbe3baf5708a2bf42392", "USDC"],
  ["0x20c000000000000000000000b9537d11c60e8b50", "USDC.e"], ["0x20c0000000000000000000000000000000000000", "pathUSD"],
  ["0x20c0000000000000000000006a37da5c996874be", "OUSD"],
  ["0x534b2f3a21130d7a60830c2df862319e593943a3", "USDC"], ["0x754704bc059f8c67012fed69bc8a327a5aafb603", "USDC"],
  ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "USDC"], ["0x5fc5360d0400a0fd4f2af552add042d716f1d168", "USDG"],
]);
/** The tokens above, each a contract and no wallet. */
export const TOKEN_CONTRACTS = MILLIONTHS;
/** { price: "$0.001", asset: "USDC" } when the token is known, else null. */
export function dollarsOf(units, token) {
  const name = MILLIONTHS.get(String(token || "").toLowerCase()), text = name ? amountText(units, token) : "";
  return text ? { price: `$${text.split(" ")[0]}`, asset: name } : null;
}
/** "0.001 USDC" when the token is known, else the units and the token as sent. */
export function amountText(units, token) {
  const u = String(units ?? "");
  if (!/^\d{1,40}$/.test(u)) return "";
  const name = MILLIONTHS.get(String(token || "").toLowerCase());
  if (!name) return token ? `${u} units of ${token}` : `${u} units`;
  const p = u.padStart(7, "0");
  return `${p.slice(0, -6)}.${p.slice(-6).replace(/0+$/, "").padEnd(2, "0")} ${name}`;
}

// Where a transfer on each network can be looked up.
const EXPLORERS = {
  8453: "https://basescan.org", 84532: "https://sepolia.basescan.org", 137: "https://polygonscan.com", 42161: "https://arbiscan.io",
  10: "https://optimistic.etherscan.io", 42220: "https://celoscan.io", 1329: "https://seiscan.io", 143: "https://monadscan.com",
  4217: "https://explore.tempo.xyz",
};
const CHAINS = { base: 8453, "base-sepolia": 84532, polygon: 137, arbitrum: 42161, optimism: 10, celo: 42220, sei: 1329, monad: 143, tempo: 4217 };
/** A page that shows a payment: its transaction when it is known, else the
 *  paying wallet. "" when the network or the wallet is none it knows. */
export function explorerLink(row) {
  const net = String(row?.network || "").toLowerCase();
  const site = EXPLORERS[CHAINS[net] || (/^eip155:(\d+)$/.exec(net) || [])[1]];
  if (!site) return "";
  if (/^0x[0-9a-f]{64}$/i.test(row.transaction || "")) return `${site}/tx/${row.transaction}`;
  return /^0x[0-9a-f]{40}$/i.test(row.payer || "") ? `${site}/address/${row.payer}` : "";
}
