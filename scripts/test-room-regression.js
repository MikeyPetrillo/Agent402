#!/usr/bin/env node
// The room-types pack's regression set, offline, with recorded inputs: made-up
// copies (scripts/fixtures/room-regression) of the pages a buyer's runs read,
// and the photo question's replies recorded per picture and per look
// (recordings.json). Nothing here calls a model: the image-describe handler is
// the real one, its model call answered from the recordings.
//   1. the premium suite's kitchen photo answers can't tell with the kitchen in
//      view; the closer look at its lower part answers yes: dishwasher yes;
//   2. the oceanfront suite: dishwasher no, from its kitchen photo;
//   3. every call goes to the pack's pinned model, and the recordings name that
//      model: a change to ROOM_TYPES_VISION_MODEL fails here until they are
//      recorded again on the new one;
//   4. the room's main photo (its og:image, a large picture in the header) is
//      asked about, never skipped as a logo; a wide promo tile there is a banner;
//   5. a policies page is pageType policies with zero rows and no photo asked,
//      its resort fee $20, parking included in the resort fee with the passes
//      per unit; a rule naming balconies and a fee naming a bedroom are no row;
//   6. a room page that posts no fee says not_on_this_page, scope page;
//   7. a blocked page answers 422 with pageStatus blocked, its blockedReason and
//      errorCode blocked; a page that is not found stays invalid_input.
//
//   node scripts/test-room-regression.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { PNG } from "pngjs";
import { pageOf } from "./lib/room-page-of.js";
import { photoRows } from "../src/tools/page-images.js";
import { IMAGE_DESCRIBE_TOOLS, VISION_MODELS, CLOSER_LOOK_NOTE, CANT_TELL, __setStepsForTest } from "../src/tools/image-describe-kit.js";
import { ROOM_TYPES_VISION_MODEL, rememberPageHtml, NOT_LISTED } from "../src/tools/room-rows.js";
import { inlineImageDimensions } from "../src/inline-image.js";
import { toolErrorFields } from "../src/tool-error-fields.js";
import { stableErrorCode } from "../src/stable-error-code.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = new URL("./fixtures/room-regression/", import.meta.url);
const REC = JSON.parse(readFileSync(new URL("recordings.json", DIR), "utf8"));
const Q = REC.question;

// --- 3: the pin and the recordings agree ----------------------------------------
ok(REC.recordedWith === ROOM_TYPES_VISION_MODEL, `the recordings were made on the pack's pinned model (recorded ${REC.recordedWith}, pinned ${ROOM_TYPES_VISION_MODEL}): record them again before changing the pin`);
ok(VISION_MODELS.includes(ROOM_TYPES_VISION_MODEL), "the pinned model is one image-describe serves and prices");

// Each picture file is a plain PNG of its own width (800 + 8 per file), so a
// model call's picture names its file: the full picture by its width, the
// closer look (the lower 60 percent, enlarged) by its shape.
const FILES = [...new Set(Object.keys(REC.replies).map((k) => k.split("|")[0]))];
const widthOf = new Map(FILES.map((f, i) => [f, 800 + 8 * i]));
const pngOf = (w) => { const p = new PNG({ width: w, height: 500 }); p.data.fill(200); return PNG.sync.write(p); };
const fileOfUrl = (u) => decodeURIComponent(new URL(u).pathname.split("/").pop());
const calls = [];
function replyFor(body) {
  const user = body.messages[1].content;
  const question = user.find((p) => p.type === "text").text;
  const data = user.find((p) => p.type === "image_url").image_url.url;
  const buf = Buffer.from(data.slice(data.indexOf(",") + 1), "base64");
  const jpeg = data.startsWith("data:image/jpeg");
  const d = inlineImageDimensions(buf, jpeg ? "jpeg" : "png");
  const look = question.includes(CLOSER_LOOK_NOTE) ? "closer" : "full";
  const w = look === "full" ? d.width : Math.round((d.width / d.height) * 300);
  const file = FILES.reduce((best, f) => (Math.abs(widthOf.get(f) - w) < Math.abs(widthOf.get(best) - w) ? f : best), FILES[0]);
  calls.push({ model: body.model, file, look });
  const r = REC.replies[`${file}|${look}`];
  return { id: "rec", model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(r || { answer: CANT_TELL, confidence: "low", reason: "No recording.", subjectInView: false }) } }] };
}
__setStepsForTest({
  chat: async (body) => replyFor(body),
  robots: async () => {},
  fetch: async (u) => ({ finalUrl: u, buffer: pngOf(widthOf.get(fileOfUrl(u)) || 640) }),
});
const describe = IMAGE_DESCRIBE_TOOLS[0];
// Every input the listing names carries its own description, the closer
// look and the model choice included (the 402 budget holds them short).
{
  const props = describe.discovery.inputSchema.properties;
  const bare = Object.entries(props).filter(([, p]) => !(typeof p.description === "string" && p.description.trim())).map(([k]) => k);
  ok(bare.length === 0 && Object.keys(props).includes("closerLook") && Object.keys(props).includes("model"), `image-describe: every input field is described (${bare.join(", ") || "none bare"})`);
}

