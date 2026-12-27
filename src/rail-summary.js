// One summary of every payment rail: on, or off with the names of the
// settings that turn it on. Printed once at boot (railSummaryLines) and
// mirrored on /api/rails (railsNotOffered): the public answer says "not
// offered on this server" for a rail that is off, and only the operator's
// view adds which settings are missing, since that reads this server's
// configuration. Names of variables only, never a value.
//
// Each rail's own module decides whether it is configured; this file only
// asks them, so the summary cannot drift from the switches themselves. It
// reads configuration, not live state: a configured rail a facilitator stops
// confirming is still "on" here and is reported by /api/rails' own fields.
// The boot summary is the exception: the server hands railSummaryLines what
// its payment layer offers (`offers`), so a switch that is set while its rail
// has no network on this server prints "set, but not offered" with the reason.
import { RAIL_SWITCHES, RAIL_NOT_OFFERED } from "./rail-switches.js";
import { bnbRailRefusal } from "./bnb-rail.js";
import { gatewayNanopaymentsEnabled } from "./gateway-nanopayments.js";
import { batchSettlementRequested, batchStoreMode } from "./batch-settlement.js";
import { mppSessionsRefusal } from "./mpp-sessions.js";
import { mppLightningMissing, x402LnbtcMissing, l402Missing } from "./lightning-config.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { creditsGuardsNeed } from "./credits-guards.js";
import { cardSetupNeeds, cardWebhookSet, creditsSetupNeeds } from "./card-setup.js";

const set = (env, name) => String(env[name] || "").trim() !== "";
const lacking = (env, names) => names.filter((n) => !set(env, n));
const freeMode = (env) => env.FREE_MODE === "true";

// id -> the names of what the rail still needs ([] = on). An entry may carry
// "=on" or a short qualifier after the name, as the Lightning lines do.
const MISSING = {
  x402: (env) => [...lacking(env, ["WALLET_ADDRESS"]), ...(set(env, "FACILITATOR_URL") || (set(env, "CDP_API_KEY_ID") && set(env, "CDP_API_KEY_SECRET")) || String(env.NETWORK || "").trim() === "base-sepolia" ? [] : ["CDP_API_KEY_ID and CDP_API_KEY_SECRET (or FACILITATOR_URL)"])],
  pow: () => [],
  bnb: (env) => { const why = bnbRailRefusal(env); return why === null ? [] : why === "off" ? ["BNB_RAIL=on", ...lacking(env, ["BNB_PAYMENT_TOKENS"])] : ["BNB_PAYMENT_TOKENS"]; },
  "gateway-batched": (env) => (gatewayNanopaymentsEnabled(env) ? [] : ["GATEWAY_NANOPAYMENTS=on"]),
  "batch-settlement": (env) => [...(batchSettlementRequested(env) ? [] : ["X402_BATCH_SETTLEMENT_NETWORKS"]), ...(batchStoreMode(env) ? [] : ["REDIS_URL"])],
  mpp: (env) => lacking(env, ["MPP_SECRET_KEY"]),
  tempo: (env) => [...lacking(env, ["MPP_SECRET_KEY"]), ...(set(env, "TEMPO_API_KEY") || String(env.TEMPO_RELAY || "").trim().toLowerCase() === "off" ? [] : ["TEMPO_API_KEY"]), ...(set(env, "TEMPO_RECIPIENT_ADDRESS") || set(env, "WALLET_ADDRESS") ? [] : ["TEMPO_RECIPIENT_ADDRESS"])],
  "mpp-sessions": (env) => {
    const why = mppSessionsRefusal(env);
    if (why === null) return [];
    if (why === "off") return ["TEMPO_SESSION_OPERATOR_KEY", ...lacking(env, ["MPP_SECRET_KEY"]), ...(set(env, "STATE_DATABASE_URL") || set(env, "REDIS_URL") ? [] : ["STATE_DATABASE_URL"])];
    // The module's own reason names settings, never a value (src/mpp-sessions.js).
    return [why];
  },
  "lightning-mpp": (env) => mppLightningMissing(env),
  "lightning-lnbtc": (env) => x402LnbtcMissing(env),
  "lightning-l402": (env) => l402Missing(env),
  // On a self-hosted copy a checkout with no webhook secret is not offered: a paid order would not be delivered (src/card-setup.js).
  cards: (env) => [...lacking(env, ["STRIPE_SECRET_KEY"]), ...(set(env, "STRIPE_SECRET_KEY") ? cardSetupNeeds(env) : cardWebhookSet(env) ? [] : ["STRIPE_WEBHOOK_SECRET"])],
  credits: (env) => {
    const guards = creditsGuardsNeed(env);
    const needs = [...(/^(1|true|on|yes)$/i.test(String(env.CREDITS_SALES || "").trim()) ? [] : ["CREDITS_SALES=on"]), ...new Set([...lacking(env, ["STRIPE_SECRET_KEY"]), ...(guards ? [guards] : []), ...creditsSetupNeeds(env)])];
    // Every setting is there and nothing is sold: the service is winding down.
    return needs.length || env !== process.env || creditsSalesEnabled() ? needs : ["the wind-down switch off"];
  },
};
// A rail that is on and still cannot serve a new buyer: what is missing.
const HINDERED = {
  cards: (env) => (cardWebhookSet(env) ? "" : "a payment is not confirmed to this server: set STRIPE_WEBHOOK_SECRET"),
  credits: (env) => (set(env, "EMAIL_FROM") && (set(env, "RESEND_API_KEY") || set(env, "ZEPTOMAIL_TOKEN")) ? "" : `no buyer can sign in: set ${[...lacking(env, ["EMAIL_FROM"]), ...(set(env, "RESEND_API_KEY") || set(env, "ZEPTOMAIL_TOKEN") ? [] : ["RESEND_API_KEY (or ZEPTOMAIL_TOKEN)"])].join(" and ")} to send the sign-in code`),
};

