// The operator-only words on /api/gateway-status: `unclaimedReport` (owed
// refunds and credit balances an unclaimed-property report lists,
// src/refund-dormancy.js) and `childSafetyReport` (src/child-safety-events.js)
// are absent from the public answer and present for the
// operator token and for the status Worker's narrow probe token, each read
// private and never cached; the probe token is never counted as a wrong
// operator credential. Their two readers send a token: the status Worker
// (workers/status-probe) and the heartbeat step. Also the wind-down operator
// routes refuse without the token and toggle the stored switch with it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const OP = "op_" + "a".repeat(40);
const PROBE = "probe_" + "b".repeat(40);
const srv = await bootServer({ env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: OP, STATUS_PROBE_TOKEN: PROBE, SERVICE_WIND_DOWN: "" }, stores: "gw-operator-words" });
try {
  const get = async (headers = {}) => { const r = await fetch(`${srv.url}/api/gateway-status`, { headers }); return { r, b: await r.json() }; };
  const WORDS = { unclaimedReport: ["ok", "due", "overdue", "unknown"], childSafetyReport: ["clear", "pending", "due", "unknown"], operatorSignIn: ["ok", "unexpected", "unknown"], operatorGuessing: ["ok", "burst"] };
  const pub = await get();
  ok(pub.r.status === 200 && typeof pub.b.creditsRefunds === "object" && !("unclaimedReport" in pub.b), "the public answer has no unclaimedReport word");
  ok(/public/.test(pub.r.headers.get("cache-control") || ""), "control: the public answer is the cacheable one");
  for (const w of Object.keys(WORDS)) ok(!(w in pub.b), `the public answer has no ${w} word`);
  const op = await get({ "X-Operator-Token": OP });
  ok(["ok", "due", "overdue", "unknown"].includes(op.b.unclaimedReport?.status) && /private, no-store/.test(op.r.headers.get("cache-control") || ""), `the operator token reads it, privately (${JSON.stringify(op.b.unclaimedReport)})`);
  const pr = await get({ "X-Operator-Token": PROBE });
  ok(["ok", "due", "overdue", "unknown"].includes(pr.b.unclaimedReport?.status) && /private, no-store/.test(pr.r.headers.get("cache-control") || "") && /X-Operator-Token/i.test(pr.r.headers.get("vary") || ""), "the status Worker's probe token reads it, privately, varying on the header");
  ok(!("alchemy" in (pr.b.upstreamBudgets?.upstreams || {})) || !("callersToday" in (pr.b.upstreamBudgets?.upstreams?.alchemy || {})), "the probe token opens no other operator figure");
  for (const [w, vals] of Object.entries(WORDS)) {
    ok(vals.includes(op.b[w]?.status), `the operator token reads ${w} (${JSON.stringify(op.b[w])})`);
    ok(vals.includes(pr.b[w]?.status), `the status Worker's probe token reads ${w} (${JSON.stringify(pr.b[w])})`);
  }
  const wrong = await get({ "X-Operator-Token": "nope_" + "c".repeat(40) });
  ok(Object.keys(WORDS).every((w) => !(w in wrong.b)), "a wrong token reads the public answer");
  // The probe token is never a wrong operator credential: many reads, and the operator token still works.
  for (let i = 0; i < 12; i++) await get({ "X-Operator-Token": PROBE });
  const after = await get({ "X-Operator-Token": OP });
  ok("unclaimedReport" in after.b, "after many probe-token reads the operator token is not locked out");

  // The wind-down operator routes.
  const wd = await fetch(`${srv.url}/__operator/wind-down.json`);
  ok(wd.status === 404, "the wind-down view is not found without the token");
  const set = await fetch(`${srv.url}/__operator/wind-down`, { method: "POST", headers: { "content-type": "application/json", "X-Operator-Token": OP }, body: JSON.stringify({ on: true, note: "test" }) });
  ok(set.status === 200 && (await set.json()).on === true, "the operator turns the stored switch on");
  const mon = await fetch(`${srv.url}/monitors`).then((r) => r.text());
  ok(/Monitors are <em>closed/.test(mon), "/monitors reads closed at once");
  const faq = await fetch(`${srv.url}/faq`).then((r) => r.text());
  ok(!/subscribe to a monitor/.test(faq), "the FAQ offers no monitor at once");
  const pass1 = await fetch(`${srv.url}/__operator/wind-down/refunds`, { method: "POST", headers: { "content-type": "application/json", "X-Operator-Token": OP }, body: "{}" });
  ok(pass1.status === 400, "a pass without live:true moves nothing");
  const off = await fetch(`${srv.url}/__operator/wind-down`, { method: "POST", headers: { "content-type": "application/json", "X-Operator-Token": OP }, body: JSON.stringify({ on: false }) });
  ok(off.status === 200 && (await off.json()).on === false, "and off again");
  const pass2 = await fetch(`${srv.url}/__operator/wind-down/refunds`, { method: "POST", headers: { "content-type": "application/json", "X-Operator-Token": OP }, body: JSON.stringify({ live: true }) });
  ok(pass2.status === 409, "a live pass is refused while the switch is off");
} finally { await srv.stop(); }

// The readers send a token.
const hb = readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
const step = hb.slice(hb.indexOf("- name: Unclaimed refund report check"), hb.indexOf("- name:", hb.indexOf("- name: Unclaimed refund report check") + 10));
ok(/OP_TOKEN: \$\{\{ secrets\.OPERATOR_TOKEN_HEARTBEAT \|\| secrets\.AGENT402_OPERATOR_TOKEN \}\}/.test(step) && /curl -s --max-time 15 -H "X-Operator-Token: \$OP_TOKEN" "\$PROD\/api\/gateway-status"/.test(step) && /\.unclaimedReport\.status/.test(step), "the heartbeat step reads the word with the operator token");
ok(/case "\$WORD" in ok\|due\|overdue\|unknown\) ;; \*\) WORD=unknown ;; esac/.test(step), "the heartbeat step allowlists the word it read");
const csAt = hb.indexOf("- name: Child-safety report check");
const csStep = hb.slice(csAt, hb.indexOf("- name:", csAt + 10));
ok(csAt >= 0 && /OP_TOKEN: \$\{\{ secrets\.OPERATOR_TOKEN_HEARTBEAT \|\| secrets\.AGENT402_OPERATOR_TOKEN \}\}/.test(csStep) && /curl -s --max-time 15 -H "X-Operator-Token: \$OP_TOKEN" "\$PROD\/api\/gateway-status"/.test(csStep) && /\.childSafetyReport\.status/.test(csStep), "the heartbeat child-safety step reads the word with the operator token");
ok(/case "\$WORD" in clear\|pending\|due\|unknown\) ;; \*\) WORD=unknown ;; esac/.test(csStep), "the heartbeat child-safety step allowlists the word it read");
const worker = readFileSync(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
ok(/grab\(`\$\{prod\}\/api\/gateway-status`, statusToken \? \{ headers: \{ "X-Operator-Token": statusToken \} \} : \{\}, 15000\)/.test(worker) && /const statusToken = probeToken\(env\);/.test(worker), "the status Worker reads gateway-status with its probe token");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
