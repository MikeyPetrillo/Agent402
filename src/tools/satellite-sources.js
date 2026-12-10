// The satellite sources solar-history reads through Open-Meteo's Satellite
// Radiation API, each pinned by the `models` value Open-Meteo names it by.
// Without `models`, or with its seamless model, Open-Meteo picks the source
// per place, and over Asia and Oceania that is a source whose terms bar
// commercial use (src/barred-upstreams.js). So every satellite read names
// its models from this list only (openMeteoRequest in weather-kit.js refuses
// any other), and a place no source here covers is answered without a read.
//
// Coverage is each source's Open-Meteo grid (the open-meteo/open-meteo
// domain definitions) inside its satellite's visible disk. Dependency-free
// apart from the barred list.
import { BARRED_OPEN_METEO_MODELS, BARRED_SATELLITE_DISKS } from "../barred-upstreams.js";

// Each credit is the one its operator asks for: EUMETSAT Data Policy art. 6.3
// ("[Contains modified] EUMETSAT [Meteosat/Metop] [data/product] [Year]"; SAF
// products are Core, CC BY 4.0, arts. 5.1, 6.1 and 20), the CM SAF licence
// ("copyright (year) EUMETSAT"), the LSA SAF data-access page ("Data source:
// EUMETSAT LSA SAF, <product>, <acronym>, <LSA id>"), DWD's CC BY 4.0 notice ("Source: Deutscher
// Wetterdienst") and NOAA's open-data terms (attribution requested, no
// endorsement implied). The year is the year of distribution.
const YEAR = new Date().getUTCFullYear();

// The LSA SAF data-access page's long form ("Data source: EUMETSAT LSA SAF,
// <product>, <acronym>, <LSA id>"), with the product its radiation page
// lists for both disks (the IODC product has no LSA id listed), and art. 6.3.
const LSA_SAF_CREDIT = `Data source: EUMETSAT LSA SAF, MSG and MSG-IODC Total and Diffuse DSSF, MDSSFTD (LSA-207 over 0°), CC BY 4.0; contains modified EUMETSAT Meteosat product ${YEAR}.`;

/** The farthest a place may lie from a geostationary satellite's sub-point,
 *  in degrees of arc, and still be inside its usable disk. */
export const DISK_MAX_ANGLE_DEG = 81;

/** The cleared sources, in the order an hour is taken from them when more
 *  than one has it (after the nearest satellite: see satelliteSourcesFor). */
export const CLEARED_SATELLITE_SOURCES = Object.freeze([
  Object.freeze({
    model: "eumetsat_sarah3",
    name: "EUMETSAT CM SAF SARAH-3",
    subLon: 0,
    since: "1983-01-01",
    grid: Object.freeze({ latMin: -65, latMax: 65, lonMin: -65, lonMax: 65 }),
    credit: `Contains modified EUMETSAT Meteosat product ${YEAR}: CM SAF SARAH-3 (doi:10.5676/EUM_SAF_CM/SARAH/V003), copyright ${YEAR} EUMETSAT, CC BY 4.0.`,
  }),
  Object.freeze({
    model: "dwd_sis_europe_africa_v4",
    name: "DWD SIS (Meteosat Third Generation)",
    subLon: 0,
    since: "2026-02-01",
    grid: Object.freeze({ latMin: -38, latMax: 65, lonMin: -20, lonMax: 60 }),
    credit: `Source: Deutscher Wetterdienst (SIS, CC BY 4.0); contains modified EUMETSAT Meteosat data ${YEAR}.`,
  }),
  Object.freeze({
    model: "eumetsat_lsa_saf_msg",
    name: "EUMETSAT LSA SAF (Meteosat 0°)",
    subLon: 0,
    since: "2025-01-01",
    grid: Object.freeze({ latMin: -80, latMax: 80, lonMin: -80, lonMax: 80 }),
    credit: LSA_SAF_CREDIT,
  }),
  Object.freeze({
    model: "eumetsat_lsa_saf_iodc",
    name: "EUMETSAT LSA SAF (Meteosat Indian Ocean)",
    subLon: 45.5,
    since: "2025-01-01",
    grid: Object.freeze({ latMin: -80, latMax: 80, lonMin: -40, lonMax: 120 }),
    credit: LSA_SAF_CREDIT,
  }),
  Object.freeze({
    model: "noaa_goes19",
    name: "NOAA GOES-19 (GOES-East)",
    subLon: -75,
    since: "2025-04-01",
    grid: null,
    credit: "Derived from NOAA GOES-19 (GOES-East) data; not endorsed by NOAA.",
  }),
]);

/** Every model id a satellite read may name. */
export const CLEARED_SATELLITE_MODELS = Object.freeze(CLEARED_SATELLITE_SOURCES.map((s) => s.model));

