// What would stop a buyer from paying a listing, read from the payment options
// (accepts) of a pasted manifest, OpenAPI document or 402 answer
// (src/seller-validate.js). A registration lists such a route all the same, so
// these are warnings and never a refusal. Pure: nothing is fetched, and only
// what the text itself shows is said. `stops: true` marks one a stock x402
// buyer cannot pay past.
import { EVM_TOKEN_DOMAINS, USDC_DOMAIN_BY_NETWORK, domainTruthFor, usdcDomainVerdict } from "./evm-usdc-domain.js";
import { isTestnetNetwork } from "./testnet-networks.js";
import { acceptsFromLive402, quoteFromAccepts } from "./x402-live-quote.js";

const MAX_ACCEPTS = 500;
const MAX_NODES = 20_000;
/** Warnings given back, at most; the rest are counted. */
export const MAX_WARNINGS = 25;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/;
const SAFE = (v, n = 80) => String(v).replace(/[^\x20-\x7e]/g, "?").slice(0, n);
const CHAIN_OF = new Map(EVM_TOKEN_DOMAINS.map((r) => [r.network, r.chain]));

// The network names of x402 version 1, and what version 2 calls them: every
// name the stock client knows (held equal to the installed one by
// scripts/test-seller-check-stock-client.js).
const V1_EVM = { ethereum: 1, sepolia: 11155111, abstract: 2741, "abstract-testnet": 11124, "base-sepolia": 84532, base: 8453, "avalanche-fuji": 43113, avalanche: 43114, iotex: 4689, sei: 1329, "sei-testnet": 1328, polygon: 137, "polygon-amoy": 80002, peaq: 3338, story: 1514, educhain: 41923, "skale-base-sepolia": 324705682, megaeth: 4326, monad: 143, "monad-testnet": 10143, stable: 988, "stable-testnet": 2201, celo: 42220, flare: 14, hemi: 43111, "hemi-testnet": 743111 };
const SOLANA_IDS = { solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "solana-testnet": "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z" };
export const V1_NETWORKS = Object.freeze({ ...Object.fromEntries(Object.entries(V1_EVM).map(([k, id]) => [k, `eip155:${id}`])), ...SOLANA_IDS });
const V1_NAME_OF = new Map(Object.entries(V1_NETWORKS).map(([k, v]) => [v, k]));
// USDC where no EVM contract names it: Solana, Algorand, Stellar.
const OTHER_USDC = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "31566704", "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75"]);
const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// The payment schemes a stock buyer signs, and the networks it signs each on.
// Version 1 has "exact" alone.
const SCHEMES = Object.freeze({ exact: /./, upto: /^(eip155|solana):/, "batch-settlement": /^(eip155|solana):/, "auth-capture": /^eip155:/ });
// What a payment address looks like, per network family.
const ADDRESS_FORMATS = [
  [/^eip155:/, "0x and 40 hex characters", "0xYourWalletAddress"],
  [/^solana:/, "32 to 44 letters and digits", "YourSolanaAddress"],
  [/^stellar:/, "G and 55 letters and digits", "GYourStellarAddress"],
  [/^algorand:/, "58 letters and digits", "YOURALGORANDADDRESS"],
];
/** Above this a stock buyer asks its owner first (its default limit per call). */
export const STOCK_BUYER_LIMIT_USD = 1;
/** Above this a price per call is more often a slip than a price. */
const FAR_ABOVE_USD = 100;
const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Every payment option in a document, with the route it sits on (bounded). */
export function acceptsIn(doc) {
  const out = [];
  let nodes = 0;
  const stack = [{ v: doc, where: null }];
  while (stack.length && nodes < MAX_NODES && out.length < MAX_ACCEPTS) {
    const { v, where } = stack.pop();
    nodes++;
    if (!v || typeof v !== "object") continue;
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], where }); continue; }
    const named = [v.resource, v.url, v.path, v.route, v.endpoint].find((x) => typeof x === "string" && x);
    const here = named || where;
    if (Array.isArray(v.accepts)) for (const a of v.accepts) if (a && typeof a === "object" && out.length < MAX_ACCEPTS) out.push({ accept: a, where: here, list: v.accepts });
    for (const [k, child] of Object.entries(v).reverse()) {
      if (k === "accepts" || !child || typeof child !== "object") continue;
      stack.push({ v: child, where: k.startsWith("/") ? k : here });
    }
  }
  return out;
}

