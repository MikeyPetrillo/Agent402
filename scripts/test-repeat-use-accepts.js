// scripts/test-repeat-use-accepts.js
// A repeat-use route's 402 (src/repeat-use-tools.js) lists its plain Base
// accept first and its Solana accept second; every other accept follows in
// the order the builder always made, and nothing is added or removed. Every
// other route's list is unchanged (the control).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { acceptsForItem, offersUpto } from "../src/payments.js";
import { REPEAT_USE_SLUGS, baseSolanaFirst, isRepeatUseSlug } from "../src/repeat-use-tools.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const BASE = "eip155:8453", POLY = "eip155:137", ARB = "eip155:42161", RH = "eip155:4663";
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", XLM = "stellar:pubnet", ALGO = "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const rails = {
  evmCaip2: [BASE, POLY, ARB, RH], svmCaip2: [SOL], stellarCaip2: [XLM], avmCaip2: [ALGO],
  walletAddress: "0x" + "a".repeat(40), solanaWallet: "So1ana1111111111111111111111111111111111111", stellarWallet: "GSTELLAR", algorandWallet: "ALGOWALLET",
  uptoCaip2: [BASE], gatewayKinds: new Map([[BASE, { name: "GatewayWalletBatched", version: "1", verifyingContract: "0x" + "b".repeat(40), minValiditySeconds: 600 }]]),
  upstreamBuyerAddress: "", avmUpstreamBuyerAddress: "",
};
const key = (a) => `${a.scheme}|${a.network}|${a.extra?.name || ""}`;
const item = (slug) => ({ slug, price: "$0.001", category: "crypto" });

// Control: a route off the list keeps the builder's order (EVM exact, then Solana).
const control = acceptsForItem(item("hash"), rails).map(key);
ok(control[0] === `exact|${BASE}|` && control.indexOf(`exact|${SOL}|`) > control.indexOf(`exact|${POLY}|`), "control: a route off the list keeps Base, the other EVM chains, then Solana");
ok(!isRepeatUseSlug("hash"), "control: hash is not a repeat-use tool");

for (const slug of REPEAT_USE_SLUGS) {
  const got = acceptsForItem(item(slug), rails).map(key);
  // The same builder for a route off the list that offers upto exactly when
  // this one does (src/payments.js offersUpto: onchain-sql charges an unread
  // share less, so it keeps upto; a fixed-price route does not).
  const control = acceptsForItem({ ...item("hash"), uptoSettles: offersUpto(item(slug)) }, rails).map(key);
  ok(got[0] === `exact|${BASE}|` && got[1] === `exact|${SOL}|`, `${slug}: Base first, Solana second (${got.slice(0, 3).join(", ")})`);
  ok(JSON.stringify([...got].sort()) === JSON.stringify([...control].sort()), `${slug}: the same accepts as any other route, none added or removed (${got.length})`);
  const rest = got.slice(2), want = control.filter((k) => k !== `exact|${BASE}|` && k !== `exact|${SOL}|`);
  ok(JSON.stringify(rest) === JSON.stringify(want), `${slug}: every other accept keeps its relative order`);
}

// The Gateway batched accept on Base is never the one moved first: only the plain one.
const moved = baseSolanaFirst([
  { scheme: "exact", network: BASE, extra: { name: "GatewayWalletBatched" } },
  { scheme: "upto", network: BASE },
  { scheme: "exact", network: POLY },
  { scheme: "exact", network: SOL },
  { scheme: "exact", network: BASE },
]).map(key);
ok(JSON.stringify(moved) === JSON.stringify([`exact|${BASE}|`, `exact|${SOL}|`, `exact|${BASE}|GatewayWalletBatched`, `upto|${BASE}|`, `exact|${POLY}|`]), "only the plain exact Base accept moves first; the batched and upto ones keep their places");
// A route that does not offer Solana (no wallet) still lists Base first and adds nothing.
const noSol = acceptsForItem(item("perp-funding"), { ...rails, solanaWallet: "" }).map(key);
ok(noSol[0] === `exact|${BASE}|` && !noSol.some((k) => k.includes("solana")), "no Solana wallet: Base first, no Solana accept invented");
// A route that names only other networks keeps them (onlyNetworks), nothing invented.
const only = acceptsForItem({ ...item("perp-funding"), onlyNetworks: [POLY] }, rails).map(key);
ok(!only.includes(`exact|${BASE}|`) && only[0] === `exact|${POLY}|`, "onlyNetworks without Base: no Base accept invented");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
