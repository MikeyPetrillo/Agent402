// The trust verdict openclaw/test-real-install.js accepts from the real host's
// `openclaw plugins inspect`, per install source. Its own module so the rule is
// read offline by scripts/test-openclaw-trust-verdict.js, from fixed lines of
// the host's output, without installing a host.
//
// inspect prints "Trust: reason=..." from 2026.10.1 on; older hosts print none.
// 2026.10.1 trusts only plugins in its OWN official inventory, so an outside
// plugin reads untrusted whichever way it was installed: provenance-invalid.
// 2026.11.2 names an outside plugin installed from npm by its package name
// "third-party-npm" (checked before its provenance-invalid fall-through): the
// same untrusted verdict, more precisely labeled.
// 2026.11.5 resolves a ClawHub package name (@publisher/package) on ClawHub
// by default; a ClawHub install of an
// outside plugin reads provenance-invalid, like an archive.
// 2026.12.6 names an install whose record says it came from a local archive
// "origin-path" (resolvePluginTrust: `n.source === "archive"` after the record
// and install path match): the same untrusted verdict, labeled by its source,
// and only for an archive install. Every other reason (install-path-mismatch,
// record-missing, owner-ambiguous, provenance-missing, or origin-path on an npm
// or ClawHub install, where it means a local override) fails. The host also
// labels a plugin loaded from a workspace origin-path, so origin-path passes
// only on a line whose origin="global" (the install root an archive install
// writes to); a workspace or any other origin fails, as does a line with none.
export const TRUST_REASONS = Object.freeze({
  npm: Object.freeze(["provenance-invalid", "third-party-npm"]),
  archive: Object.freeze(["provenance-invalid", "origin-path"]),
  clawhub: Object.freeze(["provenance-invalid"]),
});

/** { pass, verdict } for inspect's output and the source the install used. */
export function judgeTrust(out, installSource) {
  const line = /^Trust: reason=([a-z-]+);.*$/m.exec(String(out));
  const m = line && /installSource="([a-z]+)"/.exec(line[0]);
  if (!line || !m) return { pass: true, verdict: "no trust line on this host" };
  const reason = line[1], source = m[1];
  const origin = /(?:^|[;\s])origin="([^"]*)"/.exec(line[0])?.[1] ?? null;
  const originOk = reason !== "origin-path" || origin === "global";
  return { pass: source === installSource && (TRUST_REASONS[installSource] || []).includes(reason) && originOk, verdict: `reason=${reason} installSource=${source} origin=${origin ?? "none"}` };
}
