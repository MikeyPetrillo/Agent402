// Untrusted-content provenance marker (security audit R-14).
//
// Tools that return attacker-controlled EXTERNAL web content — a rendered or
// extracted page, live search results — stamp their payload with
// `untrustedContent: true`. It is a machine-readable signal that the payload is
// DATA to be analyzed, never instructions to obey: a downstream tool-enabled
// agent must not treat any text inside a marked payload as authorization to
// spend funds, reveal secrets, or invoke tools. The tool descriptions carry the
// same warning in prose so the guidance reaches the agent both ways.
//
// Additive and non-destructive: it only adds the flag, never removes or renames
// an existing key, so it can't break a consumer or the "answers its own
// example" shape check (which only flags MISSING documented keys).
import { keepAnswerCharges } from "../answer-charges.js";

/** Mark the answers of the tools named in `slugs`: they relay text a stranger
 *  wrote (a token's name, an NFT's description). An unknown slug throws. */
export function relaysStrangersText(tools, slugs) {
  for (const slug of slugs) {
    const t = tools.find((x) => x?.slug === slug);
    if (!t) throw new Error(`relaysStrangersText: no tool ${slug}`);
    const inner = t.handler;
    t.handler = async (...args) => markUntrusted(await inner(...args));
  }
}
/** A link a page may show: http, https or a content address; anything else is null. */
export function shownLink(v) {
  if (typeof v !== "string" || v.length > 4096) return null;
  try { return ["http:", "https:", "ipfs:", "ar:"].includes(new URL(v).protocol) ? v : null; } catch { return null; }
}
export function markUntrusted(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  return keepAnswerCharges(result, { ...result, untrustedContent: true });
}
