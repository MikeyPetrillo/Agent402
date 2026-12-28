// Boot the server in paid mode with every tool it can list: each switch of
// src/tool-requirements.js SWITCHED_TOOLS turned on, each key a tool is listed
// by set to a placeholder, the example cost table, credits on sale, and the
// MPP methods whose offers every operation's price block carries. For a suite
// that measures a whole surface: a plain boot lists some seventy tools fewer.
// Nothing leaves the machine (scripts/lib/paid-boot.js), so no placeholder is
// ever presented to anyone.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bootPaidServer } from "./paid-boot.js";
import { SWITCHED_TOOLS } from "../../src/tool-requirements.js";

const HOLE = "0x000000000000000000000000000000000000dEaD";
const pem = (type, options) => generateKeyPairSync(type, options).privateKey.export({ type: "pkcs8", format: "pem" });
const seller = (format) => [{ url: "https://flights.example.invalid/x", method: "GET", format, maxUsd: 0.001, payTo: HOLE }];

/** What each variable SWITCHED_TOOLS names is set to; any other gets a placeholder. */
const VALUES = {
  BATCH_JOBS: "on", FORM_INBOX: "on", FORM_INBOX_KEY: "6d".repeat(32), CREDITS_SALES: "on", TRANSCRIBE_LONG: "on",
  OPENROUTER_TTS_ENABLED: "true", X402_UPTO_NETWORKS: "eip155:8453", KALSHI_TOOLS: "on", RUGCHECK_TOOLS: "on", CONTRACTOR_REPORT: "on",
  STOCK_DATA_PROVIDER: "databento", DATABENTO_WARM: "off", DECIDE_SERVICE_URL: "http://127.0.0.1:9", DECIDE_INTERNAL_TOKEN: "placeholder-token-of-enough-length",
};

export function fullCatalogEnv() {
  const listed = Object.fromEntries(SWITCHED_TOOLS.flatMap((t) => t.needs).map((name) => [name, "offline-placeholder"]));
  return {
    ...listed, ...VALUES,
    BRAVE_API_KEY: "offline-placeholder", OPENAI_API_KEY: "offline-placeholder",
    UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: fileURLToPath(new URL("../../docs/example-upstream-costs.json", import.meta.url)),
    FLIGHT_SELLERS_JSON: JSON.stringify({ search: seller("fare-search-v1"), status: seller("flight-track-v1") }),
    // What a copy's credit sales wait for (src/card-setup.js creditsSetupNeeds).
    STRIPE_SECRET_KEY: "sk_test_full_catalog", STRIPE_PROFILE_ID: "profile_test_full_catalog", STRIPE_WEBHOOK_SECRET: "whsec_full_catalog", EMAIL_FROM: "a@example.invalid", RESEND_API_KEY: "offline-placeholder",
    // The free one-time link route.
    CDP_ONRAMP_PROJECT_ID: "offline-placeholder", CDP_ONRAMP_API_KEY_ID: "offline-placeholder", CDP_ONRAMP_API_KEY_SECRET: pem("ec", { namedCurve: "P-256" }),
    RECEIPT_SIGNING_KEY: Buffer.from(pem("ed25519")).toString("base64"), RECEIPT_SIGNING_KEY_ID: "r1-full-catalog",
    MPP_SECRET_KEY: randomBytes(16).toString("hex"), TEMPO_API_KEY: "offline-placeholder", TEMPO_RECIPIENT_ADDRESS: HOLE, TEMPO_CURRENCY: "usdc,pathusd,ousd",
    MPP_LIGHTNING: "on", LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "60000",
    RETURNING_WALLET_PRICE: "on",
  };
}

/** The slugs of SWITCHED_TOOLS a catalog does not list ("stock-*" is any slug with that start). */
export function switchedToolsMissing(slugs) {
  const has = new Set(slugs);
  return SWITCHED_TOOLS.flatMap((t) => t.slugs).filter((s) => (s.endsWith("*") ? ![...has].some((x) => x.startsWith(s.slice(0, -1))) : !has.has(s)));
}

export const bootFullCatalog = ({ label = "full-catalog", env = {} } = {}) => bootPaidServer({ label, env: { ...fullCatalogEnv(), ...env } });
