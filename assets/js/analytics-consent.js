(function () {
  // The one analytics consent decision for both page counters (Google
  // Analytics, assets/js/ga-loader.js, and the first-party PostHog counter,
  // assets/js/posthog-loader.js). Rendered by src/ledger-chrome.js before
  // the loaders whenever either island, or the page-speed beacon's, is on the
  // page; deferred scripts run in document order, so the loaders find
  // window.a402Consent ready.
  //
  // Who is asked first: a visitor in the EU, the EEA, the UK or Switzerland.
  // The browser's time zone decides first (a European zone, or none at all,
  // asks); any other zone asks the server, which reads the CDN's country
  // header for this request only (GET /api/consent-region, never cached).
  // A country it cannot name asks; a host with no CDN country answers
  // "unknown" and the time zone stands. Until the visitor chooses "Allow",
  // NEITHER counter loads: no Google tag, no PostHog library, nothing kept.
  // Everyone else starts granted and can say no at any time.
  // Global Privacy Control: denied, never asked, the choices button hidden.
  // The choice is kept in localStorage (a402-analytics-consent).
  // The CDN's page-speed beacon (assets/js/cdn-rum-loader.js, rendered with
  // its #cdn-rum-config island) reads the same stored answer: a stored
  // "No thanks" keeps it from loading. It never loads in the asked-first
  // region, so it is named and offered here only outside it; a page with the
  // beacon alone shows the choices button there, and asks nobody first.
  var gaEl = document.getElementById("ga-config");
  var phEl = document.getElementById("posthog-config");
  var rumEl = document.getElementById("cdn-rum-config");
  if (!gaEl && !phEl && !rumEl) return;
  var KEY = "a402-analytics-consent";
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
  };
  var tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* unknown */ }
  // EU law follows the EU, not the Europe/ zone prefix: Cyprus is Asia/Nicosia
  // (and Asia/Famagusta), and the outermost regions sit in other zones.
  var EU_OTHER = ["Atlantic/Reykjavik", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Azores", "Asia/Nicosia", "Asia/Famagusta", "America/Guadeloupe", "America/Martinique", "America/Cayenne", "America/Marigot", "Indian/Reunion", "Indian/Mayotte"];
  var tzAsks = !tz || /^Europe\//.test(tz) || EU_OTHER.indexOf(tz) !== -1;
  // The asked-first region: a European or missing zone, or the server's
  // answer naming a country in it (set when that answer arrives).
  var regionAsks = tzAsks;
  var gpc = false;
  try { gpc = navigator.globalPrivacyControl === true; } catch (e) { /* no navigator */ }

  var state = "pending"; // "granted" | "denied" | "pending"
  var grantedFns = [], deniedFns = [];
  function grant() { state = "granted"; var f = grantedFns.slice(); for (var i = 0; i < f.length; i++) { try { f[i](); } catch (e) { /* one counter never stops the other */ } } }
  function deny() { var was = state; state = "denied"; if (was !== "granted") return; var f = deniedFns.slice(); for (var i = 0; i < f.length; i++) { try { f[i](); } catch (e) { /* as above */ } } }
  window.a402Consent = {
    gpc: gpc,
    state: function () { return state; },
    // fn runs once consent is granted: now, or after Allow.
    whenGranted: function (fn) { if (state === "granted") { try { fn(); } catch (e) { /* as above */ } } grantedFns.push(fn); },
    // fn runs when a visitor who had granted says no.
    onWithdrawn: function (fn) { deniedFns.push(fn); },
  };
  // whenGranted keeps each fn for a later Allow; a loader guards itself so a
  // second call does nothing (each loads once).

  // Under Global Privacy Control the footer control stays hidden (there is no
  // choice to make), and a short status line beside it says why nothing loads.
  if (gpc) {
    state = "denied";
    var gpcNote = function () {
      var hosts = document.querySelectorAll("[data-analytics-choices]");
      for (var i = 0; i < hosts.length; i++) {
        if (hosts[i].nextSibling && hosts[i].nextSibling.className === "mlc-gpc") continue;
        var note = document.createElement("span");
        note.className = "mlc-gpc";
        note.textContent = "Analytics off (Global Privacy Control)";
        hosts[i].parentNode.insertBefore(note, hosts[i].nextSibling);
      }
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", gpcNote); else gpcNote();
    return;
  }

  var open = null;
  function names() {
    var n = [];
    if (gaEl) n.push("Google Analytics (a measurement cookie)");
    if (phEl) n.push("our own page counter (no cookie)");
    if (rumEl && !regionAsks) n.push("Cloudflare Web Analytics (no cookie)");
    return n.length > 2 ? n.slice(0, -1).join(", ") + " and " + n[n.length - 1] : n.join(" and ");
  }
  function question() {
    var counts = !!(gaEl || phEl), speed = !!(rumEl && !regionAsks);
    var why = counts && speed ? "to count page views and measure how fast pages load" : counts ? "to count page views" : "to measure how fast pages load";
    return (counts ? "May we count this visit?" : "May we measure this visit?") + " We use " + names() + " " + why + ". ";
  }
  // `current` (reopened from "analytics choices"): the stored answer is
  // marked (aria-pressed), nothing is written until a button is pressed, and
  // Close leaves the stored choice as it was.
  // Closing it returns the keyboard to the button that opened it.
  function strip(current, opener) {
    if (open || !names()) return;
    var bar = document.createElement("div");
    function shut() {
      var held = bar.contains(document.activeElement);
      bar.remove();
      open = null;
      if (held && opener) opener.focus();
    }
    bar.setAttribute("role", "region");
    // A renderer that robots.txt keeps off /api/consent-region is asked like a
    // visitor whose region is unknown; a search engine quotes none of the bar.
    bar.setAttribute("data-nosnippet", "");
    bar.setAttribute("aria-label", "Analytics choice");
    bar.setAttribute("aria-live", "polite");
    bar.style.cssText = "position:fixed;left:12px;right:12px;bottom:12px;z-index:50;max-width:620px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp-2) var(--sp-3h);padding:var(--sp-3) var(--sp-3h);border-radius:var(--radius);background:var(--card);color:var(--ink);border:1px solid var(--hairline);box-shadow:0 10px 30px rgba(0,0,0,.35);font:var(--fs-md)/1.45 Geist,system-ui,sans-serif";
    var text = document.createElement("span");
    text.style.cssText = "flex:1 1 260px";
    text.appendChild(document.createTextNode(question()));
    var more = document.createElement("a");
    more.href = "/privacy";
    more.textContent = "Privacy";
    more.style.color = "inherit";
    text.appendChild(more);
    // Both answers look the same: one style, one size, one weight.
    function btn(label, value) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.setAttribute("data-consent", value);
      b.style.cssText = "font:500 var(--fs-sm) Geist,system-ui,sans-serif;border-radius:var(--radius);padding:var(--sp-2) var(--sp-3h);cursor:pointer;border:1px solid var(--ink);background:transparent;color:inherit;";
      if (current === "granted" || current === "denied") {
        b.setAttribute("aria-pressed", current === value ? "true" : "false");
        if (current === value) b.style.boxShadow = "inset 0 0 0 1px var(--ink)";
      }
      b.addEventListener("click", function () {
        store.set(KEY, value);
        shut();
        if (value === "granted") grant(); else deny();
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
      close.style.cssText = "font:500 var(--fs-sm) Geist,system-ui,sans-serif;border-radius:var(--radius);padding:var(--sp-2) var(--sp-3h);cursor:pointer;border:0;background:transparent;color:inherit;text-decoration:underline;";
      close.addEventListener("click", shut);
      bar.appendChild(close);
      bar.addEventListener("keydown", function (e) { if (e.key === "Escape") shut(); });
    }
    document.body.appendChild(bar);
    open = bar;
  }
  function ask() { state = "pending"; if (document.body) strip(); else document.addEventListener("DOMContentLoaded", strip); }

  var choice = store.get(KEY);
  function decide() {
    if (choice === "granted") return grant();
    if (choice === "denied") { state = "denied"; return; }
    if (tzAsks) return ask();
    // Any other zone: the server reads the CDN's country for this request.
    var done = false;
    function answer(asks) { if (done) return; done = true; if (asks) { regionAsks = true; showChoices(); ask(); } else grant(); }
    try {
      var x = new XMLHttpRequest();
      x.open("GET", "/api/consent-region", true);
      x.timeout = 4000;
      x.onload = function () {
        var r = null;
        try { r = JSON.parse(x.responseText); } catch (e) { /* unreadable: ask */ }
        answer(!(x.status === 200 && r && r.asksFirst === false));
      };
      x.onerror = x.ontimeout = function () { answer(true); };
      x.send();
    } catch (e) { answer(true); }
  }
  decide();

  // The choices button is shown only while there is something to choose
  // (a counter, or the beacon outside the asked-first region).
  function showChoices() {
    var links = document.querySelectorAll("[data-analytics-choices]");
    for (var i = 0; i < links.length; i++) links[i].hidden = !names();
  }
  function ready() {
    showChoices();
    var links = document.querySelectorAll("[data-analytics-choices]");
    for (var i = 0; i < links.length; i++) {
      links[i].addEventListener("click", function () {
        // The stored choice stays until a button is pressed.
        strip(store.get(KEY), this);
        var first = open && open.querySelector("button");
        if (first) first.focus();
      });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready); else ready();
})();
