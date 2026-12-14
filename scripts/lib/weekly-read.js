// Shared parts of the weekly read-only checks that read outside hosts
// (scripts/outside-graders.js, scripts/protocol-drift.js).
//
// A read budget: at most `perHost` reads of one host and `total` reads in a
// run, one read at a time, each bounded in time and in bytes. A read the
// budget refuses is never sent and reads as "not measured" (reason
// `budget`). The state file the Actions cache carries between runs is read
// fail-soft: a missing or unreadable file is no state, never a throw.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const UA = "agent402-weekly-check";

export function createBudget({ perHost = 2, total = 20 } = {}) {
  const used = new Map();
  let all = 0;
  return {
    /** Takes one read of `url`'s host; false when the budget refuses it. */
    take(url) {
      let host;
      try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
      const n = used.get(host) || 0;
      if (n >= perHost || all >= total) return false;
      used.set(host, n + 1);
      all++;
      return true;
    },
    usedOf(host) { return used.get(String(host).toLowerCase()) || 0; },
    get total() { return all; },
  };
}

/**
 * One bounded GET. Returns { ok, status, contentType, text } or
 * { ok: false, reason } (budget, timeout, http-<code>, too-large, network).
 * Redirects are not followed: a moved page is a config change to make, and a
 * followed hop would be a read the budget did not count.
 */
export async function boundedGet(url, { budget, fetchImpl = fetch, maxBytes = 1_000_000, timeoutMs = 20_000, headers = {} } = {}) {
  if (!/^https:\/\//i.test(String(url))) return { ok: false, reason: "not-https" };
  if (budget && !budget.take(url)) return { ok: false, reason: "budget" };
  let r;
  try {
    r = await fetchImpl(url, { method: "GET", redirect: "manual", headers: { "user-agent": UA, accept: "application/json, text/html;q=0.9, */*;q=0.5", ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "network" };
  }
  if (!r || r.status < 200 || r.status >= 300) {
    try { await r?.body?.cancel?.(); } catch { /* nothing to release */ }
    return { ok: false, reason: `http-${r?.status ?? "none"}` };
  }
  const contentType = String(r.headers?.get?.("content-type") || "");
  let text = "";
  try {
    if (r.body?.getReader) {
      const reader = r.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { try { await reader.cancel(); } catch { /* already closed */ } return { ok: false, reason: "too-large" }; }
        chunks.push(value);
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
    } else {
      text = String(await r.text());
      if (Buffer.byteLength(text) > maxBytes) return { ok: false, reason: "too-large" };
    }
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "network" };
  }
  return { ok: true, status: r.status, contentType, text };
}

export function readState(file) {
  try {
    const s = JSON.parse(readFileSync(file, "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : null;
  } catch { return null; }
}

export function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state)}\n`);
}

// The number of unreadable runs in a row that pages.
export const UNREAD_PAGE_AFTER = 3;
