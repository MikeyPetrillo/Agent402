// The analytics CSP pass's verdict (scripts/test-csp-violations.js): the pass
// reads the page policy only when the tag actually loaded and reported, so a
// run where it did not checks less and fails, unless the runner's own direct
// read of the tag's host fails too (scripts/lib/upstream-outage.js): then the
// host was out for everyone and the verdict names that excuse.
// `readFails` is injected (the pass hands directReadFails; its controls hand
// fixed answers), so both branches are exercised without an outage.
export const TAG_SCRIPT_URL = "https://www.googletagmanager.com/gtag/js?id=G-TEST000000";
export async function analyticsTagVerdict({ loaded, reported, readFails }) {
  if (loaded && reported) return { pass: true, excused: false, line: "analytics pass: the tag loaded from www.googletagmanager.com and reported to www.google-analytics.com" };
  const out = await readFails(TAG_SCRIPT_URL, { accept: "*/*" });
  const line = `analytics pass: the tag loaded and reported (loaded ${loaded}, reported ${reported}; the runner's direct read of www.googletagmanager.com ${out ? "fails too: excused" : "answers, so the pass checked less: not excused"})`;
  return { pass: out, excused: out, line, excuse: out ? "EXCUSED - analytics pass: the tag did not load or report, and the runner's own direct read of www.googletagmanager.com fails too (an outage of the tag's host, not of ours)" : null };
}