/** A price as a number of dollars, or null. */
export const dollarsOf = (p) => { const n = Number(String(p ?? "").replace(/^\$/, "")); return p != null && p !== "" && Number.isFinite(n) ? n : null; };
/** Dollars as a person reads them ("$10,000", "$0.01"). */
export const dollarText = (n) => `$${Number(n).toLocaleString("en-US", { maximumFractionDigits: 8 })}`;
/** What to say of a price above what buyers usually pay, or null. */
function highPrice(usd, unit) {
  if (usd == null || usd <= STOCK_BUYER_LIMIT_USD) return null;
  return usd > FAR_ABOVE_USD ? `is read as ${dollarText(usd)} a call, far above what buyers pay. ${unit}`
    : `is read as ${dollarText(usd)} a call. A stock x402 buyer stops at $${STOCK_BUYER_LIMIT_USD} a call until its owner raises that limit`;
}

/** What a stock buyer's clock arithmetic makes of maxTimeoutSeconds: "ok",
 *  "missing" (it cannot sign) or "expired" (it signs a payment already over). */
function timeoutReading(v) {
  const now = 1_000_000_000;
  const until = String(now + v);
  if (v === undefined || !/^\d+$/.test(until)) return "missing";
  return Number(until) > now ? "ok" : "expired";
}

/** The warnings of one payment option: [{ field, message, stops, confirm? }].
 *  `live`: it is a 402 answer, which a buyer signs as it stands. A manifest's
 *  copy may leave out what only signing needs, so there the same gap is
 *  `confirm`: to be fixed, or seen in the route's own 402.
 *  `version`: the document's x402Version. */
