// A one-time link to buy USDC for this computer's wallet, asked of the
// Agent402 service's POST /api/onramp-session when a payment from that
// wallet is refused because it holds too little. The service offers the
// route only while it holds an Onramp key; off, it answers 404 and nothing
// is shown. A link is asked for only at that moment, never ahead of time: it
// works once and expires within minutes.
//
// Sent: the wallet's public address and its network, nothing else. Kept:
// nothing (the link is returned to the caller and not written anywhere).

/** The networks the service makes a link for, by CAIP-2 id. */
export const FUND_NETWORKS = Object.freeze({ "eip155:8453": "base", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana" });
export const FUND_CAIP_BY_NETWORK = Object.freeze(Object.fromEntries(Object.entries(FUND_NETWORKS).map(([caip, n]) => [n, caip])));

/** The note every link carries (no "card", "instant" or "free" about the buy). */
export const FUND_NOTE = "Opens Coinbase's own page to buy USDC for this wallet's address, to fund it for the payments it already makes; Coinbase asks you to sign in to a Coinbase account, or to create one, and sells the USDC under its own terms and fees; payment methods depend on where you live, and it is not offered in every country. The link works once and expires within minutes, so open it in a browser now.";

/**
 * Ask `base` for a link for `address` on the network `caip` names.
 * @returns {Promise<{onrampUrl:string, network:string, address:string, singleUse:true, note:string}|null>}
 *   null when the network has none, the service does not offer one, or the
 *   answer is not a link to Coinbase's own page.
 */
export async function mintFundLink({ base, caip, address, fetchImpl = fetch, timeoutMs = 6000 }) {
  const network = FUND_NETWORKS[caip];
  if (!network || typeof address !== "string" || !address || typeof base !== "string" || !base) return null;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(`${base.replace(/\/+$/, "")}/api/onramp-session`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ address, network }), signal: ctl.signal, redirect: "error" });
    if (r.status !== 200) return null;
    const j = await r.json().catch(() => null);
    const link = typeof j?.onrampUrl === "string" ? j.onrampUrl : "";
    let u;
    try { u = new URL(link); } catch { return null; }
    if (u.protocol !== "https:" || u.hostname !== "pay.coinbase.com") return null;
    return { onrampUrl: u.href, network, address, singleUse: true, note: FUND_NOTE };
  } catch { return null; } finally { clearTimeout(t); }
}
