// scripts/known-answer-run.mjs, offline: a stub server stands in for the local
// FREE_MODE boot and for the upstream's usage counter, so no model is called
// and nothing is spent. Covers the scoring (every case passes its right answer
// and fails a wrong one), the spend cap (list-price bound, measured bound, the
// key's remaining limit, an unreadable meter), drop detection across runs, and
// the private state files (0600).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASES, runKnownAnswer, detectDrops, selectCases, parsePrice } from "./known-answer-run.mjs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- fake catalog: prices are stub values, not anyone's real list price ----
const PRICES = {
  judge: "$0.25", "v1-embeddings": "$0.25", "v1-rerank": "$0.25", "v1-chat-nano": "$0.25", "v1-chat-nano-messages": "$0.25",
  summarize: "$0.25", "v1-chat-auto": "$0.5", "image-describe": "$0.5", "tts-lite": "$0.25", "v1-audio-transcriptions": "$0.25",
  "v1-chat-grounded": "$0.5", research: "$1", "domain-audit": "$1",
};
const PATHS = Object.fromEntries(Object.keys(PRICES).map((s) => [s, `/stub/${s}`]));

// Right answers, one per case id (the stub reads which case from the request body).
const chat = (t) => ({ choices: [{ message: { role: "assistant", content: t } }] });
const RIGHT = {
  "judge-paid": { answers: { paid_in_full: { type: "noul", noul: 0.97 }, balance_owed: { type: "noul", noul: 0.04 } } },
  "judge-route": { answers: { department: { type: "choice", choice: "billing", probabilities: { billing: 0.93, technical: 0.04, shipping: 0.03 } } } },
  "embed-order": { data: [{ index: 0, embedding: [1, 0, 0] }, { index: 1, embedding: [0.9, 0.1, 0] }, { index: 2, embedding: [0, 0, 1] }] },
  "rerank-order": { results: [{ index: 1, relevance_score: 0.91 }, { index: 2, relevance_score: 0.2 }, { index: 0, relevance_score: 0.01 }] },
  "chat-fact": chat("418"),
  "chat-table-sum": chat("54"),
  "chat-label-messages": { content: [{ type: "text", text: "Negative" }] },
  "summarize-facts": { summary: "Harlow is recalling 12,400 Model K2 heaters sold March to June over a faulty thermostat." },
  "chat-date-auto": chat("2026-04-13"),
  "vision-present": { results: [{ answer: "yes" }] },
  "vision-absent": { results: [{ answer: "no" }] },
  "speech-roundtrip": { text: "Please send the green box to dock 7." },
  "grounded-fact": chat("1889"),
  "research-fact": { report: "# Eiffel Tower\n\nCompleted in 1889 by the company of Gustave Eiffel [1].", sources: [{ n: 1 }] },
  "report-domain-audit": { report: "# Domain Security Audit: example.com\n\n**Overall grade: B** (82/100)\n\nThe grade is B, a composite of 82/100.", grade: "B", composite: 82, grounding: { verdict: "ok", checked: 2, supported: 2, unsupportedCount: 0, unsupported: [] } },
};
const WRONG = {
  "judge-paid": { answers: { paid_in_full: { type: "noul", noul: 0.2 }, balance_owed: { type: "noul", noul: 0.8 } } },
  "judge-route": { answers: { department: { type: "choice", choice: "shipping", probabilities: { billing: 0.1, technical: 0.1, shipping: 0.8 } } } },
  "embed-order": { data: [{ index: 0, embedding: [1, 0, 0] }, { index: 1, embedding: [0, 0, 1] }, { index: 2, embedding: [0.9, 0.1, 0] }] },
  "rerank-order": { results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.5 }] },
  "chat-fact": chat("96"),
  "chat-table-sum": chat("45"),
  "chat-label-messages": { content: [{ type: "text", text: "Positive" }] },
  "summarize-facts": { summary: "A heater maker announced a recall." },
  "chat-date-auto": chat("2026-04-14"),
  "vision-present": { results: [{ answer: "no" }] },
  "vision-absent": { results: [{ answer: "yes" }] },
  "speech-roundtrip": { text: "Please mend the clean fox." },
  "grounded-fact": chat("1887"),
  "research-fact": { report: "# Tower\n\nIt opened in 1887.", sources: [] },
  "report-domain-audit": { report: "# Domain Security Audit: example.com\n\n**Overall grade: B** (82/100)\n\nThe grade is A, a composite of 91/100.", grade: "B", composite: 82, grounding: { verdict: "unsupported_numbers", checked: 2, supported: 1, unsupportedCount: 1, unsupported: [{ text: "91" }] } },
};

