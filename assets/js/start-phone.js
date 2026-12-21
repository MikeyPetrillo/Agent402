// /start phone card (src/start-page.js): the address's copy button, and six
// Google Analytics events for the phone setup path. External file because
// the site-wide CSP drops 'unsafe-inline' from script-src.
//
// Events: phone_path_view (the phone card scrolled into view),
// connector_url_copy (the address copied), connector_qr_view (the QR code
// shown, on a desktop-width screen), connector_add_click (the Add to Claude
// button tapped), connector_test_view (the test prompt scrolled into view),
// test_prompt_copy (the first prompt's copy button). Each carries the event name only: no text, no URL, no
// parameter. Each is sent only while analytics consent is granted
// (window.a402Consent, assets/js/analytics-consent.js) and Google's tag is
// loaded (window.gtag, assets/js/ga-loader.js); a view seen before consent is
// sent once consent is granted, and nothing is ever queued past a "no".
(function () {
  // Choosing an app opens its steps (each app's card is a closed details).
  function openCard() {
    var d = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
    if (d && d.tagName === "DETAILS") d.open = true;
  }
  window.addEventListener("hashchange", openCard);
  document.addEventListener("click", function (e) {
    var l = e.target && e.target.closest && e.target.closest("[data-st-choose]");
    var d = l && document.getElementById(l.getAttribute("data-st-choose"));
    if (d && d.tagName === "DETAILS") d.open = true;
  });
  openCard();
  var card = document.getElementById("phone");
  if (!card) return;
  var sent = {};
  function granted() {
    var c = window.a402Consent;
    return !!(c && typeof c.state === "function" && c.state() === "granted" && typeof window.gtag === "function");
  }
  function ga(ev) {
    if (sent[ev] || !granted()) return false;
    try { window.gtag("event", ev, { transport_type: "beacon" }); sent[ev] = true; } catch (e) { /* telemetry never blocks a step */ }
    return true;
  }
  // A view is kept until consent allows it; a copy is a moment and is sent now or never.
  var seen = {};
  function view(ev) { seen[ev] = true; ga(ev); }
  if (window.a402Consent && typeof window.a402Consent.whenGranted === "function") {
    window.a402Consent.whenGranted(function () { for (var ev in seen) if (seen[ev]) ga(ev); });
  }

  function watch(el, ev) {
    if (!el) return;
    if (!("IntersectionObserver" in window)) { if (el.offsetParent) view(ev); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        // A hidden element (the QR code at phone width) has no box and never counts.
        if (e.isIntersecting && e.target.offsetParent) { view(ev); io.disconnect(); }
      });
    }, { threshold: 0.5 });
    io.observe(el);
  }
  watch(card, "phone_path_view");
  watch(card.querySelector("[data-st-qr]"), "connector_qr_view");
  watch(card.querySelector('.ml-code[data-name="the first prompt"]'), "connector_test_view");
  // A tap on Add to Claude leaves for the app's own page: sent now (beacon) or never.
  // At phone width the page opens with the same button, above the card.
  document.querySelectorAll("[data-st-install]").forEach(function (add) {
    add.addEventListener("click", function () { ga("connector_add_click"); });
  });

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (ok, no) {
      var t = document.createElement("textarea");
      t.value = text; t.setAttribute("readonly", ""); t.style.position = "fixed"; t.style.opacity = "0";
      document.body.appendChild(t); t.select();
      var done = false;
      try { done = document.execCommand("copy"); } catch (e) { done = false; }
      document.body.removeChild(t);
      if (done) ok(); else no(new Error("copy"));
    });
  }
  var say = document.getElementById("st-copy-say");
  card.querySelectorAll("[data-st-copy]").forEach(function (btn) {
    var src = document.getElementById(btn.getAttribute("data-st-copy"));
    if (!src) return;
    var label = btn.textContent, timer = null;
    btn.hidden = false;
    btn.addEventListener("click", function () {
      copyText(src.textContent.trim()).then(function () {
        btn.textContent = "Copied";
        btn.classList.add("is-done");
        if (say) say.textContent = "Address copied";
        ga("connector_url_copy");
      }, function () {
        btn.textContent = "Select to copy";
        var r = document.createRange(); r.selectNodeContents(src);
        var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
      }).then(function () {
        clearTimeout(timer);
        timer = setTimeout(function () { btn.textContent = label; btn.classList.remove("is-done"); if (say) say.textContent = ""; }, 2000);
      });
    });
  });
  // The walkthrough video's captions: shown on its first play (the track is
  // not marked default, so nothing loads before a tap); a later choice in
  // the player's own captions menu stands.
  var video = document.querySelector("#phone-video video");
  if (video) video.addEventListener("play", function () {
    for (var i = 0; i < video.textTracks.length; i++) if (video.textTracks[i].kind === "captions" && video.textTracks[i].mode === "disabled") video.textTracks[i].mode = "showing";
  }, { once: true });
  // The first prompt's copy button is added by site-chrome.js to its code block.
  card.addEventListener("click", function (e) {
    var b = e.target && e.target.closest && e.target.closest(".ml-code-copy");
    if (b && b.closest('.ml-code[data-name="the first prompt"]')) ga("test_prompt_copy");
  });
})();
