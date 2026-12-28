/** The lowercased hostname of a URL, an origin, a seller key (origin plus a
 *  path prefix) or a bare host; "" when none can be read. Its own file, with
 *  no imports, so a module that needs only this loads nothing else: scheduled
 *  checks read the tool lists on a runner with no packages installed
 *  (scripts/test-workflow-installs.js). */
export function hostOf(ref) {
  const s = String(ref ?? "").trim();
  if (!s) return "";
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/(?<!\.)\.+$/, ""); } catch { return ""; }
}
