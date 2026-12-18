#!/usr/bin/env node
// Offline tests for facilitator/access-policy.js: the open-mainnet startup
// refusal and the constant-time bearer compare, plus that index.js wires both
// and that the module ships in the package and the image.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports, and a stats store of its own (see the file)
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as policy from "../facilitator/access-policy.js";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";

const { tokenMatches } = policy;
const openFacilitatorRefusal = policy.openFacilitatorRefusal || (() => null);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const open = { network: "stellar:pubnet", authToken: "", allowedPayTo: [], allowOpen: false };
const w = openFacilitatorRefusal(open);
ok(typeof w === "string" && /Refusing to start/.test(w) && /FACILITATOR_ALLOW_OPEN=1/.test(w), "pubnet with no token and no allowlist is refused, naming the opt-in");
ok(openFacilitatorRefusal({ ...open, authToken: "t" }) === null, "a token gates it: starts");
ok(openFacilitatorRefusal({ ...open, allowedPayTo: ["GABC"] }) === null, "a payTo allowlist gates it: starts");
ok(/FACILITATOR_RELAY_ONLY=on/.test(String(openFacilitatorRefusal({ ...open, allowOpen: true }))), "FACILITATOR_ALLOW_OPEN=1 alone is refused on pubnet, naming the relay-only switch");
ok(openFacilitatorRefusal({ ...open, allowOpen: true, relayOnly: true }) === null, "FACILITATOR_ALLOW_OPEN=1 with FACILITATOR_RELAY_ONLY=on opts in: starts");
ok(openFacilitatorRefusal({ ...open, relayOnly: true }) !== null, "relay-only alone does not open a mainnet facilitator");
ok(openFacilitatorRefusal({ ...open, network: "stellar:testnet" }) === null, "testnet stays permissive: starts");

ok(tokenMatches("secret-token", "secret-token") === true, "equal tokens match");
ok(tokenMatches("secret-tokeN", "secret-token") === false, "one differing byte does not match");
ok(tokenMatches("secret-token-longer", "secret-token") === false && tokenMatches("secret", "secret-token") === false, "different lengths do not match (and do not throw)");
ok(tokenMatches("", "") === false && tokenMatches("x", "") === false, "an empty expected token never matches");
ok(tokenMatches(undefined, "t") === false, "a missing presented token does not match");

// Relay-only: a buyer-signed transfer straight to the requested payTo, never
// to or from a wallet of our own, never between screened parties.
{
  const { relayOnlyRefusal, relayOnlySwitch, addressList } = policy;
  const SIGNER = "GSIGNERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const BUYER = "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  const SELLER = "GSELLERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
  // Our own Stellar wallets as the main server knows them (src/revenue-live.js,
  // read by src/own-wallets.js): a third party's sale never moves value to or from one.
  const { OUR_STELLAR_WALLETS } = await import("../src/revenue-live.js");
  const OURS = [...OUR_STELLAR_WALLETS];
  const base = { payer: BUYER, payTo: SELLER, signerAddress: SIGNER, ownWallets: OURS, screened: [] };
  ok(relayOnlyRefusal(base) === null, "control: a buyer's signed transfer to a third party's payTo relays");
  ok(OURS.length > 0 && OURS.every((w) => relayOnlyRefusal({ ...base, payer: w }) === "relay_own_wallet" && relayOnlyRefusal({ ...base, payTo: w }) === "relay_own_wallet"), `a third party's sale never moves value from or to one of our own wallets (${OURS.length})`);
  ok(relayOnlyRefusal({ ...base, payer: SIGNER }) === "relay_own_wallet" && relayOnlyRefusal({ ...base, payTo: SIGNER }) === "relay_own_wallet", "nor from or to the facilitator's own signer");
  ok(relayOnlyRefusal({ ...base, payee: "GOTHERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX" }) === "relay_payee_mismatch", "a transfer whose payee is not the requested payTo is refused");
  ok(relayOnlyRefusal({ ...base, payTo: BUYER }) === "relay_self_transfer", "a self transfer is refused");
  ok(relayOnlyRefusal({ ...base, screened: [SELLER] }) === "relay_party_screened" && relayOnlyRefusal({ ...base, screened: [BUYER] }) === "relay_party_screened", "a screened payer or payee is refused");
  ok(relayOnlyRefusal({ ...base, payer: "" }) === "relay_payer_unknown", "a payment verification names no payer for is refused");
  ok(relayOnlyRefusal({ ...base, ownWallets: [BUYER.toLowerCase()] }) === null, "Stellar addresses are compared case-exact");
  ok(relayOnlySwitch("on") && relayOnlySwitch("1") && !relayOnlySwitch("") && !relayOnlySwitch("off"), "the switch reads on and is off by default");
  ok(addressList(" A, B ,,C").join() === "A,B,C", "address lists are trimmed, never case-folded");
}

