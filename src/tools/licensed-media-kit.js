// licensed-media-search: photos and videos on Wikimedia Commons, each with the
// author, the license and a credit line as its file page records them.
//
// Terms. Commons hosts only files whose license allows commercial reuse; each
// file keeps its own license, so every row carries it with its link. The API
// usage guidelines bar passing the API on under another name,
// so the description and every answer name Wikimedia Commons, and the robot
// policy asks for one request at a time from an unauthenticated client: the
// read goes through the kit's shared line (enrich-kit.js getJson), one per
// host across all callers. Files are linked, never copied or kept here.
//
// Files whose categories or title name nudity or sexual acts are left out of
// every answer; the answer says how many.
import { COMMONS_API, fileFieldText, getJson, licenseLink } from "./enrich-kit.js";
import { partialFields, clampFields } from "../partial-answer.js";
import { markUntrusted } from "./provenance.js";
import { ceilingLeftMs } from "../run-ceiling.js";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const MEDIA_MAX_FILES = 20;
const DEFAULT_FILES = 10;
// How many files one read asks for: what the answer holds, and more when a
// license filter drops rows. A read this size answered in under a second.
const FILTERED_READ = 30;
const MAX_OFFSET = 1_000;
const MAX_QUERY = 200;
const PREVIEW_WIDTH = 640;

// The robot policy: after a request that took more than a second, wait five
// seconds before the next. Held for searches, which are the slow reads here.
// The MediaWiki API's codes for a parameter it would not take (badvalue,
// missingparam, paramvalidator-*, ...): the request is ours, never an outage.
const PARAMETER_ERROR = /^(?:bad|invalid|missing|unknown|unrecognized|nosuch|toomany|mustbe|multival|paramvalidator)/i;

// The MediaWiki API's codes for a source too busy to run a read right now:
// its search backend's pool is full (cirrussearch-too-busy-error and the
// other cirrussearch-*busy* codes), its replicas lag (maxlag) or it limits
// the client (ratelimited). Commons answers them as HTTP 200 with an `error`,
// and the same request a moment later often runs.
// Read in one pass each: a fixed name, or the search backend's prefix, its
// one character class, and the word busy.
export function isBusyCode(code) {
  const c = String(code ?? "").toLowerCase();
  return c === "ratelimited" || c === "maxlag" || (/^cirrussearch-[a-z-]+$/.test(c) && c.includes("busy"));
}
// A busy search is read once more after a short pause, never past the run's
// ceiling (the pause and a read's room, `readRoomMs`, must fit in what it
// has left); busy again, the answer is a 503 with Retry-After.
export const BUSY_RETRY = { pauseMs: 1_500, readRoomMs: 1_000, retryAfterSeconds: 30 };
const isBusy = (data) => isBusyCode(data?.error?.code);

export const SEARCH_REST = { slowMs: 1_000, restMs: 5_000 };
let restUntil = 0;
async function rested(read) {
  const wait = restUntil - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const started = Date.now();
  try { return await read(); } finally {
    if (Date.now() - started > SEARCH_REST.slowMs) restUntil = Date.now() + SEARCH_REST.restMs;
  }
}

const TYPES = Object.freeze({ photo: "filemime:image/jpeg", video: "filetype:video" });
const LICENSES = Object.freeze({
  any: () => true,
  "no-share-alike": (c) => c === "public-domain" || c === "attribution",
  "public-domain": (c) => c === "public-domain",
});

export const MEDIA_NOTE = "Author, license and restrictions are what each file page records. Read the file page before you publish: people, trademarks and buildings in a picture can need permission of their own.";

// Categories and titles that name nudity or a sexual act. Phrases, so an
// animal, a plant or a medical word with another meaning stays.
const EXPLICIT = /\b(?:nudes?|nudity|nudism|(?:naked|topless|bottomless) (?:people|persons?|humans?|females?|males?|women|woman|men|man|girls?|boys?|children)|erotic\w*|erotica|porn\w*|obscenity|hentai|bdsm|sexual (?:acts?|activity|arousal|fetish\w*|intercourse|penetration|positions?)|sex (?:acts?|positions?|toys?|workers?)|masturbat\w*|ejaculat\w*|fellatio|cunnilingus|genitalia|genitals|human (?:penis|penises|vulvas?|anus|nipples)|female human nipples|vulvas?|clitoris|labia|exhibitionism)\b/i;

/** The license family of a file page's license code ("cc-by-sa-4.0", "pd", ...). */
export function licenseClassOf(code) {
  const c = String(code ?? "").toLowerCase();
  if (c === "pd" || c === "cc0" || /^(?:pd|cc-pd|cc-zero)\b/.test(c)) return "public-domain";
  if (/^cc-by-\d/.test(c)) return "attribution";
  if (/^cc-by-sa-\d/.test(c)) return "share-alike";
  return "other";
}

// The address as the host serves it, without the tracking parameters the API adds.
function plainUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || !/(?:^|\.)wikimedia\.org$/.test(u.hostname)) return null;
    u.search = "";
    return u.href;
  } catch { return null; }
}

