// What a self-hosted copy still needs before it may take a card payment.
//
// A card buyer pays on the card processor's own page. A report and a monitor
// are started, and a credits key is made, when the processor tells this
// server that the payment went through: a signed webhook, read only with
// STRIPE_WEBHOOK_SECRET set. A copy with the card key and no webhook secret
// answers that message 401, so a buyer whose browser never comes back has paid
// for nothing. Such a copy offers no card purchase until the setting is there.
//
// Credits need more: a mail provider (a buyer signs in with an emailed code)
// and a limits table with the operator's own values in it, not the example's.
//
// On the hosted service every function here answers "nothing missing" and
// reads no setting: a sale there is decided by its own switches alone.
import { isHostedService } from "./operator-identity.js";
import { creditsGuardsUntouched } from "./credits-guards.js";

const set = (env, name) => String(env[name] || "").trim() !== "";

/** Whether the processor's payment messages can be verified. */
export const cardWebhookSet = (env = process.env) => set(env, "STRIPE_WEBHOOK_SECRET") || set(env, "STRIPE_WEBHOOK_SECRET_NEXT");

/** On a copy with a card key: the settings a card purchase still needs. */
export function cardSetupNeeds(env = process.env) {
  if (isHostedService(env.BASE_URL, env) || !set(env, "STRIPE_SECRET_KEY") || cardWebhookSet(env)) return [];
  return ["STRIPE_WEBHOOK_SECRET"];
}

/** Card checkout is held back: the key is set and a purchase could not be delivered. */
export const cardCheckoutHeld = (env = process.env) => cardSetupNeeds(env).length > 0;

/** On a copy: every setting credits sales still need beside CREDITS_SALES and
 *  the table itself, all at once. */
export function creditsSetupNeeds(env = process.env) {
  if (isHostedService(env.BASE_URL, env)) return [];
  return [
    ...(set(env, "STRIPE_SECRET_KEY") ? [] : ["STRIPE_SECRET_KEY"]),
    ...(cardWebhookSet(env) ? [] : ["STRIPE_WEBHOOK_SECRET"]),
    ...(creditsGuardsUntouched(env) ? [`${set(env, "CREDITS_GUARDS_JSON") ? "CREDITS_GUARDS_JSON" : "CREDITS_GUARDS_FILE"} to a table with your own values (it still holds the example's)`] : []),
    ...(set(env, "EMAIL_FROM") ? [] : ["EMAIL_FROM"]),
    ...(set(env, "RESEND_API_KEY") || set(env, "ZEPTOMAIL_TOKEN") ? [] : ["RESEND_API_KEY (or ZEPTOMAIL_TOKEN)"]),
  ];
}