const idx = read("facilitator/index.js");
ok(/const RELAY_ONLY = relayOnlySwitch\(process\.env\.FACILITATOR_RELAY_ONLY\);/.test(idx) && /relayOnly: RELAY_ONLY,/.test(idx), "index.js reads the relay-only switch into the startup check");
ok(/const relayRefused = RELAY_ONLY && result\?\.isValid \? relayRefusalOf\(result\.payer, paymentRequirements\) : null;/.test(idx), "/verify applies the relay rule to a valid payment");
{
  const settleAt = idx.indexOf('app.post("/settle"');
  const relayAt = idx.indexOf("if (RELAY_ONLY) {", settleAt);
  const submitAt = idx.indexOf("enqueueSettle(", settleAt);
  ok(settleAt > 0 && relayAt > settleAt && relayAt < submitAt, "/settle applies the relay rule before anything is submitted");
}
ok(/if \(!tokenMatches\(token, AUTH_TOKEN\)\) return res\.status\(401\)/.test(idx) && !/token !== AUTH_TOKEN/.test(idx), "requireAuth uses the constant-time compare");
ok(/import \{ openFacilitatorRefusal, tokenMatches, relayOnlyRefusal, relayOnlySwitch, addressList(?:, signingHalted)? \} from "\.\/access-policy\.js";/.test(idx), "index.js imports the refusal and the relay rule");
ok(/openFacilitatorRefusal\(\{[\s\S]*?allowOpen: process\.env\.FACILITATOR_ALLOW_OPEN === "1"[\s\S]*?\}\);\s*if \(openRefusal\) \{\s*console\.error\(openRefusal\);\s*process\.exit\(1\);/.test(idx), "startup exits 1 on an open mainnet config");
// The real entry point, where the facilitator's own dependencies are installed:
// an open pubnet config exits 1 with the refusal before the signer loads.
// Offline: the RPC URL is a closed local port and no secret is set.
{
  const fdir = fileURLToPath(new URL("../facilitator/", import.meta.url));
  let hasDeps = false;
  try { await import(new URL("../facilitator/node_modules/@x402/core/package.json", import.meta.url), { with: { type: "json" } }); hasDeps = true; } catch { /* not installed in this lane */ }
  if (hasDeps) {
    const env = { ...process.env, FACILITATOR_NETWORK: "pubnet", FACILITATOR_MAINNET_RPC_URL: "https://127.0.0.1:9/", FACILITATOR_STELLAR_SECRET: "", FACILITATOR_AUTH_TOKEN: "", FACILITATOR_ALLOWED_PAYTO: "", FACILITATOR_ALLOW_OPEN: "" };
    const r = spawnSync(process.execPath, ["index.js"], { cwd: fdir, env, encoding: "utf8", timeout: 30_000 });
    ok(r.status === 1 && /Refusing to start/.test(r.stderr) && !/FACILITATOR_STELLAR_SECRET (is|must|does)/.test(r.stderr), `index.js exits 1 with the refusal, before the signer loads (status ${r.status})`);
    const openOnly = spawnSync(process.execPath, ["index.js"], { cwd: fdir, env: { ...env, FACILITATOR_ALLOW_OPEN: "1" }, encoding: "utf8", timeout: 30_000 });
    ok(openOnly.status === 1 && /FACILITATOR_RELAY_ONLY=on/.test(openOnly.stderr), "FACILITATOR_ALLOW_OPEN=1 alone exits 1 naming the relay-only switch");
    const optIn = spawnSync(process.execPath, ["index.js"], { cwd: fdir, env: { ...env, FACILITATOR_ALLOW_OPEN: "1", FACILITATOR_RELAY_ONLY: "on" }, encoding: "utf8", timeout: 30_000 });
    ok(!/Refusing to start/.test(optIn.stderr), "control: FACILITATOR_ALLOW_OPEN=1 with FACILITATOR_RELAY_ONLY=on gets past the refusal (it then stops on the missing secret)");
  } else if (process.env.CI) {
    // Under CI a missing dependency is a failure, never a skip: the lane that
    // runs this suite installs facilitator/ (deploy.yml, test-unit-b2).
    ok(false, "facilitator/node_modules is installed for the entry-point boot check (CI)");
  } else {
    console.log("skip - facilitator/node_modules not installed; the entry-point boot check runs where it is (and fails under CI)");
  }
}
ok(JSON.parse(read("facilitator/package.json")).files.includes("access-policy.js"), "access-policy.js is in the package files list");
ok(/COPY [^\n]*facilitator\/access-policy\.js/.test(read("Dockerfile.facilitator")), "access-policy.js is copied into the image");
ok(/FACILITATOR_ALLOW_OPEN/.test(read("facilitator/README.md")), "README documents FACILITATOR_ALLOW_OPEN");
ok(["FACILITATOR_RELAY_ONLY", "FACILITATOR_OWN_WALLETS", "FACILITATOR_SCREENED_ADDRESSES"].every((k) => read("facilitator/README.md").includes(k)), "README documents the relay-only settings");
// The CI lane that runs this suite installs the facilitator's own lockfile
// first, so the boot check above runs there instead of skipping.
{
  const wf = expandedDeployWorkflow();
  const job = wf.slice(wf.indexOf("\n  test-unit-b2:\n"), wf.indexOf("\n  test-unit-b4:\n"));
  const install = job.indexOf("- name: Install facilitator dependencies (secretless)");
  const runs = job.indexOf("t node scripts/test-facilitator-access-policy.js");
  ok(job.length > 0 && install > 0 && runs > install, "test-unit-b2 installs facilitator dependencies before it runs this suite");
  ok(/- name: Install facilitator dependencies \(secretless\)[\s\S]{0,800}?working-directory: facilitator[\s\S]{0,200}?run: npm ci --ignore-scripts/.test(job), "...from facilitator/'s own lockfile, with install scripts off");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
