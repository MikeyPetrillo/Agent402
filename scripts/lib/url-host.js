// Route a stubbed fetch by the URL's parsed host, never by a substring of the
// URL string.
//
// Why: `String(url).includes("api.example.com")` also matches
// "https://evil.test/?u=api.example.com" and "https://api.example.com.evil.test",
// so it is CodeQL's js/incomplete-url-substring-sanitization on every suite that
// writes it (three new alerts in one week of November 2026, each dismissed by
// hand as "used in tests"). In a stub it is harmless, but each new one is noise
// that hides a real finding, and the same line copied into src/ would be a hole.
// scripts/test-url-host-match.js keeps new tests on these helpers.
//
//   import { isHost, urlMatches } from "./lib/url-host.js";
//   globalThis.fetch = async (url, init) => isHost(url, "api.example.com") ? stub() : realFetch(url, init);

/** The lower-cased hostname of `url` (a string, URL or Request), or "" when it does not parse. */
export function hostOf(url) {
  try { return new URL(typeof url === "object" && url && "url" in url ? url.url : String(url)).hostname.toLowerCase(); } catch { return ""; }
}

/** The scheme of `url` without its colon ("https"), lower-cased, or "" when it does not parse. */
export function schemeOf(url) {
  try { return new URL(typeof url === "object" && url && "url" in url ? url.url : String(url)).protocol.replace(/:$/, "").toLowerCase(); } catch { return ""; }
}

/**
 * True when `url`'s host is exactly `host` (case-insensitive). No subdomains,
 * no substrings. The scheme is not read unless `scheme` names one ("https")
 * or several (["http", "https"]): a stub that stands in for an https API
 * passes it, so the same host under another scheme is not taken for it.
 */
export function isHost(url, host, { scheme = null } = {}) {
  if (hostOf(url) !== String(host).toLowerCase()) return false;
  if (scheme == null) return true;
  const allowed = (Array.isArray(scheme) ? scheme : [scheme]).map((s) => String(s).replace(/:$/, "").toLowerCase());
  return allowed.includes(schemeOf(url));
}

/** Every http(s) URL written in `text`, parsed; trailing sentence punctuation is not part of one. */
export function urlsIn(text) {
  const out = [];
  for (const m of String(text ?? "").match(/https?:\/\/[^\s"'<>()]+/g) || []) {
    try { out.push(new URL(m.replace(/[.,;:!?]+$/, ""))); } catch { /* not a URL */ }
  }
  return out;
}

/** True when `text` writes a URL whose host is exactly `host` and whose path is exactly `path`. */
export function textNamesUrl(text, host, path) {
  const h = String(host).toLowerCase();
  return urlsIn(text).some((u) => u.hostname.toLowerCase() === h && u.pathname === path);
}

/**
 * True when `url`'s host is `host` and its path starts with `pathPrefix`
 * (compared on the parsed pathname, so a query string cannot satisfy it).
 */
export function urlMatches(url, host, pathPrefix = "/", { scheme = null } = {}) {
  if (!isHost(url, host, { scheme })) return false;
  try { return new URL(typeof url === "object" && url && "url" in url ? url.url : String(url)).pathname.startsWith(pathPrefix); } catch { return false; }
}
