(function () {
  // Google Analytics 4 for the live page, with agent402.tools' own consent
  // rule (assets/js/analytics-consent.js and assets/js/ga-loader.js; this
  // service is deployed on its own, so it cannot import those files). Loaded
  // only on "/" when server.js renders the {id} JSON island
  // (GA_MEASUREMENT_ID set); /embed never carries it, because the homepage
  // that frames it is already measured.
  //
  // Consent: a visitor in the EU, the EEA, the UK or Switzerland is asked
  // first, and until "Allow" Google's tag is not even requested: nothing
  // reaches Google before that. The browser's time zone decides first (a
  // European zone, an EU zone outside Europe/, or none at all asks); for any
  // other zone the main site's GET /api/consent-region answers from the
  // country its network provider reports for this request (a cross-origin
  // read the CSP allows; an error, a timeout or an unreadable answer asks).
  // A browser that sends Global Privacy Control never loads the tag and is
  // not asked. The footer's "analytics choices" button reopens the strip: No
  // thanks after an Allow sets Google's own disable switch for the id, denies
  // storage and removes the measurement cookies (_ga, _ga_<id>), as the main
  // site does. Ad storage, ad user data and ad personalization are always
  // denied, and Google signals are off.
  //
  // Internal traffic: opening any page with ?internal=1 marks this browser
  // (localStorage), and its events carry traffic_type=internal for GA's
  // Internal Traffic filter; ?internal=0 clears it.
  var el = document.getElementById("ga-config");
  if (!el) return;
  var cfg;
  try { cfg = JSON.parse(el.textContent); } catch (e) { return; }
  if (!cfg || !/^G-[A-Z0-9]{4,16}$/.test(cfg.id || "")) return;
  // Belt beside the server's rule (GA_BEARER_PATH in src/ledger-chrome.js, kept
  // identical by scripts/test-ga-snippet.js): a 404 or error page rendered at a
  // bearer path carries its own canonical, so the server may stamp the island
  // there; the browser's own path decides.
  if (/^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|newsletter(?=\/)|marketplace\/seller-weekly-note(?=\/)|monitors\/manage|monitors\/thanks|sell\/manage|digest|__operator)(\/|$)/i.test(location.pathname)) return;

  var store = { get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: function (k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private mode */ } } };
  var q = new URLSearchParams(location.search);
  if (q.get("internal") === "1") store.set("a402-internal", "1");
  if (q.get("internal") === "0") store.set("a402-internal", null);

  var gpc = false;
  try { gpc = navigator.globalPrivacyControl === true; } catch (e) { /* no navigator */ }
  if (gpc) return;

  var tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* unknown */ }
  // EU law follows the EU, not the Europe/ zone prefix (the main site's list).
  var EU_OTHER = ["Atlantic/Reykjavik", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Azores", "Asia/Nicosia", "Asia/Famagusta", "America/Guadeloupe", "America/Martinique", "America/Cayenne", "America/Marigot", "Indian/Reunion", "Indian/Mayotte"];
  var asks = !tz || /^Europe\//.test(tz) || EU_OTHER.indexOf(tz) !== -1;
  var KEY = "a402-analytics-consent";
  var choice = store.get(KEY); // "granted" | "denied" | null

  var REGION_URL = "https://agent402.tools/api/consent-region";
  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  // Google's own switch for this measurement id: set on a withdrawal, cleared
  // on a later Allow.
  var DISABLE = "ga-disable-" + cfg.id;
  var loaded = false;
  function load() {
    window[DISABLE] = false;
    if (loaded) { gtag("consent", "update", { analytics_storage: "granted" }); return; }
    loaded = true;
    window.gtag = gtag;
    gtag("consent", "default", { analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" });
    gtag("js", new Date());
    // The URL Google receives keeps only campaign (utm_*) parameters: a query
    // string elsewhere can carry a session id or a signed link.
    var keep = new URLSearchParams();
    q.forEach(function (v, k) { if (/^utm_[a-z_]+$/.test(k)) keep.append(k, v); });
    var qs = keep.toString();
    var config = { allow_google_signals: false, allow_ad_personalization_signals: false, page_location: location.origin + location.pathname + (qs ? "?" + qs : "") };
    if (store.get("a402-internal") === "1") config.traffic_type = "internal";
    gtag("config", cfg.id, config);
    var s = document.createElement("script");
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(cfg.id);
    document.head.appendChild(s);
  }

  // Withdrawing denies storage and removes the measurement cookies already
  // set, on this host and on the parent domain GA writes them to.
  function withdraw() {
    if (!loaded) return;
    window[DISABLE] = true;
    gtag("consent", "update", { analytics_storage: "denied" });
    var host = location.hostname.replace(/^www\./, "");
    var parent = host.split(".").slice(-2).join(".");
    String(document.cookie || "").split(";").forEach(function (c) {
      var name = c.split("=")[0].trim();
      if (!/^_ga(_|$)/.test(name)) return;
      ["", "; domain=" + host, "; domain=." + host, "; domain=." + parent].forEach(function (d) { document.cookie = name + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/" + d; });
    });
  }
  // The choice strip: built node by node from text, closes on either answer;
  // nothing loads until "Allow". `current` (reopened from "analytics
  // choices"): the stored answer is marked, nothing is written until a
  // button is pressed, and Close leaves the stored choice as it was.
  var open = null;
  function strip(current) {
    if (open) return;
    var bar = document.createElement("div");
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Analytics choice");
    bar.setAttribute("aria-live", "polite");
    bar.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;z-index:50;max-width:620px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:12px 14px;border-radius:12px;background:var(--card,#141619);color:var(--ink,#E9EAEC);border:1px solid var(--hairline,#2C3136);box-shadow:0 10px 30px rgba(0,0,0,.35);font:14px/1.45 Geist,system-ui,sans-serif";
    var text = document.createElement("span");
    text.style.cssText = "flex:1 1 260px";
    text.appendChild(document.createTextNode("May we count this visit? We use Google Analytics (a measurement cookie) to count page views. "));
    var more = document.createElement("a");
    more.href = "https://agent402.tools/privacy";
    more.textContent = "Privacy";
    more.style.color = "inherit";
    text.appendChild(more);
    // Both answers look the same: one style, one size, one weight.
    function btn(label, value) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.setAttribute("data-consent", value);
      b.style.cssText = "font:500 13px Geist,system-ui,sans-serif;border-radius:12px;padding:7px 14px;cursor:pointer;border:1px solid var(--ink,#E9EAEC);background:transparent;color:inherit;";
      if (current === "granted" || current === "denied") b.setAttribute("aria-pressed", current === value ? "true" : "false");
      b.addEventListener("click", function () {
        store.set(KEY, value);
        bar.remove();
        open = null;
        if (value === "granted") load(); else withdraw();
      });
      return b;
    }
    bar.appendChild(text);
    bar.appendChild(btn("No thanks", "denied"));
    bar.appendChild(btn("Allow", "granted"));
    if (current === "granted" || current === "denied") {
      var close = document.createElement("button");
      close.type = "button";
      close.textContent = "Close";
      close.setAttribute("data-consent-close", "");
      close.style.cssText = "font:500 13px Geist,system-ui,sans-serif;border-radius:12px;padding:7px 14px;cursor:pointer;border:0;background:transparent;color:inherit;text-decoration:underline;";
      close.addEventListener("click", function () { bar.remove(); open = null; });
      bar.appendChild(close);
    }
    document.body.appendChild(bar);
    open = bar;
  }
  function ask() { if (document.body) strip(); else document.addEventListener("DOMContentLoaded", function () { strip(); }); }
  // The footer's "analytics choices" button: shown once the loader runs,
  // never under Global Privacy Control (returned above).
  function choices() {
    var links = document.querySelectorAll ? document.querySelectorAll("[data-analytics-choices]") : [];
    for (var i = 0; i < links.length; i++) {
      links[i].hidden = false;
      links[i].addEventListener("click", function () { strip(store.get(KEY)); });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", choices); else choices();

  if (choice === "granted") return load();
  if (choice === "denied") return;
  if (asks) return ask();
  // Any other zone: the main site reads the country for this request.
  var done = false;
  function answer(asksFirst) { if (done) return; done = true; if (asksFirst) ask(); else load(); }
  try {
    var x = new XMLHttpRequest();
    x.open("GET", REGION_URL, true);
    x.timeout = 4000;
    x.onload = function () {
      var r = null;
      try { r = JSON.parse(x.responseText); } catch (e) { /* unreadable: ask */ }
      answer(!(x.status === 200 && r && r.asksFirst === false));
    };
    x.onerror = x.ontimeout = function () { answer(true); };
    x.send();
  } catch (e) { answer(true); }
})();
