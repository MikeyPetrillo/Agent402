// A skill pack that promises something per item does it for every item its call
// lists, not for the first alone:
//   - trip-planner forecasts every stop and measures every leg;
//   - loan-comparison works out both offers;
//   - content-extraction reads one address a call, says so, and names the rest
//     of a list as not read.
// Offline: the two upstream tools are stand-ins, the rest are the real ones.
import "./lib/offline-stores.js";
const { SKILL_PACKS, PACK_PRICES } = await import("../src/skills.js");
const { PACK_STEPS, TRIP_MAX_STOPS, tripStops, __test: { runPack } } = await import("../src/tools/skill-runner.js");
const kits = await Promise.all(["kit", "kit2", "util-kit", "finance-math-kit"].map((k) => import(`../src/tools/${k}.js`)));
const real = Object.fromEntries(kits.flatMap((m) => Object.values(m).filter(Array.isArray).flat()).filter((t) => t?.slug && typeof t.handler === "function").map((t) => [t.slug, t.handler]));

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const packIndex = new Map(SKILL_PACKS.map((p) => [p.slug, p]));
const run = (slug, args, inlineHandlers) => runPack(slug, args, { catalog: {}, packIndex, inlineHandlers: { ...real, ...inlineHandlers } });

// ---- trip-planner: three stops, two legs -----------------------------------------
const PLACES = {
  "New York NY": { name: "New York", region: "New York", country: "United States", lat: 40.71427, lon: -74.00597, timezone: "America/New_York" },
  "Cleveland OH": { name: "Cleveland", region: "Ohio", country: "United States", lat: 41.4995, lon: -81.69541, timezone: "America/New_York" },
  "Chicago IL": { name: "Chicago", region: "Illinois", country: "United States", lat: 41.85003, lon: -87.65005, timezone: "America/Chicago" },
};
const asked = { place: [], weather: [] };
const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const stubs = {
  "place-lookup": async ({ q }) => { asked.place.push(q); const hit = PLACES[q]; return { query: q, found: !!hit, results: hit ? [hit] : [] }; },
  "weather-daily": async (i) => { asked.weather.push(i); return { lat: i.lat, lon: i.lon, days: Array.from({ length: i.days }, (_, n) => ({ date: day(n - 1), tempMax: Math.round(i.lat * 10) / 10 })) }; },
};
const reset = () => { asked.place = []; asked.weather = []; };
const startIso = `${day(3)}T12:00:00Z`;
const trip = await run("trip-planner", { stops: "New York NY, Cleveland OH, Chicago IL", startIso }, stubs);
ok(trip.steps.every((s) => s.ok) && /^16\/16 /.test(trip.summary), `a three-stop trip runs every step (${trip.summary})`);
ok(asked.place.join("|") === "New York NY|Cleveland OH|Chicago IL" && asked.weather.map((w) => w.lat).join() === "40.71427,41.4995,41.85003", "each stop is looked up once and forecast at its own place");
ok(trip.stops.length === 3 && trip.stops.every((s, i) => s.found && s.name === Object.values(PLACES)[i].name && s.forecast?.tempMax === Math.round(s.lat * 10) / 10), "every stop carries its own forecast row");
ok(trip.stops.every((s) => s.forecast.date === s.arrivalLocal.slice(0, 10)), "and it is the row of the day the trip arrives there, in local time");
ok(trip.legs.length === 2 && Math.abs(trip.legs[0].km - 653) < 8 && Math.abs(trip.legs[1].km - 495) < 8 && trip.legs[0].to === "Cleveland OH" && trip.legs[1].to === "Chicago IL", `both legs are measured between their own two stops (${trip.legs.map((l) => l.km).join(", ")} km)`);
ok(Math.abs(trip.total.km - trip.legs[0].km - trip.legs[1].km) < 0.11 && Math.abs(trip.total.drivingKmEstimate - trip.total.km * 1.3) < 0.2, `the total is their sum (${JSON.stringify(trip.total)})`);
const hours = (a, b) => (Date.parse(b) - Date.parse(a)) / 3_600_000;
ok(trip.stops[0].arrivalUtc === new Date(startIso).toISOString() && [0, 1].every((i) => Math.abs(hours(trip.stops[i].arrivalUtc, trip.stops[i + 1].arrivalUtc) - (trip.legs[i].km * 1.3 / 80 + 0.5)) < 0.02), "arrivals chain: each is the one before, plus that leg's drive and the stop");
ok(/-0[56]:00$/.test(trip.stops[2].arrivalLocal) && trip.stops.every((s) => Number.isInteger(s.businessDaysUntil)), "each arrival is in its stop's own local time, with the business days to it");

