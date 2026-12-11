#!/usr/bin/env node
// The room-types pack's typed rows (src/tools/room-rows.js), offline, on
// hand-written pages under scripts/fixtures/room-pages (made-up properties and
// hosts, shaped like the pages a buyer's pilot read):
//   1. sleeps and bedrooms are numbers or "not listed", read from the title
//      only as a last resort; a name loses the property's name after it;
//   2. each appliance is yes, no or not listed, its words kept apart, and a
//      "fully equipped kitchen" never names a dishwasher;
//   3. balcony, whirlpool, view and the size in square feet (m2 converted);
//   4. a photo whose file is used for another room says so, and changes nothing;
//   5. one { value, evidence } object per feature: listed text wins over a photo;
//   6. rate options from the booking box, discounts only with a posted amount;
//   7. resort fee and parking: none only where the page says so, an amount only
//      as posted, self and valet apart.
// The pack runs through runPack with every step stubbed: no fetch, no model.
//
//   node scripts/test-room-rows.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import {
  roomRows, roomTypesAnswer, cleanRoomName, photoKeys, questionFeatures, rememberPageHtml,
  resortFeeOf, parkingOf, rateOptionsOf, discountsOf,
  NOT_LISTED, APPLIANCES, FEATURES, EVIDENCE, RATE_OPTIONS, VIEWS,
} from "../src/tools/room-rows.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const fixture = (f) => readFileSync(new URL(`./fixtures/room-pages/${f}`, import.meta.url), "utf8");
const lines = (t) => t.split("\n").map((l) => l.trim()).filter(Boolean);

// The page as page-images answers it: visible text with headings marked by #
// (form controls left out, as its reader leaves them out), and each image with
// its real address (a lazy image's base64 placeholder skipped for bv-img-url,
// data-src or data-lazy-src). A stand-in for the browser, for these fixtures only.
function pageOf(html, url) {
  // One pass over the entities, so "&amp;lt;" reads "&lt;" and is never decoded twice.
  const ENTITY = { amp: "&", "#39": "'", quot: '"', lt: "<", gt: ">" };
  const decode = (s) => s.replace(/&(amp|#39|quot|lt|gt);/g, (_, e) => ENTITY[e]);
  // Each removal runs until the text stops changing, so a removal never leaves a new tag behind.
  const noTags = (s) => { let prev; do { prev = s; s = s.replace(/<[^>]+>/g, ""); } while (s !== prev); return s; };
  // Comments are cut by position, not by a pattern: an unclosed "<!--" drops the rest.
  const stripComments = (s) => { let out = "", i = 0; for (;;) { const a = s.indexOf("<!--", i); if (a < 0) return out + s.slice(i); out += s.slice(i, a); const b = s.indexOf("-->", a + 4); if (b < 0) return out; i = b + 3; } };
  // script, style, form, select and head blocks are cut by position too: from "<tag"
  // to the end of its "</tag ...>", or to the end of the text when it never closes.
  const stripBlocks = (s) => {
    for (const tag of ["script", "style", "form", "select", "head"]) {
      let out = "", i = 0; const low = s.toLowerCase();
      for (;;) {
        let a = low.indexOf("<" + tag, i);
        while (a >= 0 && /[a-z0-9-]/.test(low[a + tag.length + 1] || "")) a = low.indexOf("<" + tag, a + 1);
        if (a < 0) { out += s.slice(i); break; }
        out += s.slice(i, a);
        const c = low.indexOf("</" + tag, a); if (c < 0) break;
        const e = low.indexOf(">", c); if (e < 0) break;
        i = e + 1;
      }
      s = out;
    }
    return s;
  };
  let body = html, prev;
  do { prev = body; body = stripBlocks(stripComments(body)); } while (body !== prev);
  const text = decode(noTags(body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n${"#".repeat(Number(n))} ${noTags(t).trim()}\n`)
    .replace(/<\/?(?:p|div|li|ul|ol|section|details|summary|br|tr|table)\b[^>]*>/gi, "\n"))).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  const images = [...html.matchAll(/<img\b([^>]*)>/gi)].map(([, a]) => {
    const attr = (n) => new RegExp(`\\b${n}="([^"]*)"`, "i").exec(a)?.[1] ?? null;
    const src = [attr("bv-img-url"), attr("data-src"), attr("data-lazy-src"), attr("src")].find((s) => s && !/^data:/i.test(s));
    return { url: new URL(src, url).href, alt: attr("alt") ? decode(attr("alt")) : null, width: Number(attr("width")) || null, height: Number(attr("height")) || null, inGallery: /gallery/i.test(attr("class") || ""), foundIn: "img" };
  });
  const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
  return { url, finalUrl: url, title: decode(title), text, images, notReached: [], untrustedContent: true };
}

