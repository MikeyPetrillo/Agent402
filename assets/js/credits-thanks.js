// /credits/thanks behavior: claim the key ONCE for the paid session and show it
// with a copy button, also when the payment webhook claimed it first (the
// browser that paid holds the one reveal). A later visit shows "already
// claimed" (the key is never re-shown). External file (site CSP drops inline script).
(function () {
  var app = document.getElementById("app");
  var id = app && app.getAttribute("data-session");
  var connector = app && app.getAttribute("data-connector");
  var install = app && app.getAttribute("data-install");
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  var claude = !!connector && /^https:\/\/claude\.ai\//.test(install || "");
  // The way to connect with no key, shown with the key and again on a later visit.
  function claudeSteps() {
    if (!claude) return "";
    return '<h2 class="status-h1-near">Using Claude? Three steps.</h2>' +
      '<ol class="th-steps"><li>Tap Add to Claude and confirm.</li><li>Tap Connect, enter the email you paid with, then type the six-digit code we send you.</li><li>Pick this balance, set the most Claude may spend in a day, then choose Allow.</li></ol>' +
      '<div class="report-actions"><a class="btn btn-primary" href="' + esc(install) + '" target="_blank" rel="noopener">Add to Claude</a><a class="btn btn-secondary" href="/start" target="_blank" rel="noopener">Another app</a></div>' +
      '<p class="note">No key is needed for this. Grok Build and Claude Code take this address too: <span class="mono mono-wrap">' + esc(connector) + '</span></p>';
  }
  // The tool the buyer came from (src/credits-run.js toolCameFrom): the link
  // back stands over the card, or in it while the key is shown once.
  var from = document.getElementById("back-to-tool"), backLink = from ? from.querySelector("a") : null;
  // The ready examples (src/credits-start.js), when this server offers any: under
  // the key, and again when the page is opened or reloaded later.
  function canTry(s) { return !!(window.a402CreditsStart && s.keyId && document.getElementById("credits-start")); }
  function trySteps(s) {
    if (backLink) return '<p>No code needed: run it on its own page, paid from this balance.</p><p class="report-actions"><a class="btn btn-primary" href="' + esc(backLink.getAttribute("href")) + '"' + (s.status === "minted" ? ' target="_blank" rel="noopener"' : '') + '>' + esc(backLink.textContent) + '</a>' + (canTry(s) ? '<a class="btn btn-secondary" id="try-now" href="#start-here">Try another tool here</a>' : '') + '</p>';
    return canTry(s) ? '<p>No code needed: you can run a paid tool right here, paid from this balance. <a class="btn btn-primary" id="try-now" href="#start-here">Try a tool now</a></p>' : '';
  }
  function startHere(s) {
    // What to do with it (src/credits-start.js): runs name the key id, never the key.
    var host = document.getElementById("start-here");
    if (window.a402CreditsStart && s.keyId && host && !host.firstChild) window.a402CreditsStart.mount(host, { keyId: s.keyId });
    // "Try a tool now" goes to the examples and opens the first one; nothing runs until its own button is pressed.
    var t = canTry(s) ? document.getElementById("try-now") : null;
    if (t) t.addEventListener("click", function () {
      var first = document.querySelector('#start-here [data-choice]');
      if (first && first.getAttribute("aria-expanded") !== "true") first.click();
    });
  }
  function render(s) {
    if (from) from.hidden = s.status === "minted" || s.status === "claimed";
    if (s.status === "minted") {
      app.innerHTML = '<div class="status status-left">' +
        '<div class="eyebrow">Credits loaded · $' + esc(s.balanceUsd) + '</div>' +
        trySteps(s) +
        claudeSteps() +
        '<div' + (claude ? ' class="th-key"' : '') + '><h2 class="status-h1-near">' + (claude ? 'For your own code: your key, shown once' : 'Your key. Shown once.') + '</h2>' +
        '<p>Copy it now and keep it secret; we also emailed it to you. We keep only a scrambled copy, so we cannot show it again. In your own code, send it on any paid tool as <span class="mono">Authorization: Bearer &lt;key&gt;</span>.</p>' +
        '<pre id="key-box" class="key-box">' + esc(s.key) + '</pre>' +
        '<div class="report-actions"><button class="btn ' + (claude ? 'btn-secondary' : 'btn-primary') + '" id="copy-key">Copy key</button><a class="btn btn-secondary" href="/tools" target="_blank" rel="noopener">Browse tools</a><a class="btn btn-secondary" href="/credits/account" target="_blank" rel="noopener">Your balance page</a><a class="btn btn-secondary" href="/refunds#credits" target="_blank" rel="noopener">Refunds</a></div>' +
        '<div class="ml-code ml-code-labeled ml-code-wrap" data-name="the balance call"><div class="ml-code-head"><span>Read your balance</span></div><pre>curl -H "Authorization: Bearer KEY" ' + esc(location.origin) + '/<wbr>api/<wbr>credits/<wbr>balance</pre></div>' +
        '</div></div>';
      var b = document.getElementById("copy-key");
      if (b) b.addEventListener("click", function () {
        // Says "Copied" only once the browser has copied it; else the key is selected to copy by hand.
        function no() {
          b.textContent = "Not copied: select the key above";
          try { var r = document.createRange(); r.selectNodeContents(document.getElementById("key-box")); var sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); } catch (e) {}
        }
        try { navigator.clipboard.writeText(s.key).then(function () { b.textContent = "Copied ✓"; setTimeout(function () { b.textContent = "Copy key"; }, 1500); }, no); } catch (e) { no(); }
      });
      try { if (window.a402CodeBlocks) window.a402CodeBlocks(app); } catch (e) {}
      startHere(s);
      return;
    }
    if (s.status === "claimed") {
      app.innerHTML = '<div class="status status-left">' + (s.balanceUsd != null ? '<div class="eyebrow">Credits loaded · $' + esc(s.balanceUsd) + ' left</div>' : '') + trySteps(s) + claudeSteps() + '<div' + (claude ? ' class="th-key"' : '') + '><h2 class="status-h1-near">Your key was already shown</h2><p>The key for this purchase was shown once and emailed to you (key id <span class="mono">' + esc(s.keyId || "") + '</span>). For safety it cannot be shown again. Lost it? Sign in on your balance page to issue a new one, add to the balance or run a tool with no code.</p><p class="status-act"><a class="btn btn-primary" href="/credits/account">Open your balance page</a> <a class="btn btn-secondary" href="/credits">Buy another pack</a></p></div></div>';
      startHere(s);
      return;
    }
    // Where a refund still to come goes: a payment made in USDC goes back in
    // USDC once we approve it (`awaitingApproval`); a payment that is held
    // (`held`) has no refund on its way, so the page promises none, whatever
    // the status the purchase was refused under.
    var back = s.awaitingApproval === true ? 'in USDC to the wallet that paid, once we approve the refund' : 'to the payment method that paid';
    if (s.status === "tax_id_required") { app.innerHTML = '<div class="status"><h2>Purchase not issued</h2><p>This purchase was made while credits billed to the EU or the UK needed a VAT number, a rule that no longer applies. ' + (s.refunded ? 'It was refunded in full to the payment method that paid and no key was issued.' : s.held === true ? 'No key was issued.' : 'No key was issued and it will be refunded ' + back + '.') + ' You can buy again now, with or without a VAT number.</p><p class="status-act"><a class="btn btn-secondary" href="/credits">Back to credits</a></p></div>'; return; }
    if (s.status === "over_balance_cap") { app.innerHTML = '<div class="status"><h2>Above the balance limit</h2><p>One key holds at most $' + esc(s.capUsd) + '. ' + (s.refunded ? 'This purchase was refunded in full to the payment method that paid and no key was issued.' : s.held === true ? 'This purchase was not issued a key.' : 'This purchase was not issued a key and will be refunded ' + back + '.') + ' Buy a smaller pack.</p><p class="status-act"><a class="btn btn-secondary" href="/credits">Back to credits</a></p></div>'; return; }
    if (s.status === "not_completed") { app.innerHTML = '<div class="status"><h2>Purchase not completed</h2><p>' + esc(s.error || "This purchase can't be completed right now.") + ' ' + (s.refunded ? 'Your payment was refunded in full and no key was issued.' : s.held === true ? 'No key was issued.' : 'No key was issued and your payment will be refunded in full' + (s.awaitingApproval === true ? ' ' + back : '') + '.') + '</p><p class="status-act"><a class="btn btn-secondary" href="/credits">Back to credits</a></p></div>'; return; }
    if (s.status === "refunded") { app.innerHTML = '<div class="status"><h2>Payment refunded</h2><p>This payment was refunded to the payment method that paid before a key was claimed, so no key was issued.</p><p class="status-act"><a class="btn btn-secondary" href="/credits">Back to credits</a></p></div>'; return; }
    if (s.status === "over_limit") { app.innerHTML = '<div class="status"><h2>Daily purchase limit reached</h2><p>Credits are limited to $' + esc(s.limitUsd) + ' per buyer in any 24 hours. ' + (s.refunded ? 'This purchase was refunded in full to the payment method that paid and no key was issued.' : s.held === true ? 'This purchase was not issued a key.' : 'This purchase was not issued a key and will be refunded ' + back + '.') + '</p><p class="status-act"><a class="btn btn-secondary" href="/credits">Back to credits</a></p></div>'; return; }
    if (s.status === "unpaid") { app.innerHTML = '<div class="status"><h2>Payment not completed</h2><p><a href="/credits">Start over</a></p></div>'; return; }
    // A delayed payment still processing: say so and check again (never "start over").
    if (s.status === "processing") { app.innerHTML = '<div class="status"><h2><span class="spin"></span>Payment processing</h2><p>Your payment is still processing. This page checks again on its own, and we email your key once it is issued.</p></div>'; setTimeout(claim, 5000); return; }
    app.innerHTML = '<div class="status"><h2>Purchase not found</h2><p><a href="/credits">Back to credits</a></p></div>';
  }
  if (!id) { render({ status: "not_found" }); return; }
  // The thanks page's own read sends this browser's reveal cookie, so a key
  // the payment webhook minted first is still shown here, once.
  // A read that did not reach us (the host's edge answers 502 in a shape of its
  // own while the server restarts) or that we could not answer says nothing of
  // the purchase: it is read again, and never said to be missing.
  var misses = 0;
  function missed() {
    if (++misses > 8) { app.innerHTML = '<div class="status"><h2>We could not read your purchase just now</h2><p>If you paid, your credits are safe and we email your key. Reload this page in a few minutes to look again; do not pay twice.</p></div>'; return; }
    app.innerHTML = '<div class="status"><h2><span class="spin"></span>Still looking up your purchase</h2><p>This is taking longer than usual. This page looks again on its own; do not pay twice.</p></div>';
    setTimeout(claim, Math.min(30000, 2500 * misses));
  }
  function claim() {
    fetch("/credits/thanks/claim?session=" + encodeURIComponent(id), { credentials: "same-origin" })
      .then(function (r) { return r.json().catch(function () { return null; }); }, function () { return null; })
      .then(function (s) { if (!s || !s.status || s.status === "error") missed(); else render(s); });
  }
  claim();
})();
