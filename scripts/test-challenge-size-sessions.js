#!/usr/bin/env node
// scripts/test-challenge-size.js against a booted target with MPP sessions
// (src/mpp-sessions.js) and signed offers (src/offer-signing.js) both on.
//
// The ceiling suite reads production, where both are off until their
// switches are set; this one boots THIS tree in paid mode on the paid-wires
// rig (every rail stubbed, Tempo among them) with the session operator key
// and an offer signing key set, proves the 402s it serves carry the session
// challenge and the signed offer, and then runs the ceiling suite unchanged
// against it: every paid route's 402, with both extras, must stay inside the
// header ceilings a stock client reads.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { generatePrivateKey } from "viem/accounts";
import { Challenge } from "mppx";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { OFFER_HEADER } from "../src/offer-signing.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const pem = (k) => Buffer.from(k.export({ type: "pkcs8", format: "pem" })).toString("base64");

const rig = await bootPaidWires({ label: "challenge-size-sessions", env: {
  TEMPO_CURRENCY: "usdc",
  TEMPO_SESSION_OPERATOR_KEY: generatePrivateKey(), MPP_SESSION_STORE: "memory",
  OFFER_SIGNING_KEY: pem(generateKeyPairSync("ed25519").privateKey), OFFER_SIGNING_KEY_ID: "o1-challenge-size",
} });
let code = 1;
try {
  // Live control: the extras the ceiling is judged with are really on the 402s.
  const pricing = await (await fetch(`${rig.url}/api/pricing`)).json();
  const endpoints = (pricing.endpoints || []).filter((e) => e.path && e.method);
  let withSession = 0, withOffer = 0, read = 0;
  for (const e of endpoints) {
    const r = await fetch(`${rig.url}${e.path}`, { method: e.method, headers: { "content-type": "application/json" }, ...(e.method === "POST" ? { body: "{}" } : {}) }).catch(() => null);
    if (!r || r.status !== 402) continue;
    await r.arrayBuffer().catch(() => null);
    read++;
    let list = [];
    try { list = Challenge.deserializeList(r.headers.get("www-authenticate") || ""); } catch { list = []; }
    if (list.some((c) => c.method === "tempo" && c.intent === "session")) withSession++;
    if (r.headers.get(OFFER_HEADER)) withOffer++;
  }
  ok(read > 100, `the booted target answered ${read} paid 402s`);
  ok(withSession > 0, `${withSession} of them carry the session challenge`);
  ok(withOffer > read * 0.9, `${withOffer} of them carry a signed offer (${OFFER_HEADER})`);
  // The ceiling suite itself, unchanged, against the booted target.
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./test-challenge-size.js", import.meta.url))], {
    env: { ...process.env, TARGET_URL: rig.url, CHALLENGE_LOCAL_BOOT: "" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  for (const line of out.split("\n")) if (/^(FAIL|WARNING|largest|ok - no )/.test(line)) console.log(`  | ${line}`);
  ok(r.status === 0 && /^OK: /m.test(out), `the ceiling suite passes against the target with sessions and offers on (exit ${r.status})`);
  ok(!/SKIPPED: nothing to measure/.test(out), "the ceiling suite measured paid 402s, not a free-mode boot");
  code = fail ? 1 : 0;
} finally {
  await rig.stop();
}
console.log(`\ntest-challenge-size-sessions: ${pass} passed, ${fail} failed`);
process.exit(code);
