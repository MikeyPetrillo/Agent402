// The delivery guarantee's limits (src/delivery-guarantee.js), run by one suite
// on the file store and by another on the state database. Each case starts from
// an empty record; "a restart" forgets this process's copy and keeps the store.
//
// Run directly it is one competing process: it tries to absorb `N` answers at
// once and prints how many it was given.
//   node scripts/lib/delivery-guarantee-cases.js <n> <usd>
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const W = (n) => "0x" + n.toString(16).padStart(40, "0");
const one = (over = {}) => ({ seller: "https://s1.example", payTo: W(1), payer: "0x" + "b".repeat(40), usd: 0.05, why: "empty", input: String(Math.random()), ...over });
/** An answer whose seller, wallet and buyer nobody else shares. */
const fresh = (i, over = {}) => one({ seller: `https://f${i}.example`, payTo: W(1000 + i), payer: `buyer-${i}`, ...over });

if (process.argv[1] === SELF) {
  const { absorbUselessAnswer } = await import("../../src/delivery-guarantee.js");
  const [n, usd] = process.argv.slice(2).map(Number);
  const out = await Promise.all(Array.from({ length: n }, (_, i) => absorbUselessAnswer(fresh(`${process.pid}-${i}`, { payTo: W(process.pid * 1000 + i), usd }))));
  console.log(`absorbed=${out.filter((r) => r.absorbed).length}`);
  process.exit(0);
}
const compete = (n, usd) => new Promise((res, rej) => {
  const c = spawn(process.execPath, [SELF, String(n), String(usd)], { env: process.env });
  let out = "";
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
  c.on("exit", () => { const m = /absorbed=(\d+)/.exec(out); m ? res(Number(m[1])) : rej(new Error(out.slice(0, 600))); });
});

