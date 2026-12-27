// "How a paid call works": the home page section that builds one paid call out
// of its parts as the reader scrolls. Each step is a heading and one sentence
// in an ordered list; beside it a stack of plain HTML bands, one per step,
// drawn on the design tokens (no image, no canvas, no library, no request).
//
// The server renders every step and the whole stack, so the section is
// complete with no script and under reduced motion. assets/js/paid-assembly.js
// marks the section `pa-run` only where motion is allowed, and only then do
// the bands start hidden and arrive: by CSS scroll-driven animation where the
// browser has it, else by classes an IntersectionObserver toggles. Only
// transform and opacity move, and every band keeps its place in the layout, so
// nothing shifts.
//
// The wording follows this server's switches: the payment step names credits
// only while they are on sale (creditsSalesEnabled), and the receipt step is
// there only while receipts are signed (receiptsServed). The home page holds a
// word budget (scripts/test-hub-page-words.js), so each step is a headline and
// a few words. The section took the place of the home page's paid-call figure
// and keeps that section's id as an empty anchor.
import { esc, jsSrc } from "./ledger-chrome.js";
import { creditsSalesEnabled } from "./credits-sales.js";
import { receiptsServed } from "./receipt-signing.js";

export const PAID_ASSEMBLY_ID = "how-a-paid-call-works";
export const PAID_ASSEMBLY_HEADING = "How a paid call works.";
/** The two actions under the finished stack: [label, href]. */
export const PAID_ASSEMBLY_ACTIONS = Object.freeze([["Browse tools", "/tools"], ["Payment guide", "/101"]]);

/** The steps, in order: { key, title, text, band, mark }. `band` and `mark`
 *  are the words on the step's band in the drawing. */
export function paidAssemblySteps({ credits = creditsSalesEnabled(), receipts = receiptsServed() } = {}) {
  const steps = [
    { key: "request", title: "An agent asks.", text: "It calls a tool over HTTP.", band: "Request", mark: "→" },
    { key: "price", title: "The price arrives.", text: "The 402 names it.", band: "Price", mark: "402" },
    { key: "payment", title: "The agent pays.", text: credits ? "By card with prepaid credits, or a stablecoin." : "In a stablecoin, from its wallet.", band: "Payment", mark: "" },
    { key: "answer", title: "The answer returns.", text: "The tool does the work.", band: "Answer", mark: "200" },
  ];
  if (receipts) steps.push({ key: "receipt", title: "A signed receipt.", text: "Buyers can verify it.", band: "Receipt", mark: "signed" });
  return steps;
}

/** The section's markup: the heading, the ordered steps, the stack (hidden
 *  from assistive technology and from the markdown copy) and the two actions. */
// The heading takes the home page's band heading class (.hm-h2, src/ledger-home.js).
export function paidAssemblySection(opts = {}) {
  const steps = paidAssemblySteps(opts);
  const list = steps.map((s, i) => `<li class="pa-step" data-pa-step="${esc(s.key)}"><span class="pa-n" aria-hidden="true" data-md="skip">${i + 1}</span><h3 class="pa-t">${esc(s.title)}</h3><p class="pa-s">${esc(s.text)}</p></li>`).join("");
  const bands = steps.map((s) => `<div class="pa-slot"><div class="pa-layer" data-pa-layer="${esc(s.key)}"><span>${esc(s.band)}</span>${s.mark ? `<span class="pa-m">${esc(s.mark)}</span>` : '<span class="pa-coin"></span>'}</div></div>`).join("");
  const [[primary, primaryHref], [secondary, secondaryHref]] = PAID_ASSEMBLY_ACTIONS;
  return `<section id="${PAID_ASSEMBLY_ID}" class="pa" data-pa aria-labelledby="pa-h">
  <span id="paid-call"></span><h2 class="hm-h2" id="pa-h">${esc(PAID_ASSEMBLY_HEADING)}</h2>
  <div class="pa-grid">
    <ol class="pa-steps" role="list">${list}</ol>
    <div class="pa-art" aria-hidden="true" data-md="skip"><div class="pa-stack">${bands}</div><div class="pa-cap">one paid call</div></div>
  </div>
  <div class="pa-end"><a class="btn btn-primary" href="${primaryHref}">${esc(primary)}</a><a class="btn btn-secondary" href="${secondaryHref}">${esc(secondary)}</a></div>
</section>`;
}

/** The section's script tag (served under script-src 'self' from assets/js). */
export const paidAssemblyScript = () => `<script src="${jsSrc("paid-assembly.js")}" defer></script>`;

