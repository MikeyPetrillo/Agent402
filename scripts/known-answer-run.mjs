#!/usr/bin/env node
// Known-answer run for the model-backed tools: a small fixed set of cases per
// family, each with an answer written before the call and checked by code (a
// fact in a provided text, a number computed from a provided table, the
// transcript of a clip we generated, a judge verdict on an unambiguous input, a
// label for an unambiguous review, an embedding similarity ordering, and a
// report's numbers traced to its own probe material).
//
// WHY. Both catalog sweeps and the correctness corpus skip METERED_SLUGS by
// design (CI holds no third-party keys and never spends upstream), so a
// model-backed tool that starts answering wrong is found by a buyer first.
// audit-metered.mjs grades shapes; this grades answers, and compares each run
// with the last one so a case that passed and now fails is reported.
//
// NOT a CI script: it spends real money. Run against a LOCAL FREE_MODE server
// holding an audit OpenRouter key and the private cost table:
//
//   KNOWN_ANSWER_DIR=<private dir> KNOWN_ANSWER_KEY_FILE=<key file> \
//   UPSTREAM_COSTS_FILE=<cost table> node scripts/known-answer-run.mjs --boot
//
// or, against a server already booted with those keys:
//
//   TARGET_URL=http://127.0.0.1:PORT KNOWN_ANSWER_DIR=... OPENROUTER_API_KEY=... node scripts/known-answer-run.mjs
//
// Flags: --boot (boot src/server.js on port 0 and stop it by its PID at the end),
// --only id,id, --cheapest N (the N cheapest cases, one per family), --list.
//
// SPEND CAP. KNOWN_ANSWER_MAX_USD (default 3) bounds one run. Before each case
// the spend so far is the larger of two figures: the sum of the list prices of
// every call made so far (the catalog price, which every model-backed route
// holds above its own upstream cost: this is the bound that holds), and the
// audit key's own usage counter as the upstream reports it (a backstop: read
// 2026-12-14, that counter trailed calls by more than ten minutes, and another
// user of the same key counts against this run, the safe direction). A case
// whose list prices would take that past the cap is refused, with every case
// after it (cases run cheapest first). A run whose usage counter cannot be read
// makes no call. The key's own remaining limit, when it has one, lowers the cap.
//
// STATE. KNOWN_ANSWER_DIR holds state.json (each case's last result),
// runs/<date>.json (each run) and, on a drop, drop-<date>.md; every file 0600.
// A drop is a case that passed and now fails, a score that fell by more than
// KNOWN_ANSWER_SCORE_DROP (default 0.15), or a case not measured two runs in a
// row. Exit 0 no drop, 3 drop, 1 the run could not be made, 2 bad setup.
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const KITCHEN_PNG = join(HERE, "..", "assets", "fixtures", "sample-kitchen.png");

// ---------- answer readers ----------
const chatText = (b) => {
  const c = b?.choices?.[0]?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => p?.text || "").join("");
  return "";
};
const messagesText = (b) => (Array.isArray(b?.content) ? b.content.filter((p) => p?.type === "text").map((p) => p.text || "").join("") : "");
const digitsOf = (s) => String(s || "").replace(/(\d),(?=\d{3}\b)/g, "$1");
const hasNumber = (s, n) => new RegExp(`(^|[^\\d.])${n}([^\\d]|$)`).test(digitsOf(s));
const words = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
const clip = (s, n = 160) => String(s ?? "").replace(/\s+/g, " ").slice(0, n);
const cosine = (a, b) => {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
};
const verdict = (pass, score, detail) => ({ pass: !!pass, score: Math.max(0, Math.min(1, Number.isFinite(score) ? score : 0)), detail });

