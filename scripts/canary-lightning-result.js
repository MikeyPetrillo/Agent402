// The paid canary's Lightning leg, as the canary's buy job sees it: the leg
// runs in a job of its own on its own runner (.github/workflows/paid-canary.yml,
// job lightning-leg), whose environment holds the canary's Lightning seed and
// network, the target and the heartbeat tokens, and no other secret. That job
// hands one result line to the buy job as a job output; the buy job, which
// holds every other canary key, writes it to a file and reads that line here,
// and never installs or loads the wallet SDK.
//
// The heartbeat tokens are made from POW_SECRET in a job of their own
// (lightning-tokens) that installs nothing, and reach the leg's job sealed
// with a key derived from the leg's own seed, so the run's log and its job
// outputs never carry a usable token. This module imports node built-ins
// only, so the jobs that read POW_SECRET or the result load no outside code.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LIGHTNING_LEG_PATH = "/api/x402-trending";
/** The leg's job pays up to three calls (MPP, x402 lnbtc, L402) in one child. */
export const LIGHTNING_LEG_TIMEOUT_MS = 300_000;
export const LIGHTNING_RESULT_PREFIX = "LIGHTNING_LEG_RESULT ";
/** How far ahead the sealed tokens reach: they are made before the leg's job
 *  starts, so they cover that whole job (its timeout-minutes, held to this in
 *  scripts/test-lightning-units.js) and not only the leg's own deadline. */
export const LIGHTNING_TOKENS_HORIZON_MS = 15 * 60_000;

/** The heartbeat marker (src/pow.js) for each minute from now to the leg's
 *  deadline: each one names a minute, not the secret it is made from. */
export function heartbeatTokensFor(secret, timeoutMs = LIGHTNING_LEG_TIMEOUT_MS, now = Date.now()) {
  const out = {};
  if (!secret) return out;
  const first = Math.floor(now / 60_000);
  for (let m = first; m <= first + Math.ceil(timeoutMs / 60_000) + 1; m++) out[m] = createHmac("sha256", secret).update(`heartbeat:${m}`).digest("base64url").slice(0, 32);
  return out;
}

const SEAL_INFO = "agent402-canary-lightning-heartbeat-v1";
const sealKey = (mnemonic) => Buffer.from(hkdfSync("sha256", Buffer.from(String(mnemonic).trim().split(/\s+/).join(" "), "utf8"), Buffer.alloc(0), SEAL_INFO, 32));

/** The tokens sealed (AES-256-GCM) under a key derived from the leg's seed:
 *  only a holder of the seed can read them. No seed, nothing to seal. */
export function sealHeartbeatTokens(tokens, mnemonic) {
  if (!String(mnemonic || "").trim()) return "";
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", sealKey(mnemonic), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(tokens || {}), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}

/** The tokens a seal holds, or none when it is empty, altered or sealed under
 *  another seed (the leg then runs without them, as it does when the tokens job fails). */
export function unsealHeartbeatTokens(sealed, mnemonic) {
  try {
    const raw = Buffer.from(String(sealed || ""), "base64url");
    if (raw.length < 29 || !String(mnemonic || "").trim()) return {};
    const d = createDecipheriv("aes-256-gcm", sealKey(mnemonic), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const out = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
    return out && typeof out === "object" && !Array.isArray(out) ? out : {};
  } catch { return {}; }
}

/** The leg's result line, written in the leg's job. */
export function writeLightningLegResult(file, res) {
  writeFileSync(file, `${LIGHTNING_RESULT_PREFIX}${JSON.stringify(res)}\n`, { mode: 0o600 });
}

/**
 * The leg's result ({ kind, detail, ... }) as its step wrote it. With no file
 * named (a run outside the workflow) the leg is a skip, as a run with no
 * canary wallet is. A named file that is missing, or that holds no result,
 * throws, as the leg's own errors do: the canary records it as errored.
 */
export function readLightningLegResult(file) {
  if (!file) return { kind: "skip", detail: "the Lightning leg runs in a workflow job of its own; no result file is named (LIGHTNING_LEG_RESULT_FILE)" };
  if (!existsSync(file)) throw new Error("the lightning leg's job ended without a result");
  const line = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith(LIGHTNING_RESULT_PREFIX)).pop();
  let res = null;
  try { res = line ? JSON.parse(line.slice(LIGHTNING_RESULT_PREFIX.length)) : null; } catch { res = null; }
  if (res?.error) throw new Error(String(res.error));
  if (!res || typeof res.kind !== "string") throw new Error("the lightning leg's job ended without a result");
  return res;
}

// `node scripts/canary-lightning-result.js seal <file>`: the heartbeat tokens
// for the leg's minutes, from POW_SECRET, sealed under the leg's seed
// (LIGHTNING_CANARY_MNEMONIC) and appended to <file> ($GITHUB_OUTPUT) as
// `sealed=...`. Run by the lightning-tokens job, which installs nothing.
//
// `node scripts/canary-lightning-result.js unseal <file>`: the tokens a seal
// (LIGHTNING_HEARTBEAT_SEALED) holds, opened with the leg's seed and written
// to <file> for the leg (LIGHTNING_LEG_HEARTBEAT_FILE).
const cli = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] ? process.argv[2] : null;
if (cli === "seal" || cli === "unseal") {
  const file = process.argv[3];
  if (!file) { console.error(`usage: node scripts/canary-lightning-result.js ${cli} <file>`); process.exit(2); }
  const mnemonic = String(process.env.LIGHTNING_CANARY_MNEMONIC || "");
  if (cli === "seal") {
    const tokens = heartbeatTokensFor(String(process.env.POW_SECRET || "").trim(), LIGHTNING_TOKENS_HORIZON_MS);
    const sealed = Object.keys(tokens).length ? sealHeartbeatTokens(tokens, mnemonic) : "";
    appendFileSync(file, `sealed=${sealed}\n`);
    console.log(sealed ? `heartbeat tokens for the Lightning leg: ${Object.keys(tokens).length} minutes, sealed` : "no heartbeat tokens sealed (no POW_SECRET or no Lightning seed)");
  } else {
    const tokens = unsealHeartbeatTokens(process.env.LIGHTNING_HEARTBEAT_SEALED, mnemonic);
    writeFileSync(file, JSON.stringify(tokens), { mode: 0o600 });
    console.log(`heartbeat tokens for the Lightning leg: ${Object.keys(tokens).length} minutes`);
  }
}