// Phone first: the stack sits above the steps, in the flow, and builds as it
// scrolls into view. From 901 px wide (and 560 px tall, so a zoomed desktop
// keeps the phone layout) the steps take the left column, one to about a third
// of a screen, and the stack stays in view on the right while each step's band
// lands. The stack is built bottom up (column-reverse): the request is the base.
export const PAID_ASSEMBLY_CSS = `
.pa{max-width:var(--container);margin:0 auto;padding:var(--section-gap) var(--gutter) 0}
.pa-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--sp-6);margin-top:var(--sp-5)}
.pa-steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--sp-5)}
.pa-step{min-width:0}
.pa-n{display:block;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);margin-bottom:var(--sp-1)}
.pa-t{font-weight:600;font-size:var(--fs-xl);line-height:1.15;letter-spacing:-.02em;margin:0;color:var(--ink)}
.pa-s{margin:var(--sp-2) 0 0;font-size:var(--fs-base);line-height:1.55;color:var(--muted);max-width:34em}
.pa-art{order:-1;min-width:0}
.pa-stack{display:flex;flex-direction:column-reverse;max-width:420px;border:1px dashed var(--dash);border-radius:var(--radius)}
.pa-slot{height:48px}
.pa-slot+.pa-slot{border-bottom:1px dashed var(--dash)}
.pa-slot:nth-child(2){--pa-i:1}
.pa-slot:nth-child(3){--pa-i:2}
.pa-slot:nth-child(4){--pa-i:3}
.pa-slot:nth-child(5){--pa-i:4}
.pa-layer{position:relative;z-index:1;box-sizing:border-box;height:100%;display:flex;align-items:center;justify-content:space-between;gap:var(--sp-3);padding:0 var(--sp-4);font-size:var(--fs-md);font-weight:500;background:var(--card);color:var(--ink)}
.pa-m{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--muted)}
.pa-coin{width:12px;height:12px;border:2px solid currentColor;border-radius:50%}
.pa-layer[data-pa-layer="price"]{background:var(--card-zebra)}
.pa-layer[data-pa-layer="price"] .pa-m{color:var(--accent)}
.pa-layer[data-pa-layer="payment"]{background:var(--accent);color:var(--on-accent)}
.pa-layer[data-pa-layer="receipt"]{background:var(--ink);color:var(--paper)}
.pa-layer[data-pa-layer="receipt"] .pa-m{color:inherit}
.pa-cap{margin-top:var(--sp-3);font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint)}
.pa-end{display:flex;flex-wrap:wrap;gap:var(--sp-2) var(--sp-3);margin-top:var(--sp-6)}
@media (min-width:901px) and (min-height:560px){
.pa-grid{grid-template-columns:minmax(0,1fr) minmax(0,420px);gap:var(--sp-8);align-items:start;margin-top:0}
.pa-steps{gap:0}
.pa-step{min-height:min(36vh,340px);display:flex;flex-direction:column;justify-content:center}
.pa-t{font-size:var(--fs-3xl);line-height:1.05;letter-spacing:-.03em}
.pa-s{font-size:var(--fs-lg)}
.pa-art{order:0;position:sticky;top:calc(50vh - 180px)}
.pa-slot{height:64px}
.pa-end{margin-top:var(--sp-4)}
}
@keyframes pa-drop{from{opacity:0;transform:translateY(-24px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:no-preference){
.pa-io .pa-layer{opacity:0;transform:translateY(-24px);transition:opacity var(--dur-slow-exit) var(--ease-in),transform var(--dur-slow-exit) var(--ease-in)}
.pa-io .pa-layer.is-on{opacity:1;transform:none;transition:opacity var(--dur-slow) var(--ease-out),transform var(--dur-slow) var(--ease-out)}
.pa-io.pa-seq .pa-layer.is-on{transition-delay:calc(var(--stagger)*var(--pa-i,0))}
@supports (animation-timeline:view()) and (timeline-scope:--pa-0){
.pa-run .pa-art{view-timeline-name:--pa-art}
.pa-run .pa-layer{animation-name:pa-drop;animation-timing-function:linear;animation-fill-mode:both;animation-timeline:--pa-art;animation-range:cover calc(8% + var(--pa-i,0)*6%) cover calc(20% + var(--pa-i,0)*6%)}
@media (min-width:901px) and (min-height:560px){
.pa-run{timeline-scope:--pa-0,--pa-1,--pa-2,--pa-3,--pa-4}
.pa-run .pa-step:nth-child(1){view-timeline-name:--pa-0}
.pa-run .pa-step:nth-child(2){view-timeline-name:--pa-1}
.pa-run .pa-step:nth-child(3){view-timeline-name:--pa-2}
.pa-run .pa-step:nth-child(4){view-timeline-name:--pa-3}
.pa-run .pa-step:nth-child(5){view-timeline-name:--pa-4}
.pa-run .pa-layer{animation-timeline:--pa-0;animation-range:entry 70% cover 34%}
.pa-run .pa-slot:nth-child(2) .pa-layer{animation-timeline:--pa-1}
.pa-run .pa-slot:nth-child(3) .pa-layer{animation-timeline:--pa-2}
.pa-run .pa-slot:nth-child(4) .pa-layer{animation-timeline:--pa-3}
.pa-run .pa-slot:nth-child(5) .pa-layer{animation-timeline:--pa-4}
}
}
}
`;
