// Self-funding SOR burner economics — offline unit tests.
//   node scripts/test-self-funding.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { acceptsForItem, SELF_FUNDING_SLUGS, AVM_SELF_FUNDING_SLUGS } from "../src/payments.js";
import { buyerPaymentNetwork, EXEC_TIERS } from "../src/tools/route-execute.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const TREASURY = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";
const BURNER = "0x77065d81e18ad403BCD6e9A0616b288e16744121";
const rails = {
  evmCaip2: ["eip155:8453", "eip155:137", "eip155:42161"],
  svmCaip2: ["solana:x"], stellarCaip2: [], avmCaip2: [],
  walletAddress: TREASURY, solanaWallet: "SoLwallet", stellarWallet: "", algorandWallet: "",
  upstreamBuyerAddress: BURNER,
};

// Every list of the route-execute tiers is read against the tier table
// (EXEC_TIERS, src/tools/route-execute.js), so a tier added there and left
// out of a list fails here by name.
const TIER_SLUGS = EXEC_TIERS.map((t) => t.slug);
const missingFrom = (set) => TIER_SLUGS.filter((s) => !set.has(s));
ok(TIER_SLUGS.length >= 5 && TIER_SLUGS.includes("route-execute-mid") && TIER_SLUGS.includes("route-execute-pro"), `the tier table is read (${TIER_SLUGS.join(", ")})`);
ok(missingFrom(SELF_FUNDING_SLUGS).length === 0, `every route-execute tier in the tier table is a self-funding slug (${missingFrom(SELF_FUNDING_SLUGS).join(", ") || "none missing"})`);
ok(missingFrom(AVM_SELF_FUNDING_SLUGS).length === 0, `and settles its Algorand leg to the AVM spending wallet (${missingFrom(AVM_SELF_FUNDING_SLUGS).join(", ") || "none missing"})`);
{
  const strays = [...SELF_FUNDING_SLUGS, ...AVM_SELF_FUNDING_SLUGS].filter((s) => /^route-execute/.test(s) && !TIER_SLUGS.includes(s));
  ok(strays.length === 0, `no route-execute name in either set is absent from the tier table (${strays.join(", ") || "none"})`);
}
// The catalog buy (spend.yml) leaves out every tier whose published example
// buys from an outside seller: bought there, it would spend the router's
// wallet on a seller. Both steps that carry the list carry the same one.
{
  const yml = readFileSync(new URL("../.github/workflows/spend.yml", import.meta.url), "utf8");
  const lists = [...yml.matchAll(/^\s*CATALOG_BUY_SKIP:\s*(\S+)\s*$/gm)].map((m) => m[1].split(",").map((s) => s.trim()).filter(Boolean));
  const external = EXEC_TIERS.filter((t) => t.externalExample).map((t) => t.slug);
  const absent = lists.flatMap((l, i) => external.filter((s) => !l.includes(s)).map((s) => `${s} (list ${i + 1})`));
  const stale = lists.flatMap((l, i) => l.filter((s) => /^route-execute/.test(s) && !external.includes(s)).map((s) => `${s} (list ${i + 1})`));
  ok(lists.length === 2 && external.length >= 3 && external.includes("route-execute-mid"), `spend.yml carries the catalog buy's skip list in both steps and the table marks the tiers whose example buys outside (${lists.length} lists; ${external.join(", ")})`);
  ok(absent.length === 0, `every route-execute tier whose published example buys from an outside seller is on the catalog buy's skip list (${absent.join(", ") || "none absent"})`);
  ok(stale.length === 0 && new Set(lists.map((l) => l.join(","))).size === 1, `the two lists are one list and name no route-execute tier the table does not mark (${stale.join(", ") || "none"})`);
}
// The same for every tier's legs: Base to the spending wallet, the other EVM
// chains and Solana unchanged.
for (const slug of TIER_SLUGS) {
  const legs = acceptsForItem({ slug, price: "$0.01" }, rails);
  const on = (net) => legs.find((a) => a.network === net)?.payTo;
  ok(on("eip155:8453") === BURNER && on("eip155:137") === TREASURY && on("solana:x") === "SoLwallet", `${slug}: the Base leg pays the spending wallet, Polygon the treasury, Solana its own wallet`);
}
// House rule (2026-07-29): everything that SPENDS from the burner SETTLES to
// the burner. The five explorer tools that also spent from it were retired on
// 2026-09-22 (src/retired-tools.js); a retired slug left in the set would be a
// payTo override for a route that no longer exists, so none may linger.
{
  const { RETIRED_TOOLS } = await import("../src/retired-tools.js");
  const stale = [...SELF_FUNDING_SLUGS].filter((s) => Object.hasOwn(RETIRED_TOOLS, s));
  ok(stale.length === 0, `no retired slug is still a self-funding slug${stale.length ? ` - ${stale.join(", ")}` : ""}`);
}

