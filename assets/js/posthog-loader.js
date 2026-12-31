(function(){
  // Reads the {key, cfg} JSON island ledger-chrome.js's posthogSnippet()
  // emits right before this script tag (CSP hardening, 2026-08-16 - the
  // vendor loader below is static, but the API key + config it initializes
  // with are per-deployment values, so they ride as data instead of being
  // baked into this file's text). No island = analytics not configured for
  // this deployment (POSTHOG_API_KEY unset), so this is a silent no-op.
  var cfgEl = document.getElementById('posthog-config');
  if (!cfgEl) return;
  var data;
  try { data = JSON.parse(cfgEl.textContent); } catch (e) { return; }
  if (!data || typeof data.key !== "string" || !data.key || !data.cfg || typeof data.cfg !== "object") return;
  // The library loads from, and reports to, this page's own origin only (the
  // first-party /e proxy; CSP keeps connect-src and script-src at 'self').
  // The config handed to the library is built here, never taken whole from
  // the island: its hosts are fixed values, and from the island only on/off
  // switches are read (each compared with true, or with false for the two
  // that turn a feature off), so no text read from the DOM can reach a
  // script src or a host.
  var island = data.cfg, perf = island.capture_performance;
  var cfg = {
    api_host: location.origin + "/e",
    ui_host: "https://us.posthog.com",
    persistence: "memory",
    autocapture: island.autocapture === true,
    capture_pageview: island.capture_pageview === true,
    capture_pageleave: island.capture_pageleave === true,
    capture_performance: { web_vitals: !!perf && perf.web_vitals === true, network_timing: !!perf && perf.network_timing === true },
    // Off unless the island says exactly false: a missing or malformed flag
    // records no session and shows no survey.
    disable_session_recording: island.disable_session_recording !== false,
    disable_surveys: island.disable_surveys !== false,
  };
  // Consent: assets/js/analytics-consent.js decides (window.a402Consent).
  // Nothing below runs (no stub, no library request, nothing kept) until
  // consent is granted: a visitor in the EU, the EEA, the UK or Switzerland is
  // asked first, and a browser that sends Global Privacy Control gets no page
  // counter at all. No consent module on the page: nothing loads. Persistence
  // is memory only: the counter keeps nothing in the browser, not even a
  // per-visit id, so each page view stands alone.
  var consent = window.a402Consent;
  if (!consent || consent.gpc) return;
  var loaded = false, withdrawn = false;
  // Withdrawing drops every later event before it is sent; nothing is stored
  // to remember it beyond the choice the consent module keeps.
  consent.onWithdrawn(function () { withdrawn = true; });
  consent.whenGranted(function () {
  withdrawn = false;
  if (loaded) return;
  loaded = true;

  !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="init capture register register_once register_for_session unregister unregister_for_session getFeatureFlag getFeatureFlagPayload isFeatureEnabled reloadFeatureFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSessionId getSurveys getActiveMatchingSurveys renderSurvey canRenderSurvey identify setPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException loadToolbar get_property getSessionProperty createPersonProfile opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing clear_opt_in_out_capturing debug getPageViewId captureTraceFeedback captureTraceMetric".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);

  // Every URL property leaves the browser with its query string reduced to
  // campaign (utm_*) parameters, as the GA loader does, and without its
  // fragment: a query string elsewhere can carry a session id, a signed link
  // or a subject someone typed (a monitor link's ?target=). A bearer path
  // (every section of BEARER_PAGE_PATH in src/bearer-paths.js: report, answer, alert, follow-up,
  // manage and digest links) keeps its section and redacts the rest.
  var BEARER_PATH = /^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|newsletter(?=\/)|marketplace\/seller-weekly-note(?=\/)|monitors\/manage|monitors\/thanks|sell\/manage|digest|__operator)(\/|$)/i;
  // The pages whose query string carries a credential (QUERY_BEARER_PAGE_PATH
  // in src/bearer-paths.js, kept identical by scripts/test-analytics-privacy.js).
  var QUERY_BEARER_PATH = /^\/(credits\/account|oauth\/consent)(\/|$)/i;
  // A page whose own address is a credential, by its path or by its query.
  function privatePage() { return BEARER_PATH.test(location.pathname) || QUERY_BEARER_PATH.test(location.pathname); }
  var URL_KEY = /(url|referrer|pathname)$/i;
  function clean(v) {
    if (typeof v !== "string" || !v) return v;
    var relative = v.charAt(0) === "/";
    if (!relative && !/^https?:\/\//i.test(v)) return v; // "$direct" and other non-URLs
    var u;
    try { u = new URL(v, location.origin); } catch (e) { return v; }
    var b = BEARER_PATH.exec(u.pathname);
    var path = b ? "/" + b[1].toLowerCase() + (u.pathname.length > b[0].length ? "/[redacted]" : "") : u.pathname;
    var keep = new URLSearchParams();
    u.searchParams.forEach(function (val, k) { if (/^utm_[a-z_]+$/.test(k)) keep.append(k, val); });
    var qs = keep.toString();
    return (relative ? "" : u.origin) + path + (qs ? "?" + qs : "");
  }
  function scrub(obj, depth) {
    if (!obj || typeof obj !== "object" || depth > 3) return;
    Object.keys(obj).forEach(function (k) {
      var v = obj[k];
      if (typeof v === "string") { if (URL_KEY.test(k)) obj[k] = clean(v); }
      else if (v && typeof v === "object") {
        // Compressed person info ({u: url, r: referrer}).
        if (k === "$initial_person_info") ["u", "r"].forEach(function (s) { if (typeof v[s] === "string") v[s] = clean(v[s]); });
        scrub(v, depth + 1);
      }
    });
  }
  // An error event carries addresses outside the URL properties: in its
  // message and in the file name of every stack frame. Each address inside a
  // text is cleaned as a URL property is (no query string but utm_*, no
  // fragment, a bearer path cut to its section); an address of another scheme
  // loses its query string and fragment.
  var URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()\[\]{}]+/gi;
  var PATH_IN_TEXT = /(^|[\s"'`(=,@])(\/[A-Za-z0-9_~%.-][^\s"'`<>()\[\]{}]*)/g;
  function cleanText(v) {
    if (typeof v !== "string" || !v) return v;
    return v.replace(URL_IN_TEXT, function (m) { return /^https?:\/\//i.test(m) ? clean(m) : m.replace(/[?#][\s\S]*$/, ""); })
      .replace(PATH_IN_TEXT, function (m, pre, p) { return pre + clean(p); });
  }
  // An error's message can repeat what the page was given (a value that would
  // not parse, a name that was typed), and it does so in quotes: quoted text
  // is removed, an opening quote with no end takes the rest of the message
  // with it, and the message is cut at MESSAGE_MAX characters. An apostrophe
  // inside a word is no quote.
  var MESSAGE_MAX = 200;
  var MESSAGE_KEY = /^(value|type|\$exception_message|\$exception_type)$/;
  function cleanMessage(v) {
    if (typeof v !== "string" || !v) return v;
    var s = v.replace(/"[^"]*"|`[^`]*`|\u201c[^\u201d]*\u201d|\u2018[^\u2019]*\u2019|(^|[^A-Za-z0-9])'[^']*'/g, function (m, pre) { return (pre || "") + "[quoted]"; })
      .replace(/["`\u201c\u2018][\s\S]*$/, "[quoted]")
      .replace(/(^|[^A-Za-z0-9])'[\s\S]*$/, function (m, pre) { return pre + "[quoted]"; });
    s = cleanText(s);
    return s.length > MESSAGE_MAX ? s.slice(0, MESSAGE_MAX) : s;
  }
  // Every text under an error event's $exception properties, at any depth the
  // library nests it ($exception_list[].stacktrace.frames[].filename is four
  // levels down); anything nested deeper than the library sends is removed.
  function scrubExceptionValue(v, key, depth) {
    if (typeof v === "string") return MESSAGE_KEY.test(key) ? cleanMessage(v) : cleanText(v);
    if (!v || typeof v !== "object") return v;
    if (depth > 8) return null;
    var isList = Object.prototype.toString.call(v) === "[object Array]";
    Object.keys(v).forEach(function (k) { v[k] = scrubExceptionValue(v[k], isList ? key : k, depth + 1); });
    return v;
  }
  function scrubException(props) {
    Object.keys(props).forEach(function (k) { if (k.indexOf("$exception") === 0) props[k] = scrubExceptionValue(props[k], k, 0); });
  }
  // A page's title can be what someone asked (a shared answer is titled with
  // its question), so no event sent from a private page carries one.
  function dropTitles(obj) {
    if (!obj || typeof obj !== "object") return;
    Object.keys(obj).forEach(function (k) { if (/title$/i.test(k)) delete obj[k]; });
  }
  // An error a browser reports as "Script error." came from a script of
  // another origin (a browser extension, a host the page does not load with
  // CORS): the browser withholds its message, file and line, so the event
  // names nothing on this site that could be traced or fixed. It is dropped
  // here; every other exception is sent as before.
  function opaqueScriptError(event) {
    if (!event || event.event !== "$exception" || !event.properties) return false;
    var list = event.properties.$exception_list;
    if (Object.prototype.toString.call(list) !== "[object Array]" || list.length === 0) return /^Script error\.?$/.test(String(event.properties.$exception_message || ""));
    for (var i = 0; i < list.length; i++) {
      var x = list[i] || {};
      var frames = x.stacktrace && x.stacktrace.frames;
      if (!/^Script error\.?$/.test(String(x.value || ""))) return false;
      if (frames && frames.length) for (var j = 0; j < frames.length; j++) if (frames[j] && (frames[j].filename || frames[j].lineno)) return false;
    }
    return true;
  }
  cfg.before_send = function (event) {
    if (withdrawn) return null;
    if (opaqueScriptError(event)) return null;
    if (!event) return event;
    var priv = privatePage();
    // No error event from a private page: its message and stack name the page.
    if (event.event === "$exception") {
      if (priv) return null;
      if (event.properties && typeof event.properties === "object") scrubException(event.properties);
    }
    if (priv) { dropTitles(event.properties); dropTitles(event.$set); dropTitles(event.$set_once); }
    scrub(event.properties, 0); scrub(event.$set, 0); scrub(event.$set_once, 0);
    return event;
  };
  // No session replay on a page whose URL is a bearer link or a checkout
  // return (same paths GA skips, src/bearer-paths.js BEARER_PAGE_PATH; kept
  // identical by scripts/test-ga-snippet.js). The project's URL blocklist is a
  // second layer; this one ships with the code and cannot drift from it.
  if (BEARER_PATH.test(location.pathname)) cfg.disable_session_recording = true;
  posthog.init(data.key, cfg);
  // The AI assistant that linked this page, by name only, on every event of
  // this page view (assets/js/referrer-class.js; the referrer itself is
  // already cut to its campaign parameters above).
  var assistant = typeof window.a402ReferrerClass === "function" ? window.a402ReferrerClass() : "";
  if (assistant) posthog.register({ referrer_class: "ai_assistant", ai_assistant: assistant });
  });
})();
