// One paged list read from the GitHub REST API, for the heartbeat's checks
// that read with a token of their own (scripts/advisory-triage-check.js,
// scripts/dependabot-alert-check.js).
//
// Follows Link rel="next" pages on the API's own origin only, so the token
// never leaves it, and stops at MAX_PAGES. Any failure throws an Error whose
// .reason is a short public word (never a response body or a header value),
// and a check treats it as unreadable, never as a pass.
import { pushAll } from "./spread-safe.js";

export const MAX_PAGES = 20;

// The rel="next" target of a Link header. Each entry is read as "<url>; params"
// whole, so a comma inside a URL (a list-valued query such as
// severity=critical,high) never splits it.
export function nextLink(header) {
  for (const m of String(header || "").matchAll(/<([^>]*)>([^<]*)/g)) {
    if (/;\s*rel="?next"?(?=[\s;,]|$)/.test(m[2])) return m[1] || null;
  }
  return null;
}

// Every row of `repos/{repo}/{listPath}` across pages.
export async function readList({ token, repo, listPath, apiBase = "https://api.github.com", fetchImpl = fetch, timeoutMs = 15000 }) {
  const fail = (reason) => Object.assign(new Error(reason), { reason });
  if (!token) throw fail("token missing");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ""))) throw fail("repository unknown");
  const base = new URL(apiBase.replace(/\/+$/, "") + "/");
  let url = new URL(`repos/${repo}/${listPath}`, base).href;
  const out = [];
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) throw fail("too many pages");
    if (new URL(url).origin !== base.origin) throw fail("next page on another origin");
    let res;
    try {
      res = await fetchImpl(url, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "agent402-heartbeat",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw fail("network error");
    }
    if (res.status !== 200) throw fail(`http ${res.status}`);
    let body;
    try { body = await res.json(); } catch { throw fail("unparseable answer"); }
    if (!Array.isArray(body)) throw fail("unexpected answer shape");
    pushAll(out, body);
    url = nextLink(res.headers.get("link"));
  }
  return out;
}
