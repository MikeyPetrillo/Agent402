// "What do you want to get done?": six jobs, each a ready-to-run example, shown
// right after credits are bought (/credits/thanks) and on the balance page
// (/credits/account) while a balance has few calls on it.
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
// success. It runs only the example the page showed, at no more than the price
// the button showed. A press carries its own id, so a press sent twice is one
// charge (src/idempotency.js).
//
// COUNTED: which of the six buttons was pressed, per UTC day
// (src/credits-ops-counts.js). That request carries no session and nothing
// else is kept.
import { coverageReady, creditsPay, fixedPriceUsd } from "./credits-coverage.js";
import { creditsConnectorOn } from "./credits-sales.js";
import { codeBlock, esc, urlSeams } from "./ledger-chrome.js";
import { openGrantHandle, openLoopbackCall, closeLoopbackCall, cutLoopbackCall, onceCallerDone } from "./mcp-loopback.js";
import { keptAnswerBytes } from "./idempotency.js";
import { IDEM_INLINE_MAX_BYTES } from "./idempotency-limits.js";
import { withoutChargeClaim } from "./not-charged.js";
import { AI_GENERATED_HEADER } from "./ai-generated.js";

/** A balance with fewer paid calls than this shows the choices. */
export const START_FEW_CALLS = 5;
/** The page waits this long for a run; the route ends its work, uncharged, before it. */
export const START_RUN_MS = 90_000;
const CHARGE_WAIT_MS = 3_000;
const SHOWN_TEXT_MAX = 4_000;
export const PRESS_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

const attribution = (j) => [j?.attributionText || j?.credit].filter((t) => typeof t === "string" && t);
const text = (...parts) => ({ kind: "text", text: parts.flat().filter((p) => typeof p === "string" && p.trim()).join("\n\n").slice(0, SHOWN_TEXT_MAX) });

