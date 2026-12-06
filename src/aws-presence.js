// Where the site says that a buyer can pay on the AWS bill: one switch,
// AWS_MARKETPLACE_LISTING_URL, the public address of the Agent402 listing in
// AWS Marketplace. Unset (or not an https address on aws.amazon.com under
// /marketplace/), or while the /aws gate is off, nothing on the site names
// the listing: /aws/start stays unindexed and unlinked, and every entry point
// below reads null and prints nothing.
//
// Read at render time, so a test can pass `env`. The entry points that read
// it: /aws/start (index, canonical, the listing link), /how-to-pay (a
// section), /pricing (a line), /integrations (the AgentCore row's guide
// link), the homepage (a line under the pay doors), the Docs menu (one row),
// /llms.txt and /llms-full.txt (one line), /openapi.json info.description (one
// sentence) and payment.info (`pay.aws`). scripts/test-aws-presence.js holds
// every one of them to the switch.
//
// AWS's trademark guidelines (aws.amazon.com/trademark-guidelines, sections 5
// and 13): a factual reference in text only, no logo or badge, our own name
// first, and no implied sponsorship; pages that name the marks print
// AWS_MARK_NOTICE (src/mark-notices.js).
import { awsMarketplaceOffered } from "./aws-marketplace-gate.js";

export const AWS_LISTING_URL_VAR = "AWS_MARKETPLACE_LISTING_URL";
export const AWS_GUIDE_PATH = "/aws/start";

/** Why the listing address cannot be used, or "" when it can (or is unset). */
export function awsListingUrlProblem(env = process.env) {
  const raw = String(env[AWS_LISTING_URL_VAR] || "").trim();
  if (!raw) return "";
  let u;
  try { u = new URL(raw); } catch { return `${AWS_LISTING_URL_VAR} is not a URL`; }
  if (u.protocol !== "https:") return `${AWS_LISTING_URL_VAR} must be an https address`;
  if (u.hostname !== "aws.amazon.com" || u.port || u.username || u.password) return `${AWS_LISTING_URL_VAR} must be on aws.amazon.com`;
  if (!/^\/marketplace\/[A-Za-z0-9/_.-]+$/.test(u.pathname) || u.pathname === "/marketplace/") return `${AWS_LISTING_URL_VAR} must be a listing under /marketplace/`;
  if (u.hash) return `${AWS_LISTING_URL_VAR} must not carry a fragment`;
  return "";
}

/** The listing's address, normalized, or null (unset or unusable). */
export function awsListingUrl(env = process.env) {
  const raw = String(env[AWS_LISTING_URL_VAR] || "").trim();
  if (!raw || awsListingUrlProblem(env)) return null;
  return new URL(raw).href;
}

let gateFailed = false;
/** The server marks a gate that could not be built: its guide does not answer, so nothing links it. */
export function noteAwsGateFailed(v = true) { gateFailed = Boolean(v); }

/**
 * Null while the site names no listing. Otherwise the facts every entry point
 * prints: the listing address and the guide's path. `offered` defaults to the
 * gate's own switch (paid mode with its settings present).
 */
export function awsPresence(env = process.env, { offered = awsMarketplaceOffered(env) } = {}) {
  if (gateFailed || !offered) return null;
  const listingUrl = awsListingUrl(env);
  return listingUrl ? { listingUrl, guidePath: AWS_GUIDE_PATH } : null;
}

// The words, one place. Each names our product first and AWS's marks as
// their owner writes them, with a relational phrase (guidelines section 13).
export const AWS_BILL_HEADING = "Pay on your AWS bill";
/** One sentence for a page or a text surface: what it is and where to start. */
export function awsBillSentence(guideUrl) {
  return `Agent402 tools are also sold in AWS Marketplace: an agent on Amazon Bedrock AgentCore pays per call through AgentCore Payments with the AWS Billing connector, and the charges arrive on your AWS bill. Setup guide: ${guideUrl}.`;
}

/** The changelog's switch for an entry about the listing (its `shownWhen`). */
export function awsListingNamed() { return awsPresence() !== null; }
