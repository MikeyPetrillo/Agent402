// Every route an Express app registered, read from its router the way
// src/operator-routes.js reads the operator routes: { routes: [{ method,
// path }], patterns, mounted }. `patterns` counts routes whose path is a
// RegExp (requestable only by a matching URL), `mounted` the routers mounted
// on the app, whose own routes keep no readable mount path. Used by
// scripts/test-error-disclosure-sweep.js through its preload.
export function appRoutesOf(app) {
  const stack = app?.router?.stack || app?._router?.stack || [];
  const routes = [];
  const patterns = [];
  let mounted = 0;
  for (const layer of stack) {
    const route = layer?.route;
    if (!route) { if (Array.isArray(layer?.handle?.stack) && layer.handle.stack.length) mounted++; continue; }
    const methods = Object.keys(route.methods || {}).filter((m) => route.methods[m]).map((m) => (m === "_all" ? "ALL" : m.toUpperCase()));
    for (const path of Array.isArray(route.path) ? route.path : [route.path]) {
      if (typeof path === "string") for (const method of methods) routes.push({ method, path });
      else if (path instanceof RegExp) for (const method of methods) patterns.push({ method, source: path.source });
    }
  }
  return { routes, patterns, mounted };
}
