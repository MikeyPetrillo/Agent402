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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";

// The server's heartbeat secret and one wallet of its own, known to this suite.
process.env.POW_SECRET = "guarantee-paid-suite-secret-0123456789";
const { issueHeartbeatToken } = await import("../src/pow.js");
const OURS = "0x" + "0f".repeat(20);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const preload = pathToFileURL(fileURLToPath(new URL("./lib/router-seller-preload.js", import.meta.url))).href;
const TMP = mkdtempSync(join(tmpdir(), "guarantee-paid-")), FILE = join(TMP, "record.json");
const record = () => { try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { return {}; } };
const boot = (on) => bootPaidWires({ label: `guarantee-${on || "off"}`, env: { NODE_OPTIONS: `--import ${preload}`, POW_SECRET: process.env.POW_SECRET, OUR_WALLETS: OURS, DELIVERY_GUARANTEE: on, DELIVERY_GUARANTEE_FILE: FILE, EXTERNAL_MAX_UNSETTLED_USD: "0.02" } });
const route = (answer) => ({ method: "POST", path: "/api/route/execute", body: { task: "weather forecast", include: "external", params: { answer } } });
const JUNK = route({ error: "upstream timed out" }), GOOD = route({ temperature: 20 });
const until = async (fn) => { let v = null; await waitUntil(async () => (v = await fn()), { stepMs: 100 }); return v || null; };
const WIRES = ["evm", "mpp-evm", "svm", "avm", "tempo"];

