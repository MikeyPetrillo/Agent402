// "What do you want to get done?": six jobs, each a ready-to-run example, shown
// right after credits are bought (/credits/thanks) and on the balance page
// (/credits/account) while a balance is open. The same runner answers "Run
// with my credits" for any other tool a page may run (src/credits-run.js).
//
// A choice is offered only when its tool is in the catalog this server lists,
// is configured here (src/credits-coverage.js coverageReady) and is paid from
// credits at one fixed price. Its price is the catalog's, read at each render.
//
// A RUN is an ordinary credits call. The page never holds a key: the signed-in
// account names one of its own balances by key id, and the call goes to the
// tool's own route over the loopback with a one-call handle
// (src/mcp-loopback.js), so the credits gate (src/credits.js) holds the price
// first, applies the balance's own limits and freezes, and debits only a
// success. It runs only the tool the page showed, with its one field as the
// person left it, at no more than the price the button showed; the tool's own
// checks of that value are the route's, as on any call. A press carries its own id, so a press sent twice is one
// charge: its outcome is noted in the shared store (PRESSES, below).
//
// COUNTED: which of the six buttons was pressed, per UTC day
// (src/credits-ops-counts.js). That request carries no session and nothing
// else is kept.
import { coverageReady, creditsPay, fixedPriceUsd } from "./credits-coverage.js";
import { creditsConnectorOn } from "./credits-sales.js";
import { CHARGED_OWED_WORDS } from "./settle-first-copy.js";
import { codeBlock, esc, urlSeams } from "./ledger-chrome.js";
import { openGrantHandle, openLoopbackCall, closeLoopbackCall, cutLoopbackCall, onceCallerDone, loopbackGrantOf } from "./mcp-loopback.js";
import { createHash } from "node:crypto";
import { keptAnswerBytes } from "./idempotency.js";
import { KEPT_FILE_MS, holdsFile } from "./file-answer.js";
import { createLocalIdempotencyStore, IDEM_TTL_MS } from "./idempotency-store.js";
import { IDEM_INLINE_MAX_BYTES } from "./idempotency-limits.js";
import { withoutChargeClaim } from "./not-charged.js";
import { STT_TIERS } from "./tools/stt-kit.js";
import { AI_GENERATED_HEADER } from "./ai-generated.js";
import { creditsRunConfig, creditsRunInput, creditsRunLine, isChat, runKind, RUN_TOOLS_MAX } from "./credits-run.js";
import { toolLine } from "./pages.js";
import { AI_VOICE_SENTENCE } from "./ai-voice.js";
import { personWords } from "./person-errors.js";
import { LAST_ANSWER_MS, lastAnswerAttr, lastAnswerOn } from "./credits-last-answer.js";
import { isBinaryListing } from "./tool-media-type.js";

/** The page waits this long for a run; the route ends its work, uncharged, before it. */
export const START_RUN_MS = 90_000;
const CHARGE_WAIT_MS = 3_000;
const SHOWN_TEXT_MAX = 200_000;
export const PRESS_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

const attribution = (j) => [j?.attributionText || j?.credit].filter((t) => typeof t === "string" && t);
const text = (...parts) => ({ kind: "text", text: parts.flat().filter((p) => typeof p === "string" && p.trim()).join("\n\n").slice(0, SHOWN_TEXT_MAX) });

