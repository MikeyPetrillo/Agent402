// Test preload: canned sources for the live read-time suites
// (scripts/test-live-read-time.js, scripts/test-live-read-time-redis.js), so a
// booted server runs a live tool to a 200 with nothing leaving the host. Every
// non-loopback fetch is answered here: the U.S. Treasury's yield curve file
// (a CSV with one row of this year), Open-Meteo's forecast (a current block),
// a robots.txt as absent (404), and any other URL as a small JSON body.
// `globalThis.__readTimeStubReads` counts the reads answered.
//
//   node --import ./scripts/lib/guard-dns-offline.js --import ./scripts/lib/read-time-stub-preload.js src/server.js
//
// Also imported in process by the offline suite (the same answers).
const realFetch = globalThis.fetch;
globalThis.__readTimeStubReads = 0;

export function treasuryCsv(year = new Date().getUTCFullYear()) {
  const head = "Date,1 Mo,2 Mo,3 Mo,4 Mo,6 Mo,1 Yr,2 Yr,3 Yr,5 Yr,7 Yr,10 Yr,20 Yr,30 Yr";
  return `${head}\n01/02/${year},4.01,4.05,4.10,4.12,4.20,4.30,4.40,4.45,4.50,4.60,4.70,4.90,4.95\n`;
}

export function openMeteoCurrent() {
  return {
    latitude: 35.68, longitude: 139.69, timezone: "Asia/Tokyo",
    current: { time: "2026-12-05T12:00", temperature_2m: 12.3, relative_humidity_2m: 60, apparent_temperature: 11.1, is_day: 1, precipitation: 0, weather_code: 1, cloud_cover: 20, pressure_msl: 1015, wind_speed_10m: 8, wind_direction_10m: 180, wind_gusts_10m: 14 },
  };
}

globalThis.fetch = async function readTimeStub(input, init) {
  const url = String(input?.url ?? input);
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/.test(url)) return realFetch(input, init);
  globalThis.__readTimeStubReads++;
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (/\/robots\.txt(\?|$)/.test(url)) return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
  if (/treasury\.gov\//.test(url) && /\.csv(\?|$)/.test(url)) return new Response(treasuryCsv(), { status: 200, headers: { "content-type": "text/csv" } });
  if (/open-meteo\.com\/v1\/forecast/.test(url)) return json(openMeteoCurrent());
  return json({ ok: true, n: 1 });
};
