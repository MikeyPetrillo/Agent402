// The delivery guarantee (src/delivery-guarantee.js) on a booted paid server,
// bought with every wire the router resells on: the outside seller takes
// payment and answers nothing, and the buyer's payment is never settled. A
// Tempo push transfer, final before the handler, is booked as owed in the
// refund ledger. The same wires are charged for a usable answer, and a server
// with the switch off charges for both. The seller is a stub
// (scripts/lib/router-seller-preload.js) and the chains are stubs
// (scripts/lib/paid-wires-rig.js): nothing leaves this machine.
//
//   node scripts/test-delivery-guarantee-paid.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { waitUntil } from "./lib/wait-until.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const preload = pathToFileURL(fileURLToPath(new URL("./lib/router-seller-preload.js", import.meta.url))).href;
const boot = (on) => bootPaidWires({ label: `guarantee-${on || "off"}`, env: { NODE_OPTIONS: `--import ${preload}`, DELIVERY_GUARANTEE: on, EXTERNAL_MAX_UNSETTLED_USD: "0.02" } });
const route = (answer) => ({ method: "POST", path: "/api/route/execute", body: { task: "weather forecast", include: "external", params: { answer } } });
const JUNK = route({ error: "upstream timed out" }), GOOD = route({ temperature: 20 });
const until = async (fn) => { let v = null; await waitUntil(async () => (v = await fn()), { stepMs: 100 }); return v || null; };
const WIRES = ["evm", "mpp-evm", "svm", "avm", "tempo"];

let rig;
try {
  rig = await boot("on");
  for (const wire of WIRES) {
    const w = await rig.wallet(wire);
    const r = await rig.pay(w, JUNK);
    await sleep(400); // a settle that should not happen would have started
    ok(r.status === 502 && /not usable \(error-shaped\).*Nothing was charged\./.test(r.json?.error || "") && rig.outcomesOf(w).attempts === 0, `${wire}: a useless paid answer is a 502 and no settlement is sent (${r.status} ${r.json?.error || r.text?.slice(0, 160)}, ${JSON.stringify(rig.outcomesOf(w))})`);
    const g = await rig.pay(w, GOOD);
    ok(g.status === 200 && g.json?.result?.temperature === 20 && rig.outcomesOf(w).settled === 1, `${wire}: control: a usable answer is delivered and settled once (${g.status} ${JSON.stringify(rig.outcomesOf(w))})`);
  }
  const owed = async () => ((await rig.operator("/__operator/refunds.json?status=all"))?.refunds || []).filter((x) => x.status === "owed");
  ok((await owed()).length === 0, "nothing is owed for a payment that was never settled");

  // A push transfer is final before the handler.
  const seen = (await rig.offerOf(JUNK)).challenges.find((c) => c.method === "tempo" && c.intent === "charge");
  const hash = "0x" + randomBytes(32).toString("hex");
  const ch = rig.Challenge.from({ realm: seen.realm, method: "tempo", intent: "charge", expires: new Date(Date.now() + 120_000), request: { amount: seen.request.amount, currency: seen.request.currency, decimals: 6, recipient: seen.request.recipient, methodDetails: { chainId: 4217 } }, secretKey: rig.secret });
  const from = "0x1111111111111111111111111111111111111111";
  rig.pushTransfer(hash, ch, from);
  const p = await rig.send(JUNK, { Authorization: rig.Credential.serialize({ challenge: ch, payload: { hash, type: "hash" }, source: `did:pkh:eip155:4217:${from}` }) });
  const row = await until(async () => (await owed()).find((x) => x.slug === "route-execute"));
  ok(p.status === 502 && row && Math.abs(row.priceUsd - 0.01) < 1e-9, `tempo push: the transfer is booked as owed to its sender (${p.status}, ${JSON.stringify(row)})`);
  ok(!/Nothing was charged\./.test(p.json?.error || "") && /owed|refund/i.test(p.text), `tempo push: and the answer says so instead (${p.json?.error})`);

  const view = await rig.operator("/__operator/delivery-guarantee.json");
  ok(view?.on === true && view.last24h.absorbed === 6 && Math.abs(view.last24h.absorbedUsd - 0.024) < 1e-9 && view.days[0].absorbed === 6, `the operator view counts them and the day's total (${JSON.stringify(view?.last24h)})`);
  ok((await fetch(`${rig.url}/__operator/delivery-guarantee.json`)).status === 404, "and answers 404 without the token");

  // Never limit a buyer: more absorbed answers than the unsettled ceiling
  // ($0.02 on this server) holds, and the same wallet still buys.
  const w = await rig.wallet("evm");
  const got = [];
  for (let i = 0; i < 6; i++) got.push((await rig.pay(w, { ...JUNK, body: { ...JUNK.body, params: { answer: {} } } })).status);
  const after = await rig.pay(w, GOOD);
  ok(got.every((s) => s === 502 || s === 200 || s === 409) && got.includes(502) && !got.includes(429), `a run of useless answers is never answered with a refusal of the buyer (${got})`);
  ok(after.status !== 429 && after.status !== 403, `and the wallet is not limited afterwards (${after.status})`);
} catch (e) { fail++; console.error("FAIL -", e); if (rig) console.error(rig.log().slice(-2500)); }
try { await rig?.stop(); } catch (e) { fail++; console.error("FAIL -", e.message); }

rig = null;
try {
  rig = await boot("");
  const w = await rig.wallet("evm");
  const r = await rig.pay(w, JUNK);
  ok(r.status === 200 && rig.outcomesOf(w).settled === 1, `off (the default): a useless paid answer is delivered and charged as before (${r.status})`);
  ok((await rig.operator("/__operator/delivery-guarantee.json"))?.last24h?.absorbed === 0, "off: nothing is recorded");
} catch (e) { fail++; console.error("FAIL -", e); if (rig) console.error(rig.log().slice(-2500)); }
try { await rig?.stop(); } catch (e) { fail++; console.error("FAIL -", e.message); }
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
