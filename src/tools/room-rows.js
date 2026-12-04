// The room-types skill pack's rows: the text of one page with room (or unit)
// types, read into one row per type. Pure code over the text page-images
// answers (headings marked with #): every value is the page's own words, and
// what the page does not state reads "not listed", never a guess.
export const NOT_LISTED = "not listed";
export const MAX_ROWS = 40;
export const PHOTOS_MAX = 6;
const VALUE_MAX = 200;
const TYPE = /\b(?:room|suite|studio|efficiency|condo|villa|cottage|cabin|apartment|penthouse|loft|bungalow|townhouse|unit|chalet|bedroom|floor ?plan|king|queen|double|twin)\b/i;
const NOT_TYPE = /\b(?:rooms|suites|studios|condos|villas|cottages|cabins|apartments|units|amenit\w*|layout|rates?|offers?|deals?|meeting|service|reviews?|faqs?|details|policy|policies|living room|dining room|real estate|check[- ]?in|gallery|photos?)\b/i;
const OTHER_PART = /\b(?:similar|related|nearby|you may also|other|real estate|reviews?|faqs?|contact|newsletter|subscribe)\b/i;

// name -> [what to look for, how many statements to keep]
const FIELDS = {
  sleeps: [/\bsleeps\b|\baccommodates?\b|\bup to \w+ (?:guests|people|adults)\b|\bmax(?:imum)? (?:occupancy|guests)\b/i, 1],
  bedrooms: [/\b(?:\d+|one|two|three|four|five|six)[- ]?bedrooms?\b|\bstudio\b|\bbedrooms?: ?\d/i, 1],
  beds: [/\b(?:king|queen|double|full|twin|single|sofa|wall|murphy|bunk)(?:[- ]size)?[- ]?beds?\b|\b(?:sleeper sofa|sofa bed|pull-?out)\b/i, 3],
  bathrooms: [/\bbath(?:room)?s?\b/i, 1],
  size: [/\b\d[\d,.]{0,8} ?(?:sq\.? ?f(?:ee)?t|square f(?:ee|oo)t|m2|m²|sqm)\b/i, 1],
  kitchen: [/\bkitchen(?:ette)?\b/i, 2],
  refrigerator: [/\b(?:refrigerator|fridge)\b/i, 1],
  stove: [/\b(?:stove(?:top)?|oven|cooktop|hob)\b/i, 1],
  microwave: [/\bmicrowave\b/i, 1],
  dishwasher: [/\bdishwashers?\b/i, 1],
  washerDryer: [/(?<!dish)(?<!dish )\bwasher\b|\bwashing machine\b|(?<!hair)(?<!hair )(?<!blow )\bdryer\b|\blaundry\b/i, 1],
  parking: [/\bparking\b/i, 1],
};
export const ROW_FIELDS = Object.freeze(Object.keys(FIELDS));

const clip = (s) => (s.length > VALUE_MAX ? `${s.slice(0, VALUE_MAX - 3).replace(/\s\S*$/, "")}...` : s);
/** The part of a statement around its match, so a long sentence keeps the words that matter. */
const around = (s, at) => (s.length <= VALUE_MAX ? s : clip(at < VALUE_MAX - 40 ? s : `...${s.slice(Math.max(0, at - 80)).replace(/^\S*\s/, "")}`));

function rowOf(name, text, sourcePage) {
  const statements = [name, ...text.split(/\n+|(?<=[.!?])\s+/)].map((s) => s.replace(/^[-*•\s]+/, "").trim()).filter(Boolean).slice(0, 400);
  const row = { name };
  for (const [field, [re, keep]] of Object.entries(FIELDS)) {
    const said = [];
    for (const s of statements) {
      const m = re.exec(s);
      if (m && !said.some((x) => x.toLowerCase() === s.toLowerCase()) && said.push(around(s, m.index)) >= keep) break;
    }
    row[field] = said.length ? said.join("; ") : NOT_LISTED;
  }
  return { ...row, sourcePage };
}

/** One row per room type the page's text describes. */
export function roomRows({ text, title, sourcePage }) {
  const types = [], lead = { name: "", text: "" };
  let cur = null, ended = false;
  for (const line of String(text || "").split("\n")) {
    const h = /^(#{1,6}) (.+)$/.exec(line);
    if (!h) { if (cur) cur.text += `${line}\n`; else if (!ended) lead.text += `${line}\n`; continue; }
    const level = h[1].length, name = h[2].trim().slice(0, 160);
    if (level === 1 && !lead.name) lead.name = name;
    if (TYPE.test(name) && !NOT_TYPE.test(name)) {
      cur = types.find((t) => t.name.toLowerCase() === name.toLowerCase());
      if (!cur) types.push(cur = { name, level, text: "" });
      cur.level = Math.min(cur.level, level);
    } else if (cur && (OTHER_PART.test(name) || (level <= cur.level && types.length > 1))) { cur = null; ended = true; }
    else if (cur) cur.text += `${name}\n`;
    else if (OTHER_PART.test(name)) ended = true;
  }
  const rows = types.length ? types : [{ name: lead.name || String(title || "").trim() || "Unnamed", text: lead.text }];
  return { rows: rows.slice(0, MAX_ROWS).map((t) => rowOf(t.name, t.text, sourcePage)), matched: rows.length };
}

/** The question as it is put to each photo: one photo shows one part of a unit,
 *  so a bedroom never answers "no" about a kitchen it does not show. */
export const photoQuestion = (q) => `${String(q).trim().slice(0, 280)} (This is about the whole unit, and the picture may show only one part of it: a bedroom says nothing about a kitchen. subjectInView is true only if the room where the thing would be is in the picture.)`;

/** The photos a question is asked of: gallery pictures first, icons and narrow strips left out. */
export function photosFor(images) {
  const wide = (images || []).filter((i) => i?.foundIn !== "json" && !/logo|icon|badge|sprite/i.test(`${i.url} ${i.alt || ""}`) && (!i.width || i.width >= 300) && (!i.width || !i.height || i.width / i.height < 4));
  return [...wide.filter((i) => i.inGallery), ...wide.filter((i) => !i.inGallery)].slice(0, PHOTOS_MAX);
}

/** The pack's own fields, from its steps' answers. */
export function roomTypesAnswer(args, prior) {
  const page = prior["page-images"];
  if (!page) return { rows: [] };
  const { rows, matched } = roomRows({ text: page.text, title: page.title, sourcePage: page.finalUrl || page.url });
  delete page.text; // the rows carry what it says; the step answer keeps the image list
  const asked = prior["image-describe"];
  if (asked) {
    const altOf = new Map(page.images.map((i) => [i.url, String(i.alt || "").toLowerCase()]));
    for (const row of rows) {
      // One type on the page: its photos are this row's. Several: a photo is a
      // row's when its alt text names that type.
      const own = rows.length === 1 ? asked.results : asked.results.filter((r) => altOf.get(r.image)?.includes(row.name.toLowerCase()));
      const got = own.filter((r) => r.answer);
      const best = rows.length === 1 && asked.overall ? asked.overall : got.find((r) => r.answer !== "can't tell") || got[0];
      row.photoAnswer = best ? { answer: best.answer, confidence: best.confidence, image: best.image } : { answer: "not asked", confidence: null, image: null };
    }
  }
  return {
    rows,
    rowsPartial: { returned: rows.length, matched, complete: rows.length >= matched, truncated: rows.length < matched },
    ...(args?.question ? { question: String(args.question).slice(0, 500), photosAsked: asked ? asked.results.length : 0 } : {}),
    notReached: page.notReached,
  };
}