/** Every rail: { id, name, on, needs } with `needs` the names still missing. */
export function railSummary(env = process.env) {
  const free = freeMode(env);
  return RAIL_SWITCHES.map((r) => {
    let needs;
    try { needs = MISSING[r.id](env); } catch { needs = r.variables.slice(0, 1); }
    // FREE_MODE mounts no payment gate, so no rail is on whatever else is set.
    if (free) needs = ["FREE_MODE unset (FREE_MODE=true takes no payment)", ...needs];
    return { id: r.id, name: r.name, on: needs.length === 0, needs, quietWhenOff: r.quietWhenOff === true, hindered: needs.length === 0 ? HINDERED[r.id]?.(env) || "" : "" };
  });
}

/** What the server really offers for a rail whose settings are complete, from
 *  the running payment layer (the caller passes it; this module reads only
 *  configuration): id -> { offered: boolean, detail: string, why: string }.
 *  `detail` says where it is offered ("on 1 network: base-sepolia"), `why`
 *  says why not when the settings are there and nothing is offered. */
function offerWords(r, offers) {
  const o = offers && offers[r.id];
  if (!o) return r.hindered ? `on, but ${r.hindered}` : "on";
  if (o.offered) return o.detail ? `offered ${o.detail}` : "offered";
  return `set, but not offered${o.why ? `: ${o.why}` : ""}`;
}

/** The boot summary, one line per rail under one heading. With `offers` (the
 *  live facts for the rails the payment layer reports on), a rail whose
 *  settings are complete reads "offered on N networks" or "set, but not
 *  offered: <why>" instead of a bare "on", so the summary says what a buyer's
 *  402 carries and not only which switches are set. */
export function railSummaryLines(env = process.env, { offers = null } = {}) {
  const rows = railSummary(env);
  const on = rows.filter((r) => r.on).length;
  const idle = offers ? rows.filter((r) => r.on && offers[r.id] && !offers[r.id].offered).length : 0;
  const free = freeMode(env);
  const off = (r) => {
    const needs = free ? r.needs.slice(1) : r.needs;
    if (!free) return `off (set ${needs.join(", ")} to turn it on)`;
    return needs.length ? `off (unset FREE_MODE and set ${needs.join(", ")} to turn it on)` : "off (unset FREE_MODE to turn it on)";
  };
  return [
    `[rails] payment rails: ${on - idle} on, ${idle ? `${idle} set but not offered, ` : ""}${rows.length - on} off${free ? " (FREE_MODE=true: every tool answers without payment)" : ""}`,
    ...rows.map((r) => `[rails]   ${r.name}: ${r.on ? offerWords(r, offers) : off(r)}`),
  ];
}

/** The rails that are off, for /api/rails. The public form carries the rail
 *  and the fixed words; `operator` adds the names of what is missing, and the
 *  rails no public answer names while off (src/rail-switches.js quietWhenOff). */
export function railsNotOffered(env = process.env, { operator = false } = {}) {
  return railSummary(env).filter((r) => !r.on && (operator || !r.quietWhenOff)).map((r) => ({
    rail: r.id, name: r.name, status: RAIL_NOT_OFFERED,
    ...(operator ? { needs: r.needs } : {}),
  }));
}

export { RAIL_SWITCHES, RAIL_NOT_OFFERED };
