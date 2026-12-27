// Single source of truth for the payment rails Agent402 advertises.
//
// Every public surface (landing pages, FAQ, llms.txt, the /.well-known/x402
// manifest, JSON-LD, the MCP connector's self-description) derives its
// "supported chains" copy from RAILS below — so adding a rail is a one-line
// change here, not a twenty-file sweep, and a page can no longer silently
// advertise a stale chain list. scripts/test-rails.js locks this file against
// src/payments.js: a network added there without a RAILS entry fails CI.
//
// Copy is DERIVED, not hand-written, so the strings can never disagree with
// the data. Keep prose-heavy narrative (guides/blog bodies) as prose — this
// module owns the *claims*, not the storytelling.

import { gatedRailOffered, onGatedRailOffered } from "./gated-rails.js";
import { capDropReport } from "./accepts-cap.js";
import { ALGORAND_MAINNET_CAIP2 } from "./avm-network.js";
import { BNB_CAIP2, bnbToken } from "./bnb-rail.js";

export const RAILS = [
  { name: "Base", asset: "USDC", caip2: "eip155:8453", chainId: 8453, primary: true },
  { name: "Solana", asset: "USDC", caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" },
  { name: "Polygon", asset: "USDC", caip2: "eip155:137", chainId: 137 },
  { name: "Arbitrum One", key: "arbitrum", asset: "USDC", caip2: "eip155:42161", chainId: 42161 },
  { name: "Monad", asset: "USDC", caip2: "eip155:143", chainId: 143 },
  { name: "Celo", asset: "USDC", caip2: "eip155:42220", chainId: 42220 },
  { name: "Arc", asset: "USDC", caip2: "eip155:5042", chainId: 5042 },
  { name: "Ink", asset: "USDC", caip2: "eip155:57073", chainId: 57073 },
  { name: "Stellar", asset: "USDC", caip2: "stellar:pubnet" },
  { name: "Algorand", asset: "USDC", caip2: ALGORAND_MAINNET_CAIP2 },
  { name: "Robinhood Chain", asset: "USDG", caip2: "eip155:4663", chainId: 4663 },
];

// Rails this server no longer offers (owner decision, 2026-12-14): never in a
// 402 or in copy that says what is accepted, whatever PAYMENT_NETWORKS lists
// (src/payments.js RETIRED_PAYMENT_NETWORKS). Kept so a past sale on one of
// them is still named, looked up and refunded (scripts/refund-run.js
// withRetiredRails reads its payTo and USDC here, since the live 402 no
// longer carries them; revenue history).
export const RETIRED_RAILS = Object.freeze([
  { name: "Avalanche C-Chain", key: "avalanche", asset: "USDC", caip2: "eip155:43114", chainId: 43114 },
  { name: "Sei", asset: "USDC", caip2: "eip155:1329", chainId: 1329 },
  { name: "OP Mainnet", key: "optimism", asset: "USDC", caip2: "eip155:10", chainId: 10 },
]);

// How public per-network breakdowns (/revenue, /api/revenue, its daily
// series) show past sales on RETIRED_RAILS: "folded" into one row keyed
// RETIRED_NETWORKS_KEY and named RETIRED_NETWORKS_LABEL (owner decision,
// 2026-12-14), or "own" (each chain its own row, as before). Totals are the
// same either way; operator views keep per-chain detail.
export const RETIRED_RAILS_PRESENTATION = "folded";
export const RETIRED_NETWORKS_KEY = "retired";
export const RETIRED_NETWORKS_LABEL = "Retired networks";
let retiredNames = null;
/** True when a chain key, CAIP-2 id or display name names a retired rail. */
export function isRetiredNetwork(n) {
  retiredNames ||= new Set(RETIRED_RAILS.flatMap((r) => [railKey(r), r.caip2, r.name.toLowerCase()]));
  // A trailing "(...)" qualifier is cut by index, not by a backtracking pattern.
  let s = String(n ?? "").slice(0, 200).trim().toLowerCase();
  const open = s.endsWith(")") ? s.indexOf("(") : -1;
  if (open >= 0) s = s.slice(0, open).trimEnd();
  return retiredNames.has(s);
}
/** The key a public breakdown shows a chain under: RETIRED_NETWORKS_KEY for a
 *  retired rail while folded, else the chain's own key. */
export function publicChainKey(n, presentation = RETIRED_RAILS_PRESENTATION) {
  return presentation === "folded" && isRetiredNetwork(n) ? RETIRED_NETWORKS_KEY : n;
}

// Gated rails (src/gated-rails.js): settleable by src/payments.js but kept out
// of RAILS, the list of rails that have each settled a payment in production.
// A runtime surface lists a gated rail only while it is in the live offer,
// through liveRails(), so a server that leaves it off never counts it. Arc
// and Ink started here and graduated into RAILS once each settled in
// production.
//
// Two separate facts about a gated rail:
//   - counted: the hosted service states it in its chain count and chain list
//     (HOSTED_RAILS below: README, wiki, docs and package text). Set by an
//     owner decision, not by a settlement.
//   - settled in production: the rail's move into RAILS. Until then no text
//     says a payment has settled on it; /status shows its row from the paid
//     canary's own readings and nothing else.
// BNB Chain (src/bnb-rail.js) is counted (owner decision, 2026-12-25) and has
// not graduated: it moves into RAILS once a payment has settled on it.
export const GATED_RAILS = [
  { name: "BNB Chain", asset: bnbToken().symbol, caip2: BNB_CAIP2, chainId: 56, counted: true },
];

// Test seam for the graduation suite (scripts/test-ink-graduation.js): with
// NODE_ENV=test and RAILS_TEST_GRADUATE=<key,...>, each named gated rail is
// moved into RAILS right after Arc, exactly where the graduation edit puts
// it, before any copy below is derived. Never read outside NODE_ENV=test.
if (process.env.NODE_ENV === "test") {
  const keys = String(process.env.RAILS_TEST_GRADUATE || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const key of keys) {
    const i = GATED_RAILS.findIndex((r) => r.name.replace(/ Chain$/, "").toLowerCase().replace(/\s+/g, "") === key);
    if (i < 0) continue;
    const [rail] = GATED_RAILS.splice(i, 1);
    const at = RAILS.findIndex((r) => r.name === "Arc");
    RAILS.splice(at >= 0 ? at + 1 : RAILS.length, 0, rail);
  }
}

// A self-hosted copy accepts its own networks, not the hosted service's: once
// src/server.js names them (setOwnRails), every count and chain list on that
// server is derived from them. Never called on the hosted service, where the
// list stays RAILS whatever one boot could reach.
let ownRails = null;
const TESTNET_NAMES = Object.freeze({
  "eip155:84532": { name: "Base Sepolia", key: "base-sepolia", asset: "USDC", chainId: 84532 },
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": { name: "Solana Devnet", key: "solana-devnet", asset: "USDC" },
});
/** The networks this server takes, as CAIP-2 ids, in order; null for the
 *  hosted list. A network with no name here is shown by its id. */
export function setOwnRails(caip2s) {
  const list = Array.isArray(caip2s) ? [...new Set(caip2s)] : null;
  ownRails = list?.length ? list.map((c) => [...RAILS, ...GATED_RAILS].find((r) => r.caip2 === c)
    || { name: c, asset: "USDC", caip2: c, noPage: true, ...(c.startsWith("eip155:") ? { chainId: Number(c.slice(7)) } : {}), ...(TESTNET_NAMES[c] || {}) }) : null;
  deriveAll();
  for (const fn of ownRailsListeners) fn();
}
const ownRailsListeners = [];
/** Run fn when a self-hosted copy names its own networks. */
export const onOwnRails = (fn) => { ownRailsListeners.push(fn); };
/** Whether this server's own offer leaves a network out (never on the hosted
 *  service, and never before the offer is known). */
export const railNotOffered = (caip2) => ownRails !== null && !ownRails.some((r) => r.caip2 === caip2);

/** Whether this site has a page for the rail (`/base`): a test network and
 *  one with no name here have none, so nothing links it. */
export const railHasPage = (r) => r.noPage !== true;

/** RAILS plus every gated rail that is in the live offer right now. */
export function liveRails() {
  if (ownRails) return ownRails;
  const extra = GATED_RAILS.filter((r) => gatedRailOffered(r.caip2));
  return extra.length ? [...RAILS, ...extra] : RAILS;
}

/** The rails the hosted service states where a request cannot rewrite the
 *  text (README, wiki, docs, package READMEs and manifests): RAILS plus each
 *  counted gated rail. Served copy never reads this: it follows liveRails(),
 *  so a server with a counted rail switched off states its own, smaller
 *  count. scripts/test-chain-list-copy.js and
 *  scripts/test-rail-count-one-source.js hold the static text to this list. */
export function hostedRails() {
  return [...RAILS, ...GATED_RAILS.filter((r) => r.counted)];
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
/** A small count in words ("thirteen"), digits past twenty. */
export const countWord = (n) => COUNT_WORDS[n] || String(n);
/** The live rail count for request-time copy: { n, word, Word, more, moreWord }
 *  ("twelve" chains, "eleven" more), counted from liveRails() at the call. */
export function liveRailCount() {
  const n = liveRails().length;
  const word = countWord(n);
  return { n, word, Word: word.charAt(0).toUpperCase() + word.slice(1), more: n - 1, moreWord: countWord(n - 1) };
}
/** Replace the rail tokens in served copy, from the live offer at the call:
 *  {{railCount}} ("twelve"), {{RailCount}} ("Twelve"), {{railsMore}}
 *  ("eleven"), {{railsMoreThan3}} ("9"), {{usdcRailsAnd}} ("Base, Solana, ...
 *  and Algorand"), {{usdcRailsButBase}} ("Solana, Polygon, ..., Algorand") and
 *  {{gatedRailBullets}} (one markdown bullet per gated rail in the offer),
 *  {{railCountNum}} ("12"), {{railsCountPhrase}} ("USDC or USDG on twelve
 *  chains"), {{railsShort}} (RAILS_SHORT) and {{railsAmp}} (RAILS_AMP). */
export function resolveRailCountTokens(text) {
  const c = liveRailCount();
  const usdc = liveRails().filter((r) => r.asset === "USDC").map((r) => r.name);
  const gated = liveRails().filter((r) => GATED_RAILS.includes(r));
  return String(text)
    .replace(/\{\{railCount\}\}/g, c.word)
    .replace(/\{\{RailCount\}\}/g, c.Word)
    .replace(/\{\{railsMore\}\}/g, c.moreWord)
    .replace(/\{\{railCountNum\}\}/g, String(c.n))
    .replace(/\{\{railsCountPhrase\}\}/g, () => liveRailCopy().count)
    .replace(/\{\{railsShort\}\}/g, () => liveRailCopy().short)
    .replace(/\{\{railsAmp\}\}/g, () => liveRailCopy().amp)
    .replace(/\{\{railsMoreThan3\}\}/g, String(c.n - 3))
    .replace(/\{\{usdcRailsAnd\}\}/g, usdc.length > 1 ? `${usdc.slice(0, -1).join(", ")} and ${usdc.at(-1)}` : usdc.join(""))
    .replace(/\{\{usdcRailsButBase\}\}/g, usdc.filter((n) => n !== "Base").join(", "))
    .replace(/\{\{gatedRailBullets\}\}\n?/g, gated.map((r) => `- **${r.name}**: ${r.asset}, through the facilitator that settles that network.\n`).join(""));
}

// --- the rail copy, derived from one list -------------------------------------
// Every count and every chain list a page, a doc or a manifest prints is one
// of the strings below, derived from one list of rails: the live offer
// (liveRails(): RAILS plus each gated rail the 402 offers right now), the
// list /api/rails and the 402 itself are built from. Until 2.29.15 these were
// derived once, from RAILS, while other pages counted the live offer, so with
// a gated rail on, one page said eleven chains and the next said twelve.
//
// The exports are LIVE BINDINGS: a module that reads RAILS_SHORT while it
// renders gets today's value. They are re-derived when a gated rail joins the
// offer (src/gated-rails.js onGatedRailOffered), so a rail's graduation from
// GATED_RAILS to RAILS changes no page. A module that builds copy once, at
// import, writes a token instead ({{railsShort}}, {{railsCountPhrase}},
// {{railCountNum}}, ...) and resolves it when it serves
// (resolveRailCountTokens). scripts/test-rail-count-one-source.js fails on a
// typed count and on a count read from RAILS.length.
// The same strings for a server with one or two chains, or few that take USDC.
function shortRailCopy(rails) {
  const named = rails.map((r) => `${r.asset} on ${r.name}`);
  const join = (w) => (named.length > 1 ? `${named.slice(0, -1).join(", ")} ${w} ${named.at(-1)}` : named[0] || "no network");
  const count = rails.length === 1 ? named[0] : `${[...new Set(rails.map((r) => r.asset))].join(" or ")} on ${countWord(rails.length)} chains`;
  return { n: rails.length, amp: join("and"), count, countMd: `[${count}](${RAILS_CHAINS_ANCHOR})`, or: join("or"), paren: join("or"), short: join("or") };
}
/** The copy for one list of rails (the static list, or the live offer). */
export function railCopyFor(rails) {
  const usdc = rails.filter((r) => r.asset === "USDC").map((r) => r.name);
  const others = rails.filter((r) => r.asset !== "USDC");
  if (usdc.length < 3 || rails.length < 3) return shortRailCopy(rails);
  const usdcAmp = `${usdc.slice(0, -1).join(", ")} and ${usdc.at(-1)}`;
  const usdcOr = `${usdc.slice(0, -1).join(", ")}, or ${usdc.at(-1)}`;
  const othersDash = others.map((o) => `, or ${o.asset} on ${o.name}`).join("");
  const othersPlus = others.map((o) => `, plus ${o.asset} on ${o.name}`).join("");
  const assets = [...new Set(rails.map((r) => r.asset))];
  const count = `${assets.length > 1 ? `${assets.slice(0, -1).join(", ")} or ${assets.at(-1)}` : assets[0]} on ${countWord(rails.length)} chains`;
  return {
    n: rails.length,
    amp: `USDC on ${usdcAmp}${othersPlus}`,
    count,
    countMd: `[${count}](${RAILS_CHAINS_ANCHOR})`,
    or: `USDC on ${usdcOr}${othersDash}`,
    paren: `USDC on ${usdc[0]} (or ${usdc.slice(1).join(", ")}${othersDash})`,
    short: `USDC on ${usdc[0]} + ${usdc.length - 1} more chains${others.length ? `, or ${others.map((o) => `${o.asset} on ${o.name}`).join(" / ")}` : ""}`,
  };
}
export const RAILS_CHAINS_ANCHOR = "/pricing#chains";
/** The copy for the live offer, at the call. */
export const liveRailCopy = () => railCopyFor(liveRails());

/** "USDC on Base, Solana, Polygon, Arbitrum and Stellar, plus USDG on Robinhood Chain" */
export let RAILS_AMP;
/** "USDC or USDG on thirteen chains": the short form an opening or an aside
 *  uses instead of inlining every chain. The full list lives once on /pricing
 *  (RAILS_CHAINS_ANCHOR); RAILS_COUNT_MD links there from markdown. */
export let RAILS_COUNT;
export let RAILS_COUNT_MD;
/** "USDC on Base, Solana, Polygon, Arbitrum, or Stellar, or USDG on Robinhood Chain" */
export let RAILS_OR;
/** "USDC on Base (or Solana, Polygon, Arbitrum, Stellar, or USDG on Robinhood Chain)":
 *  the "primary chain first" phrasing used in buyer-facing prose. */
export let RAILS_PAREN;
/** "USDC on Base + N more chains, or USDG on Robinhood Chain" - tight UI copy. */
export let RAILS_SHORT;
function deriveRailCopy() {
  const c = liveRailCopy();
  RAILS_AMP = c.amp; RAILS_COUNT = c.count; RAILS_COUNT_MD = c.countMd; RAILS_OR = c.or; RAILS_PAREN = c.paren; RAILS_SHORT = c.short;
}
/** Chain names for the /.well-known/x402 manifest's ecosystem.chains. */
export let RAIL_CHAIN_NAMES;
/** JSON-LD operatingSystem string. */
export let RAILS_OS;
/** Topbar ticker strip: "BASE · SOLANA · POLYGON · ARBITRUM · ROBINHOOD · USDC · USDG".
 *  Chain names shortened (" Chain" dropped) and uppercased for the site chrome. */
export let RAILS_TICKER;
/** Manifest note: settlement summary for discovery agents. */
export let RAILS_NOTE;
// These four follow the live offer too (until 2.29.15 they read the static
// list at import, so the JSON-LD left a gated rail out while the page beside
// it named it).
function deriveRailLists() {
  const rails = liveRails();
  const usdc = rails.filter((r) => r.asset === "USDC").map((r) => r.name);
  const others = rails.filter((r) => r.asset !== "USDC");
  RAIL_CHAIN_NAMES = rails.map((r) => r.name);
  RAILS_OS = rails.map((r) =>
    r.chainId ? `${r.name} (EVM, chain ID ${r.chainId}${r.asset !== "USDC" ? `, ${r.asset}` : ""})` : r.name
  ).join(", ");
  RAILS_TICKER = [...rails.map((r) => r.name.replace(/ Chain$/, "")), ...new Set(rails.map((r) => r.asset))]
    .join(" · ")
    .toUpperCase();
  RAILS_NOTE =
    (usdc.length > 1 ? `x402 settlements use USDC on ${usdc.slice(0, -1).join(", ")}, or ${usdc.at(-1)}` : `x402 settlements use ${rails.filter((r) => r.asset === "USDC").map((r) => `USDC on ${r.name}`).join("")}`) +
    others.map((o) => `, plus ${o.asset} (${o.asset === "USDG" ? "Global Dollar" : o.asset}) on ${o.name}`).join("") +
    ". Gas is sponsored by the facilitator on EVM chains, so callers need only the stablecoin.";
}
function deriveAll() { deriveRailCopy(); deriveRailLists(); }
deriveAll();
onGatedRailOffered(deriveAll);

/** Short display key for a rail: "Robinhood Chain" -> "robinhood". Used for
 *  ?network= query params and CSS-class-safe identifiers. */
// A rail's key (its page slug, network parameter and counter key) is fixed; a
// rail whose display name is the network's full mark ("OP Mainnet") names
// its key explicitly, so a display name never moves a route or a counter.
export const railKey = (r) => r.key || r.name.replace(/ Chain$/, "").toLowerCase().replace(/\s+/g, "");

/** Display name for a chain slug ("robinhood" -> "Robinhood Chain"): the
 *  rail's own name (listed or gated), Tempo (MPP, not an x402 rail), else the
 *  slug capitalized. One map for every page that names a chain by its slug. */
const CHAIN_DISPLAY = new Map([...RAILS, ...GATED_RAILS, ...RETIRED_RAILS, ...Object.values(TESTNET_NAMES)].map((r) => [railKey(r), r.name]).concat([["tempo", "Tempo"], [RETIRED_NETWORKS_KEY, RETIRED_NETWORKS_LABEL]]));
export const chainDisplayName = (slug) => {
  const k = String(slug || "");
  return CHAIN_DISPLAY.get(k) || (k ? k[0].toUpperCase() + k.slice(1) : k);
};

/** True when a route's x402 offer is EVM `exact` only. ONE predicate, read by
 *  src/payments.js acceptsForItem (the live 402) and by every surface that
 *  names the rails a route takes (/openapi.json, /tools/<slug>), so the docs
 *  cannot list a chain the 402 withholds:
 *    - identity-bound routes: the payer is the signed EIP-3009 authorization;
 *    - long-running routes: settlement after a multi-minute run needs the
 *      EIP-3009 validity window;
 *    - a route naming `onlyNetworks`: the handler serves those chains only. */
export function x402EvmOnly(item) {
  return !!(item && (item.identityBound || item.longRunning || (Array.isArray(item.onlyNetworks) && item.onlyNetworks.length)));
}

/** The rails a route's x402 402 can offer, from the live offer (RAILS plus
 *  each gated rail offered now; before PAYMENT_NETWORKS narrows them, exactly
 *  as RAILS_OR does for the whole catalog). Until 2.29.15 this read RAILS, so
 *  a tool page and /openapi.json left out a gated rail its 402 offered. */
export function x402RailsFor(item) {
  const only = Array.isArray(item?.onlyNetworks) && item.onlyNetworks.length ? new Set(item.onlyNetworks) : null;
  // A network the 16-accept cap leaves out of this route's own 402
  // (src/accepts-cap.js, computed by the paywall) is not named for it.
  const cut = typeof item?.route === "string" ? capDropReport()?.routeNetworksCut?.get?.(item.route) : null;
  return liveRails().filter((r) => (!x402EvmOnly(item) || r.caip2.startsWith("eip155:")) && (!only || only.has(r.caip2)) && !(Array.isArray(cut) && cut.includes(r.caip2)));
}

/** RAILS_OR phrasing for one route's own rails, e.g. "USDC on Base, Polygon,
 *  or Optimism, or USDG on Robinhood Chain". Equals RAILS_OR for a route that
 *  takes every rail. */
export function railsOrFor(item) {
  const rails = x402RailsFor(item);
  const u = rails.filter((r) => r.asset === "USDC").map((r) => r.name);
  const o = rails.filter((r) => r.asset !== "USDC").map((r) => `${r.asset} on ${r.name}`);
  const list = u.length <= 1 ? u.join("") : u.length === 2 ? `${u[0]} or ${u[1]}` : `${u.slice(0, -1).join(", ")}, or ${u.at(-1)}`;
  if (!u.length) return o.join(", or ");
  return `USDC on ${list}${o.map((t) => `, or ${t}`).join("")}`;
}