export function acceptWarnings(a, { live = false, version = null } = {}) {
  const out = [];
  const say = (field, message, stops = true) => out.push({ field, message, stops });
  // What a buyer signs with, and a manifest may leave to the 402.
  const need = (field, message) => out.push(live ? { field, message, stops: true } : { field, message: `${message}. Add it here, or confirm that the route's own 402 has it: a buyer cannot pay without it`, stops: false, confirm: true });
  const v1 = Number(version) === 1;
  const v2 = Number(version) === 2 || (!v1 && a.amount != null);
  const raw = typeof a.network === "string" ? a.network : "";
  const written = raw.trim();
  // A version 1 name is right in version 1 only: a stock version 2 buyer finds
  // no signer for it. The rest of the option is read as the chain it means.
  const v1Name = Object.hasOwn(V1_NETWORKS, written) ? V1_NETWORKS[written] : null;
  const network = v1Name || written;
  const evm = /^eip155:\d+$/.test(network), solana = network.startsWith("solana:"), stellar = network.startsWith("stellar:"), algorand = network.startsWith("algorand:");
  const extra = a.extra && typeof a.extra === "object" ? a.extra : {};

  // The scheme, matched letter for letter by the buyer.
  const scheme = typeof a.scheme === "string" ? a.scheme : "";
  if (!scheme.trim()) say("scheme", 'names no payment scheme. A plain price per call is "exact"');
  else if (!Object.hasOwn(SCHEMES, scheme) || (v1 && scheme !== "exact")) say("scheme", `"${SAFE(scheme, 40)}" is not a payment scheme a stock buyer knows${v1 ? " in x402 version 1" : ""}. A plain price per call is "exact"`);
  else if (network && !SCHEMES[scheme].test(network)) say("scheme", `"${scheme}" is not a scheme a stock buyer signs on this network. A plain price per call is "exact"`);

  // The amount: a whole number in the token's smallest unit, under the name
  // the document's version gives it.
  const hasV1Amount = a.maxAmountRequired != null && a.maxAmountRequired !== "", hasAmount = a.amount != null && a.amount !== "";
  const amount = v1 && hasV1Amount ? a.maxAmountRequired : hasAmount ? a.amount : a.maxAmountRequired;
  if (!hasAmount && !hasV1Amount) {
    // A manifest may write a dollar price alone; its 402 may not.
    (live || a.price == null ? say : need)("amount", 'names no price. Add "amount", in the token\'s smallest unit: "10000" is $0.01 in USDC');
  } else if (Number(version) === 2 && !hasAmount) need("maxAmountRequired", 'is the version 1 name. In x402 version 2 write "amount"');
  else if (v1 && !hasV1Amount) need("amount", 'is the version 2 name. In x402 version 1 write "maxAmountRequired"');
  if (hasAmount || hasV1Amount) {
    if (!/^\d+$/.test(String(amount))) say("amount", `"${SAFE(amount, 40)}" is not a whole number. The amount is in the token's smallest unit: "10000" is $0.01 in USDC`);
    else if (/^0+$/.test(String(amount))) say("amount", "is 0, so a buyer pays nothing", stellar);
    else if (stellar && live && typeof amount !== "string") say("amount", 'is a number. Write it in quotes, such as "10000"');
  }
  if (hasAmount && hasV1Amount && String(a.amount) !== String(a.maxAmountRequired)) say("amount", '"amount" and "maxAmountRequired" differ, so the route is listed with no price', false);

  // The network.
  if (!network) say("network", 'names no network. Base is "eip155:8453"');
  else if (raw !== written) say("network", `has a space around it. Write "${SAFE(written, 60)}"`);
  else if (/^\d+$/.test(network)) say("network", `"${SAFE(network, 40)}" is a bare chain id. Write it as "eip155:${SAFE(network, 40)}"`);
  else if (evm && !CHAIN_OF.has(network) && !isTestnetNetwork(network) && !V1_NAME_OF.has(network)) say("network", `"${SAFE(network, 40)}" is not a chain this check knows. If you meant Base, it is "eip155:8453"`, false);
  else if (solana && !V1_NAME_OF.has(network)) say("network", `"${SAFE(network, 60)}" is not a Solana network a stock buyer knows. Solana is "${SOLANA_IDS.solana}"`);

  if (v1Name && v2) say("network", `"${written}" is the version 1 name. In x402 version 2 write "${v1Name}"`);
  else if (v1 && !v1Name && V1_NAME_OF.has(network)) say("network", `"${SAFE(network, 60)}" is the version 2 name. In x402 version 1 write "${V1_NAME_OF.get(network)}"`);
  else if (v1 && !v1Name && /^(eip155|solana):/.test(network)) say("network", `"${SAFE(network, 60)}" is not a network of x402 version 1. Answer in version 2`);
  else if (network && !v1Name && !/^[a-z0-9-]{3,8}:[A-Za-z0-9_-]{1,64}$/.test(network) && !/^\d+$/.test(network)) say("network", `"${SAFE(network, 40)}" is not a network name a stock buyer knows. Base is "eip155:8453"`);

  // Who is paid.
  const payTo = typeof a.payTo === "string" ? a.payTo.trim() : "";
  const asset = typeof a.asset === "string" ? a.asset.trim() : "";
  const format = ADDRESS_FORMATS.find(([re]) => re.test(network)) || (network ? null : ADDRESS_FORMATS[0]);
  if (!payTo) say("payTo", `names no address to pay. Add "payTo": "${format ? format[2] : "<your wallet address>"}"${format ? ` (${format[1]})` : ""}`);
  else if (payTo !== a.payTo) say("payTo", "has a space around it. Remove it");
  else if (evm && !EVM_ADDRESS.test(payTo)) say("payTo", `"${SAFE(payTo, 60)}" is not a wallet address (0x and 40 hex characters)`);
  else if (evm && ZERO_ADDRESS.test(payTo)) say("payTo", "is the zero address, which nobody holds");
  else if (evm && payTo.toLowerCase() === asset.toLowerCase()) say("payTo", "is the token's own contract, not your wallet. Money sent there does not reach you", false);
  else if (solana && !BASE58_KEY.test(payTo)) say("payTo", `"${SAFE(payTo, 60)}" is not a Solana address`);
  else if (stellar && !/^[GCM][A-Z2-7]{55,68}$/.test(payTo)) say("payTo", `"${SAFE(payTo, 80)}" is not a Stellar address`);
  else if (algorand && !/^[A-Z2-7]{58}$/.test(payTo)) say("payTo", `"${SAFE(payTo, 80)}" is not an Algorand address`);

  // The token, and the name its contract signs under.
  const usdc = USDC_DOMAIN_BY_NETWORK[network] || null;
  if (!asset) { if (live || a.price == null) say("asset", `names no token${usdc ? `. USDC on ${usdc.chain} is ${usdc.asset}` : ""}`); }
  else if (evm && !EVM_ADDRESS.test(asset)) say("asset", `"${SAFE(asset, 60)}" is not a token contract address${usdc ? `. USDC on ${usdc.chain} is ${usdc.asset}` : ""}`);
  else if (evm && !domainTruthFor(network, asset)) {
    const other = EVM_TOKEN_DOMAINS.find((r) => r.asset === asset.toLowerCase());
    if (other) say("asset", `is ${other.symbol} on ${other.chain}, not a token on ${CHAIN_OF.get(network) || SAFE(network, 40)}${usdc ? `. USDC on ${usdc.chain} is ${usdc.asset}` : ""}`);
    else if (usdc) say("asset", `is not a token this check knows on ${usdc.chain}, and a stock buyer pays in one it does not know only once its owner allows it. USDC there is ${usdc.asset}`, false);
  } else if (solana && !BASE58_KEY.test(asset)) say("asset", `"${SAFE(asset, 60)}" is not a Solana token address. USDC is ${SOLANA_USDC}`);
  const v = usdcDomainVerdict(a, network);
  const truth = domainTruthFor(network, asset);
  if (v.verdict === "wrong_domain") {
    const byVersion = v.field === "version";
    say(byVersion ? "extra.version" : "extra.name", `"${SAFE((byVersion ? v.advertisedVersion : v.advertisedName) ?? "", 40)}" does not match the token's own contract, so the signature is refused. On ${v.chain} it is "${byVersion ? v.expectedVersion : v.expectedName}"`);
  } else if (v.verdict === "payment_method_unsupported") say("paymentMethod", `"${SAFE(v.paymentMethod, 40)}" asks for a transfer first, which a stock x402 buyer cannot make`);
  // Signed letter for letter: the right name in another case is another name.
  else if (truth && v.verdict !== "gateway_batched" && typeof extra.name === "string" && extra.name.trim() && extra.name !== truth.name) say("extra.name", `"${SAFE(extra.name, 40)}" must be written "${truth.name}", letter for letter, or the signature is refused`);
  // The name and version the token's contract signs under: a stock buyer of an
  // EVM price signs with these and stops when they are missing. A Permit2
  // payment signs under another contract's name.
  const method = extra.assetTransferMethod;
  if (evm && asset && (scheme === "exact" || scheme === "batch-settlement" || scheme === "auth-capture") && v.verdict !== "wrong_domain" && (scheme === "auth-capture" || method == null || method !== "permit2")) {
    const missing = ["name", "version"].filter((k) => !extra[k] || (typeof extra[k] === "string" && !extra[k].trim()));
    if (missing.length) need("extra", `does not give the token's ${missing.join(" and ")}, which a stock buyer signs with. ${truth ? `Write "extra": {"name": "${truth.name}", "version": "${truth.version}"}` : "Write both as the token's contract states them"}`);
  }
  // What each other kind of payment is signed with. The payment middleware
  // fills these in from its facilitator.
  const needs = (keys) => { const gone = keys.filter((k) => extra[k] == null || extra[k] === ""); if (gone.length) need("extra", `does not give ${gone.join(", ")}, which a stock buyer needs for "${scheme}" here. Your payment middleware fills ${gone.length === 1 ? "it" : "them"} in from its facilitator`); };
  if (solana && scheme === "exact") needs(["feePayer"]);
  else if (solana && scheme === "upto") needs(["feePayer", "receiverAuthorizer", "withdrawDelay"]);
  else if (stellar && scheme === "exact") { if (!extra.areFeesSponsored) need("extra", 'does not say "areFeesSponsored": true, which a stock buyer needs here'); }
  else if (evm && scheme === "upto") needs(["facilitatorAddress"]);
  else if ((evm || solana) && scheme === "batch-settlement") needs(["receiverAuthorizer"]);
  else if (evm && scheme === "auth-capture") needs(["captureAuthorizer", "feeRecipient", "captureDeadline", "refundDeadline", "minFeeBps", "maxFeeBps"]);
  if (extra.paymentFlow != null && !["authorization", "upfront", "escrow"].includes(extra.paymentFlow)) say("extra.paymentFlow", `"${SAFE(extra.paymentFlow, 40)}" is not one a stock buyer knows. Leave it out`);

  // How long a signed payment stays good.
  const time = timeoutReading(a.maxTimeoutSeconds);
  if (time !== "ok") {
    const text = time === "expired" ? "leaves no time to pay. 60 is usual" : a.maxTimeoutSeconds === undefined ? 'is missing, so a buyer cannot date the payment. Add "maxTimeoutSeconds": 60' : `"${SAFE(a.maxTimeoutSeconds, 40)}" is not a whole number of seconds. 60 is usual`;
    if (evm) need("maxTimeoutSeconds", text);
    else say("maxTimeoutSeconds", text, false);
  } else if (typeof a.maxTimeoutSeconds !== "number") say("maxTimeoutSeconds", "is text. Write it as a number, with no quotes: 60", false);

  // A price far from what buyers pay is more often a slip than a price.
  const usd = /^\d+$/.test(String(amount ?? "")) ? priceOfOption(a, amount, network) : null;
  const high = highPrice(usd, 'USDC has 6 decimals, not 18: "10000" is $0.01');
  if (high) say("amount", high, false);
  else if (usd != null && usd > 0 && usd < 0.0001) say("amount", `is $${usd.toFixed(6)} in USDC. "10000" is $0.01`, false);
  return out;
}

