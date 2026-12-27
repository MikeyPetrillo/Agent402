// Host names reserved for documentation and testing (RFC 2606, RFC 6761):
// `example.com`, `example.net`, `example.org` and every name under `.example`,
// `.test`, `.invalid` and `.localhost`. No seller serves an API on one, and
// the site's own copy-paste examples use them, so a registration that names
// one is a placeholder nobody replaced: it is refused before any read, and no
// row is created or refreshed for it.
//
// A leaf module (no imports): the register routes and their tests read it.

const RESERVED_TLDS = Object.freeze(["example", "test", "invalid", "localhost"]);
const RESERVED_DOMAINS = Object.freeze(["example.com", "example.net", "example.org"]);

/** The reserved name a host falls under (`.example`, `example.com`), or null.
 *  Takes a host, an origin or a URL. */
export function reservedExampleHost(originOrHost) {
  let host = String(originOrHost || "").trim().toLowerCase();
  if (!host) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) { try { host = new URL(host).hostname; } catch { return null; } }
  else host = host.split("/")[0].split(":")[0];
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return null;
  const labels = host.split(".");
  const tld = labels[labels.length - 1];
  if (RESERVED_TLDS.includes(tld)) return `.${tld}`;
  const two = labels.slice(-2).join(".");
  if (RESERVED_DOMAINS.includes(two)) return two;
  return null;
}

/** The refusal a register route sends for a reserved host. */
export function reservedHostError(originOrHost) {
  const under = reservedExampleHost(originOrHost);
  if (!under) return null;
  return `this is a placeholder host (${under} is reserved for examples and tests), so nothing was read or listed. Send the https origin of your own API in its place.`;
}
