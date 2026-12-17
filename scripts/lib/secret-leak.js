// Whether a text carries a secret, judged only on forms the secret itself
// produces. A leak check that looks for a short fragment (one byte followed
// by a comma, the first four characters of a key) fails on innocent text that
// happens to hold the fragment, so a random key fails the suite on some runs
// while nothing leaked. Here every form is long enough that only the secret
// writes it: the whole value in each encoding a script would print, and every
// run of MIN_RUN consecutive bytes as a byte list or as hex.
// scripts/test-leak-check-fragments.js holds the suites to this module.

export const MIN_RUN = 8;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes) {
  const b = [...bytes];
  const digits = [];
  for (const byte of b) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) { carry += digits[i] << 8; digits[i] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "";
  for (const byte of b) { if (byte !== 0) break; out += "1"; }
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}

// The strings whose presence in a text means the secret leaked.
export function secretForms(secret) {
  const bytes = typeof secret === "string" ? null : Uint8Array.from(secret);
  if (!bytes) {
    if (secret.length < MIN_RUN * 2) throw new Error(`a secret string shorter than ${MIN_RUN * 2} characters cannot be told from innocent text`);
    return [secret];
  }
  if (bytes.length < MIN_RUN) throw new Error(`a secret of fewer than ${MIN_RUN} bytes cannot be told from innocent text`);
  const buf = Buffer.from(bytes);
  const forms = new Set([JSON.stringify([...bytes]), buf.toString("hex"), buf.toString("base64"), buf.toString("base64url"), base58(bytes)]);
  for (let i = 0; i + MIN_RUN <= bytes.length; i++) {
    const run = [...bytes.subarray(i, i + MIN_RUN)];
    forms.add(run.join(","));
    forms.add(run.join(", "));
    forms.add(buf.subarray(i, i + MIN_RUN).toString("hex"));
  }
  return [...forms];
}

// The forms found in text (empty when nothing leaked). Hex is matched in either case.
export function leakedForms(text, secret) {
  const t = String(text ?? "");
  const lower = t.toLowerCase();
  return secretForms(secret).filter((f) => (/^[0-9a-f]+$/.test(f) ? lower.includes(f) : t.includes(f)));
}

export function leaksSecret(text, secret) {
  return leakedForms(text, secret).length > 0;
}
