// GET /demo.js: the runnable buyer demo (scripts/demo-payment.js). The hosted
// service sends the file as it is. A self-hosted copy sends it pointed at
// itself: the server it calls when TARGET_URL is unset, and the one address
// its wallet mode pays, are this server's own. Any other origin is still
// refused before a key is read for signing (unless the person running it sets
// ALLOW_EXTERNAL_PAID_TARGET=1), the hosted service included, and the demo's
// spend cap is unchanged.
import { readFileSync } from "node:fs";
import { isHostedService } from "./operator-identity.js";
import { ownSiteWords } from "./own-copy.js";

const SOURCE = new URL("../scripts/demo-payment.js", import.meta.url);
const TESTNET_USDC = '  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia test USDC\n';

/** Each text of the demo that names the hosted service, and what a copy says.
 *  A text that is no longer in the file throws, so an edit to the demo cannot
 *  quietly leave a copy's visitors paying another host. */
export function ownDemo(source, { base, name, testnet = false }) {
  const origin = new URL(base).origin;
  const puts = [
    ["Served as https://agent402.tools/demo.js", `Served as ${origin}/demo.js`],
    ["The target defaults to the live service;", "The target defaults to the server this file came from;"],
    ["pays only Agent402 itself (or a loopback server)", "pays only that server (or a loopback one)"],
    ['.TARGET_URL || "https://agent402.tools"', `.TARGET_URL || ${JSON.stringify(origin)}`],
    ['u.protocol === "https:" && (host === "agent402.tools" || host === "www.agent402.tools")', `u.protocol === "https:" && u.origin === ${JSON.stringify(origin)}`],
    ["not our service (Agent402)", `not the server this demo came from (${origin})`],
    ["\\n  Agent402: watch an agent pay an agent", `\\n  ${String(name).replace(/[^\w .,&()-]/g, " ")}: watch an agent pay an agent`],
    ...(testnet ? [["const KNOWN_USDC = {\n", `const KNOWN_USDC = {\n${TESTNET_USDC}`]] : []),
  ];
  let out = source;
  for (const [from, to] of puts) {
    if (out.split(from).length !== 2) throw new Error(`demo.js: "${from.slice(0, 60)}" is not in the demo exactly once`);
    out = out.replace(from, () => to);
  }
  return out;
}

export function servedDemo(baseUrl, env = process.env) {
  const source = readFileSync(SOURCE, "utf-8");
  if (isHostedService(baseUrl, env)) return source;
  return ownDemo(source, { base: baseUrl, name: ownSiteWords(env), testnet: String(env.NETWORK || "").trim() === "base-sepolia" });
}