/** One option's price in dollars, read as the index reads it, or null. */
function priceOfOption(a, amount, network) {
  return quoteFromAccepts([{ ...a, network, amount, maxAmountRequired: undefined }])?.price ?? null;
}

// A stock buyer drops the options it has no signer for, then signs the first
// one left. So an option that fails only at signing (`extra`, an address, the
// timeout) shuts out the ones after it on the same network and scheme, and an
// amount it cannot read at all ends the choice for every option there. Both
// hold for the tokens it knows; any other token it passes over.
const PASSED_OVER = new Set(["scheme", "network", "extra.paymentFlow"]);
/**
 * Whether a stock buyer can pay one of these options, and their warnings.
 * An option no buyer can pay beside one a buyer can is a warning that does
 * not stop.
 * @returns {{ canPay: boolean|null, warnings: object[] }} null: only once what
 *   the document leaves out is confirmed in the route's 402
 */
export function optionsVerdict(accepts, { live = false, version = null } = {}) {
  const read = (Array.isArray(accepts) ? accepts : []).slice(0, MAX_ACCEPTS).filter((a) => a && typeof a === "object").map((a) => {
    const warnings = acceptWarnings(a, { live, version });
    const stops = warnings.filter((w) => w.stops);
    const known = typeof a.asset === "string" && (OTHER_USDC.has(a.asset) || domainTruthFor(V1_NETWORKS[a.network] || a.network, a.asset)?.symbol === "USDC");
    const amount = Number(version) === 1 ? a.maxAmountRequired : a.amount;
    const dear = /^\d+$/.test(String(amount)) && Number(amount) / (String(a.network).startsWith("stellar:") ? 1e7 : 1e6) > STOCK_BUYER_LIMIT_USD;
    return {
      key: `${a.scheme}|${a.network}`, warnings, stopped: stops.length > 0, confirm: warnings.some((w) => w.confirm),
      shuts: stops.length > 0 && known && !dear && !stops.some((w) => PASSED_OVER.has(w.field)),
      ends: live && known && !stops.some((w) => PASSED_OVER.has(w.field)) && !/^-?\d+(?:\.\d*)?$/.test(String(amount)),
    };
  });
  const ended = new Set(read.filter((r) => r.ends).map((r) => r.key)), shut = new Set();
  let canPay = false;
  for (const r of read) {
    if (r.shuts) shut.add(r.key);
    if (r.stopped || shut.has(r.key) || ended.has(r.key)) continue;
    if (!r.confirm) canPay = true;
    else if (canPay === false) canPay = null;
  }
  const many = read.length > 1, warnings = [];
  const seen = new Set();
  read.forEach((r, i) => {
    for (const w of r.warnings) {
      const key = `${w.field}|${w.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push({ ...(many ? { option: i + 1 } : {}), ...w, ...(w.stops && canPay !== false ? { stops: false, message: `${w.message}. ${r.shuts || r.ends ? "A buyer that knows both options may stop here, so fix it or take it out" : "Buyers can use your other option until you fix it"}` } : {}) });
    }
  });
  if (canPay === false && read.some((r) => !r.stopped)) warnings.push({ field: "accepts", message: "lists an option buyers cannot pay ahead of the good one, and a stock buyer takes the first it knows. Fix it, or remove it", stops: true });
  return { canPay, warnings };
}

/** The warnings of a pasted document, each named by its route, the same one
 *  said once, and whether buyers can pay what it lists: false when a route has
 *  no option they can pay, null when that rests on the route's own 402. */
export function documentVerdict(doc) {
  const seen = new Set(), warnings = [];
  const version = doc && typeof doc === "object" ? doc.x402Version ?? null : null;
  const add = (where, w) => {
    const key = `${where}|${w.field}|${w.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    warnings.push({ ...(where ? { route: SAFE(where, 200) } : {}), ...w });
  };
  const lists = new Map(), verdicts = [];
  for (const { where, list } of acceptsIn(doc)) if (!lists.has(list)) lists.set(list, where);
  for (const [list, where] of lists) {
    const w = addressWarning(where);
    if (w) add(where, w);
    const v = optionsVerdict(list, { version });
    for (const x of v.warnings) add(where, x);
    verdicts.push(v.canPay);
  }
  const canPay = verdicts.includes(false) ? false : !verdicts.length || verdicts.includes(null) ? null : true;
  return { warnings, canPay };
}

/** A route address the crawler or a buyer would read as another address. */
function addressWarning(where) {
  const s = String(where || "").trim();
  if (/^http:\/\//i.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(s)) return { field: "resource", message: "is an http address. A registration takes https only", stops: false };
  if (/^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,5}(:\d{1,5})?\//i.test(s)) return { field: "resource", message: `has no https:// in front, so it is read as a path on your own site. Write https://${SAFE(s, 200)}`, stops: false };
  return null;
}

/** Listed rows a buyer or the router cannot call as they are written.
 *  `prices`: the rows' prices were written in dollars (no payment options to
 *  read them from), so a far too high one is named here. */
export function rowWarnings(rows, { prices = false, unpricedOf = rows } = {}) {
  const out = [];
  if (prices) for (const t of Array.isArray(rows) ? rows : []) {
    const m = highPrice(dollarsOf(t?.price), 'A price here is in dollars: "0.01" is one cent');
    if (m) out.push({ route: SAFE(t.route, 200), field: "price", message: m, stops: false });
  }
  for (const t of Array.isArray(rows) ? rows : []) {
    const route = typeof t?.route === "string" ? t.route : "";
    if (/\{[^{}/]{1,80}\}|\/:[A-Za-z_]/.test(route)) out.push({ route: SAFE(route, 200), field: "route", message: "holds a placeholder. It is listed, and the router does not buy from it, because it cannot fill the placeholder. Take the value in the body or the query instead", stops: false });
  }
  const unpriced = (Array.isArray(unpricedOf) ? unpricedOf : []).filter((t) => t?.price == null || t.price === "").length;
  if (unpriced) out.push({ field: "accepts", message: `gives no price this check can read for ${unpriced === 1 ? "one route" : `${unpriced} routes`}. The price is then read from the route's own 402, so paste that 402 here too`, stops: false });
  return out;
}

/** A 402 answer pasted where a manifest belongs. */
export function looksLike402Body(doc) {
  return Boolean(doc && typeof doc === "object" && Array.isArray(doc.accepts) && doc.accepts.length
    && !["tools", "resources", "endpoints", "services", "items", "resourceCatalog"].some((k) => Array.isArray(doc[k])));
}

// The PAYMENT-REQUIRED header a stock buyer decodes: plain base64, never the
// URL-safe alphabet.
const PLAIN_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** What a stock buyer reads first in a 402, before any option: where the
 *  answer sits, its version, and the list's name. */
function shapeWarnings(header, body, headersKnown) {
  const out = [];
  const say = (field, message) => out.push({ field, message, stops: true });
  let top = body;
  if (header) {
    let read = null;
    if (PLAIN_BASE64.test(header)) { try { read = JSON.parse(Buffer.from(header, "base64").toString("utf8")); } catch { /* not JSON */ } }
    if (!read || typeof read !== "object") { say("PAYMENT-REQUIRED", "is not base64 JSON, so a buyer stops there. Encode the whole answer as standard base64"); return { version: null, warnings: out }; }
    top = read;
  }
  const version = top?.x402Version;
  if (version == null) say("x402Version", 'is missing, and a stock buyer reads it first. Add "x402Version": 2 beside accepts');
  else if (version !== 1 && version !== 2) say("x402Version", `is ${typeof version === "string" ? `the text "${version.slice(0, 20)}"` : String(JSON.stringify(version)).slice(0, 20)}. Write the number 2`);
  if (!Array.isArray(top?.accepts)) say("accepts", 'is not at the top of the answer, where a stock buyer looks for it. Put your payment options in a list named "accepts" beside x402Version');
  if (!header && headersKnown && version === 2) say("PAYMENT-REQUIRED", "is not among the headers. In x402 version 2 a buyer reads the answer from that header, as base64 JSON, and not from the body");
  return { version: version === 1 || version === 2 ? version : Number(version) === 1 || Number(version) === 2 ? Number(version) : null, warnings: out, bodyOnly: !header && !headersKnown && version === 2 };
}

/**
 * Whether a stock buyer can pay one 402 as it was answered, and what stops it:
 * the one judgment of the free seller checks, x402-audit and
 * seller-payability, so no two of them can disagree.
 * @param {{ header?: string, body?: object, headersKnown?: boolean }} answer
 *   the PAYMENT-REQUIRED header, the parsed body, and whether the answer's
 *   headers were seen (so a missing one is known to be missing)
 */
export function live402Verdict({ header, body, headersKnown = false } = {}) {
  let accepts = null;
  try { accepts = acceptsFromLive402({ header, body }); } catch { /* unreadable */ }
  const shape = shapeWarnings(header, body, headersKnown);
  const read = optionsVerdict(accepts, { live: true, version: shape.version });
  return { canPay: shape.warnings.length ? false : read.canPay, warnings: [...shape.warnings, ...read.warnings], bodyOnly: shape.bodyOnly === true };
}
