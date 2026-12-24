(function () {
  // The seller ad order form (/sell/ads) and an ad's private page
  // (/sell/manage), src/seller-ads-copy.js. Every value is written with
  // textContent. The private link's token sits in the address's fragment, which
  // no server receives; it is read once, kept in this tab, taken off the address
  // and sent only in the body of a POST to this site.
  var KEY = "a402-seller-ad";
  var $ = function (id) { return document.getElementById(id); };
  var post = async function (path, body) {
    var r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    var j = {};
    try { j = await r.json(); } catch (e) { /* answered below */ }
    if (!r.ok && !j.failures) throw new Error(j.error || "The request did not go through. Try again.");
    return j;
  };
  var show = function (id, on) { $(id).hidden = !on; };
  var when = function (t) { return new Date(t).toLocaleString(); };

  var form = $("sa-form");
  if (form) {
    var country = $("sa-country");
    var vat = function () { if ($("sa-vat-row")) show("sa-vat-row", country.value !== "US"); };
    country.addEventListener("change", vat); vat();
    fetch("/api/seller-ads").then(function (r) { return r.json(); }).then(function (j) {
      if (!j.board) return;
      $("sa-board").textContent = !j.board.full ? "A place is free now." : j.board.opensAt ? "All are taken now. The next one opens " + when(j.board.opensAt) + "." : "All are taken now.";
    }).catch(function () {});
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var go = $("sa-go"), out = $("sa-out");
      if (go.disabled) return;
      go.disabled = true; out.textContent = "Checking...";
      var v = function (k) { return $("sa-" + k).value; };
      try {
        var j = await post("/api/seller-ads", { url: v("url"), method: v("method"), name: v("name"), text: v("text"), legalName: v("legalName"), country: v("country"), vatId: $("sa-vatId") ? v("vatId") : "", email: v("email"), agree: $("sa-agree").checked });
        try { sessionStorage.setItem(KEY, j.key); } catch (e) { /* the fragment carries it */ }
        location.href = j.privatePage;
      } catch (e) { out.textContent = e.message; go.disabled = false; }
    });
    return;
  }

  if (!$("sa-manage")) return;
  var key = location.hash.slice(1);
  if (key) { try { sessionStorage.setItem(KEY, key); } catch (e) { /* kept for this view */ } history.replaceState(null, "", location.pathname + location.search); }
  else { try { key = sessionStorage.getItem(KEY) || ""; } catch (e) { key = ""; } }
  if (!key) return;
  var WHY = { finished: "It ran its full time.", breach: "It ended because it broke the advertising terms.", ended_by_us: "We ended it.", refunded_in_full: "Its payment was refunded.", dispute_lost: "Its payment was returned by the bank.", no_place: "No place was free when your payment arrived.", region: "We cannot sell ads in the country the card is billed in.", not_sold: "We had stopped selling ads.", amount: "The amount paid was not the price of the ad.", wallet: "We cannot take a payment from the wallet you paid with.", blocked: "Write to us about the payment.", seller_running: "Another ad of yours was already running.", no_order: "The order had already expired.", second_payment: "The ad had already been paid for.", country: "The card is billed in a different country from the one you gave.", declined: "We read it, and it will not run.", not_read: "We did not read it in time." };
  // The same for a payment made in USDC, where the sentence above speaks of a card.
  var WHY_USDC = { country: "The payment names a billing country other than the one you gave.", region: "We cannot sell ads in the billing country the payment names." };
  // Why we declined an ad we read (SELLER_AD_DECLINE_REASONS, src/seller-ads-copy.js).
  var DECLINED = { kind: "It is for a kind of service our advertising terms do not accept.", words: "Its words do not meet our advertising terms.", service: "We could not confirm that the service does what the ad says.", other: "We may refuse any ad under our advertising terms, and we refused this one." };
  // What the time for sending a refund does not cover (SELLER_AD_SEND_EXCEPT, src/seller-ads-copy.js).
  var EXCEPT = "That time does not apply while the payment is disputed, while a sanctions check holds the refund, or if the card processor refuses it.";
  // Paid, and not started: it starts once we have read it.
  var waiting = function (j) {
    if (j.waiting.disputed) return "paid. It has not started: its payment is disputed, and it waits until the bank decides.";
    if (j.inReview) return "paid. It has not started, while we check this ad. The refund time in your receipt does not apply during this check. We will write to you when it is done.";
    return "paid. It starts once we have read it, normally within one business day, and runs for " + j.waiting.days + " days from then." + (j.waiting.readBy ? " If we have not read it by " + when(j.waiting.readBy) + ", it does not start and we owe you your whole payment. A person here approves the refund, and we send it back " + (j.paidWith === "usdc" ? "in USDC to the wallet that paid" : "to your card") + " within 2 business days of that moment. " + EXCEPT : "");
  };
  var render = function (j) {
    var s = $("sa-state");
    s.textContent = j.host + ": " + (j.status === "draft" ? (j.paying ? "your payment is still being confirmed. Do not pay again. This page changes once it is." : j.paymentFailed ? "your last payment did not go through. You can pay again." : "not paid yet.") : j.status === "waiting" ? waiting(j) : j.status === "active" ? (j.showing ? "running until " + when(j.endsAt) + "." : j.inReview ? "not shown now, while we check this ad. It ends " + when(j.endsAt) + "." : "not shown now, because your endpoint did not pass today's check. We check again every hour. It ends " + when(j.endsAt) + ".") : j.status === "paused" ? "paused by us. Its time has stopped." : j.status === "ended" ? "ended " + when(j.endsAt) + ". " + (WHY[j.reason] || "") : "did not start. " + ((j.paidWith === "usdc" && WHY_USDC[j.reason]) || WHY[j.reason] || "") + (j.declined ? " " + (DECLINED[j.declined.why] || DECLINED.other) + (j.declined.note ? " " + j.declined.note : "") : ""));
    show("sa-draft", j.status === "draft");
    show("sa-link-row", j.status === "draft");
    if (j.status === "draft") {
      $("sa-link").textContent = location.origin + location.pathname + "#" + key;
      $("sa-host").textContent = j.proof.host; $("sa-record").textContent = j.proof.record;
      $("sa-path").textContent = j.proof.path; $("sa-doc").textContent = JSON.stringify(j.proof.document);
      $("sa-board").textContent = !j.board.full ? "A place is free now." : j.board.opensAt ? "Every place is taken. The next one opens " + when(j.board.opensAt) + "." : "Every place is taken, and we can't say yet when one opens.";
      $("sa-vat").textContent = j.vatWaits ? "A person still has to check your VAT number. Come back later." : j.vatAfterSite ? "A person checks your VAT number once we have read the record on your site. Press the button to have it read." : j.vatChecked === false ? "We check your VAT number when you press the button." : "";
      $("sa-pay").disabled = j.board.full || j.vatWaits === true || j.paying === true;
    }
    show("sa-run", typeof j.shown === "number");
    if (typeof j.shown === "number") {
      $("sa-counts").textContent = "Shown " + j.shown + " times. Opened " + j.opened + " times." + (j.countsComplete ? "" : " These counts may be incomplete right now.");
      var ul = $("sa-days"); ul.textContent = "";
      Object.keys(j.days).forEach(function (d) { var li = document.createElement("li"); li.textContent = d + " (UTC): shown " + j.days[d].shown + ", opened " + j.days[d].opened; ul.appendChild(li); });
    }
    $("sa-refunds").textContent = (j.refunds || []).map(function (r) { return "Refund of $" + r.usd.toFixed(2) + ": " + r.state + "." + (r.returnedByBankUsd ? " The bank already returned $" + r.returnedByBankUsd.toFixed(2) + " in a dispute." : ""); }).join(" ");
  };
  var load = function () { return post("/api/seller-ads/status", { key: key }).then(render).catch(function (e) { $("sa-state").textContent = e.message; }); };
  load();
  $("sa-pay").addEventListener("click", async function () {
    var b = $("sa-pay"), out = $("sa-failures");
    if (b.disabled) return;
    b.disabled = true; out.textContent = "Checking. This takes a few seconds.";
    try {
      var j = await post("/api/seller-ads/checkout", { key: key });
      if (j.url) { location.href = j.url; return; }
      out.textContent = "You have not paid. To fix first:";
      var ul = document.createElement("ul");
      j.failures.forEach(function (f) { var li = document.createElement("li"); li.textContent = f.reason; ul.appendChild(li); });
      out.appendChild(ul);
    } catch (e) { out.textContent = e.message; }
    b.disabled = false;
    // What the press changed is read again: a VAT number that now waits for a person holds the button.
    load();
  });
})();
