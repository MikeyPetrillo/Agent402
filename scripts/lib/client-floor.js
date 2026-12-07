// The oldest agent402-client a published package may depend on. Every client
// release below it is deprecated on npm, so a package whose range still admits
// one can install a deprecated client. scripts/test-package-registry-sync.js and
// scripts/test-package-integrity.js read it; raise it in the same change that
// deprecates the next client line, with every dependent's floor.
export const SUPPORTED_CLIENT_MIN = "0.13.0";

const VER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Compare two x.y.z versions: negative, zero or positive. Null when either is not x.y.z. */
export function compareVersions(a, b) {
  const x = VER.exec(String(a)), y = VER.exec(String(b));
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d) return d;
  }
  return 0;
}

/** The lowest version a dependency range admits, for the range shapes the
 *  packages use (">=a.b.c <d.e.f", ">=a.b.c", "^a.b.c", "~a.b.c", "a.b.c").
 *  Null for any other shape (a union, a tag, a star), which the guard refuses. */
export function rangeFloor(range) {
  const r = String(range ?? "").trim();
  let m = /^>=\s*(\d+\.\d+\.\d+)(?:\s+<\s*\d+\.\d+\.\d+)?$/.exec(r);
  if (m) return m[1];
  m = /^[\^~]?(\d+\.\d+\.\d+)$/.exec(r);
  return m ? m[1] : null;
}

/** Whether a range starts at or above the supported client. */
export function floorSupported(range, min = SUPPORTED_CLIENT_MIN) {
  const f = rangeFloor(range);
  if (f === null) return false;
  return compareVersions(f, min) >= 0;
}
