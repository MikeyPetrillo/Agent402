// A machine path that exists under another method answers 405 with Allow,
// never the 404 that says no tool lives there.
//
// The catalog's own routes are covered where they are bound (a GET of a POST
// tool runs the POST gate chain; any other method reads the catalog's 405).
// This covers every other registered route: the free helpers (POST /api/wish,
// POST /api/offers/verify, POST /api/credits/refund and the like). The
// methods are read from the app's own router the first time a request falls
// through, so a new route is covered without a list anyone has to keep.
//
// Only exact string paths are read (a pattern or a parameter path cannot be
// matched by name), and a path `skip` names is never read: an operator path
// answers the same 404 whether or not it exists.
import { errorCodeField } from "./stable-error-code.js";

/** path -> Set of upper-case methods, for the exact string routes of `app`. */
export function registeredMethodsOf(app) {
  const stack = app?.router?.stack || app?._router?.stack || [];
  const byPath = new Map();
  for (const layer of stack) {
    const route = layer?.route;
    if (!route) continue;
    const methods = Object.keys(route.methods || {}).filter((m) => route.methods[m] && m !== "_all").map((m) => m.toUpperCase());
    if (!methods.length) continue;
    for (const path of Array.isArray(route.path) ? route.path : [route.path]) {
      if (typeof path !== "string" || /[:*?+()[\]{}]/.test(path)) continue;
      if (!byPath.has(path)) byPath.set(path, new Set());
      for (const m of methods) byPath.get(path).add(m);
    }
  }
  return byPath;
}

/** Mount after every route: answers 405 for a registered path asked with a
 *  method it has no route for, and passes everything else on. */
export function wrongMethodMiddleware(app, { skip = () => false, onRefused = () => {} } = {}) {
  let byPath = null;
  return function wrongMethod(req, res, next) {
    if (skip(req)) return next();
    byPath ||= registeredMethodsOf(app);
    const methods = byPath.get(req.path);
    // A GET route answers HEAD; OPTIONS is the CORS layer's.
    if (!methods || methods.has(req.method) || req.method === "OPTIONS" || (req.method === "HEAD" && methods.has("GET"))) return next();
    const allow = [...methods].sort();
    res.set("Allow", allow.join(", "));
    res.set("Cache-Control", "no-store");
    try { onRefused(req, allow); } catch { /* telemetry never breaks a response */ }
    return res.status(405).json({
      ok: false,
      error: `Method ${req.method} not allowed on ${req.path}`,
      ...errorCodeField(405),
      hint: `This path answers ${allow.join(" or ")}: send ${allow[0]} ${req.path}${allow.includes("POST") ? " with a JSON body" : ""}.`,
      allow,
      charged: false,
    });
  };
}