// What a stop that is not found, a far date and the bounds do.
reset();
const lost = await run("trip-planner", { stops: "New York NY; Nowhere, Atlantis; Chicago IL", startIso }, stubs);
ok(asked.place[1] === "Nowhere, Atlantis" && lost.stops.length === 3 && lost.stops[1].found === false && lost.stops[0].forecast && asked.weather.length === 2, "semicolons keep a stop's own comma; a stop not found is said so, and the others are still forecast");
ok(lost.legs.every((l) => l.km === null) && lost.total.km === null && lost.steps.some((s) => !s.ok && /stop 2 \("Nowhere, Atlantis"\) was not found/.test(s.error)), "a leg with an unknown end has no distance, never 0, and no total is made of it");
// A lookup that did not answer says nothing about the place.
const failing = (statusCode, message) => ({ ...stubs, "place-lookup": async (i) => { if (i.q === "Cleveland OH") throw Object.assign(new Error(message), { statusCode }); return stubs["place-lookup"](i); } });
const slow = await run("trip-planner", { stops: "New York NY, Cleveland OH, Chicago IL", startIso }, failing(504, "The source did not answer in time"));
const said = slow.steps.filter((s) => !s.ok).map((s) => s.error);
ok(said.filter((x) => /the place lookup did not answer for stop 2 \("Cleveland OH"\)/.test(x)).length >= 3 && !said.some((x) => /not found|Name a city/.test(x)), `a stop whose lookup timed out is not called "not found" (${said[1]})`);
ok(slow.stops[1].found === null && /did not answer/.test(slow.stops[1].lookupNote) && slow.stops[0].found === true && !("lookupNote" in slow.stops[0]) && lost.stops[1].found === false && !("lookupNote" in lost.stops[1]), "its row reads found: null with a note, and a place that matched nothing still reads false");
const refused = await run("trip-planner", { stops: "New York NY, Cleveland OH, Chicago IL", startIso }, failing(400, '"q" must be a place name of at least 2 characters'));
ok(refused.stops[1].found === false && refused.steps.some((s) => !s.ok && /was not found/.test(s.error)), "control: a name the lookup refuses is still the caller's to fix");
const far = await run("trip-planner", { stops: "New York NY, Chicago IL", startIso: `${day(60)}T12:00:00Z` }, stubs);
ok(far.stops.every((s) => s.forecast === null && /outside the 16-day forecast/.test(s.forecastNote)) && far.steps.filter((s) => s.slug === "weather-daily").every((s) => s.ok), "an arrival past the forecast says so and keeps the days there are");
reset();
let e = null;
try { await run("trip-planner", { stops: Array.from({ length: TRIP_MAX_STOPS + 1 }, (_, i) => `Town ${i}`).join(","), startIso }, stubs); } catch (x) { e = x; }
ok(e?.statusCode === 400 && /at most 6/.test(e.message) && asked.place.length === 0, "more stops than one call plans is a 400 (uncharged) before any read");
ok(tripStops({ stops: "Paris" }).length === 1 && (await run("trip-planner", { stops: "Chicago IL", startIso }, stubs)).total.km === 0, "one stop is still answered, with no leg");
// The most one call can ask of the paid upstream, against what those reads sell for.
ok(TRIP_MAX_STOPS * 2 <= 12 && PACK_PRICES["trip-planner"] === 0.007, "a full call makes at most twelve upstream reads, at the pack's price");

// ---- loan-comparison: both offers --------------------------------------------------
const loans = await run("loan-comparison", { loanA: "$300,000 at 6.5% for 30 years", loanB: "$300,000 at 6.0% for 15 years" });
const { loanA, loanB, ...which } = loans.comparison;
ok(loans.steps.length === 10 && loans.steps.every((s) => s.ok), `both offers get all five tools (${loans.summary})`);
ok(loanA.monthlyPayment === 1896.2 && Math.abs(loanB.monthlyPayment - 2531.57) < 0.01 && loanB.totalInterest < loanA.totalInterest && loanB.balanceAfterYear1 < loanA.balanceAfterYear1, `each offer has its own figures (${loanA.monthlyPayment}, ${loanB.monthlyPayment})`);
ok(JSON.stringify(which) === JSON.stringify({ lowerMonthlyPayment: "loanA", lowerTotalInterest: "loanB", lowerBalanceAfterYear1: "loanB", cheaperAt5Percent: "loanB", lowerEffectiveRate: "loanB" }), `and the answer says which is lower on each (${JSON.stringify(which)})`);
ok(loanA.npvAt5Percent === -53227.2 && loanB.npvAt5Percent === -20130.3, `the present value discounts the monthly stream at 5% a year, not 5% a month (${loanA.npvAt5Percent}, ${loanB.npvAt5Percent})`);
ok(loanA.effectiveRate === 0.065 && loanB.effectiveRate === 0.06, `the effective rate is yearly and equals each plain loan's stated rate (${loanA.effectiveRate}, ${loanB.effectiveRate})`);
const odd = (await run("loan-comparison", { loanA: "$250,000 at 6.125% for 30 years", loanB: "$250,000 at 6.125% for 30 years" })).comparison;
ok(odd.loanA.effectiveRate === 0.06125 && ["lowerMonthlyPayment", "lowerTotalInterest", "lowerBalanceAfterYear1", "cheaperAt5Percent", "lowerEffectiveRate"].every((k) => odd[k] === "same"), `two equal offers read the same on all five (${JSON.stringify(odd)})`);

// ---- content-extraction: one address, said plainly ------------------------------------
const read = [];
const reader = async ({ url }) => { read.push(url); return { url }; };
const readers = Object.fromEntries(PACK_STEPS["content-extraction"].steps.map((s) => [s.slug, reader]));
const one = await run("content-extraction", { urls: "https://a.example/\nhttps://b.example/, https://c.example/" }, readers);
ok(new Set(read).size === 1 && one.url === "https://a.example/" && one.notRead.join() === "https://b.example/,https://c.example/", "of a list, the first address is read and the others are named as not read");
ok(!("notRead" in await run("content-extraction", { urls: "https://a.example/" }, readers)), "control: a single address has nothing left over");
const copy = packIndex.get("content-extraction");
ok(/one address a call/.test(copy.tagline) && /one per call/.test(copy.promptArgs[0].description), "its listing and its input say one address a call");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
