// Test-only preload for scripts/test-blocked-route-logged.js: the address
// guard's name lookups answer from this process (nothing reaches a resolver),
// with the internal names a production host can see:
//   *.railway.internal         no A, one unique-local AAAA (as the private network answers)
//   metadata.google.internal   the metadata address
//   meta-rebind.blocked.test   a public-looking name whose A record is the metadata address
//   private-a.blocked.test     a public-looking name whose A record is in 10.0.0.0/8
//   localhost, *.localhost     loopback
// Every other name answers ENOTFOUND. Refuses to load unless
// BLOCKED_ROUTE_DNS_PRELOAD=on, so it never rides a real boot.
import { stubGuardResolver, resolverError } from "./guard-resolver-stub.js";

if (process.env.BLOCKED_ROUTE_DNS_PRELOAD !== "on") throw new Error("blocked-route-dns-preload: for scripts/test-blocked-route-logged.js only");

export function blockedRouteAnswer(host, family) {
  const h = String(host).toLowerCase().replace(/\.$/, "");
  if (h.endsWith(".railway.internal")) return family === 6 ? ["fd12:3456:789a::10"] : Promise.reject(resolverError("ENODATA", h));
  const v4 = { "metadata.google.internal": "169.254.169.254", "meta-rebind.blocked.test": "169.254.169.254", "private-a.blocked.test": "10.1.2.3" }[h];
  if (v4) return family === 4 ? [v4] : Promise.reject(resolverError("ENODATA", h));
  if (h === "localhost" || h.endsWith(".localhost")) return family === 4 ? ["127.0.0.1"] : ["::1"];
  return Promise.reject(resolverError("ENOTFOUND", h));
}
stubGuardResolver(blockedRouteAnswer);