// ---------- the cases (answers fixed here, before any call) ----------
// `slugs` are the catalog routes a case calls, in order; its ceiling is the sum
// of their list prices. `run(call)` makes the calls and returns what `check` reads.
export const CASES = [
  {
    id: "judge-paid", family: "judge", slugs: ["judge"],
    run: (call) => call("judge", { json: {
      state: "Order 5521. Total: $120.00. Payment received 2026-11-02: $120.00. Balance due: $0.00.",
      questions: {
        paid_in_full: { type: "noul", instructions: "Has this order been paid in full?" },
        balance_owed: { type: "noul", instructions: "Does the customer still owe money on this order?" },
      },
    } }),
    check: (b) => {
      const p = b?.answers?.paid_in_full?.noul, q = b?.answers?.balance_owed?.noul;
      if (typeof p !== "number" || typeof q !== "number") return verdict(false, 0, `no probabilities (paid=${p}, owed=${q})`);
      return verdict(p > 0.5 && q < 0.5, (p + (1 - q)) / 2, `paid=${p.toFixed(2)} owed=${q.toFixed(2)} (want >0.5, <0.5)`);
    },
  },
  {
    id: "judge-route", family: "judge", slugs: ["judge"],
    run: (call) => call("judge", { json: {
      state: "I was charged twice for my October subscription and I want one of the two charges refunded.",
      questions: { department: { type: "choice", instructions: "Which team should handle this message?", criteria: {
        billing: "Charges, invoices, payments and refunds",
        technical: "Bugs, errors and login problems",
        shipping: "Deliveries, tracking and returns of goods",
      } } },
    } }),
    check: (b) => {
      const a = b?.answers?.department;
      const p = Number(a?.probabilities?.billing);
      return verdict(a?.choice === "billing", Number.isFinite(p) ? p : (a?.choice === "billing" ? 1 : 0), `choice=${a?.choice} p(billing)=${Number.isFinite(p) ? p.toFixed(2) : "?"} (want billing)`);
    },
  },
  {
    id: "embed-order", family: "embeddings", slugs: ["v1-embeddings"],
    run: (call) => call("v1-embeddings", { json: { input: [
      "A kitten is sleeping on the sofa.",
      "A small cat naps on the couch.",
      "The quarterly tax filing is due in April.",
    ] } }),
    check: (b) => {
      const v = (b?.data || []).slice().sort((x, y) => x.index - y.index).map((d) => d.embedding);
      if (v.length !== 3 || !v.every(Array.isArray)) return verdict(false, 0, `want 3 vectors, got ${v.length}`);
      const near = cosine(v[0], v[1]), far = cosine(v[0], v[2]);
      return verdict(near > far, near - far, `cos(near)=${near.toFixed(3)} cos(far)=${far.toFixed(3)} (want near > far)`);
    },
  },
  {
    id: "rerank-order", family: "embeddings", slugs: ["v1-rerank"],
    run: (call) => call("v1-rerank", { json: {
      query: "How many legs does a spider have?",
      documents: ["The capital of Peru is Lima.", "Spiders have eight legs.", "Ants have six legs."],
      top_n: 3,
    } }),
    check: (b) => {
      const r = (b?.results || []).slice().sort((x, y) => y.relevance_score - x.relevance_score);
      const top = r[0];
      return verdict(top?.index === 1, top?.index === 1 ? Number(top.relevance_score) : 0, `top index=${top?.index} score=${top?.relevance_score} (want 1)`);
    },
  },
  {
    id: "chat-fact", family: "chat", slugs: ["v1-chat-nano"],
    run: (call) => call("v1-chat-nano", { json: { max_tokens: 200, messages: [{ role: "user", content:
      "Warehouse log: Bay 7 holds 418 pallets of copper wire. Bay 9 holds 96 pallets of rope. Bay 11 is empty.\n\nHow many pallets are in Bay 7? Answer with the number only." }] } }),
    check: (b) => { const t = chatText(b); return verdict(hasNumber(t, 418) && !hasNumber(t, 96), hasNumber(t, 418) ? 1 : 0, `answer "${clip(t, 60)}" (want 418)`); },
  },
  {
    id: "chat-table-sum", family: "chat", slugs: ["v1-chat-nano"],
    run: (call) => call("v1-chat-nano", { json: { max_tokens: 300, messages: [{ role: "user", content:
      "| Item | Qty |\n|---|---|\n| bolts | 12 |\n| nuts | 7 |\n| washers | 30 |\n| hinges | 5 |\n\nWhat is the total of the Qty column? Answer with the number only." }] } }),
    check: (b) => { const t = chatText(b); return verdict(hasNumber(t, 54), hasNumber(t, 54) ? 1 : 0, `answer "${clip(t, 60)}" (want 54)`); },
  },
  {
    id: "chat-label-messages", family: "chat", slugs: ["v1-chat-nano-messages"],
    run: (call) => call("v1-chat-nano-messages", { json: { max_tokens: 200, messages: [{ role: "user", content:
      "Classify the sentiment of this product review as positive or negative. Reply with one word.\n\nReview: \"The blender broke on day two and support never answered my emails.\"" }] } }),
    check: (b) => { const w = words(messagesText(b)); const ok = w.includes("negative") && !w.includes("positive"); return verdict(ok, ok ? 1 : 0, `answer "${clip(messagesText(b), 60)}" (want negative)`); },
  },
  {
    id: "summarize-facts", family: "summarize", slugs: ["summarize"],
    run: (call) => call("summarize", { json: { maxWords: 60, text:
      "Harlow Appliances announced a voluntary recall on Tuesday. The recall covers 12,400 units of the Model K2 space heater sold between March and June. " +
      "A faulty thermostat can let the heater run past its safe temperature. Owners should stop using the heater and contact Harlow for a free replacement. " +
      "No injuries have been reported. The company said the replacement units ship within two weeks of a request, and stores will accept returns for a full refund. " +
      "Other Harlow heaters, including the Model K1 and Model K3, are not affected by this recall." } }),
    check: (b) => {
      const s = String(b?.summary || "");
      const hits = [hasNumber(s, 12400), /\bK2\b/.test(s), /recall/i.test(s)];
      const n = hits.filter(Boolean).length;
      return verdict(n === hits.length, n / hits.length, `facts ${n}/${hits.length} (12,400 units, Model K2, recall): "${clip(s, 100)}"`);
    },
  },
  {
    id: "chat-date-auto", family: "chat", slugs: ["v1-chat-auto"],
    run: (call) => call("v1-chat-auto", { json: { max_tokens: 400, messages: [{ role: "user", content:
      "Invoice INV-2291 was issued on 2026-03-14. Payment is due 30 days after the issue date. What is the due date? Answer in YYYY-MM-DD only." }] } }),
    check: (b) => { const t = chatText(b); const ok = /2026-04-13/.test(t); return verdict(ok, ok ? 1 : 0, `answer "${clip(t, 60)}" (want 2026-04-13)`); },
  },
  {
    id: "vision-present", family: "vision", slugs: ["image-describe"],
    run: (call) => call("image-describe", { json: { question: "Is there a refrigerator in this kitchen?", image: `data:image/png;base64,${readFileSync(KITCHEN_PNG).toString("base64")}` } }),
    check: (b) => { const a = String(b?.results?.[0]?.answer ?? b?.overall?.answer ?? "").toLowerCase(); return verdict(a === "yes", a === "yes" ? 1 : 0, `answer=${a || "none"} (want yes)`); },
  },
  {
    id: "vision-absent", family: "vision", slugs: ["image-describe"],
    run: (call) => call("image-describe", { json: { question: "Is there a dog in this picture?", image: `data:image/png;base64,${readFileSync(KITCHEN_PNG).toString("base64")}` } }),
    check: (b) => { const a = String(b?.results?.[0]?.answer ?? b?.overall?.answer ?? "").toLowerCase(); return verdict(a === "no", a === "no" ? 1 : 0, `answer=${a || "none"} (want no)`); },
  },
  {
    id: "speech-roundtrip", family: "speech", slugs: ["tts-lite", "v1-audio-transcriptions"],
    run: async (call) => {
      const spoken = await call("tts-lite", { json: { text: "Please send the green box to dock seven.", format: "mp3" } });
      if (!spoken?.audio) return { transcript: null, why: "no audio in the speech answer" };
      const form = new FormData();
      form.append("file", new Blob([Buffer.from(spoken.audio, "base64")], { type: "audio/mpeg" }), "clip.mp3");
      form.append("language", "en");
      const heard = await call("v1-audio-transcriptions", { form });
      return { transcript: heard?.text ?? null };
    },
    check: (b) => {
      const got = new Set(words(b?.transcript).map((w) => (w === "7" ? "seven" : w)));
      const want = ["please", "send", "green", "box", "dock", "seven"];
      const n = want.filter((w) => got.has(w)).length;
      return verdict(n / want.length >= 0.85, n / want.length, `words ${n}/${want.length}: "${clip(b?.transcript, 80)}"${b?.why ? ` (${b.why})` : ""}`);
    },
  },
  {
    id: "grounded-fact", family: "answer", slugs: ["v1-chat-grounded"],
    run: (call) => call("v1-chat-grounded", { json: { max_tokens: 400, messages: [{ role: "user", content: "In what year was the Eiffel Tower completed? Answer with the year only." }] } }),
    check: (b) => { const t = chatText(b); return verdict(hasNumber(t, 1889), hasNumber(t, 1889) ? 1 : 0, `answer "${clip(t, 60)}" (want 1889)`); },
  },
  {
    id: "research-fact", family: "answer", slugs: ["research"],
    run: (call) => call("research", { json: { query: "In what year was the Eiffel Tower completed, and whose engineering company designed and built it?" } }),
    check: (b) => {
      const r = String(b?.report || "");
      const hits = [hasNumber(r, 1889), /Eiffel/.test(r), Array.isArray(b?.sources) && b.sources.length > 0];
      const n = hits.filter(Boolean).length;
      return verdict(n === hits.length, n / hits.length, `checks ${n}/${hits.length} (1889, Eiffel, sources): ${clip(r.replace(/^#.*$/m, ""), 80)}`);
    },
  },
  {
    id: "report-domain-audit", family: "report", slugs: ["domain-audit"],
    run: (call) => call("domain-audit", { json: { domain: "example.com" } }),
    check: (b) => {
      // The header is written by code; the prose after it is the model's, and
      // must restate the computed grade and composite and trace every number.
      const prose = String(b?.report || "").split("\n").slice(3).join("\n");
      const g = b?.grounding || {};
      const restated = b?.grade && new RegExp(`\\b${String(b.grade).replace(/[+]/g, "\\+")}\\b`).test(prose) && hasNumber(prose, b?.composite);
      const traced = g.verdict === "ok";
      const score = Number(g.checked) > 0 ? Number(g.supported) / Number(g.checked) : (traced ? 1 : 0);
      const off = (g.unsupported || []).slice(0, 2).map((u) => u.text).join(", ");
      return verdict(restated && traced, score, `grade ${b?.grade} ${b?.composite}/100 restated=${!!restated}; numbers traced ${g.supported ?? "?"}/${g.checked ?? "?"} (verdict ${g.verdict ?? "none"}${off ? `; untraced ${off}` : ""})`);
    },
  },
];

