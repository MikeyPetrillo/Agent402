// The badges on /listed, relayed from our own address.
//
// A listing service draws its own badge and changes it as its reading of us
// changes. Loading it from that service would hand it the address of every
// visitor to the page, so this server reads each badge itself, keeps a copy
// for about a day and serves the copy at /listed/badge/<id>.svg, byte for byte
// as the service drew it. The addresses are the ones in
// src/listed-places.json and no other: a request names an id, never a URL.
//
// The reads go through the guarded fetch under a short limit and a small size,
// one at a time, and nothing waits for them: the page prints a picture only
// for a badge held at that moment and the plain name link otherwise. A copy
// outlives a failed read for KEEP_MS; a badge its service answers 404 or 410
// for is dropped at once, since that service has taken it down.
//
// A badge is another site's SVG, so it is served as something that may run and
// load nothing (SANDBOX_CSP, nosniff), also when it is opened directly.
import { safeFetch } from "./tools/fetch-guard.js";
import { SANDBOX_CSP } from "./security-headers.js";
import { DATA_UA } from "./user-agents.js";

export const BADGE_TIMEOUT_MS = 8_000;
/** The largest badge read on 2026-12-27 was 8,437 bytes. */
export const BADGE_MAX_BYTES = 64 * 1024;
const FRESH_MS = 24 * 60 * 60_000;
const RETRY_MS = 30 * 60_000;
const KEEP_MS = 7 * FRESH_MS;
const BROWSER_SECONDS = 3600;
// The tallest a badge is drawn on the page, and the sizes one may declare.
const SHOWN_MAX_HEIGHT = 40;
const SIDE_MIN = 8, SIDE_MAX = 2000;
const EMPTY_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';

/** The id a listing's badge is served under: its name in lower case, words joined with "-". */
export const badgeId = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Production only: a test or a local boot never reads a badge host. */
export function badgeRelayWanted(env = process.env) {
  if (env.X402_SYNC_ON_START === "false") return false;
  return env.NODE_ENV === "production" || env.RAILWAY_ENVIRONMENT_NAME === "production" || env.RAILWAY_ENVIRONMENT === "production";
}

// The attributes of the document's root <svg>, past a byte order mark, an XML
// declaration, comments and a plain doctype; null when the root is anything else.
function rootAttributes(text) {
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    while (/\s/.test(text[at] || "")) at++;
    const end = text.startsWith("<!--", at) ? "-->" : text.startsWith("<?", at) ? "?>" : /^<!doctype svg/i.test(text.slice(at, at + 13)) ? ">" : null;
    if (!end) break;
    const close = text.indexOf(end, at);
    if (close < 0) return null;
    at = close + end.length;
  }
  return /^<svg(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(text.slice(at))?.[1] ?? null;
}

/** A fetched badge as { body, width, height }; throws, saying why, when it is not an SVG of a sensible size. */
export function readSvgBadge({ buffer, contentType }) {
  if (!/^\s*image\/svg\+xml\s*(?:;|$)/i.test(String(contentType || ""))) throw new Error("not an SVG by its type");
  if (buffer.length > BADGE_MAX_BYTES) throw new Error("over the size limit");
  const text = buffer.toString("utf8");
  if (/<!ENTITY/i.test(text)) throw new Error("declares entities");
  const attributes = rootAttributes(text);
  if (attributes === null) throw new Error("not an SVG by its content");
  const attr = (name) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes)?.slice(1).find((v) => v !== undefined);
  const side = (v) => (/^\s*\d+(?:\.\d+)?(?:px)?\s*$/.test(v || "") ? parseFloat(v) : NaN);
  const box = (attr("viewBox") || "").trim().split(/[\s,]+/);
  const width = side(attr("width")) || side(box[2]), height = side(attr("height")) || side(box[3]);
  if (![width, height].every((n) => n >= SIDE_MIN && n <= SIDE_MAX)) throw new Error("no usable size");
  return { body: buffer, width, height };
}

// A redirect is followed inside the badge's own site only.
function sameSiteHop(next, from) {
  if (new URL(next).origin !== new URL(from).origin) throw new Error("redirected to another site");
}

/**
 * The relay over `places()`, the rows of the data file ({ name, badge? }).
 *   shown(row)  what the page prints: { src, width, height }, or null for the plain link
 *   settled()   whether every badge has been tried once since the start
 *   refresh()   read each badge that is due, one after another; one run at a time
 *   serve       the route handler for /listed/badge/:id.svg
 */
export function createBadgeRelay({ places, read = safeFetch, now = Date.now, enabled = badgeRelayWanted, log = console.warn }) {
  const kept = new Map(); // id -> { copy, confirmedAt, nextAt }
  const badges = () => places().filter((p) => p.badge).map((p) => ({ id: badgeId(p.name), url: p.badge }));
  const due = () => (enabled() ? badges().filter(({ id }) => !(now() < kept.get(id)?.nextAt)) : []);
  const held = (id) => {
    const k = kept.get(id);
    return k?.copy && now() - k.confirmedAt <= KEEP_MS ? k.copy : null;
  };

  async function readOne({ id, url }) {
    try {
      const copy = readSvgBadge(await read(url, {
        binary: true, maxBytes: BADGE_MAX_BYTES, timeoutMs: BADGE_TIMEOUT_MS, ownUpstream: true,
        userAgent: DATA_UA, headers: { Accept: "image/svg+xml" }, beforeRedirect: sameSiteHop,
      }));
      kept.set(id, { copy, confirmedAt: now(), nextAt: now() + FRESH_MS });
    } catch (err) {
      const last = kept.get(id);
      const takenDown = err?.upstreamStatus === 404 || err?.upstreamStatus === 410;
      kept.set(id, { copy: takenDown ? null : last?.copy || null, confirmedAt: last?.confirmedAt || 0, nextAt: now() + RETRY_MS });
      log(`[listed-badges] ${id} was not read: ${String(err?.message || err).slice(0, 160)}`);
    }
  }
  let running = null;
  function refresh() {
    running ??= (async () => { for (const badge of due()) await readOne(badge); })().finally(() => { running = null; });
    return running;
  }
  const refreshInBackground = () => { if (!running && due().length) void refresh(); };

  return {
    refresh,
    settled: () => !enabled() || badges().every(({ id }) => kept.has(id)),
    shown(row) {
      if (!row.badge) return null;
      refreshInBackground();
      const id = badgeId(row.name);
      const copy = held(id);
      if (!copy) return null;
      const scale = Math.min(1, SHOWN_MAX_HEIGHT / copy.height);
      return { src: `/listed/badge/${id}.svg`, width: Math.round(copy.width * scale), height: Math.round(copy.height * scale) };
    },
    serve(req, res) {
      refreshInBackground();
      const copy = held(String(req.params.id));
      res.set({
        "Content-Security-Policy": SANDBOX_CSP,
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Robots-Tag": "noindex",
        "Cache-Control": copy ? `public, max-age=${BROWSER_SECONDS}` : "no-store",
      }).type("image/svg+xml");
      // A page kept in a cache can outlive a copy: an empty picture leaves that row its name.
      if (!copy) return res.status(404).send(EMPTY_SVG);
      return res.send(copy.body);
    },
  };
}
