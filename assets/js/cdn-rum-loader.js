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
  var BEARER_PATH = /^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|monitors\/manage|monitors\/thanks|digest|__operator)(\/|$)/i;
  if (BEARER_PATH.test(location.pathname)) return;
  // The pages whose query carries a credential (QUERY_BEARER_PAGE_PATH, kept
  // identical too), and any address with a query string or a fragment: the
  // beacon reads the address itself and cannot be handed a cleaned one.
  var QUERY_BEARER_PATH = /^\/(credits\/account|oauth\/consent)(\/|$)/i;
  if (QUERY_BEARER_PATH.test(location.pathname) || location.search || location.hash) return;
  try { if (navigator.globalPrivacyControl === true) return; } catch (e) { return; }
  var KEY = "a402-analytics-consent";
  function refused() { try { return localStorage.getItem(KEY) === "denied"; } catch (e) { return false; /* private mode: no stored answer */ } }
  if (refused()) return;
  var tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* unknown */ }
  // The consent module's European zones, kept equal by scripts/test-cdn-rum.js.
  var EU_OTHER = ["Atlantic/Reykjavik", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Azores", "Asia/Nicosia", "Asia/Famagusta", "America/Guadeloupe", "America/Martinique", "America/Cayenne", "America/Marigot", "Indian/Reunion", "Indian/Mayotte"];
  if (!tz || /^Europe\//.test(tz) || EU_OTHER.indexOf(tz) !== -1) return;
  var loaded = false;
  function load() {
    if (loaded || refused()) return;
    loaded = true;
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
