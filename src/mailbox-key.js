// The mailbox an address reaches, for counting mail sent to it: spellings a
// provider delivers to one inbox (a "+tag" suffix; for Gmail the dots in the
// local part and the googlemail.com domain; a trailing dot on the domain) count as one. Mail still goes to
// the address as typed; this is only the key a per-recipient limit reads.
// The starter balance folds more (src/credits-starter.js starterMailboxKey),
// and the two stay apart on purpose: there a fold too many withholds a gift,
// while here one would let a notice go to an address its owner never proved
// (src/job-notify.js), and the stop list keeps digests of this key, so a
// changed fold would lose stops already made (src/job-notify-stops.js).
// Dependency-free: src/credits-account.js and src/mcp-oauth.js import it.
const GMAIL = new Set(["gmail.com", "googlemail.com"]);

// Characters that render as nothing: format characters (a soft hyphen, the
// zero-width ones), the rest of Unicode's default-ignorable set, and the blank
// braille cell.
const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** `text` without characters that render as nothing. mailboxKey does not call
 *  it (a fold there would let a notice go to an address its owner never
 *  proved); the starter balance and the sign-in address do. */
export const stripInvisible = (text) => String(text ?? "").replace(INVISIBLE_RE, "");

/** The canonical mailbox of `email` (lowercased), or "" for no address. */
export function mailboxKey(email) {
  // Compatibility forms (a full-width letter) and a domain's trailing dots reach the same inbox.
  const s = String(email ?? "").normalize("NFKC").replace(/\u3002/g, ".").trim().toLowerCase().replace(/(?<!\.)\.+$/, "");
  const at = s.lastIndexOf("@");
  if (at <= 0 || at === s.length - 1) return s;
  let local = s.slice(0, at);
  let domain = s.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL.has(domain)) { domain = "gmail.com"; local = local.replace(/\./g, ""); }
  return `${local}@${domain}`;
}