// In page order. `field` is the one input a person may change before running:
// its name in the tool's input, its label, its longest value and the example
// it starts with (absent: the tool's own published one). `app` is the sentence
// to paste into an AI app, before and after that value; `show` reads the answer
// into what the page displays, always as text or one image.
const LINK = { kind: "link", max: 2_048 };
export const START_CHOICES = Object.freeze([
  { id: "speech", label: "Transcribe a recording", slug: "transcribe", field: { name: "url", label: "Link to the recording", ...LINK },
    app: "Use Agent402 to transcribe this recording: ", show: (j) => text(j.text) },
  { id: "pdfs", label: "Read a PDF", slug: "pdf-to-markdown", field: { name: "url", label: "Link to the PDF", ...LINK },
    app: "Use Agent402 to read this PDF and give me the main points: ", show: (j) => text(j.markdown) },
  { id: "weather", label: "Check the weather", slug: "weather-current", field: { name: "place", label: "Place", max: 100, example: "Paris" },
    app: "Use Agent402 to check the weather right now in ",
    show: (j, i) => { const c = j.current || {}, at = [j.place?.name, j.place?.region, j.place?.country].filter((x, n, all) => typeof x === "string" && x && all.indexOf(x) === n).join(", ") || i.place; return text(`${at}: ${c.condition}, ${c.temperature} ${c.unit}, feels like ${c.feelsLike} ${c.unit}. Wind ${c.windSpeed} ${c.windUnit}, humidity ${c.humidity}%.`, [...attribution(j), j.place?.credit].join(" ").replace(/\bCC BY((?:-[A-Z]{2})*) (\d)/g, "CC\u00a0BY$1\u00a0$2")); } },
  { id: "pages", label: "Get a web page as text", slug: "extract", field: { name: "url", label: "Link to the page", ...LINK },
    app: "Use Agent402 to read this page and give me the main points: ", show: (j) => text(j.title, j.markdown) },
  { id: "images", label: "Make a picture", slug: "image-gen", field: { name: "prompt", label: "What the picture shows", max: 1_000, example: "A lighthouse at sunrise, painted in watercolor" },
    app: "Use Agent402 to make this picture: ",
    show: (j, i) => (typeof j.image === "string" && /^[A-Za-z0-9+/=]+$/.test(j.image) ? { kind: "image", src: `data:image/png;base64,${j.image}`, alt: i.prompt } : text("The picture could not be shown.")) },
  { id: "research", label: "Research a question", slug: "answer", field: { name: "q", label: "Your question", max: 400, example: "How are solar panels recycled today?" },
    app: "Use Agent402 web answer to research this, and list the sources: ",
    show: (j) => text(j.answer, (Array.isArray(j.citations) ? j.citations : []).map((c) => c?.url).filter((u) => /^https?:\/\//.test(String(u))).slice(0, 5).join("\n")) },
].map(Object.freeze));
export const START_IDS = Object.freeze(START_CHOICES.map((c) => c.id));

const usdText = (n) => `$${n.toFixed(3).replace(/0$/, "")}`;

// What a longer recording costs, said beside the field: the price of every
// example is fixed whatever the input, up to the tool's own limit.
function longerSpeech(bySlug) {
  const pro = bySlug.get("transcribe-pro")?.def, usd = fixedPriceUsd(pro);
  return usd == null || !creditsPay(pro) ? { upTo: STT_TIERS.transcribe.maxMinutes } : { upTo: STT_TIERS.transcribe.maxMinutes, then: STT_TIERS["transcribe-pro"].maxMinutes, price: usdText(usd), slug: "transcribe-pro" };
}

/** The value a run takes, or why not: the form's own rules, read again here. */
export function startValue(field, raw) {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) return { error: "Fill in the field first." };
  if (v.length > field.max) return { error: `Keep it to ${field.max.toLocaleString("en-US")} characters.` };
  if (field.kind === "link") {
    let u = null;
    try { u = new URL(v); } catch { /* said below */ }
    if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || /\s/.test(v)) return { error: "Enter a full link that starts with https://." };
  }
  return { value: v };
}

/** The choices this server offers now, with everything the page draws. */
export function startChoices(catalog, baseUrl) {
  const bySlug = new Map(Object.entries(catalog || {}).map(([route, def]) => [def?.slug, { route, def }]));
  return START_CHOICES.flatMap((c) => {
    const hit = bySlug.get(c.slug);
    const priceUsd = fixedPriceUsd(hit?.def);
    if (!hit || priceUsd == null || !creditsPay(hit.def) || !coverageReady(c.slug)) return [];
    const value = c.field.example ?? hit.def.discovery?.input?.[c.field.name];
    if (typeof value !== "string" || !value) return [];
    const [method, path] = String(hit.def.route || hit.route).split(" ");
    const longer = c.id === "speech" ? longerSpeech(bySlug) : null;
    return [{ id: c.id, label: c.label, slug: c.slug, field: c.field, value, priceUsd, price: usdText(priceUsd), method, url: `${baseUrl}${path}`, app: c.app, modelBacked: Boolean(hit.def.modelBacked), ...(longer ? { longer } : {}), def: { ...hit.def, route: `${method} ${path}` } }];
  });
}

/** The lines the purchase email carries: [{ label, url }]. Each link opens the example; none runs it. */
export const startLinks = (catalog, baseUrl) => startChoices(catalog, baseUrl).map((c) => ({ label: c.label, url: `${baseUrl}/credits/account?do=${c.id}` }));

export const START_CSS = `
  .st{margin:var(--sp-5) 0 var(--sp-7);text-align:left}
  .st h2{font-weight:700;font-size:var(--fs-xl);line-height:1.3;margin:0 0 var(--sp-3);color:var(--ink)}
  .st h3{font-weight:600;font-size:var(--fs-lg);line-height:1.3;margin:0;color:var(--ink)}
  .st-choices{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--sp-2)}
  .st-panel{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--sp-4h);margin-top:var(--sp-3);border:1px solid var(--hairline);border-radius:var(--radius);background:var(--card);padding:var(--sp-4h)}
  .st-panel[hidden]{display:none}
  .st-run,.st-copy{min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:var(--sp-3)}
  .st-copy{align-items:stretch}
  .st-copy .ml-code{margin:0}
  .st-copy [data-fill].st-typed{overflow-wrap:anywhere}
  .st-keep{white-space:nowrap}
  .st p{font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:0}
  .st-said:empty{display:none}
  .st-said.bad{color:var(--bad)}
  .st-out{width:100%;min-width:0}
  .st-out[hidden]{display:none}
  .st-out pre{white-space:pre-wrap;overflow-wrap:break-word;font-family:var(--font-body);font-size:var(--fs-md);line-height:1.55;color:var(--ink);max-height:22em;overflow:auto;margin:0}
  .st-out img{display:block;width:100%;max-width:420px;height:auto;border-radius:var(--radius)}
  .st .btn[aria-disabled="true"]{opacity:.5;cursor:default}
  .st-find .st-said{margin-top:var(--sp-2)}
  .st-find{margin-top:var(--sp-4h)}
  .st-field{width:100%}
  .st-field label,.st-find label{display:block;font-size:var(--fs-sm);font-weight:500;color:var(--ink);margin:0 0 var(--sp-1)}
  .st-find-row{display:flex;gap:var(--sp-2);max-width:520px}
  .st-field .st-err{color:var(--bad);margin-top:var(--sp-1)}
  .st-err:empty{display:none}
  .st-field input{width:100%}
  .st-field input,.st-find input{flex:1;min-width:0;min-height:44px;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-body);font-size:var(--fs-prose);padding:0 var(--sp-3)}
  .st-hits{list-style:none;margin:var(--sp-2) 0 0;padding:0}
  .st-hits:empty{display:none}
  .st-hits li{border-top:1px solid var(--hairline);padding:var(--sp-2) 0;font-size:var(--fs-md)}
  .st-hit{display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp-2) var(--sp-3)}
  .st-hit>a:first-child{flex:1 1 12em;min-width:0}
  .st-hit .btn{min-height:44px}
  .st-hits li>p{font-size:var(--fs-sm)}
  .st-hits .st-hit>span{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);white-space:nowrap}
  @media (min-width:480px){.st-choices{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media (min-width:768px){.st-choices{grid-template-columns:repeat(3,minmax(0,1fr))}}
  @media (min-width:1000px){.st-panel{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

// Escaped text whose addresses may wrap after "/", "." and, in a query, "+" and "&".
const seamed = (t) => String(t).split(/(https?:\/\/[^\s"']+)/).map((p, i) => (i % 2 ? urlSeams(p).replace(/(\+|&amp;|\?)(?=\w)/g, "$1<wbr>") : esc(p))).join("");
// The field's value inside a copied line. assets/js/credits-start.js writes the
// changed value the same way: "query" as a form value (which quotes nothing a
// shell reads in double quotes), "json" as JSON text inside single quotes.
export const asQuery = (v) => new URLSearchParams({ v }).toString().slice(2);
export const asJson = (v) => JSON.stringify(v).slice(1, -1).replace(/'/g, "'\\''");
const fill = (how, v) => `<span data-fill="${how}">${how === "query" ? esc(asQuery(v)).replace(/\+(?=\w)/g, "+<wbr>") : seamed(how === "json" ? asJson(v) : v)}</span>`;
function callHtml(c) {
  const auth = esc('-H "Authorization: Bearer YOUR_CREDITS_KEY"');
  return c.method === "GET" ? `curl ${auth} "${seamed(`${c.url}?${c.field.name}=`)}${fill("query", c.value)}"`
    : `curl -X ${esc(c.method)} ${auth} -H "Content-Type: application/json" <span class="st-keep">-d '{"${esc(c.field.name)}":"</span>${fill("json", c.value)}"}' ${seamed(c.url)}`;
}
const longerHtml = (l) => `<p>Up to ${esc(l.upTo)} minutes.${l.slug ? ` Up to ${esc(l.then)} minutes costs ${esc(l.price)} with <a href="/tools/${esc(l.slug)}">${esc(l.slug)}</a>.` : ""}</p>`;

/** The section, in a <template> assets/js/credits-start.js draws ("" when nothing is offered). */
export function startTemplate(choices, { connector = creditsConnectorOn(), primary = true } = {}) {
  if (!choices.length) return "";
  const panel = (c) => `
      <div class="st-panel" id="st-${esc(c.id)}" data-panel="${esc(c.id)}" hidden>
        <form class="st-run" novalidate>
          <h3>${esc(c.label)}</h3>
          <div class="st-field"><label for="st-in-${esc(c.id)}">${esc(c.field.label)}</label>
            <input id="st-in-${esc(c.id)}" name="value" type="${c.field.kind === "link" ? "url" : "text"}" maxlength="${c.field.max}" value="${esc(c.value)}" autocomplete="off" aria-describedby="st-err-${esc(c.id)}">
            <p class="st-err" id="st-err-${esc(c.id)}" aria-live="polite"></p></div>${c.longer ? longerHtml(c.longer) : ""}${c.modelBacked ? "<p>Model-backed.</p>" : ""}
          <button class="btn ${primary ? "btn-primary" : "btn-secondary"}" type="button" data-run="${esc(c.id)}" data-slug="${esc(c.slug)}" data-price="${esc(c.priceUsd)}">Run it for ${esc(c.price)}</button>
          <p class="st-said" role="status" aria-live="polite"></p>
          <div class="st-out" role="region" aria-label="Result: ${esc(c.label)}" tabindex="0" hidden></div>
        </form>
        <div class="st-copy">
          ${codeBlock(callHtml(c), { label: "The same call with your key", name: "the call", wrap: true, html: true })}
          ${connector ? codeBlock(esc(c.app) + fill("text", c.value), { label: "In your connected AI app", name: "the line for your AI app", wrap: true, html: true }) : ""}
        </div>
      </div>`;
  return `<template id="credits-start"${lastAnswerAttr()}>
    <section class="st" aria-labelledby="st-h">
      <h2 id="st-h">What do you want to get done?</h2>
      <div class="st-choices" role="group" aria-labelledby="st-h">${choices.map((c) => `<button class="btn btn-secondary" type="button" data-choice="${esc(c.id)}" aria-expanded="false" aria-controls="st-${esc(c.id)}">${esc(c.label)}</button>`).join("")}</div>
      <div class="st-panels">${choices.map(panel).join("")}</div>
      <form class="st-find" role="search" novalidate>
        <label for="st-q">Find another tool</label>
        <div class="st-find-row"><input id="st-q" name="q" type="search" maxlength="200" autocomplete="off" placeholder="e.g. currency rates"><button class="btn btn-secondary" type="submit">Search</button></div>
        <p class="st-said" role="status" aria-live="polite"></p>
      </form>
      <ul class="st-hits"></ul>
    </section>
  </template>`;
}

// A file answer (an image, a PDF, a sound) is not kept by the replay cache
// (src/idempotency.js holds JSON), so the runner keeps the last few for as
// long as a page may ask the same press again.
export { KEPT_FILE_MS };
const PAGE_RUN_GRANT = "balance-page";
/** How long the replay cache keeps a page run's answer (src/idempotency.js keptMsOf): a file's time for JSON that holds one, else null, its own time. */
export const pageRunKeptMs = (req, body) => (loopbackGrantOf(req)?.id === PAGE_RUN_GRANT && holdsFile(body) ? KEPT_FILE_MS : null);
export const KEPT_FILE_BYTES = 32 * 1024 * 1024;

// PRESSES. The page tells a person whose answer was lost to press again: it is
// charged once at most. The answer itself is held for minutes (a file by this
// process, JSON by src/idempotency.js), the page may stay open far longer, and
// the second press may reach another replica or this one after a restart. So
// each press (the balance, the press id, the tool and its input) is noted in
// the shared store before it runs, and again with what it took, for
// PRESS_NOTED_MS; the page sends no older press (PRESS_LIFE_MS in
// assets/js/credits-run.js and credits-start.js). A noted press never runs
// again unless it took nothing. When its answer is no longer held, the person
// is told so, and a charge whose answer never went out is recorded as owed
// (`debts`, the refund ledger, paid back by hand) under the press's own
// evidence, so it is owed once however often it is asked. One whose answer was
// sent to its page is noted `delivered` and is not owed by itself. A press whose process died before noting its
// outcome is settled by the balance itself (`endRun`, src/credits.js).
export const PRESS_NOTED_MS = 24 * 3600_000;
const JUST_CLOSED_MS = 5_000;
const REPLAY_MARGIN_MS = 30_000, CLAIM_RENEW_MS = 40_000;
const pressKey = (...parts) => createHash("sha256").update(`credits-press\n${JSON.stringify(parts)}`).digest("hex");
/** The run key its hold and debit carry. */
const runKeyOfPress = (id) => id.slice(0, 32);
export const pressEvidence = (id) => `credits-press:${id.slice(0, 40)}`;

/**
 * The runner behind the buttons. `loopback` is the connector's
 * (src/mcp-mpp.js); `balanceOf(keyId)` the balance left, in USD;
 * `isFree(slug)` whether a tool runs free in the playground;
 * `presses` the shared store of PRESSES (src/idempotency-store.js), `endRun`
 * the balance's own word on a run (src/credits.js), `debts` the refund ledger:
 * `owe({ slug, keyId, priceUsd, evidence })` answers "owed", "closed" (paid
 * back, or its answer went out after all) or "failed", and `close(evidence)`
 * ends a debt whose answer went out.
 * `run` answers { status, body }: 200 { shown, chargedUsd, balanceUsd }, else
 * { error }; `runTool` the same with { answer } in place of `shown`.
 */
export function createCreditsStart({ catalog, baseUrl, loopback, balanceOf = async () => null, isFree = () => false, runMs = START_RUN_MS, fileMs = KEPT_FILE_MS, chargeWaitMs = CHARGE_WAIT_MS, log = console.log, now = () => Date.now(), presses = createLocalIdempotencyStore({ ttlMs: PRESS_NOTED_MS }), endRun = async () => null, debts = null, remember = lastAnswerOn }) {
  const choices = () => startChoices(catalog(), baseUrl);
  const refuse = (status, error, more = {}) => ({ status, body: { error, ...more } });
  const charged = async (promise) => { let t; try { return await Promise.race([promise, new Promise((r) => { t = setTimeout(r, chargeWaitMs, null); })]); } finally { clearTimeout(t); } };
  // The press and the price, read before anything is held.
  function refusedPress({ priceUsd, price }, { shownUsd, pressId }) {
    if (!PRESS_ID_RE.test(String(pressId || ""))) return refuse(400, "That press could not be read. Reload the page and try again. Nothing was taken from your balance.");
    if (!(Number(shownUsd) >= priceUsd - 1e-9)) return refuse(409, `The price is now ${price}. Nothing was taken from your balance. Press again to run it at that price.`, { priceUsd, price });
    return null;
  }
  const noteOf = (press, rec) => Promise.resolve(presses.set(press.id, rec, rec ? 120 : 4, { ttlMs: PRESS_NOTED_MS })).catch(() => {});
  const oweFor = async (press, micro) => {
    if (!debts || !(micro > 0)) return "failed";
    try { return await debts.owe({ slug: press.slug, keyId: press.keyId, priceUsd: micro / 1e6, evidence: pressEvidence(press.id) }); } catch { return "failed"; }
  };
  // Its answer went out to the page: kept with the press, so a later copy of it is not owed.
  const noteSent = (press) => { if (press.rec && !press.rec.delivered) void noteOf(press, (press.rec = { ...press.rec, delivered: true })); };
  // The answer of a press that was charged and whose answer is no longer held.
  async function goneAnswer(press, micro, owed) {
    const said = press.rec?.delivered ? "sent" : owed ? "owed" : await oweFor(press, micro);
    const tail = said === "owed" ? `If it never reached you, ${CHARGED_OWED_WORDS}`
      : said === "closed" ? "That charge is settled: its answer went out when it was asked for again, or it was paid back."
      : said === "sent" ? `Its ${press.file ? "file" : "answer"} was sent to your page. If it never reached you, write to us at ${baseUrl}/support.`
      : `If it never reached you, write to us at ${baseUrl}/support.`;
    return refuse(410, `This run was charged ${usdText(micro / 1e6)} once, and its ${press.file ? "file" : "answer"} is no longer held here. It was not run again and nothing more was taken. ${tail}`, { chargedUsd: micro / 1e6 });
  }
  /** Take a press before anything runs: { answer } when it is answered from
   *  what is noted, else { again }, with its claim held until closePress. */
  async function openPress(press, { look = false } = {}) {
    let own = true;
    try { own = await presses.claim(press.id); } catch { own = true; }
    if (!own) return { answer: refuse(409, "This run has not finished yet. Press again in a moment to read its answer; it is charged once.", look ? { working: true } : {}) };
    let rec = null;
    try { rec = await presses.get(press.id); } catch { rec = null; }
    const answered = async (answer) => { await Promise.resolve(presses.release(press.id)).catch(() => {}); return { answer }; };
    press.rec = rec;
    if (rec) {
      if (rec.file) press.file = true;
      // JSON still in the replay cache: the same call reads it, uncharged. JSON
      // that holds a file is there for as long as a file is kept.
      if (!look && rec.replay && now() - rec.at < (rec.file ? fileMs : IDEM_TTL_MS) - REPLAY_MARGIN_MS) return { again: rec };
      // Closed a moment ago: its answer is still being written down.
      if (look && now() - rec.at < JUST_CLOSED_MS) return answered(refuse(409, "This run has not finished yet.", { working: true }));
      let micro = Number.isFinite(rec.took) ? rec.took : null;
      // What a sent answer took is not asked: asking lets an unsettled hold go.
      if (micro === null && rec.delivered) return answered(refuse(410, `This run was already answered, and its answer is no longer held here. It was not run again and nothing more was taken. If it never reached you, write to us at ${baseUrl}/support.`));
      if (micro === null) {
        try { const e = await endRun(runKeyOfPress(press.id)); micro = e?.chargedMicro > 0 ? e.chargedMicro : e?.releasedMicro != null ? 0 : null; }
        catch { return answered(refuse(409, "Your balance could not be read just now. Press again in a moment; it is charged once at most.")); }
      }
      if (micro === null) return answered(refuse(410, `This run was cut off and its answer is lost. It was not run again. If it was charged, the charge shows on your balance: write to us at ${baseUrl}/support to have it looked at.`));
      if (micro > 0) return answered(await goneAnswer(press, micro, rec.owed === true));
    }
    if (look) return answered(refuse(404, "That run did not finish, and nothing was taken from your balance.", { unknown: true }));
    await noteOf(press, { at: now() });
    return { again: null };
  }
  // `took`: { chargedMicro }, or null when that is not known.
  async function closePress(press, again, { took, replay = false, owed = false, file = false }) {
    const micro = took ? Number(took.chargedMicro) || 0 : null;
    // A second read of a noted answer changes nothing of what the first took.
    if (!again) {
      press.rec = micro === 0 ? null : { at: now(), ...(micro === null ? {} : { took: micro }), ...(replay ? { replay: true } : {}), ...(owed ? { owed: true } : {}), ...(file ? { file: true } : {}) };
      await noteOf(press, press.rec);
    }
    await Promise.resolve(presses.release(press.id)).catch(() => {});
  }
  // One press, run at most once: `work` answers send()'s result.
  async function pressed(press, work) {
    const { answer, again } = await openPress(press);
    if (answer) return { refused: answer };
    let end = { took: null };
    // A run may outlive the claim, which lapses by itself if this process dies.
    const renew = setInterval(() => { void Promise.resolve(presses.renew?.(press.id)).catch(() => {}); }, CLAIM_RENEW_MS);
    renew.unref?.();
    try {
      const got = await work();
      end = { took: got.took, replay: got.replay === true, owed: got.owed === true, file: got.file === true };
      return got;
    } finally { clearInterval(renew); await closePress(press, again, end); }
  }

  // One call on the balance: { refused } or { r }, with `took` what it was
  // charged (null when not known). `reads(r)` says whether the page can show
  // the answer; `onLost(charge)` hears that an answer nobody can read again
  // did not reach the page.
  async function send({ slug, def, priceUsd, input, keyId, idempotencyKey, ip, signal, reads, press, onLost }) {
    const callId = openLoopbackCall();
    // Once the page stops waiting the hold goes back whatever the run answers,
    // unless its debit was already being decided.
    let onCharge, gaveUp = false, deciding = false;
    const charge = new Promise((r) => { onCharge = r; });
    // A page that leaves cuts its run, uncharged. While its press can be asked
    // about again (src/credits-last-answer.js), one whose debit is already being
    // decided is let finish: its answer waits for the page to come back.
    let until = signal;
    if (signal && remember()) {
      const cut = new AbortController();
      const leave = () => { if (!deciding) cut.abort(); };
      if (signal.aborted) leave(); else signal.addEventListener("abort", leave, { once: true });
      until = cut.signal;
    }
    let r;
    try {
      // The balance's own limits are the caps: the handle adds none of its own.
      r = await loopback({ def, params: input, ip, signal: until, idempotencyKey, timeoutMs: runMs, callId, runKey: runKeyOfPress(press.id), grantHandle: openGrantHandle({ id: PAGE_RUN_GRANT, keyId, capUsd: 1_000_000 }, { onCharge, via: "http", voided: () => { deciding = !gaveUp; return gaveUp; } }) });
    } catch (e) {
      gaveUp = true;
      cutLoopbackCall(callId);
      const took = deciding ? await charged(charge) : { chargedMicro: 0 };
      log(`[credits-start] ${slug} ended without an answer (${String(e?.name || "error")})`);
      return { refused: refuse(504, `${signal?.aborted && took?.chargedMicro === 0 ? "The page closed before it finished, so it was stopped." : "It did not finish in time."} ${took?.chargedMicro === 0 ? "Nothing was taken from your balance." : `If it was charged, ${CHARGED_OWED_WORDS}`}`), took, owed: true };
    }
    // A debited answer the page left before reading is owed, unless the same
    // press reads it again from the replay cache.
    const bytes = r.status === 200 && r.json !== undefined ? keptAnswerBytes(r.json, (h) => r.headers?.get?.(h) ?? null) : 0;
    const replay = bytes > 0 && bytes <= IDEM_INLINE_MAX_BYTES;
    onceCallerDone(signal, (delivered) => {
      closeLoopbackCall(callId);
      if (delivered) noteSent(press);
      else if (!replay && r.status === 200) onLost(charge);
    });
    if (r.status !== 200 || !reads(r)) {
      const said = typeof r.json?.error === "string" ? r.json.error : typeof r.json?.error?.message === "string" ? r.json.error.message : "";
      const why = personWords(withoutChargeClaim(said)).slice(0, 300) || "The tool could not finish this run.";
      const code = typeof r.json?.code === "string" ? r.json.code : typeof r.json?.error?.code === "string" ? r.json.error.code : "";
      // Said from what the run took, not from the answer's shape: a 200 whose
      // body is not JSON was charged all the same.
      const took = r.status >= 200 && r.status < 400 ? await charged(charge) : { chargedMicro: 0 };
      const tail = took?.chargedMicro === 0 ? "Nothing was taken from your balance."
        : took ? `${usdText(took.chargedMicro / 1e6)} was taken from your balance for this run.`
        : "If it was charged, the charge shows on your balance.";
      return { refused: refuse(r.status >= 400 ? r.status : 502, `${/[.!?]$/.test(why) ? why : `${why}.`} ${tail}`, { ...(code ? { code } : {}), ...(took?.chargedMicro > 0 ? { chargedUsd: took.chargedMicro / 1e6 } : {}) }), took, replay };
    }
    // A press sent again is answered from the kept copy: charged once, by the first.
    const replayed = String(r.headers?.get?.("x-idempotent-replay") || "").toLowerCase() === "true";
    return { r, replay, file: holdsFile(r.json), took: replayed ? { chargedMicro: Math.round(priceUsd * 1e6) } : await charged(charge) };
  }
  // An answer that did not reach its page and cannot be read again: owed.
  async function lost(press, charge) {
    press.lost = true;
    const held = files.get(press.id);
    if (held?.body) held.owed = true;
    const took = await charge;
    if (!(took?.chargedMicro > 0)) return;
    if (await oweFor(press, took.chargedMicro) === "failed") log(`[credits-start] ${press.slug}: a charged answer did not reach its page and could not be recorded as owed`);
  }
  const paid = async (keyId, took) => {
    const balanceUsd = await Promise.resolve(balanceOf(keyId)).catch(() => null);
    return { ...(took ? { chargedUsd: took.chargedMicro / 1e6 } : {}), ...(Number.isFinite(balanceUsd) ? { balanceUsd } : {}) };
  };
  const aiAnswer = (r) => r.json?.aiGenerated === true || r.headers?.get?.(AI_GENERATED_HEADER) === "true";

  // ---- a press asked about again by its id alone (src/credits-last-answer.js) ---
  // While the switch is on, each press is also noted under its balance and its
  // id, with no input: which run it was (for as long as the press is known)
  // and what the page was answered (LAST_ANSWER_MS, or fileMs for JSON that holds a
  // file; a file answer stays in `files`).
  const refOf = (keyId, pressId) => pressKey("ref", keyId, String(pressId));
  const put = (key, v, ttlMs) => { const n = Buffer.byteLength(JSON.stringify(v)); return n > IDEM_INLINE_MAX_BYTES ? Promise.resolve() : Promise.resolve(presses.set(key, v, n, { ttlMs })).catch(() => {}); };
  async function remembered(press, pressId, work) {
    if (!remember()) return work();
    const ref = refOf(press.keyId, pressId);
    await put(ref, { id: press.id, slug: press.slug, ...(press.file ? { file: true } : {}), at: now() }, PRESS_NOTED_MS);
    const r = await work();
    if (r.status === 409 || files.has(press.id)) return r;
    const said = { status: r.status, body: r.body }, bytes = Buffer.byteLength(JSON.stringify(said));
    if (bytes <= IDEM_INLINE_MAX_BYTES) await put(`${ref}:said`, said, r.status === 200 && holdsFile(r.body) ? fileMs : LAST_ANSWER_MS);
    // Past the shared store's bound (a picture in JSON): kept as a file answer is.
    else if (r.status === 200 && bytes <= KEPT_FILE_BYTES) {
      const { balanceUsd, ...body } = r.body;
      holdFile(press.id, { at: now(), bytes, body, took: { chargedMicro: Math.round((body.chargedUsd || 0) * 1e6) }, press, owed: press.lost === true });
      dropOldFiles();
    }
    return r;
  }
  /** Which of these presses ran on this account's balances: their ids alone, no answer read. */
  async function mine({ keyIds, presses: asked }) {
    if (!remember() || !Array.isArray(asked)) return [];
    const list = asked.slice(0, 12).filter((p) => PRESS_ID_RE.test(String(p?.press || "")));
    const own = await Promise.all(list.map(async (p) => {
      for (const keyId of keyIds) if ((await Promise.resolve(presses.get(refOf(keyId, p.press))).catch(() => null))?.slug === String(p.slug || "")) return p.press;
      return null;
    }));
    return own.filter(Boolean);
  }
  /** What became of a press: its answer again, "working", or what is known. Never runs or charges. */
  async function again({ keyIds, pressId, slug, signal = null }) {
    const none = refuse(404, "That run is not known here.", { unknown: true });
    if (!remember() || !PRESS_ID_RE.test(String(pressId || ""))) return none;
    for (const keyId of keyIds) {
      const ref = refOf(keyId, pressId);
      const rec = await Promise.resolve(presses.get(ref)).catch(() => null);
      if (!rec || rec.slug !== slug) continue;
      const press = { id: rec.id, slug: rec.slug, keyId, file: rec.file === true };
      const about = { name: toolOf(rec.slug)?.name || rec.slug, at: rec.at };
      const said = await Promise.resolve(presses.get(`${ref}:said`)).catch(() => null);
      if (said) {
        if (said.status === 200) {
          press.rec = await Promise.resolve(presses.get(press.id)).catch(() => null);
          onceCallerDone(signal, (delivered) => { if (delivered) noteSent(press); });
        }
        return { status: said.status, body: { ...said.body, ...about, ...(said.status === 200 ? await paid(keyId) : {}) } };
      }
      const held = files.get(press.id);
      const r = held ? await heldAnswer(press, held, keyId, signal) : (await openPress(press, { look: true })).answer;
      return { status: r.status, body: { ...r.body, ...(r.status === 409 ? { working: true } : {}), ...about } };
    }
    return none;
  }

  async function run({ choice, value, keyId, shownUsd, pressId, ip, signal = null }) {
    const c = choices().find((x) => x.id === choice);
    if (!c) return refuse(404, "That example is not offered right now. Nothing was taken from your balance.");
    const bad = refusedPress(c, { shownUsd, pressId });
    if (bad) return bad;
    const read = startValue(c.field, value === undefined ? c.value : value);
    if (read.error) return refuse(400, `${read.error} Nothing was taken from your balance.`, { field: true, why: read.error });
    const input = { [c.field.name]: read.value };
    const press = { id: pressKey("start", keyId, pressId, c.slug, input), slug: c.slug, keyId };
    return remembered(press, pressId, async () => {
    const { refused, r, took } = await pressed(press, () => send({ slug: c.slug, def: c.def, priceUsd: c.priceUsd, input, keyId, idempotencyKey: `credits-start-${pressId}`, ip, signal, press, reads: (x) => Boolean(x.json), onLost: (charge) => void lost(press, charge) }));
    if (refused) return refused;
    let shown;
    try { shown = START_CHOICES.find((x) => x.id === c.id).show(r.json, input); } catch { shown = null; }
    if (!shown || (shown.kind === "text" && !shown.text)) shown = { kind: "text", text: "The run finished with an empty answer." };
    if (aiAnswer(r)) shown.ai = true;
    return { status: 200, body: { shown, ...(await paid(keyId, took)) } };
    });
  }

  // ---- any other tool a page may run (src/credits-run.js) ---------------------
  const toolOf = (slug) => {
    for (const [route, def] of Object.entries(catalog() || {})) if (def?.slug === slug) return { ...def, route: String(def.route || route) };
    return null;
  };
  /** What a page draws for the slugs a search found: { slug: config | { free: true } | {} }, each with the one line that says what it does. */
  function tools(slugs) {
    return Object.fromEntries([...new Set(slugs)].slice(0, RUN_TOOLS_MAX).flatMap((slug) => {
      const def = toolOf(slug);
      if (!def) return [];
      const kind = runKind(def, { isFree: isFree(slug) });
      const line = creditsRunLine(def, toolLine({ ...def, description: String(def.description || "").replace(AI_VOICE_SENTENCE, "").trim() }));
      return [[slug, { ...(kind === "run" ? creditsRunConfig(def) : kind === "free" ? { free: true } : {}), line, ...(isChat(def) ? { chat: true } : {}) }]];
    }));
  }
  const files = new Map(); // a press: its file answer, or the run still making it (`at` 0)
  const dropOldFiles = () => {
    let held = 0;
    for (const [k, f] of [...files].reverse()) {
      if (!f.at) continue; // still being made: dropped, its press would run twice
      held += f.bytes || 0;
      if (now() - f.at > fileMs || held > KEPT_FILE_BYTES) files.delete(k);
    }
  };
  // A finished file is held for its time and no longer, whether or not another
  // run arrives to drop it (what /privacy says of it).
  const holdFile = (id, f) => {
    files.set(id, f);
    setTimeout(() => { if (files.get(id) === f) files.delete(id); }, fileMs).unref?.();
    return f;
  };
  // A file answer this process still holds, or the word that it is being made.
  async function heldAnswer(press, held, keyId, signal) {
    if (held.body && held.owed) {
      // Owed since its page left before reading it: served only while that
      // debt is not paid back, and closed once the file has gone out.
      const micro = held.took?.chargedMicro || 0;
      if ((await oweFor(press, micro)) === "closed") return goneAnswer(press, micro, false);
      onceCallerDone(signal, (delivered) => {
        if (!delivered || !held.owed) return;
        held.owed = false;
        noteSent(held.press);
        void Promise.resolve(debts?.close(pressEvidence(press.id))).catch(() => {});
      });
    }
    if (!held.body) return refuse(409, "This run has not finished yet. Press again in a moment to read its answer; it is charged once.");
    return { status: 200, body: { ...held.body, ...(await paid(keyId, held.took)) } };
  }
  async function runTool({ slug, input, keyId, shownUsd, pressId, ip, signal = null }) {
    const def = toolOf(String(slug || ""));
    if (!def || runKind(def, { isFree: isFree(def.slug) }) !== "run") return refuse(404, "That tool does not run from this page. Nothing was taken from your balance.");
    const cfg = creditsRunConfig(def);
    const bad = refusedPress(cfg, { shownUsd, pressId });
    if (bad) return bad;
    const params = creditsRunInput(def, input);
    if (!params) return refuse(400, "That input could not be read. Nothing was taken from your balance.");
    dropOldFiles();
    // The press is the tool's and the balance's: the same one again reads the first answer.
    const press = { id: pressKey("run", keyId, pressId, def.slug, params), slug: def.slug, keyId, file: isBinaryListing(def) };
    const at = press.id, held = files.get(at);
    if (held) return heldAnswer(press, held, keyId, signal);
    return remembered(press, pressId, async () => {
    // A file is not deduplicated while it is being made, so its press is noted at once.
    let mine = null;
    if (press.file) files.set(at, { at: 0, bytes: 0 });
    let got;
    try { got = await pressed(press, () => send({ slug: def.slug, def, priceUsd: cfg.priceUsd, input: params, keyId, idempotencyKey: `credits-run-${pressId}`, ip, signal, press,
      reads: (x) => {
        if (x.status === 200 && x.bytes && x.bytes.length <= KEPT_FILE_BYTES) mine = holdFile(at, { at: now(), bytes: x.bytes.length });
        return x.json !== undefined || typeof x.text === "string" || Boolean(x.bytes);
      },
      onLost: (charge) => { if (mine) mine.owed = true; void lost(press, charge); } })); }
    finally { if (!mine) files.delete(at); }
    const { refused, r, took } = got;
    if (refused) return refused;
    const type = String(r.contentType || "").split(";")[0].trim().toLowerCase();
    const answer = r.bytes ? { file: r.bytes.toString("base64"), type: type || "application/octet-stream" } : r.json !== undefined ? { json: r.json } : { text: r.text };
    if (aiAnswer(r)) answer.ai = true;
    if (mine) Object.assign(mine, { body: { answer }, took, press });
    return { status: 200, body: { answer, ...(await paid(keyId, took)) } };
    });
  }
  return { choices, run, tools, runTool, again, mine };
}
