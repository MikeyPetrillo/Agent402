(function () {
  // Google Analytics 4, loaded only when ledger-chrome.js renders the
  // {id} JSON island (GA_MEASUREMENT_ID set) and never on a page whose URL is
  // a bearer link (the shell leaves the island off those).
  //
  // Consent: assets/js/analytics-consent.js decides (window.a402Consent).
  // Google's tag is not even requested until consent is granted: a visitor in
  // the EU, the EEA, the UK or Switzerland is asked first and nothing reaches
  // Google before "Allow"; a browser that sends Global Privacy Control never
  // loads it. Everyone else starts granted and can withdraw from the footer's
  // "analytics choices" button, which removes the measurement cookies. Ad
  // storage, ad user data and ad personalization are always denied, and
  // Google signals are off. No consent module on the page: nothing loads.
  //
  // Internal traffic: opening any page with ?internal=1 marks this browser
  // (localStorage), and its events carry traffic_type=internal for GA's
  // Internal Traffic filter; ?internal=0 clears it. A browser driven by
  // automation (navigator.webdriver: a headless test or a browser tool's own
  // page load) is tagged the same way. The request still goes out, so a tool
  // that measures the page sees the same load; the filter keeps it out of the
  // visit counts.
  var el = document.getElementById("ga-config");
  if (!el) return;
  var cfg;
  try { cfg = JSON.parse(el.textContent); } catch (e) { return; }
  if (!cfg || !/^G-[A-Z0-9]{4,16}$/.test(cfg.id || "")) return;
  // Belt beside the server's rule (BEARER_PAGE_PATH in src/bearer-paths.js, kept
  // identical by scripts/test-ga-snippet.js): a 404 or error page rendered at a
  // bearer path carries its own canonical, so the server may stamp the island
  // there; the browser's own path decides.
  var BEARER_PATH = /^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|newsletter(?=\/)|marketplace\/seller-weekly-note(?=\/)|monitors\/manage|monitors\/thanks|sell\/manage|digest|__operator)(\/|$)/i;
  if (BEARER_PATH.test(location.pathname)) return;
  // A URL as Google receives it: campaign (utm_*) parameters only (a query
  // string elsewhere can carry a session id or a signed link), no fragment,
  // and a bearer path cut to its section (/r/<session> is sent as /r).
  function sentUrl(href) {
    var u;
    try { u = new URL(href, location.href); } catch (e) { return ""; }
    var keep = new URLSearchParams();
    u.searchParams.forEach(function (v, k) { if (/^utm_[a-z_]+$/.test(k)) keep.append(k, v); });
    var qs = keep.toString();
    var m = BEARER_PATH.exec(u.pathname);
    return u.origin + (m ? "/" + m[1].toLowerCase() : u.pathname) + (qs ? "?" + qs : "");
  }

  var store = { get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: function (k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private mode */ } } };
  var q = new URLSearchParams(location.search);
  if (q.get("internal") === "1") store.set("a402-internal", "1");
  if (q.get("internal") === "0") store.set("a402-internal", null);

  var consent = window.a402Consent;
  if (!consent || consent.gpc) return;

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  var loaded = false;
  // Google's own switch for this measurement id: set on a withdrawal, so the
  // tag sends nothing more from this page (not even a cookieless ping), and
  // cleared on a later Allow.
  var DISABLE = "ga-disable-" + cfg.id;
  function load() {
    window[DISABLE] = false;
    if (loaded) { gtag("consent", "update", { analytics_storage: "granted" }); return; }
    loaded = true;
    window.gtag = gtag;
    gtag("consent", "default", { analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" });
    gtag("js", new Date());
    // Both URLs a page view carries go out in the same shape: gtag would
    // otherwise send document.referrer as it is, and a step out of a bearer
    // page on a browser that ignored its no-referrer policy would carry it.
    var config = { allow_google_signals: false, allow_ad_personalization_signals: false, page_location: sentUrl(location.href) };
    if (document.referrer) config.page_referrer = sentUrl(document.referrer);
    var automated = false;
    try { automated = navigator.webdriver === true; } catch (e) { /* no navigator */ }
    if (automated || store.get("a402-internal") === "1") config.traffic_type = "internal";
    // The AI assistant that linked this page, by name only, as event
    // parameters (assets/js/referrer-class.js).
    var assistant = typeof window.a402ReferrerClass === "function" ? window.a402ReferrerClass() : "";
    if (assistant) { config.referrer_class = "ai_assistant"; config.ai_assistant = assistant; }
    gtag("config", cfg.id, config);

    var s = document.createElement("script");
    s.async = true;
    // Loaded with CORS (the tag's host answers it): an error the tag throws
    // then reaches the page with its message and line, not as the opaque
    // "Script error." a browser reports for a cross-origin script without it.
    s.crossOrigin = "anonymous";
    s.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(cfg.id);
    document.head.appendChild(s);
  }
  // Withdrawing denies storage and removes the measurement cookies already
  // set (_ga, _ga_<id>), on this host and on the parent domain GA writes them to.
  function withdraw() {
    if (!loaded) return;
    window[DISABLE] = true;
    gtag("consent", "update", { analytics_storage: "denied" });
    var host = location.hostname.replace(/^www\./, "");
    document.cookie.split(";").forEach(function (c) {
      var name = c.split("=")[0].trim();
      if (!/^_ga(_|$)/.test(name)) return;
      ["", "; domain=" + host, "; domain=." + host].forEach(function (d) { document.cookie = name + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/" + d; });
    });
  }
  consent.whenGranted(load);
  consent.onWithdrawn(withdraw);
})();