// A cleared id that is also barred would be a contradiction in two lists;
// refuse to load rather than read it.
for (const m of CLEARED_SATELLITE_MODELS) {
  if (BARRED_OPEN_METEO_MODELS.includes(m)) throw new Error(`satellite model ${m} is both cleared and barred`);
}

const RAD = Math.PI / 180;
/** Great-circle angle in degrees from a place to a satellite's sub-point on the equator. */
export function angleToSubPoint(lat, lon, subLon) {
  const c = Math.cos(lat * RAD) * Math.cos((lon - subLon) * RAD);
  return Math.acos(Math.max(-1, Math.min(1, c))) / RAD;
}

function inGrid(g, lat, lon) {
  return !g || (lat >= g.latMin && lat <= g.latMax && lon >= g.lonMin && lon <= g.lonMax);
}

/** The cleared sources that cover a place, nearest satellite first (a place
 *  near the edge of one disk reads the satellite that sees it better), then
 *  in list order. Empty when none does. */
export function satelliteSourcesFor(lat, lon) {
  return CLEARED_SATELLITE_SOURCES
    .map((s, k) => ({ s, k, angle: angleToSubPoint(lat, lon, s.subLon) }))
    .filter(({ s, angle }) => angle <= DISK_MAX_ANGLE_DEG && inGrid(s.grid, lat, lon))
    .sort((a, b) => (Math.abs(a.angle - b.angle) > 1e-9 ? a.angle - b.angle : a.k - b.k))
    .map(({ s }) => s);
}

/** The covering sources whose record reaches into [start, end] (YYYY-MM-DD).
 *  Each `since` is the first month Open-Meteo's archive lists for the source
 *  (its satellite API data sources table), read early, so a range is never
 *  refused that a source holds: a range none holds is still found empty by
 *  the read. */
export function sourcesWithRecord(sources, start, end) {
  return sources.filter((s) => !s.since || String(end) >= s.since);
}

/** Does a barred satellite source see this place? */
export function barredSatelliteCovers(lat, lon) {
  return BARRED_SATELLITE_DISKS.some((d) => angleToSubPoint(lat, lon, d.subLon) <= d.maxAngleDeg);
}

/** Is a `models` value one a satellite read may send: a comma list of cleared ids only? */
export function satelliteModelsCleared(models) {
  const ids = String(models ?? "").split(",").map((m) => m.trim());
  return ids.length > 0 && ids.every((m) => CLEARED_SATELLITE_MODELS.includes(m));
}

/**
 * One hourly series from a pinned read. Open-Meteo names each model's series
 * `<variable>_<model>` when it answers for more than one, and the bare
 * `<variable>` when only one of the models sent covers the place. An hour is
 * taken from the first source (in `sources` order) that has it. A night hour
 * (is_day 0) that no source has, on a day a source answered, is a zero, not a
 * missing hour.
 * Returns { values, used } where used lists the sources whose hours were taken.
 */
export function mergeSatelliteHours(hourly, sources, variable = "global_tilted_irradiance") {
  const time = Array.isArray(hourly?.time) ? hourly.time : [];
  const series = sources.map((s) => ({ s, v: hourly?.[`${variable}_${s.model}`] })).filter((x) => Array.isArray(x.v));
  const bare = Array.isArray(hourly?.[variable]) ? hourly[variable] : null;
  const dayKey = Object.keys(hourly ?? {}).find((k) => k === "is_day" || k.startsWith("is_day_"));
  const isDay = dayKey && Array.isArray(hourly[dayKey]) ? hourly[dayKey] : null;
  const used = new Set();
  const values = time.map((_, k) => {
    let v = null;
    if (series.length) {
      for (const { s, v: arr } of series) {
        const x = arr[k];
        if (x !== null && x !== undefined && Number.isFinite(Number(x))) { v = Number(x); used.add(s); break; }
      }
    } else if (bare) {
      const x = bare[k];
      if (x !== null && x !== undefined && Number.isFinite(Number(x))) v = Number(x);
    }
    return v;
  });
  // Night hours read as zero only on a day some source answered: a day with
  // no data at all stays missing, so a range before a source's archive
  // begins is never summed as zero sun.
  const answered = new Set(time.filter((t, k) => values[k] !== null).map((t) => String(t).slice(0, 10)));
  if (isDay) for (let k = 0; k < values.length; k++) {
    if (values[k] === null && isDay[k] === 0 && answered.has(String(time[k]).slice(0, 10))) values[k] = 0;
  }
  // A bare series is one of the sources sent; which one Open-Meteo does not
  // say, so each source sent is credited.
  if (!series.length && bare && values.some((v) => v !== null)) for (const s of sources) used.add(s);
  return { values, used: sources.filter((s) => used.has(s)) };
}