/** `clear()` empties the store. */
export async function runGuaranteeStoreCases({ ok, clear }) {
  const G = await import("../../src/delivery-guarantee.js");
  const absorb = (a) => G.absorbUselessAnswer(a);
  const begin = async () => { await clear(); G.__forgetForTest(); };
  const spent = async () => (await G.deliveryGuaranteeReport()).last24h;

  await begin();
  ok((await absorb(one())).absorbed === true, "a proven seller's useless answer inside every limit is absorbed");
  ok((await absorb(one({ usd: 0.051, seller: "https://s9.example", payTo: W(9), payer: "p9" }))).rule === "answer_limit", "one answer over the per-answer ceiling is left to the buyer");
  for (const evidence of ["unproven", "no_evidence", "own_purchases"]) ok((await absorb(fresh(evidence, { evidence }))).rule === evidence, `a seller that is ${evidence} is never absorbed`);
  for (const gone of ["payTo", "payer"]) ok((await absorb(fresh(gone, { [gone]: null }))).rule === "unattributed", `an answer with no ${gone} is never absorbed`);
  ok((await absorb(fresh("nan", { usd: NaN }))).rule === "unattributed" && (await absorb(fresh("neg", { usd: -1 }))).rule === "unattributed", "nor one whose price is not a figure over zero");

  // Each limit alone: the other identities change on every call.
  for (const [rule, same] of [["buyer_limit", "payer"], ["wallet_limit", "payTo"], ["seller_limit", "seller"]]) {
    await begin();
    const held = { [same]: { payer: "P", payTo: W(7), seller: "https://one.example" }[same] };
    const got = [];
    for (let i = 0; i < 3; i++) got.push(await absorb(fresh(i, held)));
    ok(got[0].absorbed && got[1].absorbed && got[2].rule === rule, `${rule}: two at $0.05 are absorbed and the third is left to the buyer (${got.map((g) => g.rule || "absorbed")})`);
    const other = await absorb(fresh(99));
    ok(other.absorbed, `${rule}: control: everybody else is still covered`);
  }
  await begin();
  await absorb(fresh(1, { payTo: "0x" + "AB".repeat(20) })); await absorb(fresh(2, { payTo: "0x" + "ab".repeat(20) }));
  ok((await absorb(fresh(3, { payTo: "0x" + "aB".repeat(20) }))).rule === "wallet_limit", "an EVM payout wallet is one wallet however it is cased");
  ok((await absorb(fresh(4, { payTo: "SoLcase" }))).absorbed && (await absorb(fresh(5, { payTo: "SoLcase" }))).absorbed && (await absorb(fresh(6, { payTo: "solcase" }))).absorbed, "a base58 wallet is never case-folded");

  // The service limit, with every identity new: what one attacker can take.
  await begin();
  let n = 0, last = null;
  for (let i = 0; i < 30; i++) { last = await absorb(fresh(i)); if (last.absorbed) n++; }
  const day = await spent();
  ok(n === 20 && last.rule === "day_limit" && day.absorbedUsd === 1 && day.leftUsd === 0, `with a new wallet, seller and buyer every time the most taken is $1 (${n} answers, $${day.absorbedUsd})`);
  G.__forgetForTest();
  ok((await absorb(fresh(50))).rule === "day_limit", "a restart does not refill it");
  const t = Date.now();
  ok((await absorb(fresh(51, { now: t + 23 * 3600_000 }))).rule === "day_limit", "nor does a new calendar day inside 24 hours");
  ok((await absorb(fresh(52, { now: t + 25 * 3600_000 }))).absorbed, "control: it clears once the rows are a day old");

  // Several processes at once on one store.
  await begin();
  const each = await Promise.all([1, 2, 3, 4].map(() => compete(12, 0.05)));
  const total = each.reduce((a, b) => a + b, 0);
  ok(total > 0 && total <= 20 && (await spent()).absorbedUsd <= 1, `four processes asking for 48 answers at once never pass $1 between them (${each})`);

  // The seller is held.
  await begin();
  const S = "https://bad.example/tenant";
  for (let i = 0; i < 2; i++) await absorb(one({ seller: S, usd: 3, input: `q${i}`, payer: `buyer-${i}` }));
  ok(!G.deliveryHeld(S), "two failures do not hold a seller");
  await absorb(one({ seller: S, usd: 3, input: "q2" }));
  ok(G.deliveryHeld(S) && G.deliveryHeldCount() === 1 && !G.deliveryHeld("https://bad.example/other") && !G.deliveryHeld("https://s1.example"), "the third holds it, absorbed or not, and nobody else");
  const L = "https://lone.example";
  for (let i = 0; i < 5; i++) await absorb(one({ seller: L, usd: 3, input: `l${i}` }));
  ok(!G.deliveryHeld(L), "five failures from one buyer alone do not hold a seller for everyone");
  await absorb(one({ seller: L, usd: 3, input: "l5" }));
  ok(G.deliveryHeld(L), "a sixth does");
  G.__forgetForTest(); await G.loadDeliveryGuarantee();
  ok(G.deliveryHeld(S), "the hold survives a restart");
  ok(!G.deliveryHeld(S, Date.now() + 25 * 3600_000), "and ends on its own");
  process.env.DELIVERY_GUARANTEE = "off";
  ok(!G.deliveryHeld(S) && G.deliveryHeldCount() === 0, "with the switch off no seller is held");
  process.env.DELIVERY_GUARANTEE = "on";
  const R = "https://retry.example";
  for (let i = 0; i < 4; i++) await absorb(one({ seller: R, usd: 3, input: "same", payer: `buyer-${i}` }));
  ok(!G.deliveryHeld(R), "one call sent four times is two failures, not four");
  await absorb(one({ seller: R, usd: 3, input: "same" }));
  ok(G.deliveryHeld(R), "a fifth makes three");
  const H = "https://honest.example";
  for (let i = 0; i < 2; i++) await absorb(one({ seller: H, usd: 3, input: `h${i}`, payer: `buyer-${i}` }));
  for (let i = 0; i < 3; i++) await G.noteUsableAnswer(H);
  await absorb(one({ seller: H, usd: 3, input: "h2" }));
  ok(!G.deliveryHeld(H), "a seller whose usable answers are not outnumbered is not held");
  ok(G.noteUsableAnswer("https://never-failed.example") === null, "a usable answer writes nothing for a seller with no failures");
  const rep = await G.deliveryGuaranteeReport();
  ok(rep.on && rep.held.length === 3 && rep.days[0].charged.answer_limit > 0 && rep.days[0].reasons.empty > 0 && !JSON.stringify(rep).includes("0xb"), "the operator view counts them, names the sellers held and no buyer");
}
