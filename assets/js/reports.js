// Checkout page (/reports) behavior. External file because the site-wide CSP
// drops 'unsafe-inline' from script-src, so an inline <script> can't run.
(function () {
  // Returning from a canceled Stripe checkout: say so plainly rather than
  // dropping the buyer back on an unchanged page wondering what happened.
  try {
    if (new URLSearchParams(location.search).has("canceled")) {
      var n = document.getElementById("checkout-note");
      if (n) { n.hidden = false; }
    }
  } catch (e) { /* no-op */ }
  var sel = { "research": "research", "dossier": "dossier", "fund": "fund-report", "domain": "domain-audit", "recall": "recall-report", "contractor": "contractor-report", "insider": "insider-report", "market": "market-brief", "filing": "filing-report", "token": "token-brief", "ticker": "ticker-pack", "linkedin": "linkedin-article", "climate": "climate-risk" };
  var need = { "dossier": "a ticker.", "research": "a question.", "fund": "a fund name, ticker, or CIK.", "domain": "a domain, e.g. example.com", "recall": "a drug, food, brand or device.", "contractor": "a company name or a 12-character UEI.", "insider": "a US ticker.", "market": "a market, category or company.", "filing": "a US ticker.", "token": "a Solana token mint address.", "ticker": "a US ticker.", "linkedin": "a topic.", "climate": "a city, town or region." };
  // Google Analytics key events (assets/js/ga-loader.js defines gtag only
  // where GA is configured and allowed): the product and the kind only, never
  // what the buyer typed. Sent as a beacon so it survives the redirect.
  function ga(ev, props) { try { if (typeof window.gtag === "function") window.gtag("event", ev, Object.assign({ transport_type: "beacon" }, props)); } catch (e) { /* telemetry never blocks a buy */ } }
  function ph(ev, props) { try { if (window.posthog && window.posthog.capture) window.posthog.capture(ev, props); } catch (e) { /* telemetry never blocks a buy */ } }
  document.querySelectorAll(".pcard").forEach(function (card) {
    card.querySelectorAll(".tierbtn").forEach(function (b) {
      b.addEventListener("click", function () {
        card.querySelectorAll(".tierbtn").forEach(function (x) { x.classList.remove("sel"); });
        b.classList.add("sel");
        sel[card.dataset.kind] = b.dataset.p;
        // Keep the button's price in step with the chosen tier, so what the
        // buyer clicks is what Stripe will charge.
        var pr = b.querySelector(".pr");
        var btn = card.querySelector("[data-price-for]");
        var slot = btn && btn.querySelector(".bprice");
        if (pr && slot) slot.textContent = pr.textContent;
      });
    });
  });
  // Each card's field sits in a <form>: the buy button submits it, and so does
  // Enter in the field. An empty field shows its error in the line the field
  // names by aria-describedby, marks the field invalid and keeps focus on it.
  document.querySelectorAll(".pcard-form").forEach(function (form) {
    var kind = form.dataset.kind;
    var field = document.getElementById("in-" + kind);
    var errEl = document.getElementById("err-" + kind);
    var btn = form.querySelector("[data-buy]");
    if (!field || !errEl || !btn) return;
    field.addEventListener("input", function () { if (field.getAttribute("aria-invalid")) { field.removeAttribute("aria-invalid"); errEl.textContent = ""; } });
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      if (btn.disabled) return;
      var input = (field.value || "").trim();
      errEl.textContent = "";
      if (!input) { errEl.textContent = "Please enter " + (need[kind] || "a value."); field.setAttribute("aria-invalid", "true"); field.focus(); return; }
      field.removeAttribute("aria-invalid");
      btn.disabled = true;
      var label = btn.innerHTML; // the price slot inside it stays, so a later tier choice still updates it
      ph("report_buy_click", { product: sel[kind], kind: kind });
      ga("report_buy_click", { product: sel[kind], kind: kind });
      btn.innerHTML = '<span class="spin"></span>Redirecting to checkout…';
      try {
        var r = await fetch("/api/buy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: sel[kind], input: input, source: (window.a402Source && window.a402Source()) || undefined }) });
        var j = await r.json();
        if (j && j.url) { ga("checkout_started", { product: sel[kind], kind: kind }); window.location = j.url; }
        else { errEl.textContent = (j && j.error) || "Could not start checkout."; btn.disabled = false; btn.innerHTML = label; }
      } catch (e) {
        errEl.textContent = "Network error, please try again.";
        btn.disabled = false; btn.innerHTML = label;
      }
    });
  });
  // A prefilled link, /reports?product=<product id>&input=<value>: the card
  // that sells that product is marked selected and brought into view, and its
  // field is filled and focused. The value is set as the field's text, so it
  // is checked on submit exactly as typed text is. Nothing is submitted here:
  // a checkout starts only when the buyer presses the button. A product this
  // page does not sell leaves the page as it is.
  try {
    var q = new URLSearchParams(location.search), want = q.get("product"), kindFor = null;
    for (var k in sel) if (Object.prototype.hasOwnProperty.call(sel, k) && sel[k] === want) kindFor = k;
    var pre = kindFor && document.getElementById("in-" + kindFor);
    var card = pre && pre.closest(".pcard");
    if (card) {
      var given = q.get("input");
      if (given) pre.value = given;
      card.classList.add("sel");
      card.scrollIntoView({ block: "center" });
      pre.focus({ preventScroll: true });
    }
  } catch (e) { /* the plain page */ }
})();