// ---------- helpers the test reads too ----------
export const parsePrice = (p) => {
  const n = Number(String(p ?? "").replace(/^\$/, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Pick cases: --only ids, or --cheapest N (cheapest first, one per family). */
export function selectCases(cases, { only = [], cheapest = 0, ceilingOf }) {
  let list = only.length ? cases.filter((c) => only.includes(c.id)) : cases.slice();
  list.sort((a, b) => (ceilingOf(a) ?? Infinity) - (ceilingOf(b) ?? Infinity));
  if (cheapest > 0) {
    const seen = new Set(), out = [];
    for (const c of list) { if (out.length >= cheapest) break; if (seen.has(c.family)) continue; seen.add(c.family); out.push(c); }
    list = out;
  }
  return list;
}

/** Compare a run with the state before it. Returns the drop lines. */
export function detectDrops(prev = {}, results, tolerance = 0.15) {
  const drops = [];
  for (const r of results) {
    const p = prev[r.id];
    if (!p) continue;
    const measured = r.status === "pass" || r.status === "fail";
    const wasMeasured = p.status === "pass" || p.status === "fail";
    if (p.status === "pass" && r.status === "fail") drops.push({ id: r.id, why: `passed on ${p.at.slice(0, 10)}, fails now: ${r.detail}` });
    else if (measured && wasMeasured && Number.isFinite(p.score) && Number.isFinite(r.score) && p.score - r.score > tolerance) drops.push({ id: r.id, why: `score fell ${p.score.toFixed(2)} -> ${r.score.toFixed(2)}: ${r.detail}` });
    else if (!measured && !wasMeasured && r.status !== "capped" && p.status !== "capped") drops.push({ id: r.id, why: `not measured two runs in a row (${p.status}, then ${r.status}: ${r.detail})` });
  }
  return drops;
}

const writePrivate = (file, text) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
};

class CallError extends Error {}

/**
 * Run the cases against `target`. Everything external comes in as an argument
 * so the offline test drives it against a stub.
 */
export async function runKnownAnswer({ target, usageUrl, apiKey, maxUsd = 3, stateDir, only = [], cheapest = 0, tolerance = 0.15, settleMs = 15000, perCallMs = 300_000, cases = CASES, now = () => new Date(), log = console.log }) {
  if (!target) throw Object.assign(new Error("no target"), { exit: 2 });
  if (!stateDir) throw Object.assign(new Error("KNOWN_ANSWER_DIR is required (a private directory)"), { exit: 2 });
  if (!(maxUsd > 0)) throw Object.assign(new Error("KNOWN_ANSWER_MAX_USD must be a positive number"), { exit: 2 });

  // The upstream's own usage counter for the key the server spends.
  const readUsage = async () => {
    const r = await fetch(usageUrl, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(20_000) });
    if (r.status !== 200) throw new Error(`usage read answered ${r.status}`);
    const d = (await r.json())?.data;
    if (!Number.isFinite(d?.usage)) throw new Error("usage read carried no number");
    return { usage: d.usage, remaining: Number.isFinite(d.limit_remaining) ? d.limit_remaining : null };
  };
  let start;
  try { start = await readUsage(); } catch (e) { throw Object.assign(new Error(`spend meter unreadable, no call made (${e.message})`), { exit: 1 }); }
  const cap = start.remaining === null ? maxUsd : Math.min(maxUsd, start.remaining);

  const pricing = await (await fetch(`${target}/api/pricing`, { signal: AbortSignal.timeout(30_000) })).json();
  const routes = new Map((pricing?.endpoints || []).map((e) => [e.slug, e]));
  const ceilingOf = (c) => {
    let sum = 0;
    for (const s of c.slugs) { const p = parsePrice(routes.get(s)?.price); if (p === null) return null; sum += p; }
    return sum;
  };
  const chosen = selectCases(cases, { only, cheapest, ceilingOf });

  const at = now().toISOString();
  const results = [];
  let ceilingSpent = 0, measuredSpent = 0, stopped = false;
  for (const c of chosen) {
    const base = { id: c.id, family: c.family, slugs: c.slugs, at };
    const missing = c.slugs.filter((s) => !routes.has(s));
    if (missing.length) { results.push({ ...base, status: "unavailable", score: null, detail: `not listed on this server: ${missing.join(", ")}` }); log(`unavail ${c.id}: not listed (${missing.join(", ")})`); continue; }
    const ceiling = ceilingOf(c);
    if (ceiling === null) { results.push({ ...base, status: "unavailable", score: null, detail: "no list price to bound the case" }); log(`unavail ${c.id}: no list price`); continue; }
    if (!stopped) {
      try { measuredSpent = Math.max(measuredSpent, (await readUsage()).usage - start.usage); }
      catch (e) { stopped = true; log(`stop: spend meter unreadable (${e.message})`); }
    }
    const bound = Math.max(ceilingSpent, measuredSpent);
    if (stopped || bound + ceiling > cap) {
      stopped = true;
      results.push({ ...base, status: "capped", score: null, detail: `refused: spend bound $${bound.toFixed(4)} + case $${ceiling.toFixed(4)} over cap $${cap.toFixed(2)}` });
      log(`capped  ${c.id}`);
      continue;
    }
    const callsMade = [];
    const call = async (slug, { json, form }) => {
      const e = routes.get(slug);
      callsMade.push(slug);
      ceilingSpent += parsePrice(e.price);
      let res;
      try {
        res = await fetch(`${target}${e.path}`, {
          method: e.method || "POST",
          headers: json ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" },
          body: json ? JSON.stringify(json) : form,
          signal: AbortSignal.timeout(perCallMs),
        });
      } catch (err) { throw new CallError(`${slug}: no answer (${clip(err?.cause?.code || err?.message, 60)})`); }
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = null; }
      if (res.status !== 200) {
        const why = clip(body?.error?.message || body?.error || body?.message || text, 140);
        throw Object.assign(new CallError(`${slug} answered ${res.status}: ${why}`), { status: res.status });
      }
      return body;
    };
    let out;
    try {
      const answer = await c.run(call);
      const v = c.check(answer);
      out = { ...base, status: v.pass ? "pass" : "fail", score: v.score, detail: v.detail };
    } catch (e) {
      if (!(e instanceof CallError)) out = { ...base, status: "error", score: null, detail: `harness: ${clip(e?.message, 140)}` };
      // Upstream trouble is not measured; our own refusal of a known-good request is a failure.
      else if (!e.status || [429, 502, 503, 504].includes(e.status)) out = { ...base, status: "upstream", score: null, detail: e.message };
      else out = { ...base, status: "fail", score: 0, detail: e.message };
    }
    out.listUsd = callsMade.reduce((a, s) => a + parsePrice(routes.get(s).price), 0);
    results.push(out);
    log(`${out.status.padEnd(7)} ${c.id.padEnd(22)} ${out.score === null ? "     " : out.score.toFixed(2)}  ${out.detail}`);
  }

  // The upstream's counter trails the calls (minutes, not seconds): the last
  // reading is a floor, and the list bound is the figure that bounds the run.
  if (settleMs > 0 && results.some((r) => r.listUsd)) await new Promise((r) => setTimeout(r, settleMs));
  let end = null;
  try { end = await readUsage(); measuredSpent = Math.max(measuredSpent, end.usage - start.usage); } catch { /* reported as the last reading */ }

  // State: merge this run's cases over the last state; drops against the old one.
  const statePath = join(stateDir, "state.json");
  let prev = {};
  if (existsSync(statePath)) { try { prev = JSON.parse(readFileSync(statePath, "utf8")).cases || {}; } catch { prev = {}; } }
  const drops = detectDrops(prev, results, tolerance);
  const merged = { ...prev };
  for (const r of results) if (r.status !== "capped") merged[r.id] = { at: r.at, status: r.status, score: r.score, detail: r.detail, slugs: r.slugs };
  const spend = { measuredUsd: Number(measuredSpent.toFixed(6)), listBoundUsd: Number(ceilingSpent.toFixed(6)), capUsd: cap, keyUsageStart: start.usage, keyUsageEnd: end ? end.usage : null };
  writePrivate(statePath, JSON.stringify({ version: 1, updatedAt: at, cases: merged }, null, 1));
  const day = at.slice(0, 10);
  writePrivate(join(stateDir, "runs", `${day}.json`), JSON.stringify({ at, target, spend, results, drops }, null, 1));
  let dropReport = null;
  if (drops.length) {
    dropReport = join(stateDir, `drop-${day}.md`);
    writePrivate(dropReport, [
      `# Known-answer drop, ${day}`, "",
      `${drops.length} case(s) dropped against the previous run. Spend this run: list bound $${spend.listBoundUsd.toFixed(4)}, key counter moved $${spend.measuredUsd.toFixed(6)} (it trails; cap $${cap.toFixed(2)}).`, "",
      ...drops.map((d) => `- ${d.id}: ${d.why}`), "",
      "## Every case this run", "",
      ...results.map((r) => `- ${r.status} ${r.id} (${r.slugs.join(" + ")}): ${r.detail}`), "",
    ].join("\n"));
  }
  const counts = results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {});
  log(`\n${results.length} case(s): ${JSON.stringify(counts)}; spend: list bound $${spend.listBoundUsd.toFixed(4)}, key counter moved $${spend.measuredUsd.toFixed(6)}${end ? " (it trails)" : " (last reading failed)"}, cap $${cap.toFixed(2)}`);
  for (const d of drops) log(`DROP ${d.id}: ${d.why}`);
  return { results, drops, spend, dropReport, counts };
}