// Which case a request belongs to, from a marker its body carries.
const MARKERS = [
  ["judge-paid", "Order 5521"], ["judge-route", "charged twice"], ["embed-order", "kitten"], ["rerank-order", "spider"],
  ["chat-fact", "Bay 7"], ["chat-table-sum", "washers"], ["chat-label-messages", "blender"], ["summarize-facts", "Harlow"],
  ["chat-date-auto", "INV-2291"], ["vision-present", "refrigerator"], ["vision-absent", "dog in this picture"], ["grounded-fact", "year only"],
  ["research-fact", "engineering company"], ["report-domain-audit", "example.com"],
];

function startStub() {
  const st = { usage: 10, remaining: null, usageStatus: 200, hits: [], mode: {}, override: {}, bumpPerCall: 0 };
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("latin1");
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const send = (status, body, type = "application/json") => { res.writeHead(status, { "content-type": type }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
      if (req.url === "/api/pricing") return send(200, { endpoints: Object.entries(PRICES).map(([slug, price]) => ({ slug, method: "POST", path: PATHS[slug], price })) });
      if (req.url === "/key") return st.usageStatus === 200 ? send(200, { data: { usage: st.usage, limit_remaining: st.remaining } }) : send(st.usageStatus, { error: "no" });
      const slug = Object.keys(PATHS).find((s) => PATHS[s] === req.url);
      if (!slug) return send(404, { error: "not found" });
      st.hits.push(slug);
      st.usage += st.bumpPerCall;
      if (slug === "tts-lite") return send(200, { audio: Buffer.from("fake-mp3").toString("base64"), format: "mp3" });
      const id = slug === "v1-audio-transcriptions" ? "speech-roundtrip" : (MARKERS.find(([, m]) => raw.includes(m)) || [])[0];
      if (st.override[id]) return send(st.override[id].status, st.override[id].body);
      return send(200, (st.mode[id] === "wrong" ? WRONG : RIGHT)[id] || { error: "unknown case" });
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ st, server, url: `http://127.0.0.1:${server.address().port}` })));
}

const stub = await startStub();
const dir = mkdtempSync(join(tmpdir(), "known-answer-test-"));
const base = { target: stub.url, usageUrl: `${stub.url}/key`, apiKey: "stub-key", stateDir: dir, settleMs: 0, log: () => {} };
const reset = () => { stub.st.hits = []; stub.st.mode = {}; stub.st.override = {}; stub.st.bumpPerCall = 0; stub.st.usage = 10; stub.st.remaining = null; stub.st.usageStatus = 200; };