let rig;
try {
  rig = await boot("on");
  // A Tempo push transfer is final before the handler.
  const from = "0x1111111111111111111111111111111111111111";
  const pushed = async (r) => {
    const seen = (await rig.offerOf(r)).challenges.find((c) => c.method === "tempo" && c.intent === "charge");
    const hash = "0x" + randomBytes(32).toString("hex");
    const ch = rig.Challenge.from({ realm: seen.realm, method: "tempo", intent: "charge", expires: new Date(Date.now() + 120_000), request: { amount: seen.request.amount, currency: seen.request.currency, decimals: 6, recipient: seen.request.recipient, methodDetails: { chainId: 4217 } }, secretKey: rig.secret });
    rig.pushTransfer(hash, ch, from);
    return { Authorization: rig.Credential.serialize({ challenge: ch, payload: { hash, type: "hash" }, source: `did:pkh:eip155:4217:${from}` }) };
  };
  const push = async (r) => rig.send(r, await pushed(r));

  // Every wire earns: the seller's own settled sales are what covers it later.
  const first = await rig.wallet("evm");
  const early = await rig.pay(first, JUNK);
  ok(early.status === 200 && rig.outcomesOf(first).settled === 1, `a seller nothing was earned on: a useless answer is delivered and charged as before (${early.status})`);
  await until(async () => (record().sales || []).length === 1);
  const buyers = {};
  for (const wire of WIRES) {
    buyers[wire] = await rig.wallet(wire);
    const before = (record().sales || []).length;
    for (let i = 0; i < 4; i++) { const r = await rig.pay(buyers[wire], GOOD); if (r.status !== 200) ok(false, `${wire}: a sale to earn on (${r.status} ${r.text?.slice(0, 160)})`); }
    await until(async () => (record().sales || []).length >= before + 4);
    await sleep(300);
    const got = (record().sales || []).slice(before);
    // Two more buyers of the same seller: the proof where a chain offers only a count.
    for (let i = 0; i < 2; i++) await rig.pay(await rig.wallet(wire), GOOD);
    await until(async () => record().sales.length >= before + 6);
    ok(got.length === 4 && got.every((s) => s.m === 6000 && s.b && s.b === got[0].b), `${wire}: each settled sale is credited once, to one buyer, with what it earned, $0.01 less the seller's $0.004 (${JSON.stringify(got)})`);
  }
  {
    const w = await rig.wallet("evm"), n = record().sales.length;
    const payment = await rig.credentialFor(w, GOOD);
    const a = await rig.send(GOOD, payment), again = await rig.send(GOOD, payment);
    await sleep(800);
    ok(a.status === 200 && record().sales.length === n + 1, `one payment sent twice is credited once (${a.status}, ${again.status}, ${record().sales.length - n})`);
  }
  { // Our own purchases earn nothing, by the wallet and by the signed token alike.
    const n = record().sales.length;
    const own = await rig.pay({ ...(await rig.wallet("evm")), address: OURS, id: `evm:${OURS}` }, GOOD);
    await sleep(800);
    ok(own.status === 200 && record().sales.length === n, `a sale to a wallet of ours is not credited (${own.status}, ${record().sales.length - n})`);
    const probe = await rig.send(GOOD, { ...(await rig.credentialFor(await rig.wallet("evm"), GOOD)), "x-heartbeat-token": issueHeartbeatToken() });
    await sleep(800);
    ok(probe.status === 200 && record().sales.length === n, `nor is a sale that carries the heartbeat token (${probe.status}, ${record().sales.length - n})`);
    for (let i = 0; i < 2; i++) await push(GOOD);
    await until(async () => record().sales.length >= n + 2);
    ok(record().sales.length === n + 2 && record().sales.at(-1).m === 6000, `control: two push transfers from one sender are (${record().sales.length - n})`);
  }
  { // A push transfer refused on its input, then served: its debt is void and its sale counts.
    const n = record().sales.length, auth = await pushed(GOOD);
    const deep = JSON.parse("[".repeat(70) + "]".repeat(70)); // refused before the transfer is claimed
    const refused = await rig.send({ ...GOOD, body: { ...GOOD.body, params: { deep } } }, auth);
    await until(async () => (record().voids || []).length === 1);
    const marked = (record().voids || []).length;
    const served = await rig.send(GOOD, auth);
    await until(async () => record().sales.length > n);
    ok(refused.status === 400 && marked === 1 && served.status === 200 && record().sales.length === n + 1, `tempo push: refused on input and then served, the sale is credited (${refused.status}, ${marked}, ${served.status}, ${record().sales.length - n}) ${refused.text?.slice(0, 200)}`);
  }
  { // A buyer that never paid draws on nobody's purchases.
    const b = record(), kept = JSON.stringify(b);
    for (const s of b.sales) s.t -= 2 * 3600_000;
    writeFileSync(FILE, JSON.stringify(b));
    const r = await rig.pay(await rig.wallet("evm"), JUNK);
    ok(r.status === 200, `a wallet that never paid is charged as before, whatever others paid for the seller (${r.status})`);
    await sleep(500);
    writeFileSync(FILE, kept);
  }
  const unaged = (await rig.operator("/__operator/delivery-guarantee.json"))?.fund;
  ok(unaged?.earnedUsd === 0 && unaged.sellers === 4, `and none of it counts yet (${JSON.stringify(unaged)})`);
  { const b = record(); for (const s of b.sales) s.t -= 2 * 3600_000; writeFileSync(FILE, JSON.stringify(b)); }

  for (const wire of WIRES) {
    const w = buyers[wire], was = { ...rig.outcomesOf(w) };
    const r = await rig.pay(w, JUNK);
    await sleep(400); // a settle that should not happen would have started
    ok(r.status === 502 && /not usable \(error-shaped\).*Nothing was charged\./.test(r.json?.error || "") && rig.outcomesOf(w).attempts === was.attempts, `${wire}: a useless paid answer is a 502 and no settlement is sent (${r.status} ${r.json?.error || r.text?.slice(0, 160)}, ${JSON.stringify(rig.outcomesOf(w))})`);
    const g = await rig.pay(w, GOOD);
    ok(g.status === 200 && g.json?.result?.temperature === 20 && rig.outcomesOf(w).settled === was.settled + 1, `${wire}: control: a usable answer is delivered and settled once (${g.status} ${JSON.stringify(rig.outcomesOf(w))})`);
  }
  const owed = async () => ((await rig.operator("/__operator/refunds.json?status=all"))?.refunds || []).filter((x) => x.status === "owed");
  ok((await owed()).length === 0, "nothing is owed for a payment that was never settled");

  const p = await push(JUNK);
  const row = await until(async () => (await owed()).find((x) => x.slug === "route-execute"));
  ok(p.status === 502 && row && Math.abs(row.priceUsd - 0.01) < 1e-9, `tempo push: the transfer is booked as owed to its sender (${p.status}, ${JSON.stringify(row)})`);
  ok(!/Nothing was charged\./.test(p.json?.error || "") && /owed|refund/i.test(p.text), `tempo push: and the answer says so instead (${p.json?.error})`);

  ok(await until(async () => (record().voids || []).length === 2), "tempo push: the fund hears of a router payment that is owed back");

  const view = await rig.operator("/__operator/delivery-guarantee.json");
  ok(view?.on === true && view.last24h.absorbed === 6 && Math.abs(view.last24h.absorbedUsd - 0.024) < 1e-9 && view.days[0].absorbed === 6, `the operator view counts them and the day's total (${JSON.stringify(view?.last24h)})`);
  ok((await fetch(`${rig.url}/__operator/delivery-guarantee.json`)).status === 404, "and answers 404 without the token");

  // Never limit a buyer: more absorbed answers than the unsettled ceiling
  // ($0.02 on this server) holds, and the same wallet still buys.
  const w = buyers.evm;
  const got = [];
  for (let i = 0; i < 6; i++) got.push((await rig.pay(w, { ...JUNK, body: { ...JUNK.body, params: { answer: {} } } })).status);
  const after = await rig.pay(w, GOOD);
  ok(got.every((s) => s === 502 || s === 200 || s === 409) && got.includes(502) && !got.includes(429), `a run of useless answers is never answered with a refusal of the buyer (${got})`);
  ok(after.status !== 429 && after.status !== 403, `and the wallet is not limited afterwards (${after.status})`);
} catch (e) { fail++; console.error("FAIL -", e); if (rig) console.error(rig.log().slice(-2500)); }
try { await rig?.stop(); } catch (e) { fail++; console.error("FAIL -", e.message); }

rig = null;
try {
  rmSync(FILE, { force: true });
  rig = await boot("");
  const w = await rig.wallet("evm");
  const r = await rig.pay(w, JUNK);
  ok(r.status === 200 && rig.outcomesOf(w).settled === 1, `off (the default): a useless paid answer is delivered and charged as before (${r.status})`);
  ok((await rig.operator("/__operator/delivery-guarantee.json"))?.last24h?.absorbed === 0 && !record().sales, "off: nothing is recorded, a sale included");
} catch (e) { fail++; console.error("FAIL -", e); if (rig) console.error(rig.log().slice(-2500)); }
try { await rig?.stop(); } catch (e) { fail++; console.error("FAIL -", e.message); }
rmSync(TMP, { recursive: true, force: true });
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
