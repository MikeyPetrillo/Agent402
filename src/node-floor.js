// The Node version this server is built and tested on is the `engines` floor
// in package.json: a security release of the Node 24 line. npm only warns
// when an older Node installs the packages, and the server does start on an
// earlier 24.x, so the boot says it once, in words, instead of leaving the
// operator on a runtime that lacks those fixes without knowing.
import { readFileSync } from "node:fs";

const parse = (v) => String(v || "").replace(/^[^\d]*/, "").split(".").map((n) => parseInt(n, 10) || 0);
export function olderThan(version, floor) {
  const a = parse(version), b = parse(floor);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); }
  return false;
}
/** The floor from package.json's engines.node (">=24.24.0" -> "24.24.0"); "" when unreadable. */
export function nodeFloor(read = () => readFileSync(new URL("../package.json", import.meta.url), "utf8")) {
  try { return (/(\d{1,5}\.\d{1,5}\.\d{1,5})/.exec(String(JSON.parse(read()).engines?.node || "").slice(0, 64)) || [])[1] || ""; } catch { return ""; }
}
/** One warning line, or null when this Node meets the floor. */
export function nodeFloorWarning(version = process.version, floor = nodeFloor()) {
  if (!floor || !olderThan(version, floor)) return null;
  return `WARNING: this is Node ${String(version).replace(/^v/, "")}; the server is built and tested on Node ${floor} or later (package.json engines), a security release of the Node 24 line. It starts on this version, but update Node before you serve the public.`;
}