// The page as page-images answers it: the fixture's text and images, the photo
// judgment page-images itself makes (src/page-status.js through photoRows).
function pageImagesOf(file, url) {
  const page = pageOf(readFileSync(new URL(file, DIR), "utf8"), url);
  const pr = photoRows(page.images.map((i) => ({ ...i, from: i.foundIn })), { pageUrls: [url], minWidth: 100, mainPhoto: page.mainPhoto || null });
  return { ...page, pageStatus: "ok", images: pr.images, skipped: pr.skipped };
}

const { __test: { runPack }, PACK_STEPS } = await import("../src/tools/skill-runner.js");
const { ALL_SKILL_PACKS } = await import("../src/skills.js");
const packIndex = new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p]));
const metaStep = PACK_STEPS["room-types"].steps.find((st) => st.slug === "html-meta");
const realMetaInput = metaStep.mapInput;
async function runRooms(file, path, { question = Q, pageImages } = {}) {
  const url = `https://www.coralcrest.example${path}`;
  const html = readFileSync(new URL(file, DIR), "utf8");
  metaStep.mapInput = async (a) => ({ html: rememberPageHtml(a, html) });
  calls.length = 0;
  try {
    return await runPack("room-types", { url, question }, {
      packIndex, catalog: {},
      inlineHandlers: {
        "page-images": pageImages || (async () => pageImagesOf(file, url)),
        "html-meta": async () => ({ jsonLd: [] }),
        "image-describe": async (input) => describe.handler(input),
      },
    });
  } finally { metaStep.mapInput = realMetaInput; }
}

