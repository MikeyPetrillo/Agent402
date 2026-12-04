// Images on the X API: upload one and set its alt text, under the OAuth 1.0a
// user keys (src/x-oauth.js). Shared by scripts/tweet.js and the server's post
// queue (src/tweet-queue.js). Node built-ins only, like x-oauth.js: the
// workflows run tweet.js with no install.
//
// Each step has the v2 endpoint X documents and the v1.1 one behind it, asked
// only when v2 answers with an error (a rate limit excepted). Neither step
// publishes anything, so asking twice is harmless. Nothing here logs.
import { X_TWEETS_URL, oauthHeader, pct } from "./x-oauth.js";

export const X_MEDIA_URL = "https://api.x.com/2/media/upload";
export const X_MEDIA_METADATA_URL = "https://api.x.com/2/media/metadata";
export const X_MEDIA_V1_URL = "https://upload.twitter.com/1.1/media/upload.json";
export const X_MEDIA_METADATA_V1_URL = "https://upload.twitter.com/1.1/media/metadata/create.json";
/** X's limit on an image's alt text, in characters. */
export const X_ALT_MAX = 1000;
const IMAGE_REFUSED = new Set([400, 413, 415, 422]);
const idOf = (v) => (/^\d{1,19}$/.test(String(v ?? "")) ? String(v) : null);

// Ask each endpoint in turn until `read` takes an answer. `refused` is true
// when the documented endpoint answered about the image itself, not the account.
async function firstAccepted(steps, read, { fetchImpl, timeoutMs }) {
  const statuses = [];
  let body = null;
  for (const [url, init] of steps) {
    let res;
    try { res = await (fetchImpl || globalThis.fetch)(url, { method: "POST", ...init(url), signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) { return { ok: false, refused: false, status: null, cls: String(e?.cause?.code || e?.code || e?.name || "network") }; }
    body = await res.json().catch(() => null);
    statuses.push(res.status);
    const got = res.ok ? read(body) : null;
    if (got) return { ok: true, mediaId: got };
    if (res.status === 429) break;
  }
  const refused = IMAGE_REFUSED.has(statuses[0]) && statuses.every((s) => s >= 400 && s < 500 && s !== 429);
  const status = refused ? statuses[0] : statuses.at(-1);
  return { ok: false, refused, status, cls: `http_${status}`, body };
}

/** Upload an image. Resolves { ok: true, mediaId } or { ok: false, refused, status, cls, body }; never throws. */
export function uploadXImage(bytes, { creds, type = "", category = "tweet_image", fetchImpl = null, timeoutMs = 60_000 }) {
  return firstAccepted([
    // Multipart: only the oauth parameters are signed.
    [X_MEDIA_URL, (url) => {
      const body = new FormData();
      body.append("media_category", category);
      body.append("media", new Blob([bytes], { type }), "image");
      return { headers: { Authorization: oauthHeader("POST", url, creds) }, body };
    }],
    // Form-encoded base64: the body parameter is signed too.
    [X_MEDIA_V1_URL, (url) => {
      const media_data = Buffer.from(bytes).toString("base64");
      return { headers: { Authorization: oauthHeader("POST", url, creds, { media_data }), "Content-Type": "application/x-www-form-urlencoded" }, body: `media_data=${pct(media_data)}` };
    }],
  ], (b) => idOf(b?.data?.id ?? b?.media_id_string), { fetchImpl, timeoutMs });
}

/** Set an uploaded image's alt text. Resolves as uploadXImage does. */
export function setXAltText(mediaId, text, { creds, fetchImpl = null, timeoutMs = 20_000 }) {
  const json = (payload) => (url) => ({ headers: { Authorization: oauthHeader("POST", url, creds), "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  return firstAccepted([
    [X_MEDIA_METADATA_URL, json({ id: mediaId, metadata: { alt_text: { text } } })],
    [X_MEDIA_METADATA_V1_URL, json({ media_id: mediaId, alt_text: { text } })],
  ], (b) => (b?.errors?.length ? null : mediaId), { fetchImpl, timeoutMs });
}

/**
 * Whether a post carrying `mediaId` is on the account's timeline between
 * `sinceMs` and `untilMs`: "landed" (a post carries that image), "absent" (no
 * post in that time carries any attachment) or "unknown" (anything else, a failed read included).
 * X refuses a second copy of a text, but the same text with a newly uploaded
 * image is a new post to it, so this is what keeps a retry from posting twice.
 */
export async function findPostWithMedia(mediaId, sinceMs, untilMs, { creds, fetchImpl = null, timeoutMs = 20_000 }) {
  const user = /^(\d{1,19})-/.exec(String(creds?.accessToken || ""))?.[1]; // an OAuth 1.0a user token starts with the account's id
  if (!user || !idOf(mediaId)) return "unknown";
  const url = `${new URL(X_TWEETS_URL).origin}/2/users/${user}/tweets`;
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const q = { max_results: "100", start_time: iso(sinceMs), end_time: iso(untilMs), "tweet.fields": "attachments" };
  try {
    const res = await (fetchImpl || globalThis.fetch)(`${url}?${Object.entries(q).map(([k, v]) => `${pct(k)}=${pct(v)}`).join("&")}`, { headers: { Authorization: oauthHeader("GET", url, creds, q) }, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json();
    if (!res.ok || !Number.isInteger(body?.meta?.result_count) || body.errors?.length || body.meta.next_token) return "unknown";
    const posts = Array.isArray(body.data) ? body.data : [];
    if (posts.length !== body.meta.result_count) return "unknown";
    const keys = posts.flatMap((p) => p?.attachments?.media_keys || []);
    if (keys.includes(`3_${mediaId}`)) return "landed";
    return posts.some((p) => p?.attachments) ? "unknown" : "absent";
  } catch { return "unknown"; }
}
