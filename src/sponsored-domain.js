// A sponsored campaign's domain check: the advertiser publishes the
// campaign's record (src/sponsored-listing.js `verification.record`) as a
// DNS TXT record on its domain, and the operator's verify reads it here
// before the campaign starts. One bounded lookup; nothing is stored here.
import { resolveTxt as dnsResolveTxt } from "node:dns/promises";

export const VERIFY_TIMEOUT_MS = 5_000;

/** True when `domain` publishes `record` as one of its TXT records. */
export async function domainPublishesRecord(domain, record, { resolveTxt = dnsResolveTxt, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  if (typeof domain !== "string" || !domain || typeof record !== "string" || !record) return false;
  let timer;
  try {
    const rows = await Promise.race([
      resolveTxt(domain),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), timeoutMs); }),
    ]);
    // A long TXT record arrives in 255-byte strings: each record is their join.
    return Array.isArray(rows) && rows.some((parts) => (Array.isArray(parts) ? parts.join("") : String(parts)).trim() === record);
  } catch { return false; } finally { clearTimeout(timer); }
}