// --- 1, 3, 4: the premium suite --------------------------------------------------
{
  const out = await runRooms("coral-crest-premium.html", "/accommodations/premium-oceanfront-king-1-bedroom-suite/");
  const [row] = out.rows;
  ok(out.pageType === "room_detail" && out.rows.length === 1, `one room page, one row (${out.pageType}, ${out.rows.length})`);
  ok(row.features.dishwasher.value === "yes" && row.features.dishwasher.evidence === "photo_yes" && /Kitchen-sanbar/.test(row.features.dishwasher.image), `the premium suite's dishwasher is yes, from its kitchen photo (${JSON.stringify(row.features.dishwasher)})`);
  const kitchen = out.steps.find((s) => s.slug === "image-describe")?.result?.results.find((r) => /Kitchen-sanbar/.test(r.image));
  ok(kitchen?.closerLook?.answer === "yes" && kitchen.answer === "yes", `the kitchen photo's can't tell took a closer look, which saw the dishwasher (${JSON.stringify(kitchen)})`);
  ok(calls.filter((c) => c.look === "closer").map((c) => c.file).join() === "Kitchen-sanbar-calypso-suite-8-web.jpg", `only the picture that showed the kitchen unclearly got a closer look (${JSON.stringify(calls.filter((c) => c.look === "closer"))})`);
  ok(calls.length > 0 && calls.every((c) => c.model === ROOM_TYPES_VISION_MODEL) && out.visionModel?.pinned === ROOM_TYPES_VISION_MODEL && out.visionModel.used === ROOM_TYPES_VISION_MODEL, `every photo call went to the pinned model (${[...new Set(calls.map((c) => c.model))]})`);
  const pi = out.steps.find((s) => s.slug === "page-images").result;
  const reason = (f) => pi.skipped.find((x) => x.url.endsWith(f))?.reason;
  ok(!reason("prem-suite-main.jpg") && calls[0]?.file === "prem-suite-main.jpg", `the room's main photo (og:image, in the header) is kept and asked first, never a logo (${reason("prem-suite-main.jpg") || "kept"}, first asked ${calls[0]?.file})`);
  ok(reason("summer-tile.jpg") === "banner" && reason("crrlogo.png") === "logo", `a wide promo tile in the header is a banner and the logo is a logo (${reason("summer-tile.jpg")}, ${reason("crrlogo.png")})`);
  ok(out.resortFee.state === "not_on_this_page" && out.resortFee.scope === "page" && out.parking.state === "not_on_this_page" && out.parking.scope === "page", `a room page that posts no fee or parking says not_on_this_page, scope page (${JSON.stringify(out.resortFee)}, ${JSON.stringify(out.parking)})`);
  ok(Array.isArray(out.evidenceScale) && out.evidenceScale[0][0] === "listed" && out.evidenceScale.at(-1)[0] === "not_listed", "the answer carries the one evidence scale, strongest first");
  ok(out.resortFee.evidence === "not_listed" && out.parking.evidence === "not_listed", `a term the page does not state carries evidence not_listed (${out.resortFee.evidence}, ${out.parking.evidence})`);
}
// Control: the same kitchen photo without a closer look stays can't tell (the old answer).
{
  calls.length = 0;
  const plain = await describe.handler({ question: Q, imageUrl: "https://media.coralcrest.example/rooms/Kitchen-sanbar-calypso-suite-8-web.jpg", model: ROOM_TYPES_VISION_MODEL });
  ok(plain.results[0].answer === CANT_TELL && !("closerLook" in plain.results[0]) && calls.length === 1, `control: without closerLook the kitchen photo answers can't tell, one call (${plain.results[0].answer}, ${calls.length})`);
  const bedroom = await describe.handler({ question: Q, imageUrl: "https://media.coralcrest.example/rooms/Premium-King-Bedroom.jpg", closerLook: true });
  ok(bedroom.results[0].answer === CANT_TELL && !("closerLook" in bedroom.results[0]), "control: a picture whose place is not in view gets no closer look");
  const badModel = await describe.handler({ question: Q, imageUrl: "https://media.coralcrest.example/rooms/Premium-King-Bedroom.jpg", model: "some/other-model" }).then(() => null, (e) => e);
  ok(badModel?.statusCode === 400 && /"model"/.test(badModel.message), "a model outside the image-reading list is a 400");
}
// --- 2: the oceanfront suite -----------------------------------------------------
{
  const out = await runRooms("coral-crest-oceanfront.html", "/accommodations/oceanfront-1-bedroom-suite/");
  const [row] = out.rows;
  ok(row.features.dishwasher.value === "no" && row.features.dishwasher.evidence === "photo_no" && /Suite-Kitchen/.test(row.features.dishwasher.image), `the oceanfront suite's dishwasher is no, from its kitchen photo (${JSON.stringify(row.features.dishwasher)})`);
  ok(calls.some((c) => c.file === "suite-main.jpg"), "its main photo is asked about too");
}
// --- 5: the policies page ----------------------------------------------------------
{
  const out = await runRooms("palm-shore-policies.html", "/policies/");
  ok(out.pageType === "policies" && out.rows.length === 0 && out.rowsPartial.returned === 0, `a policies page has no room row (${out.pageType}, ${out.rows.map((r) => r.name)})`);
  ok(calls.length === 0 && out.steps.find((s) => s.slug === "image-describe")?.skipped === true, "no photo is asked about on a page with no room type");
  ok(out.resortFee.state === "amount" && out.resortFee.amount === 20 && /\$20/.test(out.resortFee.quote), `resort fee $20 with its words (${JSON.stringify(out.resortFee)})`);
  ok(out.resortFee.evidence === "listed" && out.parking.evidence === "listed", `a term the page states carries evidence listed (${out.resortFee.evidence}, ${out.parking.evidence})`);
  ok(out.parking.state === "included_in_resort_fee" && /fee includes/.test(out.parking.quote), `parking is included in the resort fee, with the words (${JSON.stringify(out.parking)})`);
  ok(JSON.stringify(out.parking.passes?.map((p) => p.count)) === "[1,2,3]" && /Two Bedroom/.test(out.parking.passes[1].unit), `the passes per unit size (${JSON.stringify(out.parking.passes)})`);
}
// --- 7: blocked pages ---------------------------------------------------------------
{
  const blocked = (fields) => async () => { throw Object.assign(new Error("The page is a bot check, so it was not read (blocked)"), { statusCode: 422, attribution: "upstream", ...fields }); };
  for (const [label, fields, reason] of [["a bot check", { pageStatus: "blocked", hint: "bot-challenge", upstreamStatus: 200 }, "bot_check"], ["an HTTP 403", { pageStatus: "blocked", upstreamStatus: 403 }, "http_403"]]) {
    const e = await runRooms("coral-crest-premium.html", "/rooms/", { pageImages: blocked(fields) }).then(() => null, (x) => x);
    const f = e && toolErrorFields(e);
    ok(e?.statusCode === 422 && f.pageStatus === "blocked" && f.blockedReason === reason && stableErrorCode(e.statusCode, f) === "blocked" && calls.length === 0, `${label}: 422, pageStatus blocked, blockedReason ${reason}, errorCode blocked, no photo asked (${e?.statusCode} ${JSON.stringify(f && { ps: f.pageStatus, br: f.blockedReason })} ${e && stableErrorCode(e.statusCode, f)})`);
    ok(f?.failedSteps?.[0]?.blockedReason === reason, "the failed step names the reason too");
  }
  const missing = await runRooms("coral-crest-premium.html", "/rooms/", { pageImages: async () => { throw Object.assign(new Error("The page answered HTTP 404, so it was not read (not_found)"), { statusCode: 422, pageStatus: "not_found", upstreamStatus: 404 }); } }).then(() => null, (x) => x);
  ok(missing?.statusCode === 400 && stableErrorCode(missing.statusCode, toolErrorFields(missing)) === "invalid_input" && !("blockedReason" in toolErrorFields(missing)), `control: a page that is not found is not blocked (${missing?.statusCode} ${missing && stableErrorCode(missing.statusCode, toolErrorFields(missing))})`);
  ok(stableErrorCode(422) === "input_not_resolvable" && stableErrorCode(500, { pageStatus: "blocked" }) === "internal_error", "control: the status alone reads as before, and a 5xx is never blocked");
}

// The recorded rows' values stay in the fixed vocabulary.
ok(NOT_LISTED === "not listed", "the not-listed word is unchanged");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