const { __test: { runPack }, PACK_STEPS } = await import("../src/tools/skill-runner.js");
const { ALL_SKILL_PACKS } = await import("../src/skills.js");
const packIndex = new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p]));
const metaStep = PACK_STEPS["room-types"].steps.find((st) => st.slug === "html-meta");
const realMetaInput = metaStep.mapInput;
// The pack, every step stubbed: page-images from the fixture, html-meta's HTML
// the fixture's own (handed to rememberPageHtml as the real mapping does), and
// image-describe's answer as given.
async function runRooms(file, { question, describe } = {}) {
  const url = `https://rooms.coralcrest.example/${file.replace(/\.html$/, "")}/`;
  const html = fixture(file);
  metaStep.mapInput = async (a) => ({ html: rememberPageHtml(a, html) });
  try {
    return await runPack("room-types", { url, ...(question ? { question } : {}) }, {
      packIndex, catalog: {},
      inlineHandlers: {
        "page-images": async () => pageOf(html, url),
        "html-meta": async () => ({ jsonLd: [] }),
        "image-describe": async (input) => describe(input),
      },
    });
  } finally { metaStep.mapInput = realMetaInput; }
}
ok(/rememberPageHtml\(a, await fetchPageHtml\(a\.url\)\)/.test(String(realMetaInput)), "the pack's html-meta mapping hands the page's HTML it fetched to the rows (one fetch, no second read)");

const KITCHEN_Q = "Is there a dishwasher in this kitchen?";
const IMG = "https://media.coralcrest.example/rooms/";

