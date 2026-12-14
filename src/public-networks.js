// The networks a PUBLIC surface names, and the price facts derived from them.
//
// The configured networks (src/payments.js enabledNetworks), minus any gated
// rail that is not in the live offer, and minus Arc unless it is: Arc is
// configured by its key alone and offered only after its facilitator's
// /supported check, so a key without that check never names it. Operator
// views read the full configured list so a dropped rail stays visible there.
//
// Every machine price surface (/api/pricing, openapi x-payment-info,
// llms.txt, the connector's payment.info) reads a chain's settlement premium
// through this module, so on a boot that offers fewer rails they all name
// the same chains: a premium on a chain the boot does not offer is not quoted
// anywhere, and one on an offered chain is quoted everywhere.
import { enabledNetworks, premiumUsdByNetworkName, premiumClause, offeredNetworkNames, NETWORKS } from "./payments.js";
import { capDropReport, MAX_ACCEPTS_PER_402 } from "./accepts-cap.js";
import { GATED_RAILS, railKey } from "./rails.js";
import { gatedRailOffered } from "./gated-rails.js";

const GATED_NETWORK_NAMES = new Map([...GATED_RAILS.map((r) => [railKey(r), r.caip2]), ["arc", "eip155:5042"]]);

/** The public network names ("base", "optimism", ...), primary first. Once
 *  the paywall's offer is final, a configured network it dropped (a drop
 *  guard: no facilitator URL, nothing advertises it) is not named either. */
export function publicNetworks(network = process.env.NETWORK || "base") {
  const offered = offeredNetworkNames();
  return enabledNetworks(network).filter((n) => (!GATED_NETWORK_NAMES.has(n) || gatedRailOffered(GATED_NETWORK_NAMES.get(n))) && (!offered || offered.includes(n)));
}

/** The primary network a public surface names (/.well-known/x402
 *  primaryNetwork, /api/pricing payment.network, /api/rails primary): the
 *  configured one while offered, else the first network public surfaces list. */
export function publicPrimaryNetwork(network = process.env.NETWORK || "base") {
  const list = publicNetworks(network);
  return list.includes(network) ? network : (list[0] || network);
}

/** { optimism: 0.001, ... } for the offered chains that carry a premium; {} otherwise. */
export function publicPremiumUsdByNetwork() {
  return premiumUsdByNetworkName(undefined, publicNetworks());
}

/** The premium clause for prose, over the offered chains only; "" when none carries one. */
export function publicPremiumClause() {
  return premiumClause(undefined, publicNetworks());
}

// ---- Networks the 16-accept cap leaves out of some 402s ---------------------
//
// A 402 carries at most MAX_ACCEPTS_PER_402 accepts (src/accepts-cap.js); on a
// route whose list is over it, the accepts named in the cap's drop order go
// first, then the tail. The report the paywall computes (capDropReport) says
// which networks some routes' 402 lost entirely: every public list of payable
// networks marks them (capDroppedFields beside `networks`, the sentence in
// prose), and a per-route list leaves them out (publicNetworksForRoute).

/** Public network names the cap removes from at least one route's 402. */
export function publicCapDroppedNetworks() {
  const r = capDropReport();
  if (!r || !(r.networksCut instanceof Map) || !r.networksCut.size) return [];
  return publicNetworks().filter((n) => r.networksCut.has(NETWORKS[n]));
}

/** The networks one route's 402 actually offers: the public list minus any
 *  the cap removed from that route ("POST /api/hash"). */
export function publicNetworksForRoute(route) {
  const cut = capDropReport()?.routeNetworksCut?.get?.(route);
  const list = publicNetworks();
  return Array.isArray(cut) && cut.length ? list.filter((n) => !cut.includes(NETWORKS[n])) : list;
}

/** The note every structured surface carries beside capDroppedNetworks. */
export function capDroppedNote() {
  return `A 402 carries at most ${MAX_ACCEPTS_PER_402} payment options. On routes whose list is longer, the networks named beside this note are left out of the 402; pay on another listed network there. Each route's 402 lists exactly what it accepts.`;
}

/** { capDroppedNetworks, capDroppedNote } while the cap removes a public
 *  network from some route's 402; {} otherwise (the surfaces' earlier shape). */
export function capDroppedFields() {
  const nets = publicCapDroppedNetworks();
  return nets.length ? { capDroppedNetworks: nets, capDroppedNote: capDroppedNote() } : {};
}

/** The prose sentence for markdown and text surfaces, or "". */
export function capDroppedSentence() {
  const nets = publicCapDroppedNetworks();
  if (!nets.length) return "";
  const list = nets.length === 1 ? nets[0] : `${nets.slice(0, -1).join(", ")} and ${nets[nets.length - 1]}`;
  return `A 402 carries at most ${MAX_ACCEPTS_PER_402} payment options, so on routes whose list is longer ${list} ${nets.length === 1 ? "is" : "are"} left out of the 402; pay on another listed network there.`;
}

/** The manifest's capDropped block (/.well-known/x402): the networks above,
 *  and every payment option the cap removes from some route's 402 with
 *  whether it went by the stated drop order or past it. null when none. */
export function capDroppedManifestBlock() {
  const r = capDropReport();
  if (!r || (!r.byOrder.length && !r.tail.length)) return null;
  const nameOf = (caip2) => Object.keys(NETWORKS).find((n) => NETWORKS[n] === caip2) || (String(caip2).startsWith("lnbtc:") ? "lightning" : caip2);
  return {
    networks: publicCapDroppedNetworks(),
    options: [...r.byOrder.map((x) => ({ option: x.key, network: nameOf(x.network), cut: "by-order" })), ...r.tail.map((x) => ({ option: x.key, network: nameOf(x.network), cut: "tail" }))],
    note: capDroppedNote(),
  };
}
