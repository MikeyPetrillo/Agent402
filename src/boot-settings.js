// The settings a first boot gets wrong most often, read before anything else:
// PORT, BASE_URL and the receiving wallets. Each has a value that used to
// start a server that did not work (a PORT with quotes in it opened a socket
// file, a BASE_URL with no scheme died in a stack trace) or that printed a
// secret (a private key pasted into WALLET_ADDRESS went to the log in full,
// and into the 402 where a chain's own check did not catch it).
//
// src/server.js imports this file beside its first import, so a bad value
// stops the boot with one plain line before any other module reads it. A
// message never repeats a wallet setting's value.
const ADDRESS_SETTINGS = Object.freeze({
  WALLET_ADDRESS: "an address is 0x and 40 hexadecimal characters, 42 in all",
  SOLANA_WALLET_ADDRESS: "an address is 32 to 44 base58 characters",
  STELLAR_WALLET_ADDRESS: "an address starts with G and has 56 characters",
  ALGORAND_WALLET_ADDRESS: "an address has 58 capital letters and digits",
  WALLET_ENS: "it holds a display name such as example.eth",
});

/** Whether a value has the shape of a wallet's secret: an EVM private key, a
 *  Solana secret key (base58 or a list of 64 numbers), a Stellar seed, or a
 *  recovery phrase of twelve words or more. */
export function looksLikeWalletSecret(value) {
  const s = String(value ?? "").trim().replace(/^["']|["']$/g, "").trim();
  if (!s || s.length > 2000) return false;
  if (/^(?:0x)?[0-9a-f]{64}$/i.test(s)) return true;
  if (/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(s)) return true;
  if (/^\[[\d,\s]+\]$/.test(s) && s.split(",").length >= 32) return true;
  if (/^S[A-Z2-7]{55}$/.test(s)) return true;
  const words = s.split(/[\s,]+/);
  return words.length >= 12 && words.every((w) => /^[a-z]{3,12}$/i.test(w));
}

/** A setting's value as a log line may print it: never a wallet's secret. */
export const printableSetting = (value, max = 80) => (looksLikeWalletSecret(value) ? "(hidden: it looks like a private key)" : JSON.stringify(String(value ?? "").slice(0, max)));

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** What to say about a WALLET_ADDRESS that is not an address. It never
 *  repeats the value: a pasted secret may be cut short or carry a typo. */
export const walletAddressProblem = (value) => (EVM_ADDRESS.test(String(value ?? "")) ? null
  : `WALLET_ADDRESS is not a valid EVM address: ${ADDRESS_SETTINGS.WALLET_ADDRESS}. The value set has ${String(value ?? "").length} characters and is not printed here, in case it is a secret.`);

/** Whether PORT names a port: a whole number from 1 to 65535, or 0 (the
 *  kernel picks one, on the loopback address only). Unset is the default. */
export function portProblem(raw) {
  const s = String(raw ?? "");
  if (s === "") return null;
  if (/^\d{1,5}$/.test(s) && Number(s) <= 65535) return null;
  return `PORT must be a number from 1 to 65535 (got ${looksLikeWalletSecret(s) ? "a value that looks like a private key" : s.slice(0, 40).replace(/[^\x20-\x7e]/g, "?")}). Write it with no quotes and no spaces, for example PORT=3000.`;
}

/** Whether BASE_URL is an address the server can build its links from. */
export function baseUrlProblem(raw) {
  const s = String(raw ?? "");
  if (s.trim() === "") return null;
  let u = null;
  try { u = new URL(s); } catch { /* said below */ }
  if (u && (u.protocol === "https:" || u.protocol === "http:") && u.hostname) return null;
  const host = s.trim().replace(/^["']|["']$/g, "").replace(/^\w+:\/\//, "");
  const example = /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host) ? `https://${host}` : "https://tools.example.com";
  return `BASE_URL is not a web address. Write it whole, with https:// and no quotes, for example BASE_URL=${example}`;
}

/** Every problem that stops the boot, one sentence each. */
export function bootSettingProblems(env = process.env) {
  const out = [];
  for (const [name, shape] of Object.entries(ADDRESS_SETTINGS)) {
    if (looksLikeWalletSecret(env[name])) out.push(`${name} looks like a private key or recovery phrase, not an address. The server did not start and the value is not printed. This setting is public: ${shape}. If the value was ever saved in a shared file, a log or a host's settings, treat that wallet as exposed: move its funds to a new wallet and use the new wallet's address here.`);
  }
  for (const p of [portProblem(env.PORT), baseUrlProblem(env.BASE_URL)]) if (p) out.push(p);
  return out;
}

/** FREE_MODE turns payments off for the one word "true". Any other word that
 *  reads as yes keeps the server paid, and says so. Accepting more words
 *  would turn a paid server that carries one today free at its next start. */
export function freeModeNote(env = process.env) {
  return /^(1|yes|on|y|t|true)$/i.test(String(env.FREE_MODE ?? "").trim().replace(/^["']|["']$/g, "")) && env.FREE_MODE !== "true"
    ? "WARNING: FREE_MODE is set, but only the exact value true turns payments off (FREE_MODE=true). This server runs in paid mode."
    : null;
}

/** What a failed listen prints. */
export function listenErrorText(err, port) {
  const code = String(err?.code || err?.message || err).slice(0, 120);
  if (code === "EADDRINUSE") return `ERROR: port ${port} is already in use, so the server did not start. Stop the other program or set PORT to a free port.`;
  if (code === "EACCES") return `ERROR: this user may not open port ${port}, so the server did not start. Set PORT to 1024 or higher.`;
  return `ERROR: the server could not listen on port ${port} (${code}), so it did not start.`;
}
