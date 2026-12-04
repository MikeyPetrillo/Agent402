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

/** Mark every answer of a kit that relays text strangers wrote (a token's name,
 *  an attestation, a contract's source). `except`: tools whose answers hold no
 *  such text; an unknown slug there throws. */
export function relaysStrangersText(tools, { except = [] } = {}) {
  for (const slug of except) if (!tools.some((t) => t?.slug === slug)) throw new Error(`relaysStrangersText: no tool ${slug}`);
  for (const t of tools) {
    if (except.includes(t.slug)) continue;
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
