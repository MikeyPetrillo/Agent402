#!/usr/bin/env node
// The owner's click for a seller ad's refund (src/seller-ad-refund-click.js),
// run by .github/workflows/seller-ad-refund.yml and by nothing else:
//
//   node scripts/seller-ad-refund.js check   does the code from the mail still stand? sends nothing
//   node scripts/seller-ad-refund.js send    the approved send of that one refund
//
// The run is public. It takes the code alone, reads it from the run's own
// event file so that no step's environment holds it, masks it before it prints
// anything, and prints one fixed sentence: never the code, an ad, a seller, an
// amount, or what the server answered. Why a code sent nothing is mailed by
// the server.
//
// Env: OPERATOR_TOKEN (the job's own token, never the shared one), GITHUB_EVENT_PATH.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readRefundCode, REFUND_CHECK_PATH, REFUND_SEND_PATH } from "../src/seller-ad-refund-click.js";

const TARGET = "https://agent402.tools";
export const SAYS = {
  match: "The code matches its mail. Nothing has been sent. Approve the next job to send the refund.",
  no_match: "The code does not match a refund as its mail described it. Nothing was sent. If it was changed or already sent, a mail says what changed.",
  sent: "Done: the approved refund was sent.",
  pending: "Done: the approved refund was sent, and the card processor has not finished it. The daily mail lists it until it has.",
  not_sent: "Nothing was sent. A mail says why.",
  unconfirmed: "There is no answer yet from the card processor. A mail says what to do. It is safe to run this again with the same code: it never sends twice.",
  bad_code: "That is not a code from the mail: it has 12 letters and digits. Nothing was sent.",
  no_token: { check: "Not set up yet: the secret OPERATOR_TOKEN_AD_REFUND_CHECK is missing. Nothing was sent.", send: "Not set up yet: the secret OPERATOR_TOKEN_AD_REFUND_SEND is missing from the refund-approval environment. Nothing was sent." },
  refused: "The server does not accept this job's token. Nothing was sent. Its entry in OPERATOR_ACTOR_TOKENS is missing, or does not match the secret.",
  busy: "Too many tries. Nothing was sent. Wait a few minutes, then run it again with the same code.",
  unread: { check: "The server could not check the code right now. Nothing was sent. Run it again with the same code.", send: "The server did not confirm the send. It is safe to run this again with the same code: it never sends twice." },
};

/** One job. Resolves { code (0 or 1), says }. */
export async function refundClick({ mode, token, raw, fetchImpl = fetch }) {
  const end = (code, says) => ({ code, says });
  if (mode !== "check" && mode !== "send") return end(1, "usage: check or send");
  if (!token) return end(1, SAYS.no_token[mode]);
  const code = readRefundCode(raw);
  if (!code) return end(1, SAYS.bad_code);
  let r, body;
  try {
    r = await fetchImpl(`${TARGET}${mode === "check" ? REFUND_CHECK_PATH : REFUND_SEND_PATH}`, { method: "POST", redirect: "error", headers: { "X-Operator-Token": token, "content-type": "application/json" }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(90_000) });
    body = await r.json().catch(() => null);
  } catch { return end(1, SAYS.unread[mode]); }
  if (r.status === 404 || r.status === 401 || r.status === 403) return end(1, SAYS.refused);
  if (r.status === 429) return end(1, SAYS.busy);
  if (r.status !== 200) return end(1, SAYS.unread[mode]);
  if (mode === "check") return body?.match === true ? end(0, SAYS.match) : body?.match === false ? end(1, SAYS.no_match) : end(1, SAYS.unread.check);
  const word = ["sent", "pending", "not_sent", "unconfirmed", "no_match"].find((w) => w === body?.result);
  return word ? end(word === "sent" || word === "pending" ? 0 : 1, SAYS[word]) : end(1, SAYS.unread.send);
}
/** The lines that make the runner mask a pasted code, as it was typed and as it is read. */
export function maskLines(raw) {
  const typed = typeof raw === "string" ? raw.replace(/[\r\n]+/g, " ").trim() : "";
  return [...new Set([typed, readRefundCode(typed)])].filter((x) => x && x.length >= 4).map((x) => `::add-mask::${x.replace(/%/g, "%25")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = null;
  try { raw = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))?.inputs?.code ?? null; } catch { /* said as no code */ }
  for (const l of maskLines(raw)) console.log(l);
  refundClick({ mode: process.argv[2], token: String(process.env.OPERATOR_TOKEN || "").trim(), raw })
    .then(({ code, says }) => { console.log(code ? `::error::${says}` : says); process.exitCode = code; }, () => { console.log("::error::The job failed before it could ask the server."); process.exitCode = 1; });
}
