#!/usr/bin/env node
// The status Worker's optional push channel (workers/status-probe/src/push-alert.js):
// one JSON POST to an address the owner sets (ALERT_WEBHOOK_URL), for production
// down and the money checks. Offline: a loopback receiver and a stubbed fetch.
//
//   - unset, empty, plain http to a public host, or not a URL: off, and a run
//     makes no request beyond the ones it makes today;
//   - set: a run that opens or closes the availability issue or a money
//     check's issue sends one POST naming them; a check that is not about
//     money sends none; a run that changes nothing sends none;
//   - the body is fixed words, the check names, the event and the time: no
//     reading's detail, no amount, no address, no token, nothing from the
//     Worker's secrets or from production's answer;
//   - a receiver that fails, redirects or hangs changes nothing else, and its
//     address is never logged;
//   - the POST comes out of the issue-write budget: the worst run makes no
//     more subrequests with the channel on.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { isHost } from "./lib/url-host.js";
import { ALARMS, DOWN_TITLE, MAX_ISSUE_WRITES, run, syncAlarms } from "../workers/status-probe/src/index.js";
import { MAX_PUSH_EVENTS, MONEY_CHECKS, PUSH_SOURCE, pushAlertUrl, pushEvents, pushKind, pushPayload, sendPushAlert } from "../workers/status-probe/src/push-alert.js";
import { TITLE_PREFIX } from "../workers/status-probe/src/previous-issue-titles.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const T = (check) => `${TITLE_PREFIX}${check}`;

// --- the setting ---------------------------------------------------------------
ok(pushAlertUrl(undefined) === null && pushAlertUrl("") === null && pushAlertUrl("   ") === null, "unset or empty: off");
ok(pushAlertUrl("http://hooks.example.test/x") === null && pushAlertUrl("ftp://example.test/x") === null && pushAlertUrl("not a url") === null && pushAlertUrl("javascript:alert(1)") === null, "plain http to a public host, another scheme or a non-URL: off");
ok(pushAlertUrl(" https://hooks.example.test/services/abc ") === "https://hooks.example.test/services/abc" && pushAlertUrl("http://127.0.0.1:9/x") === "http://127.0.0.1:9/x", "an https address is on; plain http only to a loopback stub");

// --- which alarms are pushed ---------------------------------------------------
const titles = new Set(ALARMS.map((a) => a.title));
const missing = MONEY_CHECKS.filter((c) => !titles.has(T(c)));
ok(missing.length === 0 && new Set(MONEY_CHECKS).size === MONEY_CHECKS.length, `every money check pushed is an alarm the Worker has, once${missing.length ? ` (missing ${missing.join(", ")})` : ""}`);
ok(DOWN_TITLE === T("availability") && pushKind(DOWN_TITLE) === "production-down" && pushKind(T("refunds")) === "money" && pushKind(T("buyer-wallet")) === "money", "production down and the money checks are pushed");
ok(pushKind(T("post-queue")) === null && pushKind(T("crawl-parse")) === null && pushKind("refunds") === null && pushKind("Some other issue about refunds") === null, "a check that is not about money, and a title that is not a check's, are not");
{
  const ev = pushEvents({ outage: { action: "opened" }, alarms: { opened: [T("refunds"), T("post-queue")], commented: [T("buyer-wallet")], closed: [T("credits-refund"), T("crawl-parse")] } });
  ok(JSON.stringify(ev) === JSON.stringify([{ event: "opened", check: "availability", kind: "production-down" }, { event: "opened", check: "refunds", kind: "money" }, { event: "opened", check: "buyer-wallet", kind: "money" }, { event: "closed", check: "credits-refund", kind: "money" }]), `a run's opens and closes become events, the unpushed ones left out (${JSON.stringify(ev)})`);
  ok(pushEvents({ outage: { action: "none", down: false }, alarms: { opened: [], closed: [], bad: [T("refunds")] } }).length === 0, "an alarm that stays open is not pushed again");
  ok(pushEvents({ outage: { action: "open-failed" }, alarms: { error: "status unreadable" } }).length === 0 && pushEvents({}).length === 0, "a run that wrote nothing pushes nothing");
  ok(pushEvents({ outage: { action: "closed" }, alarms: null })[0]?.event === "closed", "production answering again is pushed as closed");
  const many = pushEvents({ alarms: { opened: Array.from({ length: 60 }, () => T("refunds")) } });
  ok(many.length === MAX_PUSH_EVENTS, `one push names at most ${MAX_PUSH_EVENTS} events`);
}