// route-execute: Base leg -> burner, other EVM + Solana -> treasury
const re = acceptsForItem({ slug: "route-execute", price: "$0.01" }, rails);
const baseAccept = re.find((a) => a.network === "eip155:8453");
const polyAccept = re.find((a) => a.network === "eip155:137");
const solAccept = re.find((a) => a.network === "solana:x");
ok(baseAccept.payTo === BURNER, "route-execute Base leg pays the BURNER (self-funding)");
ok(polyAccept.payTo === TREASURY, "route-execute Polygon leg still pays the treasury");
ok(solAccept.payTo === "SoLwallet", "route-execute Solana leg unchanged (its own wallet)");

// a normal tool: every leg -> treasury (unchanged)
const hash = acceptsForItem({ slug: "hash", price: "$0.001" }, rails);
ok(hash.every((a) => a.network.startsWith("eip155:") ? a.payTo === TREASURY : true), "a normal tool's EVM legs all pay the treasury");

// no burner configured -> route-execute falls back to treasury (safe default)
const noBurner = acceptsForItem({ slug: "route-execute", price: "$0.01" }, { ...rails, upstreamBuyerAddress: "" });
ok(noBurner.find((a) => a.network === "eip155:8453").payTo === TREASURY, "no burner address -> route-execute Base falls back to treasury");

// --- chain-matched Algorand self-funding (2026-07-29, same rule as Base) -----
// An Algorand buyer's route-execute payment settles to the AVM spending wallet
// that pays Algorand sellers. ROUTER TIERS ONLY: a tool that spends from the
// BASE wallet regardless of the buyer's rail must keep the treasury payTo for
// its Algorand revenue - routing it to the AVM wallet would fund the wrong
// wallet.
{
  const ALGO_TREASURY = "ALGOTREASURYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const AVM_BUYER = "W4GZHN36X35LGSJTTLNZNFPGSSBLMJKFLCMZK4NBLQGUS6PYPPCDB67UOE";
  const avmRails = {
    ...rails,
    avmCaip2: ["algorand:mainnet"],
    algorandWallet: ALGO_TREASURY,
    avmUpstreamBuyerAddress: AVM_BUYER,
  };
  for (const slug of TIER_SLUGS) {
    const a = acceptsForItem({ slug, price: "$0.01" }, avmRails).find((x) => x.network === "algorand:mainnet");
    ok(a?.payTo === AVM_BUYER, `${slug} Algorand leg pays the AVM spending wallet (chain-matched self-funding)`);
  }
  const plain = acceptsForItem({ slug: "hash", price: "$0.001" }, avmRails).find((x) => x.network === "algorand:mainnet");
  ok(plain?.payTo === ALGO_TREASURY, "a normal tool's Algorand leg pays the treasury");
  const unset = acceptsForItem({ slug: "route-execute", price: "$0.01" }, { ...avmRails, avmUpstreamBuyerAddress: "" })
    .find((x) => x.network === "algorand:mainnet");
  ok(unset?.payTo === ALGO_TREASURY, "no AVM buyer address -> Algorand leg falls back to treasury (safe default)");
  // The Algorand accept is the four fields every non-EVM exact accept names,
  // on a self-funded route and a plain one alike: no `extra` of its own (the
  // facilitator's feePayer is merged in downstream), so no marker rides it.
  const tiered = acceptsForItem({ slug: "route-execute", price: "$0.01" }, avmRails).find((x) => x.network === "algorand:mainnet");
  ok(isDeepStrictEqual(tiered, { scheme: "exact", payTo: AVM_BUYER, price: tiered?.price, network: "algorand:mainnet" }) && tiered?.price !== undefined,
    `a self-funded route's Algorand accept is scheme, payTo, price and network only (got keys ${Object.keys(tiered || {}).join(",")})`);
  ok(isDeepStrictEqual(plain, { scheme: "exact", payTo: ALGO_TREASURY, price: plain?.price, network: "algorand:mainnet" }) && plain?.price !== undefined,
    `a normal tool's Algorand accept is the same four fields (got keys ${Object.keys(plain || {}).join(",")})`);
  for (const slug of ["hash", "route-execute"]) {
    const tagged = acceptsForItem({ slug, price: "$0.01" }, avmRails).filter((x) => x.extra && "tag" in x.extra);
    ok(tagged.length === 0, `${slug}: no accept on any rail carries extra.tag (${tagged.map((x) => x.network).join(",") || "none"})`);
  }
}

