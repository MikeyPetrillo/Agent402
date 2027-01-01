// `npx agent402-mcp login`: signs in to the credits balance page with the
// six-digit code the service emails, and stores a credits key for that
// balance in this computer's credential store (./key-store.js, the credits
// slot), so no key is copied or pasted and the client config needs no
// AGENT402_CREDITS_KEY. It uses the balance page's own routes:
//
//   POST /credits/account/sign-in        { email }   emails the code
//   POST /credits/account/sign-in/code   { code }    signs this run in
//   GET  /credits/account/session.json               the balances on the email
//   POST /credits/account/new-key        { key }     a new key for one balance
//   POST /credits/account/sign-out
//
// The service keeps no copy of a key it could show again, so the key stored
// here is a NEW key for the balance: the key that balance had stops working
// at once. The command says so and asks first. It never asks for a card (a
// purchase is made in the browser, at /credits) and never prints the key
// unless --show asks for it.
import { configDir } from "./config-dir.js";
import { packageVersion, pasteCommand, serverUrl, storeSettings, serviceUrlSetting } from "./settings.js";
import { keyStoreKind, storeKey, fileReason, removeKeyFile, runCommand, CREDITS_SLOT } from "./key-store.js";

const VERSION = packageVersion();
const DEFAULT_URL = "https://agent402.tools";
const ACCOUNT_PATH = "/credits/account";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_CODE_TRIES = 3;
const MAX_LINE_CHARS = 512;
const KEY_ID_RE = /^[0-9a-f]{12}$/;
const CREDITS_KEY_RE = /^a402_[A-Za-z0-9_-]{32,64}$/;

export const loginUsage = (env = process.env, platform = process.platform) => `Usage: ${pasteCommand("login", { env, platform })} [options]

Signs in with the six-digit code emailed to you and stores a credits key for
your prepaid balance on this computer, so paid tools work with no wallet and
no key to copy. Credits are bought by card in the browser, at
${serverUrl(env)}/credits; this command never asks for a card.

The key it stores is a new key for the balance: the key that balance had
before stops working at once (apps connected through the hosted sign-in keep
working). It asks before doing that. The key is never printed unless you ask.

Options:
  --email <address>   the email the credits were bought with (else it asks)
  --balance <id>      which balance, by its key id, when the email holds several
  --yes               issue the new key without asking
  --show              also print the key, once
  --no-open           never open the browser; print the link instead
  --help, -h          print this and ask for nothing`;

/** Lines from `input`, one at a time; null once the input has ended. */
function lineReader(input) {
  let buf = "", ended = false, waiting = null;
  const take = () => {
    const i = buf.search(/\r?\n/);
    if (i >= 0) { const line = buf.slice(0, i); buf = buf.slice(i).replace(/^\r?\n/, ""); return line; }
    if (ended) { const rest = buf; buf = ""; return rest.length ? rest : null; }
    return undefined;
  };
  const pump = () => { if (!waiting) return; const v = take(); if (v !== undefined) { const w = waiting; waiting = null; input.pause?.(); w(v === null ? null : v.slice(0, MAX_LINE_CHARS)); } };
  input.setEncoding?.("utf8");
  input.on("data", (c) => { buf += String(c); pump(); });
  input.once("end", () => { ended = true; pump(); });
  input.once("error", () => { ended = true; pump(); });
  input.pause?.();
  return () => new Promise((resolve) => { waiting = resolve; const v = take(); if (v !== undefined) { waiting = null; return resolve(v === null ? null : v.slice(0, MAX_LINE_CHARS)); } input.resume?.(); });
}