// --- 1, 2, 4, 5: the pilot's first room (one row, a photo "no" on a dishwasher the text does not list) ---
{
  const out = await runRooms("coral-crest-oceanfront.html", { question: KITCHEN_Q, describe: (input) => ({ results: input.imageUrls.map((u) => ({ image: u, answer: /Kitchen/.test(u) ? "no" : "can't tell", confidence: "medium" })), overall: { answer: "no", confidence: "medium", image: `${IMG}Suite-Kitchen.jpg` } }) });
  const [row] = out.rows;
  ok(out.rows.length === 1, `one room page is one row; the "Similar Rooms" cards are not rows (${out.rows.map((r) => r.name)})`);
  ok(row.name === "Oceanfront 1 Bedroom Suite", `the name loses "sleeps (8)" and " - <property>" (${row.name})`);
  ok(row.sleeps === 8 && row.bedrooms === 1, `sleeps and bedrooms are numbers, read from the title as a last resort (${row.sleeps}, ${row.bedrooms})`);
  ok(row.features.sleeps.value === 8 && row.features.sleeps.evidence === "listed" && /sleeps \(8\)/.test(row.features.sleeps.quote), `the number keeps the words it was read from (${JSON.stringify(row.features.sleeps)})`);
  ok(APPLIANCES.every((a) => ["yes", "no", NOT_LISTED].includes(row[a])), `every appliance is yes, no or not listed (${APPLIANCES.map((a) => `${a}=${row[a]}`).join(" ")})`);
  ok(row.refrigerator === "yes" && row.stove === "yes" && row.microwave === "yes" && row.coffeeMaker === "yes" && row.oven === NOT_LISTED && row.washerDryer === NOT_LISTED, "the kitchen sentence answers what it names, and nothing more");
  ok(row.dishwasher === NOT_LISTED && row.features.dishwasher.evidence !== "listed", `a "fully equipped kitchen" never names a dishwasher (${row.dishwasher})`);
  ok(/coffee maker/.test(row.features.coffeeMaker.quote) && row.features.microwave.quote.length <= 200, "the supporting words sit in the feature's quote, not in its value");
  ok(row.balcony === "yes" && /Private balcony/.test(row.features.balcony.quote) && row.view === "oceanfront" && row.whirlpool === NOT_LISTED, `balcony and view read from the page (${row.balcony}, ${row.view})`);
  ok(JSON.stringify(row.features.dishwasher) === JSON.stringify({ value: "no", evidence: "photo_no", image: `${IMG}Suite-Kitchen.jpg`, confidence: "medium" }), `a photo answers what the text does not list, in one storable object (${JSON.stringify(row.features.dishwasher)})`);
  ok(row.photoAnswer.answer === "no" && row.photoAnswer.image === `${IMG}Suite-Kitchen.jpg`, "photoAnswer stays where it was");
  ok(row.photoShared === false && !("photoSharedWith" in row), `a photo used for no other room is not flagged (${row.photoShared})`);
  ok(FEATURES.every((f) => EVIDENCE.includes(row.features[f]?.evidence)) && VIEWS.includes(row.view), "every feature carries one evidence word from the fixed set");
}
// --- 3, 4, 5: the pilot's second room (a shared kitchen photo; text answers first) ---
{
  const shared = `${IMG}Kitchen-sanbar-calypso-suite-8-web.jpg`;
  const out = await runRooms("coral-crest-premium.html", { question: KITCHEN_Q, describe: (input) => ({ results: input.imageUrls.map((u) => ({ image: u, answer: u === shared ? "yes" : "can't tell", confidence: "high" })), overall: { answer: "yes", confidence: "high", image: shared } }) });
  const [row] = out.rows;
  ok(out.rows.length === 1 && row.name === "Premium Oceanfront King 1 Bedroom Suite" && row.sleeps === 6 && row.bedrooms === 1, `${row.name}: sleeps ${row.sleeps}, bedrooms ${row.bedrooms}`);
  ok(JSON.stringify(row.sqFt) === JSON.stringify({ min: 682, max: 734, unit: "sq ft", sourceUnit: "sq ft" }) && /682 to 734 square feet/.test(row.features.sqFt.quote), `"682 to 734 square feet" is { min, max } (${JSON.stringify(row.sqFt)})`);
  ok(row.washerDryer === "yes" && row.balcony === "yes" && row.view === "oceanfront", "washer and dryer, balcony and view from the text");
  ok(row.photoShared === true && JSON.stringify(row.photoSharedWith) === JSON.stringify([out.rows[0].sourcePage]) && ["Sandbar Suite", "Calypso Suite"].every((n) => row.photoSharedRooms.includes(n)), `the kitchen photo used for two other suites is flagged with them (${JSON.stringify(row.photoSharedRooms)})`);
  ok(row.photoAnswer.answer === "yes" && row.features.dishwasher.value === "yes" && row.features.dishwasher.evidence === "photo_yes", "the flag changes no answer");
}
// --- listed text wins over a photo; "can't tell" is not listed; a question naming two features answers none ---
{
  const text = "### Sea Suite\nKitchen with no dishwasher.\n";
  const page = (t) => ({ url: "u", finalUrl: "u", title: "t", text: t, images: [{ url: "https://h.example/k.jpg", alt: "Sea Suite kitchen" }], notReached: [] });
  const said = (answer) => ({ results: [{ image: "https://h.example/k.jpg", answer, confidence: "high" }], overall: { answer, confidence: "high", image: "https://h.example/k.jpg" } });
  const listed = roomTypesAnswer({ question: KITCHEN_Q }, { "page-images": page(text), "image-describe": said("yes") }).rows[0];
  ok(listed.dishwasher === "no" && JSON.stringify(listed.features.dishwasher) === JSON.stringify({ value: "no", evidence: "listed", quote: "Kitchen with no dishwasher." }), `listed text wins over a photo's yes (${JSON.stringify(listed.features.dishwasher)})`);
  const cant = roomTypesAnswer({ question: KITCHEN_Q }, { "page-images": page("### Sea Suite\nSleeps 2."), "image-describe": said("can't tell") }).rows[0];
  ok(cant.features.dishwasher.evidence === "not_listed" && cant.features.dishwasher.value === NOT_LISTED, `"can't tell" from the photos is not_listed (${JSON.stringify(cant.features.dishwasher)})`);
  const two = roomTypesAnswer({ question: "Is there a dishwasher or a microwave?" }, { "page-images": page("### Sea Suite\nSleeps 2."), "image-describe": said("yes") }).rows[0];
  ok(two.features.dishwasher.evidence === "not_listed" && two.features.microwave.evidence === "not_listed" && two.photoAnswer.answer === "yes", "a question naming two features is kept as photoAnswer and answers neither feature");
  ok(JSON.stringify(questionFeatures(KITCHEN_Q)) === '["dishwasher"]' && questionFeatures("Is there a hot tub?")[0] === "whirlpool", "a question's feature is read with the same words as the text");
  const fullKitchen = roomRows({ text: "### Sea Suite\nFully equipped kitchen.\nGourmet kitchen with all appliances.", title: "t", sourcePage: "u" }).rows[0];
  ok(fullKitchen.dishwasher === NOT_LISTED && APPLIANCES.every((a) => fullKitchen[a] === NOT_LISTED), "a fully equipped kitchen or \"all appliances\" lists no appliance by name");
}
// --- 1, 4: the modal shape (details already expanded into the text) ---
{
  const out = await runRooms("harbor-inn-modal.html");
  const [studio, queens] = out.rows;
  ok(out.rows.length === 2 && studio.name === "1 King Bed Studio with Whirlpool" && queens.name === "2 Queen Beds", `one row per room type (${out.rows.map((r) => r.name)})`);
  ok(studio.whirlpool === "yes" && studio.balcony === "yes" && studio.sleeps === 3 && studio.bedrooms === 0 && studio.microwave === "yes" && studio.refrigerator === "yes", `the studio: whirlpool yes, balcony yes, sleeps 3, a studio has 0 bedrooms (${JSON.stringify({ w: studio.whirlpool, b: studio.balcony, s: studio.sleeps, br: studio.bedrooms })})`);
  ok(studio.sqFt.min === 395 && studio.sqFt.max === 395, "a single size is min and max");
  ok(queens.balcony === "no" && queens.refrigerator === "yes" && queens.sleeps === 4 && queens.bedrooms === NOT_LISTED && queens.view === NOT_LISTED, `"No balcony" is no; nothing stated reads not listed (${queens.balcony}, ${queens.bedrooms})`);
  ok(JSON.stringify(queens.sqFt) === JSON.stringify({ min: 344, max: 344, unit: "sq ft", sourceUnit: "m2" }), `32 m2 is converted to square feet and says so (${JSON.stringify(queens.sqFt)})`);
  ok(out.resortFee.state === "not_on_this_page" && out.parking.state === "not_on_this_page" && out.resortFee.scope === "page" && out.parking.scope === "page" && out.rateOptions.length === 0 && out.discounts.length === 0, "a page that posts no fee, parking or rate says not_on_this_page (scope page) and lists nothing");
}
// --- 11, 12: the FAQ shapes ---
{
  const grand = await runRooms("grand-dunes-faq.html");
  ok(grand.parking.state === "amount" && grand.parking.self?.amount === 18 && grand.parking.self.unit === "per day" && grand.parking.valet?.amount === 28 && grand.parking.valet.unit === "per day", `self-parking $18 a day and valet $28 a day, apart (${JSON.stringify(grand.parking)})`);
  ok(grand.resortFee.state === "not_on_this_page" && !("amount" in grand.resortFee), `a resort fee the page never names is not_on_this_page, never a number (${JSON.stringify(grand.resortFee)})`);
  ok(JSON.stringify(grand.rateOptions) === JSON.stringify(["government_military", "senior", "aaa", "corporate"]), `the booking box's options, from the HTML's form controls (${JSON.stringify(grand.rateOptions)})`);
  ok(grand.discounts.length === 1 && grand.discounts[0].label === "Teachers" && grand.discounts[0].amount === 10 && grand.discounts[0].unit === "USD per night" && grand.discounts[0].option === "teacher", `a posted discount carries its amount and unit (${JSON.stringify(grand.discounts)})`);
  ok(grand.rows.length === 0 && grand.pageType === "policies" && grand.rateOptions.every((r) => RATE_OPTIONS.includes(r)), `an FAQ page is pageType policies with no room row, and its rate options come from the fixed set (${grand.pageType}, ${grand.rows.map((r) => r.name)})`);
  const surf = await runRooms("surfside-faq.html");
  ok(surf.parking.state === "none" && /Free self parking/.test(surf.parking.self?.quote || surf.parking.quote || ""), `free parking is none, with the page's words (${JSON.stringify(surf.parking)})`);
  ok(surf.resortFee.state === "none" && /no resort fee/.test(surf.resortFee.quote), `"no resort fee" is none (${JSON.stringify(surf.resortFee)})`);
}
// --- the property's terms, unit by unit ---
{
  ok(resortFeeOf(lines("A resort fee of $35 per night applies.")).amount === 35 && resortFeeOf(lines("A resort fee of $35 per night applies.")).unit === "per night", "a posted resort fee is its amount and unit");
  ok(resortFeeOf(lines("Resort fees may apply.")).state === "not_on_this_page", "a resort fee with no amount is not_on_this_page, never a number");
  ok(parkingOf(lines("Parking: $25/night")).state === "amount" && parkingOf(lines("Parking: $25/night")).unit === "per night", "one posted parking price, with its unit");
  ok(parkingOf(lines("No on-site parking.")).available === false && parkingOf(lines("No on-site parking.")).state === "none", "no parking at all is none, and says it is not available");
  ok(parkingOf(lines("Parking is available nearby.")).state === "not_on_this_page", "parking named with no price is not_on_this_page");
  ok(rateOptionsOf(lines("Military personnel and seniors visited the old fort, a short drive from the hotel and its scenic gardens across the bay."), "").length === 0, "a long sentence with no rate words in it is not a rate option");
  ok(JSON.stringify(rateOptionsOf([], "<option>Military</option><option>Government</option><option>AARP</option><option>First Responders</option>")) === '["military","government","first_responder","aarp"]', "military and government apart are their own options");
  ok(discountsOf(lines("Save 15% on stays of three nights.")).at(0)?.unit === "percent" && discountsOf(lines("Senior rate available.")).length === 0, "a discount needs a posted amount");
}
// --- names, numbers and photo keys ---
{
  ok(cleanRoomName("Oceanfront Suite | Coral Crest Resort") === "Oceanfront Suite" && cleanRoomName("King Room - Ocean View") === "King Room - Ocean View" && cleanRoomName("King Room - Coral Crest", "Rooms - Coral Crest") === "King Room", "a suffix is dropped only when it is the property's name");
  const r = (t, title) => roomRows({ text: t, title, sourcePage: "u" }).rows[0];
  ok(r("Accommodates up to six guests. Two-bedroom villa.").sleeps === 6 && r("Two-bedroom villa.").bedrooms === 2 && r("Lovely place.", "Cozy cabin").sleeps === NOT_LISTED, "words count, and no number is not listed, never the title's text");
  ok(r("Lovely place.", "Cozy cabin").sleeps === NOT_LISTED && typeof r("Sleeps 4.").sleeps === "number", "a value is a number or not listed");
  ok(roomRows({ text: "Lovely place.", title: "", sourcePage: "u" }).rows.length === 0, "a page that names no room type and states no room fact has no row");
  ok(photoKeys("https://A.example/x/Kitchen-sanbar-web.jpg?w=300").file === "kitchen-sanbar" && photoKeys("https://cdn.example/y/Kitchen-sanbar-600x400.jpg").file === "kitchen-sanbar" && photoKeys("https://h.example/image1.jpg").file === null, "the same file by name, size suffixes aside; a generic name is never a match");
  const t0 = performance.now();
  for (const f of [resortFeeOf, parkingOf, discountsOf, (s) => rateOptionsOf(s, "<option>".repeat(20_000))]) f(["$9".repeat(300) + " resort fee valet self-parking " + "9".repeat(300), "% off ".repeat(100)]);
  roomRows({ text: `### Suite\n${"682 to ".repeat(5_000)}square feet\n${"no ".repeat(10_000)}dishwasher`, title: "x", sourcePage: "u" });
  ok(performance.now() - t0 < 500, `hostile text is read in bounded time (${Math.round(performance.now() - t0)} ms)`);
}

