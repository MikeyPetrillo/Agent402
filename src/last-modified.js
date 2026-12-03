// Last-Modified on the HTML pages that are dated by their own text.
//
// A page gets the header only when its date is the date its content last
// changed: a guide, a blog post, a learn or integration article (dated by
// the entry's own text), a wiki page under /docs (its markdown file) and the
// legal pages (the date they print). The date is the one the sitemap gives
// the same URL (src/page-dates.js), so the two never disagree.
//
// Pages that render figures read at request time (the home page, tool and
// pack pages, status and market pages) carry no Last-Modified: a client that
// revalidates on the date alone would be told nothing changed while the
// figures had. Their ETag already answers an exact revalidation.
import { entryDates, legalLastmod, filesLastmod } from "./page-dates.js";

const OWN_TEXT_FAMILIES = ["/guides/", "/blog/", "/learn/", "/integrations/"];
const LEGAL = new Set(["/terms", "/privacy", "/dpa"]);
const WIKI_DOC = /^\/docs\/([A-Za-z0-9][A-Za-z0-9-]*)$/;

/** The day (YYYY-MM-DD) a path's own text last changed, or null when the
 *  page is not one dated by its own text. */
export function ownTextDay(path) {
  const p = String(path || "").split("?")[0];
  if (LEGAL.has(p)) return legalLastmod(p);
  const wiki = p.match(WIKI_DOC);
  if (wiki) return filesLastmod([`wiki/${wiki[1]}.md`]);
  if (OWN_TEXT_FAMILIES.some((f) => p.startsWith(f))) return entryDates(p)?.modified || null;
  return null;
}

/** The HTTP date for a day: midnight UTC of that day. */
export function httpDateOf(day) {
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) ? new Date(t).toUTCString() : null;
}

/** Express middleware: a 200 HTML answer to a GET or HEAD of a page dated by
 *  its own text carries Last-Modified. Set at send time, so an error page, a
 *  redirect or a non-HTML answer on the same path never carries it. */
export function lastModifiedMiddleware() {
  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let day;
    try { day = ownTextDay(req.path); } catch { day = null; }
    const stamp = day ? httpDateOf(day) : null;
    if (!stamp) return next();
    const send = res.send;
    res.send = function sendWithLastModified(body) {
      res.send = send;
      if (res.statusCode === 200 && /^text\/html\b/.test(String(res.getHeader("Content-Type") || "")) && !res.getHeader("Last-Modified")) res.setHeader("Last-Modified", stamp);
      return send.call(this, body);
    };
    next();
  };
}
