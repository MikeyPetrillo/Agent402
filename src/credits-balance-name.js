/** A balance's name for a person: the day it was bought (UTC), not its key
 *  id. Two balances bought the same day are told apart by the last four
 *  characters of the key id. assets/credits/account.js draws the same name. */
export function balanceName(b, all = []) {
  // A starter balance (src/credits-starter.js) was given, not bought.
  if (b?.starter === true) return "Starter balance (promotional credit)";
  const day = (x) => { const d = new Date(x?.createdAt || ""); return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }); };
  const mine = day(b);
  if (!mine) return `Balance ${String(b?.keyId || "").slice(-4)}`;
  const twin = (all || []).some((o) => o && o.keyId !== b.keyId && day(o) === mine);
  return `Balance bought ${mine}${twin ? ` (${String(b.keyId || "").slice(-4)})` : ""}`;
}