/** name=value pairs from a response's Set-Cookie headers (an emptied cookie is dropped). */
function cookiesOf(res, jar) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const m = /^\s*([^=;\s]+)=([^;]*)/.exec(line);
    if (!m) continue;
    if (m[2] === "") jar.delete(m[1]); else jar.set(m[1], m[2]);
  }
}
const cookieHeader = (jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

/** The base address, or null when it is one a sign-in must not be sent to (plain http off this computer). */
export function loginBaseOf(env = process.env) {
  let u;
  try { u = new URL(serviceUrlSetting(env)?.value || DEFAULT_URL); } catch { return null; }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  return u.origin;
}

// A balance in whole cents, never more than it holds: $1.996 reads $1.99.
const usd = (n) => `$${(Math.floor((Number(n) || 0) * 100 + 1e-6) / 100).toFixed(2)}`;
const openBalances = (list) => (Array.isArray(list) ? list : []).filter((b) => b && KEY_ID_RE.test(String(b.keyId || "")) && !b.disabled && !b.refund);

/** Open `url` in the default browser; true when a command took it. */
export function openInBrowser(url, { run = runCommand, platform = process.platform } = {}) {
  const r = platform === "darwin" ? run("open", [url]) : platform === "win32" ? run("cmd", ["/c", "start", "", url]) : run("xdg-open", [url]);
  return r.status === 0;
}

function flagsOf(argv) {
  const f = { email: "", balance: "", yes: false, show: false, noOpen: false, bad: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes" || a === "-y") f.yes = true;
    else if (a === "--show") f.show = true;
    else if (a === "--no-open") f.noOpen = true;
    else if (a === "--email" || a === "--balance") { const v = argv[++i]; if (v === undefined) f.bad = `${a} needs a value`; else f[a.slice(2)] = String(v).trim(); }
    else if (a.startsWith("--email=")) f.email = a.slice(8).trim();
    else if (a.startsWith("--balance=")) f.balance = a.slice(10).trim();
    else f.bad = `unknown option ${String(a).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)}`;
  }
  return f;
}

/**
 * Run `login`. Returns the process exit code: 0 once a key is stored, 1 otherwise.
 * @param {{argv?: string[], input?: NodeJS.ReadStream, output?: NodeJS.WriteStream, env?: object, run?: Function, platform?: string, fetchImpl?: Function, open?: Function}} o
 */
export async function runLogin({ argv = [], input = process.stdin, output = process.stdout, env = process.env, run = runCommand, platform = process.platform, fetchImpl = fetch, open = openInBrowser } = {}) {
  const say = (s = "") => output.write(`${s}\n`);
  const f = flagsOf(argv);
  if (f.bad) { say(`${f.bad}.`); say(loginUsage(env, platform)); return 1; }
  const base = loginBaseOf(env);
  if (!base) { say(`${serviceUrlSetting(env)?.name || "The service address"} is not an https address, so the sign-in was not sent to it. Nothing was stored.`); return 1; }
  const dir = configDir({ env, platform });
  let kind = keyStoreKind({ env, platform, run });
  if (kind === "off") { say("AGENT402_KEY_STORE=off turns every key store off, so login has nowhere to keep the key. Unset it and run login again."); return 1; }
  const creditsUrl = `${base}/credits`;
  const balanceUrl = `${base}${ACCOUNT_PATH}`;
  const tty = !!input.isTTY && !!output.isTTY;
  const nextLine = lineReader(input);
  const ask = async (prompt) => { output.write(prompt); const v = await nextLine(); if (!input.isTTY) output.write("\n"); return v == null ? null : v.trim(); };

  const jar = new Map();
  const call = async (method, path, body) => {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: "application/json", Origin: base, "User-Agent": `agent402-mcp/${VERSION} login`, ...(jar.size ? { Cookie: cookieHeader(jar) } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch { return { status: 0, json: {} }; }
    cookiesOf(res, jar);
    let json = {};
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json: json && typeof json === "object" ? json : {}, retryAfter: res.headers.get("retry-after") };
  };
  // A refusal in plain words: the service's own sentence when it sent one.
  const refusal = (r, doing) => {
    if (r.status === 0) return `Could not reach ${base} to ${doing}. Check the connection and run login again.`;
    if (r.status === 404) return `${base} does not offer the credits sign-in right now, so there is nothing to sign in to. Paid tools can still be paid from a wallet (${pasteCommand("wallet new", { env, platform })}).`;
    if (r.status === 429) return `Too many tries from here for now${r.retryAfter ? `; wait about ${Math.max(1, Math.ceil(Number(r.retryAfter) / 60) || 1)} minute(s)` : ""}, then run login again. Nothing was changed.`;
    if (r.status === 503) return `${typeof r.json.error === "string" ? r.json.error : "Signing in is not available right now."} Try again in a moment.`;
    return typeof r.json.error === "string" && r.json.error ? r.json.error : `The service answered ${r.status} when asked to ${doing}.`;
  };
  const signOut = async () => { if (jar.size) await call("POST", `${ACCOUNT_PATH}/sign-out`, {}); };

  say("Agent402 login: sign in with your email and store a credits key here, so paid tools run from your prepaid balance.");
  say("No wallet is needed. Credits are bought by card in the browser; this command never asks for a card.");
  say("");
  const email = f.email || await ask("Email the credits were bought with: ");
  if (!email) { say("No email was entered; nothing was stored."); return 1; }
  const sent = await call("POST", `${ACCOUNT_PATH}/sign-in`, { email });
  if (sent.status !== 200) { say(`${refusal(sent, "send the sign-in code")} Nothing was stored.`); return 1; }
  say(typeof sent.json.message === "string" && sent.json.message ? sent.json.message : "If that address can sign in, a six-digit code is on its way.");

  let signedIn = false;
  for (let i = 0; i < MAX_CODE_TRIES && !signedIn; i++) {
    const code = await ask("Six-digit code from the email: ");
    if (!code) { say("No code was entered; nothing was stored."); return 1; }
    const v = await call("POST", `${ACCOUNT_PATH}/sign-in/code`, { code: code.replace(/\s+/g, "") });
    if (v.status === 200 && v.json.ok === true) { signedIn = true; break; }
    say(refusal(v, "check the code"));
    // The code is spent, expired or locked: a new one has to be asked for.
    if (v.json.restart === true || v.status === 429 || v.status === 503 || v.status === 0 || v.status === 403) { say("Nothing was stored. Run login again for a new code."); return 1; }
  }
  if (!signedIn) { say("Nothing was stored. Run login again for a new code."); return 1; }

  const s = await call("GET", `${ACCOUNT_PATH}/session.json`);
  if (s.status !== 200) { say(`${refusal(s, "read your balances")} Nothing was stored.`); await signOut(); return 1; }
  const open_ = openBalances(s.json.balances);
  const funded = open_.filter((b) => Number(b.balanceUsd) > 0);
  if (!funded.length) {
    say("");
    say(open_.length ? "You are signed in, but the balance on this email holds no credits." : "You are signed in, but no credits balance is on this email yet.");
    say(`Credits are sold by card in the browser, where packs are on sale: ${creditsUrl}`);
    say("Then run login again. No card is asked for here, and nothing was stored.");
    if (tty && !f.noOpen) { try { if (open(creditsUrl, { run, platform })) say("(Opened that page in your browser.)"); } catch { /* the link is printed above */ } }
    await signOut();
    return 1;
  }
  let chosen = null;
  if (f.balance) {
    chosen = funded.find((b) => b.keyId === f.balance) || null;
    if (!chosen) { say(`No open balance with credits has the id ${f.balance.replace(/[^\x20-\x7e]/g, "?").slice(0, 20)} on this email. Balances: ${funded.map((b) => `${b.keyId} (${usd(b.balanceUsd)})`).join(", ")}. Nothing was stored.`); await signOut(); return 1; }
  } else if (funded.length === 1) chosen = funded[0];
  else {
    say("");
    say("This email holds more than one balance:");
    funded.forEach((b, i) => say(`  ${i + 1}. balance ${b.keyId}: ${usd(b.balanceUsd)}${b.starter === true ? " (starter)" : ""}`));
    const pick = await ask(`Which one should this computer pay from? (1-${funded.length}): `);
    const n = Number(pick);
    chosen = Number.isInteger(n) && n >= 1 && n <= funded.length ? funded[n - 1] : funded.find((b) => b.keyId === pick) || null;
    if (!chosen) { say("No balance was picked; nothing was changed or stored. Run login again, or name one with --balance <id>."); await signOut(); return 1; }
  }

  say("");
  say(`Balance ${chosen.keyId} holds ${usd(chosen.balanceUsd)}.`);
  if (!f.yes) {
    say("To store a key here, the service issues a NEW key for this balance, and the key it has now stops working at once wherever it is set.");
    say("The balance, its history and apps connected through the hosted sign-in stay as they are.");
    const yes = await ask("Type yes to issue the new key: ");
    if (!/^y(es)?$/i.test(yes || "")) { say("Nothing was changed: the current key still works, and nothing was stored."); await signOut(); return 1; }
  }
  const issued = await call("POST", `${ACCOUNT_PATH}/new-key`, { key: chosen.keyId });
  const key = issued.status === 200 && typeof issued.json.key === "string" && CREDITS_KEY_RE.test(issued.json.key) ? issued.json.key : null;
  if (!key) {
    say(`${issued.json.status === "sign_in_again" ? "The sign-in is too old to issue a key. Run login again and finish within ten minutes of the code." : refusal(issued, "issue the key")} The current key still works, and nothing was stored.`);
    await signOut();
    return 1;
  }
  let saved = storeKey(key, { kind, dir, run, slot: CREDITS_SLOT, why: fileReason({ env }) });
  if (!saved.stored && kind !== "file") {
    say(`Note: ${saved.reason}; storing it in a file instead.`);
    kind = "file";
    saved = storeKey(key, { kind, dir, run, slot: CREDITS_SLOT, why: fileReason({ env, refused: true }) });
  } else if (saved.stored && kind !== "file") removeKeyFile(dir, CREDITS_SLOT);
  await signOut();
  if (!saved.stored) {
    say(`A new key was issued, but it could not be stored: ${saved.reason}.`);
    if (f.show) { say("Here it is, shown once; set it as AGENT402_CREDITS_KEY:"); say(key); return 1; }
    say("The key was not printed. Run login again with --show to see the next one, or fix the store first; the old key no longer works.");
    return 1;
  }
  say("");
  say(`Stored in ${saved.where}. The key was not printed.`);
  if (saved.warning) say(`Warning: ${saved.warning}.`);
  if (f.show) { say("The key, shown once because --show asked:"); say(key); }
  if (String(env.AGENT402_CREDITS_KEY || "").trim()) say("AGENT402_CREDITS_KEY is set in this environment and is read first; remove it from your client config to use the stored key.");
  const own = Object.entries(storeSettings(env));
  if (own.length) say(`So that the server looks for this key in the same place, put the same setting${own.length > 1 ? "s" : ""} in your MCP client's config (the env of its agent402 entry): ${own.map(([k, v]) => `${k}=${v}`).join(" and ")}.`);
  say("Restart your MCP client. The server reads the stored key whenever AGENT402_CREDITS_KEY is not set; a wallet key, when one is set, pays first.");
  say(`A credits call is charged only when it succeeds. Balance, limits and top-ups: ${balanceUrl}`);
  return 0;
}