// buyerPaymentNetwork decodes the CAIP-2 from X-PAYMENT — in BOTH real wire
// shapes. v1 carries `network` top-level; v2 carries the chosen accept under
// `accepted` with the network inside it. The old test here encoded a payload
// labeled x402Version:2 with a TOP-LEVEL network — a shape no real client
// sends — which is how the v2 parsing gap passed CI while prod 409'd every
// real Base buyer out of external routing.
const mkHdr = (obj) => ({ header: (n) => n === "x-payment" ? Buffer.from(JSON.stringify(obj)).toString("base64") : null });
const mkV1 = (net) => mkHdr({ x402Version: 1, scheme: "exact", network: net, payload: {} });
const mkV2 = (net) => mkHdr({ x402Version: 2, accepted: { scheme: "exact", network: net, amount: "10000" }, payload: {} });
ok(buyerPaymentNetwork(mkV1("eip155:8453")) === "eip155:8453", "v1 payload: reads Base from top-level network");
ok(buyerPaymentNetwork(mkV1("eip155:137")) === "eip155:137", "v1 payload: reads a non-Base chain");
ok(buyerPaymentNetwork(mkV2("eip155:8453")) === "eip155:8453", "v2 payload: reads Base from accepted.network");
{
  // A header naming one network at the top level and another under accepted
  // names no chain to spend from.
  const mixed = (top, accepted) => ({ header: (n) => (/^(payment-signature|x-payment)$/i.test(n) ? Buffer.from(JSON.stringify({ x402Version: 2, network: top, accepted: { network: accepted }, payload: {} })).toString("base64") : undefined), headers: {} });
  ok(buyerPaymentNetwork(mixed("eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")) === null, "two different networks in one header: no chain is named");
  ok(buyerPaymentNetwork(mixed("eip155:8453", "eip155:8453")) === "eip155:8453", "the same network in both places still reads");
}
ok(buyerPaymentNetwork(mkV2("eip155:137")) === "eip155:137", "v2 payload: reads a non-Base chain from accepted.network");
ok(buyerPaymentNetwork(mkHdr({ x402Version: 2, payload: {} })) === null, "v2 payload with no accepted -> null (fail-closed upstream)");
ok(buyerPaymentNetwork({ header: () => null }) === null, "no X-PAYMENT -> null (fail-open)");
ok(buyerPaymentNetwork({ header: () => "not-base64-json!!" }) === null, "malformed X-PAYMENT -> null, no throw");


// BOTH HEADERS, DISAGREEING. buyerPaymentNetwork decodes the payment header to
// pick which chain we spend FROM (route-execute -> payX402 -> getUpstreamBuyer
// vs getUpstreamBuyerAvm). It used to read x-payment first while settlement
// reads payment-signature, so a buyer could pay on one chain with a valid
// signature and add an unsigned x-payment naming another - funding their
// external purchase from a hot wallet that never received their money, and
// defeating the fail-closed chain-matching rule outright.
{
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const both = {
    header: (n) => ({
      "payment-signature": enc({ network: "eip155:8453" }),
      "x-payment": enc({ network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=" }),
    })[String(n).toLowerCase()],
  };
  const net = buyerPaymentNetwork(both);
  ok(net === "eip155:8453",
    `the SETTLED header decides the spending chain, not an unsigned one (got ${net})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
