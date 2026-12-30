(function () {
  // Cloudflare Web Analytics, the cookieless page-speed beacon, loaded only
  // when src/ledger-chrome.js renders the {token} JSON island
  // (CF_WEB_ANALYTICS_TOKEN set, src/cdn-rum.js) and never on a page whose URL
  // is a bearer link, an operator page or a page whose query carries a
  // credential (the shell leaves the island off those; the browser's own path
  // decides too), nor on any address with a query string or a fragment.
  //
  // Who loads it: only a visitor outside the EU, the EEA, the UK and
  // Switzerland. A European or missing time zone loads nothing; any other
  // zone asks the server, which reads the CDN's country for this request only
  // (GET /api/consent-region, never cached), and the beacon loads only when
  // that answer names a country outside the region (source "country",
  // asksFirst false). An unreadable answer, a country the CDN could not name
  // and no country at all load nothing. A browser that sends Global Privacy
  // Control, or whose visitor chose "No thanks" in the analytics choices
  // (the consent module's stored answer, read again just before the beacon
  // is added, so a "No thanks" pressed while the region answer is on its way
  // stops it too), loads nothing either. The consent module renders beside
  // this loader, so that choice is on every page that carries it.
  var el = document.getElementById("cdn-rum-config");
  if (!el) return;
  var cfg;
  try { cfg = JSON.parse(el.textContent); } catch (e) { return; }
  var token = cfg && typeof cfg.token === "string" ? cfg.token : "";
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(token)) return;
  // Belt beside the server's rule (BEARER_PAGE_PATH in src/bearer-paths.js, kept
  // identical by scripts/test-cdn-rum.js).
  var BEARER_PATH = /^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|newsletter(?=\/)|marketplace\/seller-weekly-note(?=\/)|monitors\/manage|monitors\/thanks|sell\/manage|digest|__operator)(\/|$)/i;
  if (BEARER_PATH.test(location.pathname)) return;
  // The pages whose query carries a credential (QUERY_BEARER_PAGE_PATH, kept
  // identical too), and any address with a query string or a fragment: the
  // beacon reads the address itself and cannot be handed a cleaned one.
  var QUERY_BEARER_PATH = /^\/(credits\/account|oauth\/consent)(\/|$)/i;
  if (QUERY_BEARER_PATH.test(location.pathname) || location.search || location.hash) return;
  // The beacon reports the page that linked here too (document.referrer), and
  // a same-site referrer is a full address: none when it carries a query
  // string or a fragment, or is one of those pages.
  try {
    if (document.referrer) {
      var ref = new URL(document.referrer);
      if (ref.search || ref.hash || (ref.origin === location.origin && (BEARER_PATH.test(ref.pathname) || QUERY_BEARER_PATH.test(ref.pathname)))) return;
    }
  } catch (e) { return; }
  try { if (navigator.globalPrivacyControl === true) return; } catch (e) { return; }
  var KEY = "a402-analytics-consent";
  function refused() { try { return localStorage.getItem(KEY) === "denied"; } catch (e) { return false; /* private mode: no stored answer */ } }
  if (refused()) return;
  var tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* unknown */ }
  // The consent module's European zones, kept equal by scripts/test-cdn-rum.js.
  var EU_OTHER = ["Atlantic/Reykjavik", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Azores", "Asia/Nicosia", "Asia/Famagusta", "America/Guadeloupe", "America/Martinique", "America/Cayenne", "America/Marigot", "Indian/Reunion", "Indian/Mayotte"];
  if (!tz || /^Europe\//.test(tz) || EU_OTHER.indexOf(tz) !== -1) return;
  // The rest of Europe outside the Europe/ prefix (Svalbard, the Faroes,
  // Istanbul's other name) and the legacy names a browser may still report
  // for a European zone: no beacon there either, whatever the country answer.
  if (/^(?:Arctic\/Longyearbyen|Atlantic\/(?:Faroe|Faeroe|Jan_Mayen)|Asia\/Istanbul|GB|GB-Eire|Eire|Iceland|Poland|Portugal|Turkey|W-SU|WET|CET|MET|EET)$/.test(tz)) return;
  var loaded = false;
  // A "No thanks" pressed after the beacon loaded: the beacon keeps its own
  // listeners and posts its timings when the page is hidden or left, so every
  // post to the beacon's host from this page is dropped from the moment the
  // refusal is stored (read at each send, so an Allow after it sends again).
  // Only the beacon's host is touched; every other request passes unchanged.
  function beaconHost(u) {
    try { var h = new URL(String(u && u.url ? u.url : u), location.href).hostname; return h === "cloudflareinsights.com" || /\.cloudflareinsights\.com$/.test(h); } catch (e) { return false; }
  }
  function guardSends() {
    try {
      var nav = window.navigator;
      if (nav && typeof nav.sendBeacon === "function") {
        var sb = nav.sendBeacon;
        nav.sendBeacon = function (u) { if (beaconHost(u) && refused()) return true; return sb.apply(nav, arguments); };
      }
      if (typeof window.fetch === "function") {
        var f = window.fetch;
        window.fetch = function (u) { if (beaconHost(u) && refused()) return Promise.resolve(typeof Response === "function" ? new Response(null, { status: 204 }) : undefined); return f.apply(window, arguments); };
      }
      var X = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (X && typeof X.open === "function" && typeof X.send === "function") {
        var xo = X.open, xs = X.send;
        X.open = function (m, u) { this.__a402Beacon = beaconHost(u); return xo.apply(this, arguments); };
        X.send = function () { if (this.__a402Beacon && refused()) return; return xs.apply(this, arguments); };
      }
    } catch (e) { /* a guard that cannot be set leaves the page as it was */ }
  }
  function load() {
    if (loaded || refused()) return;
    loaded = true;
    guardSends();
    // The token rides the script URL, the form Cloudflare documents for a
    // script added by another script.
    var s = document.createElement("script");
    s.defer = true;
    s.src = "https://static.cloudflareinsights.com/beacon.min.js?token=" + token;
    document.head.appendChild(s);
  }
  try {
    var x = new XMLHttpRequest();
    x.open("GET", "/api/consent-region", true);
    x.timeout = 4000;
    x.onload = function () {
      var r = null;
      try { r = JSON.parse(x.responseText); } catch (e) { return; }
      if (x.status === 200 && r && r.source === "country" && r.asksFirst === false) load();
    };
    x.send();
  } catch (e) { /* nothing loads */ }
})();
