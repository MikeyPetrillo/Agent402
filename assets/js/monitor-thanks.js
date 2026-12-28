// /monitors/thanks behavior: confirm the subscription server-side and show a
// manage/cancel link. External file (site CSP drops inline script).
(function () {
  var app = document.getElementById("app");
  var id = app && app.getAttribute("data-session");
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]; }); }
  // The latest paid period's signed receipt, with the period statement its
  // answer digest covers (POST both to /api/receipts/verify to check them).
  function receiptHtml(r) {
    if (!r || typeof r.receipt !== "string" || typeof r.statement !== "string") return "";
    return '<div class="receipt"><p><b>Signed receipt for this payment.</b> Check it with a POST to /api/receipts/verify, sending { "receipt", "body": the period statement }.</p>' +
      '<p><code class="break-all">' + esc(r.receipt) + '</code></p><p>Period statement:</p><p><code class="break-all">' + esc(r.statement) + '</code></p></div>';
  }
  function render(s) {
    if (s.status === "active") {
      app.innerHTML = '<div class="status"><h2>You’re subscribed ✓</h2><p>We’re now monitoring <b>' + esc(s.target || "") + '</b> (' + esc(s.label || "monitor") + '). Your first report arrives by email within about 10 minutes, then we email you again whenever something changes.</p>' +
        (s.priceText ? '<p class="price-line"><b>' + esc(s.priceText) + '</b></p>' : '') +
        '<p class="status-act"><a class="btn btn-secondary" href="/monitors/manage?session=' + encodeURIComponent(id) + '">Manage or cancel</a></p>' +
        receiptHtml(s.signedReceipt) +
        '</div>';
      return;
    }
    if (s.status === "canceled" || s.status === "incomplete_expired" || s.status === "unpaid" && s.label) {
      app.innerHTML = '<div class="status"><h2>This subscription is no longer active</h2><p><a href="/monitors">Start a new monitor</a></p></div>';
      return;
    }
    if (s.status === "unpaid" || s.status === "pending" || s.status === "incomplete" || s.status === "past_due" || s.status === "trialing") {
      app.innerHTML = '<div class="status"><h2>Almost there…</h2><p>Your subscription is being set up. Refresh this page in a moment.</p></div>';
      return;
    }
    app.innerHTML = '<div class="status"><h2>Subscription not found</h2><p><a href="/monitors">Back to monitors</a></p></div>';
  }
  if (!id) { render({ status: "not_found" }); return; }
  // A read that did not reach us (the host's edge answers 502 in a shape of its
  // own while the server restarts) or that we could not answer says nothing of
  // the subscription: it is read again, and never said to be missing.
  var misses = 0;
  function missed() {
    if (++misses > 8) { app.innerHTML = '<div class="status"><h2>We could not read your subscription just now</h2><p>If you paid, it is safe. Reload this page in a few minutes to look again; do not pay twice.</p></div>'; return; }
    app.innerHTML = '<div class="status"><h2><span class="spin"></span>Still looking up your subscription</h2><p>This is taking longer than usual. This page looks again on its own; do not pay twice.</p></div>';
    setTimeout(look, Math.min(30000, 2500 * misses));
  }
  function look() {
    fetch("/api/monitors/confirm?session=" + encodeURIComponent(id))
      .then(function (r) { return r.json().catch(function () { return null; }); }, function () { return null; })
      .then(function (s) { if (!s || !s.status || s.status === "error") missed(); else render(s); });
  }
  look();
})();
