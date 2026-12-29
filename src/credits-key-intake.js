// The credits key's intake: a key pasted with stray whitespace or quotes
// around it (`Bearer "a402_..."`, `bearer  'a402_...' `) is read as the key it
// holds. One middleware rewrites such an Authorization header to its one
// canonical form, `Bearer a402_<key>`, before any reader sees it (the credits
// gate, the idempotency cache, the refusal record, the region block), so every
// reader judges the same value. Any other header is left exactly as sent.
// A malformed key is answered with the form a key takes, never the value sent.
// Leaf module: no imports from the server.

/** What a credits key looks like, for an answer that refuses a malformed one. */
export const CREDITS_KEY_FORM = "a402_ followed by 32 to 64 letters, digits, hyphens or underscores";
export const MALFORMED_KEY_MESSAGE = `Malformed credits key: a credits key is ${CREDITS_KEY_FORM}, sent as Authorization: Bearer a402_<key>.`;
/** What every refusal of a credits call ends with: the hold is taken only
 *  for a call that runs, so a refused call moved nothing. */
export const CREDITS_NOT_CHARGED_SENTENCE = "Nothing was charged for this call.";
/** Where a signed-in holder adds credits to a balance or issues a new key. */
export const CREDITS_BALANCE_PAGE_PATH = "/credits/account";

// Bearer (any case), then the token: surrounding whitespace and one pair of
// matching quotes (or a stray one on either end) set aside.
const QUOTES = "\"'`“”‘’";
const TRIM = new RegExp(`^[\\s${QUOTES}]+|[\\s${QUOTES}]+$`, "g");
const BEARER = /^\s*bearer\s+([\s\S]*)$/i;

/** The canonical Authorization value for a credits key header, or null when
 *  the header is not a credits key (left as it is). Bounded: a header longer
 *  than 512 characters is never a key and is not read. */
export function canonicalCreditsAuthorization(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  const m = BEARER.exec(value);
  if (!m) return null;
  const token = creditsKeyFromText(m[1]);
  if (!token.startsWith("a402_") || /\s/.test(token)) return null;
  return `Bearer ${token}`;
}

/** A key given as text (a JSON body's `key`): surrounding whitespace and quotes set aside. */
export function creditsKeyFromText(text) {
  return typeof text === "string" && text.length <= 512 ? text.replace(TRIM, "") : "";
}

export function creditsKeyIntake() {
  return (req, _res, next) => {
    const auth = req.headers?.authorization;
    if (typeof auth === "string" && auth.includes("a402_")) {
      const canon = canonicalCreditsAuthorization(auth);
      if (canon && canon !== auth) req.headers.authorization = canon;
    }
    next();
  };
}
/** What a key says once its balance was combined into another one (src/credits-combine.js). */
export const combinedKeyText = (keyId, baseUrl = "") => `This key stopped working because its balance was combined into the balance with key id ${keyId || "shown on your balance page"}. The money is there. Use that balance's key, or sign in at ${baseUrl}${CREDITS_BALANCE_PAGE_PATH} to issue a new key for it.`;