try {
  // ---- every case: the right answer passes, a wrong one fails (no vacuous check) ----
  for (const c of CASES) {
    ok(c.check(c.id === "speech-roundtrip" ? { transcript: RIGHT[c.id].text } : RIGHT[c.id]).pass === true, `${c.id}: the right answer passes`);
    ok(c.check(c.id === "speech-roundtrip" ? { transcript: WRONG[c.id].text } : WRONG[c.id]).pass === false, `${c.id}: a wrong answer fails`);
    ok(c.check(null).pass === false && c.check({}).pass === false, `${c.id}: an empty answer fails`);
  }
  ok(new Set(CASES.map((c) => c.id)).size === CASES.length, "case ids are unique");
  ok(["judge", "embeddings", "chat", "summarize", "vision", "speech", "answer", "report"].every((f) => CASES.some((c) => c.family === f)), "every model-backed family has a case");
  ok(parsePrice("$0.003") === 0.003 && parsePrice("free") === null && parsePrice("$0") === null, "list prices parse; free or zero gives no bound");

  // ---- selection ----
  const ceil = (c) => c.slugs.reduce((a, s) => a + parsePrice(PRICES[s]), 0);
  const three = selectCases(CASES, { cheapest: 3, ceilingOf: ceil });
  ok(three.length === 3 && new Set(three.map((c) => c.family)).size === 3, "--cheapest 3 picks three cases from three families");
  ok(three.every((c) => ceil(c) <= 0.25), "--cheapest picks the lowest list prices");
  ok(selectCases(CASES, { only: ["report-domain-audit", "chat-fact"], ceilingOf: ceil }).map((c) => c.id).join() === "chat-fact,report-domain-audit", "--only keeps the named cases, cheapest first");

  // ---- a full run, every answer right: state written 0600, no drop ----
  reset();
  let r = await runKnownAnswer({ ...base, maxUsd: 100 });
  ok(r.results.length === CASES.length && r.results.every((x) => x.status === "pass"), `first run: all ${CASES.length} cases pass (${JSON.stringify(r.counts)})`);
  ok(r.drops.length === 0 && r.dropReport === null, "first run: no drop, no drop report");
  const statePath = join(dir, "state.json");
  ok(existsSync(statePath) && (statSync(statePath).mode & 0o777) === 0o600, "state.json is written 0600");
  const runs = join(dir, "runs");
  ok(existsSync(runs) && (statSync(runs).mode & 0o077) === 0, "runs/ is private (no group or other bits)");
  const state1 = JSON.parse(readFileSync(statePath, "utf8"));
  ok(Object.keys(state1.cases).length === CASES.length && state1.cases["chat-fact"].status === "pass", "state holds every case's result");
  ok(r.spend.listBoundUsd === CASES.reduce((a, c) => a + ceil(c), 0), "the list bound is the sum of every call's list price");
  ok(stub.st.hits.filter((s) => s === "tts-lite").length === 1 && stub.st.hits.includes("v1-audio-transcriptions"), "the speech case speaks, then transcribes its own clip");

  // ---- second run: one case now wrong -> one drop, a 0600 report ----
  reset();
  stub.st.mode["chat-fact"] = "wrong";
  r = await runKnownAnswer({ ...base, maxUsd: 100, now: () => new Date("2027-02-01T11:00:00Z") });
  ok(r.drops.length === 1 && r.drops[0].id === "chat-fact" && /passed on/.test(r.drops[0].why), "a case that passed and now fails is a drop");
  ok(r.dropReport && existsSync(r.dropReport) && (statSync(r.dropReport).mode & 0o777) === 0o600, "the drop report is written 0600");
  ok(/chat-fact/.test(readFileSync(r.dropReport, "utf8")) && !/stub-key/.test(readFileSync(r.dropReport, "utf8")), "the report names the case and never the key");
  ok(!readFileSync(statePath, "utf8").includes("stub-key") && !readFileSync(join(runs, "2027-02-01.json"), "utf8").includes("stub-key"), "no state file carries the key");

  // ---- drop rules, directly ----
  const at = "2027-01-01T00:00:00Z";
  ok(detectDrops({ a: { at, status: "pass", score: 0.9 } }, [{ id: "a", status: "pass", score: 0.6, detail: "" }], 0.15).length === 1, "a score that falls past the tolerance is a drop");
  ok(detectDrops({ a: { at, status: "pass", score: 0.9 } }, [{ id: "a", status: "pass", score: 0.8, detail: "" }], 0.15).length === 0, "a score inside the tolerance is not");
  ok(detectDrops({ a: { at, status: "pass", score: 1 } }, [{ id: "a", status: "upstream", score: null, detail: "" }]).length === 0, "one unmeasured run is not a drop");
  ok(detectDrops({ a: { at, status: "upstream", score: null } }, [{ id: "a", status: "upstream", score: null, detail: "" }]).length === 1, "two unmeasured runs in a row are a drop");
  ok(detectDrops({ a: { at, status: "fail", score: 0 } }, [{ id: "a", status: "fail", score: 0, detail: "" }]).length === 0, "a case failing on both runs is not a new drop");
  ok(detectDrops({}, [{ id: "a", status: "fail", score: 0, detail: "" }]).length === 0, "a first-ever result is not a drop");

  // ---- status of a refused or failed call ----
  reset();
  stub.st.override["chat-fact"] = { status: 503, body: { error: "upstream busy" } };
  stub.st.override["chat-table-sum"] = { status: 400, body: { error: "bad request" } };
  r = await runKnownAnswer({ ...base, maxUsd: 100, only: ["chat-fact", "chat-table-sum"] });
  const byId = Object.fromEntries(r.results.map((x) => [x.id, x]));
  ok(byId["chat-fact"].status === "upstream", "an upstream 503 is not measured (not a pass, not a fail)");
  ok(byId["chat-table-sum"].status === "fail" && /400/.test(byId["chat-table-sum"].detail), "our own 400 on a known-good request is a failure");

  // ---- the cap: list-price bound ----
  reset();
  r = await runKnownAnswer({ ...base, maxUsd: 0.6, only: ["judge-paid", "judge-route", "chat-fact", "report-domain-audit"] });
  ok(r.results.filter((x) => x.status === "pass").length === 2 && r.results.filter((x) => x.status === "capped").length === 2, "a cap of two list prices runs two cases and refuses the rest");
  ok(stub.st.hits.length === 2 && !stub.st.hits.includes("domain-audit"), "a refused case sends no request");
  ok(r.spend.listBoundUsd <= 0.6, "the list bound never passes the cap");

  // ---- the cap: the measured counter wins when it is higher ----
  reset();
  stub.st.bumpPerCall = 5; // each call costs far more than its list price says
  r = await runKnownAnswer({ ...base, maxUsd: 3, only: ["judge-paid", "judge-route", "chat-fact"] });
  ok(r.results[0].status === "pass" && r.results.slice(1).every((x) => x.status === "capped"), "measured spend over the cap refuses every later case");
  ok(stub.st.hits.length === 1, "only the first call was made");

  // ---- the key's remaining limit lowers the cap ----
  reset();
  stub.st.remaining = 0.3;
  r = await runKnownAnswer({ ...base, maxUsd: 100, only: ["judge-paid", "judge-route"] });
  ok(r.spend.capUsd === 0.3 && r.results.filter((x) => x.status === "capped").length === 1, "a key with less left than the cap is capped at what is left");

  // ---- an unreadable meter: no call is made ----
  reset();
  stub.st.usageStatus = 401;
  let threw = null;
  try { await runKnownAnswer({ ...base, maxUsd: 100 }); } catch (e) { threw = e; }
  ok(threw && threw.exit === 1 && /no call made/.test(threw.message), "an unreadable spend meter refuses the run");
  ok(stub.st.hits.length === 0, "and sends no request");

  // ---- capped cases are not written over the last result ----
  const before = JSON.parse(readFileSync(statePath, "utf8")).cases["report-domain-audit"];
  ok(before && before.status === "pass", "a capped case keeps its last measured result in state");

  // ---- setup errors ----
  let e2 = null;
  try { await runKnownAnswer({ ...base, stateDir: "" }); } catch (e) { e2 = e; }
  ok(e2 && e2.exit === 2, "no state directory is a setup error");
  e2 = null;
  try { await runKnownAnswer({ ...base, maxUsd: 0 }); } catch (e) { e2 = e; }
  ok(e2 && e2.exit === 2, "a zero cap is a setup error");
} finally {
  stub.server.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
