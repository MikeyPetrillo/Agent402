// The tool card previews (src/tool-previews.js, src/generated/tool-previews.json).
//
// 1. Fresh: a FREE_MODE server (port 0) rebuilds every preview the way
//    scripts/gen-tool-previews.js does, and each committed preview still has
//    its tool's route, source, example input and answer shape. Control: a
//    committed preview with a changed input, and one with a changed shape,
//    are both reported stale.
// 2. Offline only: a tool that is not proof-of-work (it reads the network) is
//    never run; its preview is its published example answer.
// 3. On the pages: /tools shows weather first, then QR, then PDF to
//    markdown; /free-tools shows a card per free tool page with its tool's
//    answer; the QR card is an image of the committed answer, and no page
//    view asks a tool for anything (the cards carry no script).
import "./lib/offline-stores.js";
import { buildPreviews, comparePreviews, readCommitted, bootPreviewServer } from "./gen-tool-previews.js";
import { CATALOG_PREVIEW_SLUGS, FREE_PAGE_PREVIEW_SLUGS, PREVIEW_SLUGS, answerShape, previewHtml } from "../src/tool-previews.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const committed = readCommitted();
ok(PREVIEW_SLUGS.every((s) => committed[s]), `every preview slug has a committed preview (${PREVIEW_SLUGS.filter((s) => !committed[s]).join(", ") || "all present"})`);
ok(CATALOG_PREVIEW_SLUGS.slice(0, 3).join() === "weather-current,qr,pdf-to-markdown", "the /tools grid opens with weather, then QR, then PDF to markdown");
ok(JSON.stringify(answerShape({ b: [{ x: 1 }], a: "s", n: null })) === JSON.stringify({ a: "string", b: [{ x: "number" }], n: "null" }), "answerShape: sorted keys, an array as its first item, scalars as types");
for (const s of PREVIEW_SLUGS) ok(previewHtml(s, committed).length > 40, `${s}: the committed preview draws`);

const srv = await bootPreviewServer();
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const pow = new Set((pricing.endpoints || []).filter((e) => e.computePayable).map((e) => e.slug));
  const fresh = await buildPreviews(srv.url);
  ok(fresh.problems.length === 0, `every preview builds offline (${fresh.problems.join("; ") || "no problems"})`);
  const diffs = comparePreviews(committed, fresh.previews);
  ok(diffs.length === 0, `the committed previews match their tools' examples (run node scripts/gen-tool-previews.js --write)${diffs.length ? `:\n  ${diffs.join("\n  ")}` : ""}`);
  for (const s of PREVIEW_SLUGS) {
    const want = pow.has(s) ? "run" : "published-example";
    ok(committed[s]?.source === want, `${s}: ${pow.has(s) ? "a proof-of-work tool, run on the local server" : "reads the network, so it shows its published example answer and is never run"} (${committed[s]?.source})`);
  }
  ok(!pow.has("weather-current") && !pow.has("pdf-to-markdown"), "control: weather and PDF to markdown are network tools here");
  // Stale controls: the comparison catches a changed input and a changed shape.
  const bumpedInput = structuredClone(committed);
  bumpedInput["aqi-calc"].input = { ...bumpedInput["aqi-calc"].input, pm25: 1 };
  ok(comparePreviews(bumpedInput, fresh.previews).some((d) => d.startsWith("aqi-calc: input")), "control: a preview made from another input reads stale");
  const bumpedShape = structuredClone(committed);
  bumpedShape["weather-current"].shape = { ...bumpedShape["weather-current"].shape, removed: "string" };
  ok(comparePreviews(bumpedShape, fresh.previews).some((d) => d.startsWith("weather-current: shape")), "control: a preview of another answer shape reads stale");
  const dropped = structuredClone(committed);
  delete dropped.qr;
  ok(comparePreviews(dropped, fresh.previews).some((d) => d.startsWith("qr: no committed")), "control: a missing preview reads stale");

  const tools = await (await fetch(`${srv.url}/tools`)).text();
  const order = [...tools.matchAll(/data-preview="([a-z0-9-]+)"/g)].map((m) => m[1]);
  ok(order.join() === CATALOG_PREVIEW_SLUGS.join(), `/tools shows the cards in order (${order.join(", ")})`);
  ok(/<img class="tpv-img" src="data:image\/png;base64,/.test(tools), "/tools: the QR card is the committed image");
  ok(tools.includes("22.4") && tools.includes("Partly cloudy"), "/tools: the weather card shows its published example answer");
  // A card is a fixed example, so the cards whose answers read like live ones say
  // so with their input, and the weather card keeps Open-Meteo's linked credit.
  const card = (slug) => { const i = tools.indexOf(`data-preview="${slug}"`); return i < 0 ? "" : tools.slice(i, tools.indexOf("</article>", i)); };
  const w = card("weather-current"), sun = card("sun-times");
  ok(/Published example, not a live reading: 48\.8566, 2\.3522 at 2026-06-23 14:00\./.test(w), "/tools: the weather card says it is the published example, not a live reading, with its place and time");
  const wText = w.replace(/<span class="ml-out" aria-hidden="true">[^<]*<\/span>/g, ""); // the shell's off-site arrow is decoration
  ok(/<a href="https:\/\/open-meteo\.com\/" rel="noopener">Weather data by Open-Meteo\.com<\/a> \(<a href="https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/" rel="noopener">CC BY 4\.0<\/a>\)\./.test(wText), "/tools: the weather card links Open-Meteo and the CC BY 4.0 licence beside its data");
  ok(/Example: 40\.7128, -74\.006 on 2026-06-21\./.test(sun), "/tools: the sun times card names its example place and date");
  ok(!/not a live reading|Example:/.test(card("aqi-calc") + card("amortization")), "control: a card with no time-bound answer carries no example line");
  const free = await (await fetch(`${srv.url}/free-tools`)).text();
  const freeOrder = [...free.matchAll(/data-preview="([a-z0-9-]+)"/g)].map((m) => m[1]);
  ok(freeOrder.join() === FREE_PAGE_PREVIEW_SLUGS.join(), `/free-tools shows a card per free tool page (${freeOrder.join(", ")})`);
  ok(/href="\/free-tools\/aqi-calculator"/.test(free), "/free-tools: a card links its free tool page");
  const gridAt = free.indexOf('class="tpv-grid');
  const grid = gridAt < 0 ? "" : free.slice(gridAt, free.indexOf('class="ft-api"', gridAt));
  ok(grid.length > 0 && !/<script/.test(grid), "the cards carry no script: a page view calls no tool");
  ok(!/\$[0-9]/.test(grid), "/free-tools cards carry no price");
} finally {
  await srv.stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