// What the caller typed, as plain words: a colon would make a search keyword
// (a regular expression search among them) and the others are wildcards.
const plainWords = (q) => q.replace(/[:~*?\\!]/g, " ").replace(/\s+/g, " ").trim();

function fileRow(page, type) {
  const info = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
  const url = info && plainUrl(info.url);
  const pageUrl = info && plainUrl(info.descriptionurl);
  if (!url || !pageUrl) return null;
  const m = info.extmetadata || {};
  const license = fileFieldText(m.LicenseShortName?.value);
  // A file page with no license line is not offered as licensed.
  if (!license || m.NonFree?.value) return null;
  const title = fileFieldText(String(page.title ?? "").replace(/^File:/, "").replace(/\.[A-Za-z0-9]{2,5}$/, "")) ?? "";
  const author = fileFieldText(m.Artist?.value);
  const asked = fileFieldText(m.Attribution?.value);
  const licenseUrl = licenseLink(m.LicenseUrl?.value);
  return {
    title,
    type,
    contentType: info.mime ?? null,
    url,
    previewUrl: plainUrl(info.thumburl),
    pageUrl,
    width: info.width ?? null,
    height: info.height ?? null,
    bytes: info.size ?? null,
    ...(type === "video" ? { durationSeconds: Number.isFinite(info.duration) ? Math.round(info.duration * 10) / 10 : null } : {}),
    author,
    license,
    licenseUrl,
    licenseFamily: licenseClassOf(m.License?.value),
    creditRequired: m.AttributionRequired?.value === "true" ? true : m.AttributionRequired?.value === "false" ? false : null,
    // The credit the file page asks for when it names one, else the usual line.
    creditLine: `${asked || `"${title}" by ${author || "unknown author"}`}, ${license}${licenseUrl ? ` (${licenseUrl})` : ""}, via Wikimedia Commons`,
    restrictions: String(m.Restrictions?.value ?? "").split("|").map((s) => s.trim()).filter(Boolean).slice(0, 10),
  };
}

function wholeNumber(value, name, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`"${name}" must be a whole number from ${min} to ${max}`);
  return n;
}
/** The input checks of licensed-media-search, run before payment and before any source is read. */
function readLicensedMediaSearchInput(input) {
  const query = typeof input.q === "string" ? plainWords(input.q) : "";
  if (!query) throw bad(`"q" is required: what the photo or video shows, e.g. "lighthouse sunset"`);
  if (query.length > MAX_QUERY) throw bad(`"q" is capped at ${MAX_QUERY} characters`);
  const type = input.type === undefined || input.type === "" ? "photo" : input.type;
  if (!Object.hasOwn(TYPES, type)) throw bad(`"type" must be one of ${Object.keys(TYPES).join(", ")}`);
  const license = input.license === undefined || input.license === "" ? "any" : input.license;
  if (!Object.hasOwn(LICENSES, license)) throw bad(`"license" must be one of ${Object.keys(LICENSES).join(", ")}`);
  const asked = wholeNumber(input.limit, "limit", 1, Number.MAX_SAFE_INTEGER, DEFAULT_FILES);
  const limit = Math.min(asked, MEDIA_MAX_FILES);
  const offset = wholeNumber(input.offset, "offset", 0, MAX_OFFSET, 0);
  const minWidth = wholeNumber(input.minWidth, "minWidth", 1, 20_000, null);
  return { query, type, license, asked, limit, offset, minWidth };
}

