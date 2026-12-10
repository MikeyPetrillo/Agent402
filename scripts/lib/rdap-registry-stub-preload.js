// Test-only preload: the IANA RDAP bootstrap and one RDAP registry
// (rdap.registry.test, serving .com) answer in process; every other outbound
// fetch outside loopback is refused, so a boot that loads it never reaches a
// real registry. example.com is registered; every other name is not (the
// registry's own RDAP 404).
//
// Loaded with `node --import ./scripts/lib/rdap-registry-stub-preload.js src/server.js`
// by scripts/test-rdap-caller-share.js.
const real = globalThis.fetch;
const HOST = "rdap.registry.test";
const json = (status, body, type = "application/rdap+json") => new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
globalThis.fetch = async (url, init) => {
  let u;
  try { u = new URL(String(url?.url ?? url)); } catch { throw new TypeError("rdap stub: unreadable URL"); }
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return real(url, init);
  if (u.hostname === "data.iana.org") return json(200, { services: [[["com"], [`https://${HOST}/com/v1/`]]] }, "application/json");
  if (u.hostname === HOST) {
    const name = decodeURIComponent(u.pathname.split("/domain/")[1] || "");
    if (name === "example.com") return json(200, { objectClassName: "domain", ldhName: "EXAMPLE.COM", events: [{ eventAction: "registration", eventDate: "1995-08-14T04:00:00Z" }] });
    return json(404, { errorCode: 404, title: "Not Found" });
  }
  throw new TypeError(`rdap stub: no network for ${u.hostname}`);
};
