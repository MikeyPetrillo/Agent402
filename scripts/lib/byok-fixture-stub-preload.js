// Test-only preload: every fetch to https://byok-fixture.invalid/... (the
// bring-your-own-key fixture tool's upstream, src/tools/upstream-key-fixture-kit.js)
// goes to a local stub instead, keeping the path and query, with the host it
// was meant for in `x-stub-host`. With no BYOK_FIXTURE_STUB_URL this preload
// refuses to load, so a boot that uses it can never reach a real network.
//
// Loaded with `node --import ./scripts/lib/byok-fixture-stub-preload.js src/server.js`
// by scripts/test-upstream-key.js.
const STUB = process.env.BYOK_FIXTURE_STUB_URL;
if (!STUB) throw new Error("byok-fixture-stub-preload: BYOK_FIXTURE_STUB_URL is unset; refusing to boot");
const HOST = "byok-fixture.invalid";
const ORIGIN = `https://${HOST}`;
const base = STUB.replace(/\/+$/, "");
const realFetch = globalThis.fetch;

globalThis.fetch = function byokFixtureStubFetch(input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  if (typeof url === "string" && (url === ORIGIN || url.startsWith(`${ORIGIN}/`))) {
    const { dispatcher: _guarded, ...rest } = init || {};
    const headers = new Headers(rest.headers || {});
    headers.set("x-stub-host", HOST);
    return realFetch.call(this, base + url.slice(ORIGIN.length), { ...rest, headers });
  }
  return realFetch.call(this, input, init);
};
