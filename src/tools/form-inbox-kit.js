// form-inbox-kit - `POST /api/form-inbox`: make a form inbox, a POST address
// a static site's form sends to, read back with a private key. The rules
// (fields, refusals, retention, the post route, reads, the sweep) are in
// src/form-inbox.js; this file is the catalog entry and when an inbox is kept.
//
// CREDITS ONLY. An inbox is paid from a prepaid credits key whose record holds
// the signed-in email its digest goes to (`creditsOnly`, read in server.js:
// any other payment is answered with a 402 that offers none, before every
// payment gate, and the route is left out of the x402 offer). No proof-of-work
// tier (src/pow.js WALLET_ONLY_SLUGS) and not in src/free-tier.js.
//
// The inbox outlives the answer, so the slug is in the lasting-effect list
// (src/lasting-effect-slugs.js). KEPT ONLY WHEN THE CALL SETTLES: the handler
// stores the inbox pending and leaves a hook on the request (`req.__onSettled`,
// run once with whether the final response was a settled 200); a settled call
// activates it, any other outcome deletes it, and the sweep removes a pending
// inbox nothing settled.
import { formInboxes, FORM_INBOX_SLUG, FORM_INBOX_DAYS, MAX_FIELDS, MAX_ORIGINS, FIELD_TYPES, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, MAX_POSTS_PER_INBOX } from "../form-inbox.js";
import { formInboxOffered } from "../form-inbox-copy.js";
import { formInboxNotOffered, formInboxEnabled } from "../form-inbox-switch.js";
import { freeModeOn } from "../payer.js";

// The credits record's email for a key id, handed over by server.js.
let emailOfKeyId = async () => null;
export function setFormInboxOwnerEmail(fn) { emailOfKeyId = typeof fn === "function" ? fn : async () => null; }

export const FORM_INBOX_PAYMENT_ERROR = "credits_key_required";
export const FORM_INBOX_PAYMENT_HINT = "A form inbox is paid from a prepaid credits key only: buy credits signed in at /credits/account, then send Authorization: Bearer <credits key>. Its digest goes to that sign-in email.";

const settlesLater = (req) => Boolean(req && typeof req === "object" && req.res && typeof req.res.once === "function");

export function makeFormInboxHandler(deps = {}) {
  const service = deps.service || formInboxes;
  const ownerEmail = deps.emailOfKeyId || ((id) => emailOfKeyId(id));
  return async (input, req) => {
    if (!(deps.enabled || formInboxEnabled)()) throw formInboxNotOffered();
    const owner = req && typeof req === "object" && typeof req.creditsKeyId === "string" ? req.creditsKeyId : null;
    const email = owner ? await ownerEmail(owner) : null;
    if (freeModeOn() && owner === null) {
      // FREE_MODE verifies no payment: only the documentation example is answered.
      const { answer } = await service().create(input, { owner: null, ownerEmail: null });
      return answer;
    }
    const later = settlesLater(req);
    const { answer, settle } = await service().create(input, { owner, ownerEmail: email, pending: later });
    if (answer.registered && later) (req.__onSettled ||= []).push((ok) => settle(ok === true));
    return answer;
  };
}

const example = {
  name: "Contact form",
  fields: [
    { name: "name", type: "text", required: true, maxLength: 200 },
    { name: "email", type: "email", required: true },
    { name: "message", type: "text", required: true, maxLength: 4000 },
  ],
  allowedOrigins: ["https://example.com"],
  redirect: "https://example.com/thanks",
  retentionDays: 30,
};

