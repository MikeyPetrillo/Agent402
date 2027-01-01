// A purchase whose key mail is not known to have gone: the server stopped
// between saving the balance and mailing its key. The key itself is kept
// nowhere (only its hash is), so the buyer is told once how to get a new one
// from the balance page (src/credits.js keyMailOwed). Names the key id, never
// a key.

import { heldCents } from "./held-cents.js";

/** @param {{ keyId: string, balanceUsd: number, baseUrl: string }} d */
export function buildKeyOnPageEmail({ keyId, balanceUsd, baseUrl }) {
  const page = `${baseUrl}/credits/account`;
  const subject = "Your Agent402 credits are ready: sign in to get your key";
  const lead = `Your payment went through, and your balance is $${heldCents(balanceUsd)} (key id ${keyId}). We could not confirm that our email with your key was sent, so here is how to get one.`;
  const steps = [
    "Sign in to your balance page with this email address:",
    'Within ten minutes, press "Issue a new key" and confirm.',
    "Copy the key right away. It is shown only once.",
  ];
  const app = "If you use Agent402 through our connector in an AI app, you do not need a key. Sign in there with this email address.";
  const have = "If you already have your key, there is nothing to do. Issuing a new one stops the old one at once. Your balance stays the same either way.";
  const help = "Need help? Write to help@agent402.tools.";
  return {
    subject,
    text: `${lead}\n\n1. ${steps[0]} ${page}\n2. ${steps[1]}\n3. ${steps[2]}\n\n${app}\n\n${have}\n\n${help}\n\nAgent402`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;color:#111315"><p>${lead}</p><ol><li>${steps[0]} <a href="${page}">${page}</a></li><li>${steps[1].replace(/"/g, "&quot;")}</li><li>${steps[2]}</li></ol><p>${app}</p><p>${have}</p><p>${help}</p></div>`, // design-tokens: literal (email body)
  };
}