async function licensedMediaSearch(input = {}) {
  const { query, type, license, asked, limit, offset, minWidth } = readLicensedMediaSearchInput(input);

  const params = new URLSearchParams({
    action: "query", generator: "search", gsrnamespace: "6",
    gsrsearch: `${query} ${TYPES[type]}${minWidth ? ` filew:>=${minWidth}` : ""}`,
    gsrlimit: String(license === "any" ? limit : FILTERED_READ),
    gsroffset: String(offset),
    prop: "imageinfo", iiprop: "extmetadata|url|size|mime", iiurlwidth: String(PREVIEW_WIDTH),
    iiextmetadatafilter: "Artist|Attribution|AttributionRequired|Categories|License|LicenseShortName|LicenseUrl|NonFree|Restrictions",
    iiextmetadatalanguage: "en", format: "json", formatversion: "2",
  });
  const search = async () => (await getJson(`${COMMONS_API}?${params}`, "Wikimedia Commons", {}, "search", { pace: rested })).data;
  let data = await search();
  if (isBusy(data) && ceilingLeftMs() > BUSY_RETRY.pauseMs + BUSY_RETRY.readRoomMs) {
    await new Promise((r) => setTimeout(r, BUSY_RETRY.pauseMs));
    data = await search();
  }
  // Busy twice (or no time left to ask again): the source's search, not this
  // request, so it is marked sourceOutage, with when to ask again.
  if (isBusy(data)) {
    throw Object.assign(bad(`Wikimedia Commons' search is busy right now and did not run this search - retry in ${BUSY_RETRY.retryAfterSeconds} seconds`, 503), {
      sourceOutage: true, retryAfter: BUSY_RETRY.retryAfterSeconds, attribution: "upstream", hint: "source-busy",
    });
  }
  // A refused search is an answer with an `error`, never an empty result. It
  // is marked sourceOutage (the answer's field, src/tool-error-fields.js)
  // unless its code names a parameter the API would not take, which is a
  // request of ours, not the source failing.
  if (data?.error) {
    const code = String(data.error?.code ?? "");
    throw Object.assign(bad(`Wikimedia Commons could not run this search - retry shortly`, 502), PARAMETER_ERROR.test(code) ? {} : { sourceOutage: true });
  }
  const pages = (Array.isArray(data?.query?.pages) ? data.query.pages : []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  const files = [];
  let explicitLeftOut = 0;
  let read = 0;
  for (const page of pages) {
    if (files.length === limit) break;
    read++;
    const categories = String(page?.imageinfo?.[0]?.extmetadata?.Categories?.value ?? "");
    if (EXPLICIT.test(categories) || EXPLICIT.test(String(page?.title ?? ""))) { explicitLeftOut++; continue; }
    const row = fileRow(page, type);
    if (row && LICENSES[license](row.licenseFamily)) files.push(row);
  }
  const more = read < pages.length || Boolean(data?.continue);
  const next = offset + read;
  return {
    query,
    type,
    license,
    files,
    ...partialFields(files.length + (more ? 1 : 0), files.length),
    ...(more ? { matchedIsLowerBound: true } : {}),
    ...(more && next <= MAX_OFFSET ? { nextOffset: next } : {}),
    ...clampFields(asked, MEDIA_MAX_FILES, "limit"),
    filesRead: read,
    explicitLeftOut,
    source: { name: "Wikimedia Commons", url: "https://commons.wikimedia.org" },
    readAt: new Date().toISOString(),
    note: MEDIA_NOTE,
  };
}

export const LICENSED_MEDIA_TOOLS = [
  {
    route: "POST /api/licensed-media-search",
    name: "Licensed photo and video search",
    slug: "licensed-media-search",
    category: "web",
    price: "$0.005",
    upstreamHosts: ["commons.wikimedia.org"],
    description:
      "Find photos and videos you can reuse, with the license on every result. Searches Wikimedia Commons and returns up to 20 files per call, each with its file link, preview, size, author, license, license link and a credit line ready to paste. Filter to public domain files, or to files with no share-alike condition, and by minimum width. Files marked as showing nudity or sexual acts are left out. Author and license are what each file page records; read the page before you publish. Not affiliated with or endorsed by the Wikimedia Foundation.",
    tags: ["images", "photos", "video", "stock", "license", "creative-commons", "public-domain", "search"],
    discovery: {
      bodyType: "json",
      input: { q: "lighthouse sunset", limit: 2 },
      inputSchema: {
        properties: {
          q: { type: "string", minLength: 1, maxLength: MAX_QUERY, description: "What the photo or video shows, in a few words." },
          type: { type: "string", enum: Object.keys(TYPES), description: "photo (JPEG files, the default; some are scans or paintings) or video." },
          license: { type: "string", enum: Object.keys(LICENSES), description: "any (the default), no-share-alike (public domain or credit only) or public-domain." },
          minWidth: { type: "integer", minimum: 1, maximum: 20000, description: "Smallest width in pixels." },
          limit: { type: "integer", minimum: 1, maximum: MEDIA_MAX_FILES, description: `Files to return (default ${DEFAULT_FILES}, at most ${MEDIA_MAX_FILES}).` },
          offset: { type: "integer", minimum: 0, maximum: MAX_OFFSET, description: "Where to start: the nextOffset of the answer before." },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "lighthouse sunset",
          type: "photo",
          license: "any",
          files: [{
            title: "Cape May Lighthouse September 2020 002",
            type: "photo",
            contentType: "image/jpeg",
            url: "https://upload.wikimedia.org/wikipedia/commons/a/a3/Cape_May_Lighthouse_September_2020_002.jpg",
            previewUrl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a3/Cape_May_Lighthouse_September_2020_002.jpg/960px-Cape_May_Lighthouse_September_2020_002.jpg",
            pageUrl: "https://commons.wikimedia.org/wiki/File:Cape_May_Lighthouse_September_2020_002.jpg",
            width: 5700, height: 3800, bytes: 5217122,
            author: "King of Hearts",
            license: "CC BY-SA 4.0",
            licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0",
            licenseFamily: "share-alike",
            creditRequired: true,
            creditLine: "\"Cape May Lighthouse September 2020 002\" by King of Hearts, CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0), via Wikimedia Commons",
            restrictions: [],
          }],
          returned: 1, matched: 2, complete: false, truncated: true, matchedIsLowerBound: true, nextOffset: 1,
          filesRead: 1, explicitLeftOut: 0,
          source: { name: "Wikimedia Commons", url: "https://commons.wikimedia.org" },
          readAt: "2026-12-04T15:20:32.106Z",
          note: MEDIA_NOTE,
        },
      },
    },
    validateInput: readLicensedMediaSearchInput,
    handler: async (i) => markUntrusted(await licensedMediaSearch(i)),
  },
];