const def = {
  route: "POST /api/form-inbox",
  name: "Form inbox",
  slug: FORM_INBOX_SLUG,
  category: "web",
  price: "$0.25",
  creditsOnly: true,
  paymentRefusalError: FORM_INBOX_PAYMENT_ERROR,
  paymentRefusalHint: FORM_INBOX_PAYMENT_HINT,
  description: `A POST address for a static site's form, with no server of your own: name the fields to keep and the site origins allowed to post, and get the form's action URL and a private read key. Posts are taken for ${FORM_INBOX_DAYS} days (up to ${MAX_POSTS_PER_INBOX}); each submission is deleted after its retention (${DEFAULT_RETENTION_DAYS} days by default, 1 to ${MAX_RETENTION_DAYS}). Read, filter and export submissions as JSON or CSV with the key, delete one or all, get a daily count by email, and optionally name an https webhook that gets each submission as a signed POST, retried when it gets no 2xx answer. Fields that ask for passwords, card numbers or government id numbers are refused. No post is refused for what it holds: text that looks like a payment card number (passing the Luhn check), a US social security number, a private key (a PEM key, or 64 hex digits or a 64-byte base58 value, transaction hashes and signatures included) or a wallet recovery phrase, in one field or split across fields, is replaced with a marker naming what it looked like, the post is stored, and the visitor's confirmation names what was removed (a redirect adds form_removed=<kinds>). Paid from a prepaid credits key only.`,
  pageSummary: `A form endpoint for a static site: allowed fields and origins in, a POST address and a private read key out. Posts for ${FORM_INBOX_DAYS} days, submissions deleted after their retention, JSON and CSV export, a daily count by email, an optional signed webhook per submission. Fields that ask for passwords, payment card numbers or government id numbers are refused by name; a card number, a US social security number, a private key (64 hex digits or a 64-byte base58 value included) or a recovery phrase in a post, in one field or split across fields, is replaced with a marker and the post stored, never refused. Credits only.`,
  tags: ["form", "contact form", "static site", "inbox", "submissions", "webhook", "csv export"],
  discovery: {
    bodyType: "json",
    inputSchema: {
      type: "object",
      required: ["fields", "allowedOrigins"],
      properties: {
        name: { type: "string", maxLength: 80, description: "A label for the inbox, shown in its digest." },
        fields: {
          type: "array", minItems: 1, maxItems: MAX_FIELDS,
          description: "The form fields to keep; anything else a post carries is dropped.",
          items: {
            type: "object", required: ["name"],
            properties: {
              name: { type: "string", description: "The field's name attribute." },
              type: { type: "string", enum: FIELD_TYPES, default: "text" },
              required: { type: "boolean", default: false },
              maxLength: { type: "integer", minimum: 1, maximum: 5000, default: 1000 },
              options: { type: "array", items: { type: "string" }, description: "The choices of a choice field." },
            },
          },
        },
        allowedOrigins: { type: "array", minItems: 1, maxItems: MAX_ORIGINS, items: { type: "string" }, description: "The https origins whose pages post to the inbox, such as https://example.com." },
        redirect: { type: "string", description: "A page on an allowed origin to send the visitor to after a post." },
        retentionDays: { type: "integer", minimum: 1, maximum: MAX_RETENTION_DAYS, default: DEFAULT_RETENTION_DAYS },
        honeypot: { type: "string", maxLength: 64, default: "_hp", description: "A hidden field a person leaves empty; a post that fills it is answered and not stored." },
        turnstileSecret: { type: "string", maxLength: 200, description: "Your Turnstile widget's secret key, to check each post's bot-check token. Kept encrypted and never shown again." },
        digest: { type: "boolean", default: true, description: "A daily email counting new submissions, to your credits sign-in email." },
        webhookUrl: { type: "string", maxLength: 2048, description: "An https URL that gets a signed POST (event form.submitted) for each stored submission, with the masks applied. The answer shows the signing secret once, beside the read key." },
      },
    },
    input: example,
    example,
  },
  handler: makeFormInboxHandler(),
};

export const FORM_INBOX_TOOLS_ALL = [def];

/** The tools this server lists: none while form inboxes are not offered. */
export function formInboxToolsEnabled(env = process.env) {
  return formInboxOffered(env) ? FORM_INBOX_TOOLS_ALL : [];
}
export { formInboxNotOffered };