// --- render's expand: what the page keeps behind its controls fills what its visible text leaves not listed ---
{
  const page = { url: "u", finalUrl: "https://rooms.harborinn.example/rooms/", title: "Rooms", text: "### King Studio with Whirlpool\nOne king bed.\n### Two Queen Room\nTwo queen beds.", images: [], notReached: [] };
  const md = "# Rooms\n\n## Revealed content\n\n### View more King Studio with Whirlpool\n\nSleeps 3. Private balcony. Microwave and mini refrigerator.\n\n### Hotel information\n\nSelf-parking: $18 per day. Valet parking: $28 per day. There is no resort fee.\n";
  const shown = roomTypesAnswer({}, { "page-images": { ...page }, render: { markdown: md, expanded: { clicks: 2 } } });
  const hidden = roomTypesAnswer({}, { "page-images": { ...page } });
  const king = shown.rows.find((r) => /King Studio/.test(r.name)), queen = shown.rows.find((r) => /Two Queen/.test(r.name));
  ok(king.balcony === "yes" && king.features.balcony.evidence === "listed" && /King Studio/.test(king.features.balcony.revealedBy) && king.sleeps === 3 && king.microwave === "yes", `a room dialog's text fills the row it names, as listed words with the control they were behind (${JSON.stringify(king.features.balcony)})`);
  ok(queen.balcony === NOT_LISTED && queen.sleeps === NOT_LISTED, "a panel naming one room type fills no other row");
  ok(shown.resortFee.state === "none" && shown.parking.state === "amount" && shown.revealed?.panels === 2 && shown.revealed.featuresFilled > 0, `the hotel information panel answers the resort fee and parking (${JSON.stringify(shown.resortFee)}, ${JSON.stringify(shown.parking)})`);
  ok(hidden.rows.find((r) => /King Studio/.test(r.name)).balcony === NOT_LISTED && hidden.resortFee.state === "not_on_this_page" && !("revealed" in hidden), "control: without the render step the same page reads not listed and not_on_this_page");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