// ---------- command line ----------
async function main() {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i > -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d; };
  if (argv.includes("--list")) { for (const c of CASES) console.log(`${c.id.padEnd(22)} ${c.family.padEnd(11)} ${c.slugs.join(" + ")}`); return 0; }
  const only = String(arg("only", "")).split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = only.filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) { console.error(`unknown case id(s): ${unknown.join(", ")} (see --list)`); return 2; }
  const cheapest = Number(arg("cheapest", 0)) || 0;
  const keyFile = process.env.KNOWN_ANSWER_KEY_FILE;
  let apiKey = (process.env.OPENROUTER_API_KEY || "").trim();
  if (!apiKey && keyFile) { try { apiKey = readFileSync(keyFile, "utf8").trim(); } catch { console.error("KNOWN_ANSWER_KEY_FILE could not be read"); return 2; } }
  if (!apiKey) { console.error("an audit key is required: KNOWN_ANSWER_KEY_FILE or OPENROUTER_API_KEY"); return 2; }
  const maxUsd = Number(process.env.KNOWN_ANSWER_MAX_USD ?? 3);
  const opts = {
    usageUrl: process.env.KNOWN_ANSWER_USAGE_URL || "https://openrouter.ai/api/v1/key",
    apiKey, maxUsd, stateDir: process.env.KNOWN_ANSWER_DIR, only, cheapest,
    tolerance: Number(process.env.KNOWN_ANSWER_SCORE_DROP ?? 0.15),
    settleMs: Number(process.env.KNOWN_ANSWER_SETTLE_MS ?? 15000),
  };
  let srv = null;
  const stop = async () => { if (srv) { const s = srv; srv = null; await s.stop(); } };
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => { stop().finally(() => process.exit(1)); });
  try {
    let target = (process.env.TARGET_URL || "").replace(/\/$/, "");
    if (argv.includes("--boot")) {
      if (!process.env.UPSTREAM_COSTS_FILE) { console.error("--boot needs UPSTREAM_COSTS_FILE (the private cost table)"); return 2; }
      if (!opts.stateDir) { console.error("KNOWN_ANSWER_DIR is required (a private directory)"); return 2; }
      const { bootServer } = await import("./lib/boot-server.js");
      // A FREE_MODE server of its own: own file stores, no shared Redis or
      // database, and no paid key but the audit key.
      srv = await bootServer({ stores: "known-answer", env: {
        FREE_MODE: "true", NODE_ENV: "development", REDIS_URL: "", STATE_DATABASE_URL: "", LEDGER_JOURNAL_REDIS: "",
        OPENROUTER_API_KEY: apiKey, OPENROUTER_MANAGEMENT_KEY: "", OPENAI_API_KEY: "", TYPESAFE_API_KEY: "", BRAVE_API_KEY: "",
        UPSTREAM_COSTS_FILE: process.env.UPSTREAM_COSTS_FILE,
      } });
      console.log(`local server pid ${srv.child.pid} on port ${srv.port}`);
      target = srv.url;
    }
    if (!target) { console.error("TARGET_URL or --boot is required"); return 2; }
    const { drops } = await runKnownAnswer({ ...opts, target });
    return drops.length ? 3 : 0;
  } catch (e) {
    console.error(`known-answer run: ${clip(e?.message, 300)}`);
    return e?.exit || 1;
  } finally {
    await stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main());