// In page order. `input` is the example run (absent: the tool's own published
// one); `app` the sentence a person pastes into an AI app; `show` reads the
// answer into what the page displays, always as text or one image.
export const START_CHOICES = Object.freeze([
  { id: "speech", label: "Transcribe a recording", slug: "transcribe", example: "A 13-second sample recording.",
    app: (i) => `Use Agent402 to transcribe this recording: ${i.url}`, show: (j) => text(j.text) },
  { id: "pdfs", label: "Read a PDF", slug: "pdf-to-markdown", example: "A one-page sample invoice.",
    app: (i) => `Use Agent402 to read this PDF and tell me the total: ${i.url}`, show: (j) => text(j.markdown) },
  { id: "weather", label: "Check the weather", slug: "weather-current", example: "The weather in Paris now.", input: { lat: 48.8566, lon: 2.3522 },
    app: () => "Use Agent402 to check the weather in Paris right now.",
    show: (j) => { const c = j.current || {}; return text(`Paris: ${c.condition}, ${c.temperature} ${c.unit}, feels like ${c.feelsLike} ${c.unit}. Wind ${c.windSpeed} ${c.windUnit}, humidity ${c.humidity}%.`, attribution(j)); } },
  { id: "pages", label: "Get a web page as text", slug: "extract", example: "One of our guides.",
    app: (i) => `Use Agent402 to read this page and give me the main points: ${i.url}`, show: (j) => text(j.title, j.markdown) },
  { id: "images", label: "Make a picture", slug: "image-gen", example: "A lighthouse at sunrise, in watercolor.", input: { prompt: "A lighthouse at sunrise, painted in watercolor" },
    app: (i) => `Use Agent402 to make this picture: ${i.prompt}`,
    show: (j, i) => (typeof j.image === "string" && /^[A-Za-z0-9+/=]+$/.test(j.image) ? { kind: "image", src: `data:image/png;base64,${j.image}`, alt: i.prompt } : text("The picture could not be shown.")) },
  { id: "research", label: "Research a question", slug: "answer", example: "How are solar panels recycled today?", input: { q: "How are solar panels recycled today?" },
    app: (i) => `Use Agent402 web answer to research this, and list the sources: ${i.q}`,
    show: (j) => text(j.answer, (Array.isArray(j.citations) ? j.citations : []).map((c) => c?.url).filter((u) => /^https?:\/\//.test(String(u))).slice(0, 5).join("\n")) },
].map(Object.freeze));
export const START_IDS = Object.freeze(START_CHOICES.map((c) => c.id));

const usdText = (n) => `$${n.toFixed(3).replace(/0$/, "")}`;

/** The choices this server offers now, with everything the page draws. */
export function startChoices(catalog, baseUrl) {
  const bySlug = new Map(Object.entries(catalog || {}).map(([route, def]) => [def?.slug, { route, def }]));
  return START_CHOICES.flatMap((c) => {
    const hit = bySlug.get(c.slug);
    const priceUsd = fixedPriceUsd(hit?.def);
    if (!hit || priceUsd == null || !creditsPay(hit.def) || !coverageReady(c.slug)) return [];
    const input = c.input || hit.def.discovery?.input || {};
    const [method, path] = String(hit.def.route || hit.route).split(" ");
    const auth = '-H "Authorization: Bearer YOUR_CREDITS_KEY"';
    const call = method === "GET" ? `curl ${auth} "${baseUrl}${path}?${new URLSearchParams(input)}"`
      : `curl -X ${method} ${auth} -H "Content-Type: application/json" -d '${JSON.stringify(input)}' ${baseUrl}${path}`;
    return [{ id: c.id, label: c.label, slug: c.slug, example: c.example, input, priceUsd, price: usdText(priceUsd), call, app: c.app(input), modelBacked: Boolean(hit.def.modelBacked), def: { ...hit.def, route: `${method} ${path}` } }];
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
  .st-find label{display:block;font-size:var(--fs-sm);font-weight:500;color:var(--ink);margin:0 0 var(--sp-1)}
  .st-find-row{display:flex;gap:var(--sp-2);max-width:520px}
  .st-find input{flex:1;min-width:0;min-height:44px;border:1px solid var(--control);border-radius:var(--radius);background:var(--paper);color:var(--ink);font-family:var(--font-body);font-size:var(--fs-prose);padding:0 var(--sp-3)}
  .st-hits{list-style:none;margin:var(--sp-2) 0 0;padding:0}
  .st-hits:empty{display:none}
  .st-hits li{display:flex;justify-content:space-between;align-items:baseline;gap:var(--sp-3);border-top:1px solid var(--hairline);padding:var(--sp-2) 0;font-size:var(--fs-md)}
  .st-hits span{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--faint);white-space:nowrap}
  @media (min-width:480px){.st-choices{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media (min-width:768px){.st-choices{grid-template-columns:repeat(3,minmax(0,1fr))}}
  @media (min-width:1000px){.st-panel{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

// Escaped text whose addresses may wrap after "/", "." and, in a query, "+" and "&".
const seamed = (t) => String(t).split(/(https?:\/\/[^\s"']+)/).map((p, i) => (i % 2 ? urlSeams(p).replace(/(\+|&amp;|\?)(?=\w)/g, "$1<wbr>") : esc(p))).join("");

/** The section, in a <template> assets/js/credits-start.js draws ("" when nothing is offered). */
export function startTemplate(choices, { connector = creditsConnectorOn(), primary = true } = {}) {
  if (!choices.length) return "";
  const panel = (c) => `
      <div class="st-panel" id="st-${esc(c.id)}" data-panel="${esc(c.id)}" hidden>
        <div class="st-run">
          <h3>${esc(c.label)}</h3>
          <p>${esc(c.example)}${c.modelBacked ? " Model-backed." : ""}</p>
          <button class="btn ${primary ? "btn-primary" : "btn-secondary"}" type="button" data-run="${esc(c.id)}" data-price="${esc(c.priceUsd)}">Run it for ${esc(c.price)}</button>
          <p class="st-said" role="status" aria-live="polite"></p>
          <div class="st-out" role="region" aria-label="Result: ${esc(c.label)}" tabindex="0" hidden></div>
        </div>
        <div class="st-copy">
          ${codeBlock(seamed(c.call), { label: "The same call with your key", name: "the call", wrap: true, html: true })}
          ${connector ? codeBlock(seamed(c.app), { label: "In your connected AI app", name: "the line for your AI app", wrap: true, html: true }) : ""}
        </div>
      </div>`;
  return `<template id="credits-start">
    <section class="st" aria-labelledby="st-h" data-few="${START_FEW_CALLS}">
      <h2 id="st-h">What do you want to get done?</h2>
      <div class="st-choices" role="group" aria-labelledby="st-h">${choices.map((c) => `<button class="btn btn-secondary" type="button" data-choice="${esc(c.id)}" aria-expanded="false" aria-controls="st-${esc(c.id)}">${esc(c.label)}</button>`).join("")}</div>${choices.map(panel).join("")}
      <form class="st-find" role="search" novalidate>
        <label for="st-q">Find another tool</label>
        <div class="st-find-row"><input id="st-q" name="q" type="search" maxlength="200" autocomplete="off" placeholder="e.g. currency rates"><button class="btn btn-secondary" type="submit">Search</button></div>
        <p class="st-said" role="status" aria-live="polite"></p>
        <ul class="st-hits"></ul>
      </form>
    </section>
  </template>`;
}

/**
 * The runner behind the button. `loopback` is the connector's
 * (src/mcp-mpp.js); `balanceOf(keyId)` the balance left, in USD.
 * Answers { status, body }: 200 { shown, chargedUsd, balanceUsd }, else { error }.
 */
export function createCreditsStart({ catalog, baseUrl, loopback, balanceOf = async () => null, runMs = START_RUN_MS, chargeWaitMs = CHARGE_WAIT_MS, log = console.log }) {
  const choices = () => startChoices(catalog(), baseUrl);
  const charged = async (promise) => { let t; try { return await Promise.race([promise, new Promise((r) => { t = setTimeout(r, chargeWaitMs, null); })]); } finally { clearTimeout(t); } };
  async function run({ choice, keyId, shownUsd, pressId, ip, signal = null }) {
    const c = choices().find((x) => x.id === choice);
    const refuse = (status, error, more = {}) => ({ status, body: { error, ...more } });
    if (!c) return refuse(404, "That example is not offered right now. Nothing was taken from your balance.");
    if (!PRESS_ID_RE.test(String(pressId || ""))) return refuse(400, "That press could not be read. Reload the page and try again. Nothing was taken from your balance.");
    if (!(Number(shownUsd) >= c.priceUsd - 1e-9)) return refuse(409, `The price is now ${c.price}. Nothing was taken from your balance. Press again to run it at that price.`, { priceUsd: c.priceUsd, price: c.price });
    const callId = openLoopbackCall();
    // Once the page stops waiting the hold goes back whatever the run answers,
    // unless its debit was already being decided.
    let onCharge, gaveUp = false, deciding = false;
    const charge = new Promise((r) => { onCharge = r; });
    const idempotencyKey = `credits-start-${pressId}`;
    let r;
    try {
      // The balance's own limits are the caps: the handle adds none of its own.
      r = await loopback({ def: c.def, params: c.input, ip, signal, idempotencyKey, timeoutMs: runMs, callId, grantHandle: openGrantHandle({ id: "balance-page", keyId, capUsd: 1_000_000 }, { onCharge, via: "http", voided: () => { deciding = !gaveUp; return gaveUp; } }) });
    } catch (e) {
      gaveUp = true;
      cutLoopbackCall(callId);
      const took = deciding ? await charged(charge) : { chargedMicro: 0 };
      log(`[credits-start] ${c.slug} ended without an answer (${String(e?.name || "error")})`);
      return refuse(504, `It did not finish in time. ${took?.chargedMicro === 0 ? "Nothing was taken from your balance." : "If it was charged, the charge is recorded as owed and repaid."}`);
    }
    // A debited answer the page left before reading is owed, unless the same
    // press reads it again from the kept copy.
    onceCallerDone(signal, (delivered) => {
      const bytes = !delivered && r.json !== undefined ? keptAnswerBytes(r.json, (h) => r.headers?.get?.(h) ?? null) : 0;
      if (delivered || (bytes > 0 && bytes <= IDEM_INLINE_MAX_BYTES)) closeLoopbackCall(callId); else cutLoopbackCall(callId);
    });
    if (r.status !== 200 || !r.json) {
      const said = typeof r.json?.error === "string" ? r.json.error : typeof r.json?.error?.message === "string" ? r.json.error.message : "";
      const why = withoutChargeClaim(said.slice(0, 300)) || "The tool could not finish this run.";
      return refuse(r.status >= 400 ? r.status : 502, `${/[.!?]$/.test(why) ? why : `${why}.`} Nothing was taken from your balance.`);
    }
    // A press sent again is answered from the kept copy: charged once, by the first.
    const replayed = String(r.headers?.get?.("x-idempotent-replay") || "").toLowerCase() === "true";
    const took = replayed ? { chargedMicro: Math.round(c.priceUsd * 1e6) } : await charged(charge);
    let shown;
    try { shown = START_CHOICES.find((x) => x.id === c.id).show(r.json, c.input); } catch { shown = null; }
    if (!shown || (shown.kind === "text" && !shown.text)) shown = { kind: "text", text: "The run finished with an empty answer." };
    if (r.json.aiGenerated === true || r.headers?.get?.(AI_GENERATED_HEADER) === "true") shown.ai = true;
    const balanceUsd = await Promise.resolve(balanceOf(keyId)).catch(() => null);
    return { status: 200, body: { shown, ...(took ? { chargedUsd: took.chargedMicro / 1e6 } : {}), ...(Number.isFinite(balanceUsd) ? { balanceUsd } : {}) } };
  }
  return { choices, run };
}
