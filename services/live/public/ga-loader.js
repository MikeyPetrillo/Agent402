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
  // reaches Google before that. The browser's time zone decides (a European
  // zone, an EU zone outside Europe/, or none at all asks); this host has no
  // CDN country header, so any other zone starts granted, as on a main-site
  // host with no country header. A browser that sends Global Privacy Control
  // never loads the tag and is not asked. Ad storage, ad user data and ad
  // personalization are always denied, and Google signals are off.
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
  if (/^\/(r|m|reports\/public|alerts|followups|credits\/thanks|monitors\/manage|monitors\/thanks|digest)(\/|$)/.test(location.pathname)) return;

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

  var loaded = false;
  function load() {
    if (loaded) return;
    loaded = true;
    window.dataLayer = window.dataLayer || [];
    function gtag() { window.dataLayer.push(arguments); }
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

  if (choice === "granted") return load();
  if (choice === "denied") return;
  if (!asks) return load();
  // The choice strip: built node by node from text, closes on either answer;
  // nothing loads until "Allow".
  function strip() {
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
      b.addEventListener("click", function () {
        store.set(KEY, value);
        bar.remove();
        if (value === "granted") load();
      });
      return b;
    }
    bar.appendChild(text);
    bar.appendChild(btn("No thanks", "denied"));
    bar.appendChild(btn("Allow", "granted"));
    document.body.appendChild(bar);
  }
  if (document.body) strip(); else document.addEventListener("DOMContentLoaded", strip);
})();