// --- what is sent ----------------------------------------------------------------
{
  const p = pushPayload([{ event: "opened", check: "availability", kind: "production-down" }, { event: "closed", check: "refunds", kind: "money", detail: "owed 12.50 to 0xabc", amount: 12.5 }], { now: "2026-12-25T00:00:00Z", repo: "owner/repo" });
  ok(Object.keys(p).sort().join() === "at,content,events,issues,source,text" && p.source === PUSH_SOURCE && p.at === "2026-12-25T00:00:00Z" && p.issues === "https://github.com/owner/repo/issues", "the body holds the source, the time, one line of text (under two names), the events and the issue list's address");
  ok(p.text === 'Agent402: production is not answering; the money check "refunds" passed again.' && p.content === p.text, `the line is plain words (${p.text})`);
  ok(p.events.every((e) => Object.keys(e).sort().join() === "check,event,kind") && !JSON.stringify(p).includes("0xabc") && !JSON.stringify(p).includes("12.5"), "an event carries its check, event and kind only: a detail or an amount handed in is not sent");
  ok(!/[\u2014\u2013]/.test(JSON.stringify(p)), "no long dash in the text");
}

// --- the sender ------------------------------------------------------------------
const got = [];
let mode = "ok";
const receiver = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    got.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (mode === "hang") return; // never answers
    if (mode === "redirect") { res.writeHead(302, { Location: "http://127.0.0.1:1/elsewhere" }); return res.end(); }
    res.writeHead(mode === "fail" ? 500 : 204); res.end();
  });
});
await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
const HOOK = `http://127.0.0.1:${receiver.address().port}/hook/secret-path-token-1234`;
try {
  const ev = [{ event: "opened", check: "refunds", kind: "money" }];
  const r1 = await sendPushAlert(HOOK, ev, { now: "2026-12-25T00:00:00Z", repo: "owner/repo" });
  const sent = got[0] ? JSON.parse(got[0].body) : null;
  ok(r1.sent === true && r1.status === 204 && r1.events === 1 && got.length === 1 && got[0].method === "POST" && got[0].headers["content-type"] === "application/json" && got[0].headers["user-agent"] === PUSH_SOURCE, "one JSON POST reaches the address set");
  ok(sent?.events?.[0]?.check === "refunds" && !("authorization" in got[0].headers) && !("x-operator-token" in got[0].headers) && !("cookie" in got[0].headers), "it carries the events and no credential header");
  mode = "fail";
  const r2 = await sendPushAlert(HOOK, ev);
  ok(r2.sent === false && r2.status === 500 && !JSON.stringify(r2).includes("secret-path-token"), "a receiver that fails reads as not sent, by status, without its address");
  mode = "redirect";
  const before = got.length;
  const r3 = await sendPushAlert(HOOK, ev);
  ok(r3.sent === false && r3.status === 302 && got.length === before + 1, "a redirect is not followed: the body goes to the address set and nowhere else");
  mode = "hang";
  const t0 = Date.now();
  const r4 = await sendPushAlert(HOOK, ev, { timeoutMs: 150 });
  ok(r4.sent === false && r4.error === "timeout" && Date.now() - t0 < 3000, `a receiver that never answers is given up on (${r4.error}, ${Date.now() - t0} ms)`);
  const r5 = await sendPushAlert("http://127.0.0.1:1/hook/secret-path-token-1234", ev);
  ok(r5.sent === false && r5.error === "unreachable" && !JSON.stringify(r5).includes("secret-path-token"), "an unreachable receiver reads as that, without its address");
  ok((await sendPushAlert(HOOK, [])).sent === false && (await sendPushAlert(null, ev)).sent === false && got.length === before + 2, "no events, or no address: nothing is sent");
  mode = "ok";

  // --- a whole run -----------------------------------------------------------------
  // Production answers nothing at all (every read fails); the issues API holds
  // one open money alarm that is not judged (the gateway cannot be read), so
  // the run's only change is the availability issue it opens.
  const PROD = "https://prod.test";
  const SECRETS = { STATUS_PROBE_TOKEN: "probe-token-value-0123456789abcdef", GITHUB_ISSUES_TOKEN: "issues-token-value-0123456789abcdef" };
  const realFetch = globalThis.fetch;
  const logs = [];
  const realLog = console.log, realErr = console.error;
  const runWith = async (env, { down = true, issuesOpen = [], gateway = null } = {}) => {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      calls.push(u);
      if (isHost(u, "127.0.0.1")) return realFetch(url, init);
      if (u === "https://api.github.com/user") return Response.json({ login: "probe-bot" });
      if (isHost(u, "api.github.com") && new URL(u).pathname.includes("/actions/workflows/")) return Response.json({ workflow_runs: [{ created_at: new Date().toISOString() }] });
      if (isHost(u, "api.github.com") && new URL(u).pathname.endsWith("/issues") && new URL(u).searchParams.get("state") === "open") return Response.json(issuesOpen.map((title, i) => ({ number: i + 1, title, user: { login: "probe-bot" }, body: "" })));
      if (isHost(u, "api.github.com") && new URL(u).searchParams.get("state") === "closed") return Response.json([]);
      if (new URL(u).hostname === "api.github.com") return Response.json({ number: 99 }, { status: init.method === "POST" ? 201 : 200 });
      if (u.endsWith("/api/gateway-status") && gateway) return Response.json(gateway);
      if (down) return new Response("down", { status: 503 });
      return new Response("{}", { status: 200 });
    };
    console.log = (...a) => { logs.push(a.join(" ")); };
    console.error = (...a) => { logs.push(a.join(" ")); };
    try { return { out: await run({ PROD, ...SECRETS, ...env }, { sleep: async () => {} }), calls }; }
    finally { globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; }
  };

  got.length = 0;
  await runWith({}); // the first run of a process also reads the Worker's own account once
  const off = await runWith({});
  ok(off.out.outage?.action === "opened" && got.length === 0 && !("push" in off.out) && !off.calls.some((u) => isHost(u, "127.0.0.1")), "channel off: production down opens its issue and no push is made");
  const onRun = await runWith({ ALERT_WEBHOOK_URL: HOOK });
  const body = got[0] ? JSON.parse(got[0].body) : null;
  ok(onRun.out.outage?.action === "opened" && got.length === 1 && onRun.out.push?.sent === true && body?.events?.length === 1 && body.events[0].check === "availability" && body.events[0].event === "opened" && body.events[0].kind === "production-down", `channel on: the same run sends one push naming production down (${got.length} sent)`);
  ok(onRun.calls.length === off.calls.length + 1, `the push is the run's one added request (${off.calls.length} off, ${onRun.calls.length} on)`);
  const wire = got[0] ? `${got[0].body}\n${JSON.stringify(got[0].headers)}` : "";
  ok(Object.values(SECRETS).every((v) => !wire.includes(v)) && !wire.includes("prod.test") && !wire.includes("503") && !/0x[0-9a-fA-F]{8}/.test(wire), "what is sent holds no token of the Worker, nothing of production's answer and no address");
  ok(!logs.join("\n").includes("secret-path-token") && !logs.join("\n").includes(String(receiver.address().port)) && /\| push sent events=1/.test(logs.join("\n")), "the Worker's log says the push was sent, never where");
  got.length = 0;
  const still = await runWith({ ALERT_WEBHOOK_URL: HOOK }, { issuesOpen: [DOWN_TITLE] });
  ok(still.out.outage?.action === "none" && got.length === 0, "the next run, with the issue open, sends nothing again");
  const up = await runWith({ ALERT_WEBHOOK_URL: HOOK }, { down: false, issuesOpen: [DOWN_TITLE] });
  ok(up.out.outage?.action === "closed" && got.length === 1 && JSON.parse(got[0].body).events[0].event === "closed", "production answering again closes the issue and pushes that once");
  got.length = 0;
  mode = "fail";
  const failing = await runWith({ ALERT_WEBHOOK_URL: HOOK });
  ok(failing.out.ok === true && failing.out.outage?.action === "opened" && failing.out.push?.sent === false, "a receiver that fails does not stop the run or its issue");
  mode = "ok";
  got.length = 0;
  const badUrl = await runWith({ ALERT_WEBHOOK_URL: "http://hooks.example.test/plain" });
  ok(badUrl.out.outage?.action === "opened" && !("push" in badUrl.out) && got.length === 0, "an address that is not https is off, and the run goes on");

  // The write budget: with the channel on a run may make one issue write fewer.
  {
    const src = readFileSync(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
    ok(/pushUrl \? \{ maxWrites: MAX_ISSUE_WRITES - 1 \} : \{\}/.test(src) && typeof syncAlarms === "function" && MAX_ISSUE_WRITES > 2, "the push's request is taken from the issue-write budget, so the worst run makes no more subrequests");
    const readme = readFileSync(new URL("../workers/status-probe/README.md", import.meta.url), "utf8");
    ok(/ALERT_WEBHOOK_URL/.test(readme) && /wrangler secret put ALERT_WEBHOOK_URL/.test(readme), "the Worker's README says how to set it");
    const runbook = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
    ok(/ALERT_WEBHOOK_URL/.test(runbook), "the runbook names the setting");
  }
} catch (e) {
  ok(false, `unexpected: ${e?.stack || e}`);
} finally {
  receiver.closeAllConnections?.();
  await new Promise((r) => receiver.close(r));
}
console.log(`\ntest-push-alert: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
