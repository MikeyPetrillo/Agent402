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
    var j = null;
    try { j = await r.json(); } catch (e) { /* answered below */ }
    // Not an answer of ours: while the server restarts the host's edge answers 502 in
    // a shape of its own, or a proxy a page. What was sent may have been taken.
    if (!j || typeof j !== "object" || !r.ok && !j.failures && typeof j.error !== "string") throw Object.assign(new Error("The connection dropped before an answer came. " + (/checkout$/.test(path) ? "You were not charged. If the order below still says it is not paid, press again." : "Try again.")), { said: "" });
    if (!r.ok && !j.failures) throw Object.assign(new Error(sentence(j.error) || "The request did not go through. Try again."), { said: String(j.error || "") });
    return j;
  };
  // Our own error, as a sentence: the field's name in it as the form names it.
  var FIELDS = { url: "Your paid endpoint", page: "Your page for people", method: "How it is called", name: "Name of the service", text: "What it does", legalName: "Registered name of your business", country: "Country", taxNumber: "Tax number", otherCountryNumber: "Tax number", regNumber: "Registration number", email: "Email", code: "Invitation code", agree: "Advertising terms", publishResults: "The box about publishing results" };
  function sentence(t) {
    if (!t) return "";
    var m = /^(\w+): ([\s\S]*)$/.exec(t), f = m && Object.prototype.hasOwnProperty.call(FIELDS, m[1]) ? FIELDS[m[1]] : null;
    var s = m && m[1] === "agree" ? "Tick the box to accept the advertising terms." : m && m[1] === "publishResults" ? "Tick the box that says we may publish this ad's results. A free ad needs it." : f ? f + ": " + m[2] : t.charAt(0).toUpperCase() + t.slice(1);
    return /[.!?]$/.test(s) ? s : s + ".";
  }
  // An error of one field, said under it: the field is marked and named to a screen reader with its error, until it is changed.
  var INPUTS = { taxNumber: "vatId", otherCountryNumber: "vatId", publishResults: "publish" };
  var ASK = { url: "Enter the https address of your paid endpoint.", name: "Enter the name of the service.", text: "Say what the service does, in 20 to 160 characters.", legalName: "Enter the registered name of your business.", email: "Enter a full email address, such as name@example.com." };
  var mark = function (id, message) {
    var input = $("sa-" + id), at = $("sa-" + id + "-err");
    if (!input || !at) return null;
    var ids = (input.getAttribute("aria-describedby") || "").split(" ").filter(function (x) { return x && x !== at.id; });
    at.textContent = message || ""; at.hidden = !message;
    if (message) { input.setAttribute("aria-invalid", "true"); ids.unshift(at.id); } else input.removeAttribute("aria-invalid");
    if (ids.length) input.setAttribute("aria-describedby", ids.join(" ")); else input.removeAttribute("aria-describedby");
    return input;
  };
  /** Mark every field in `errors` ([id, message]) and go to the first; true when each has its place on the page. */
  var markAll = function (errors, out) {
    var first = null, all = errors.every(function (x) { var i = mark(x[0], x[1]); if (!first) first = i; return Boolean(i); });
    if (!first) return false;
    out.textContent = errors.length > 1 ? errors.length + " fields to fix, marked above." : "One field to fix, marked above.";
    first.focus();
    return all;
  };
  /** Our server's refusal of one field, as [id, message] for the page, or null. `ask`: what the page itself says of a field. */
  var fieldError = function (e, prefix, ask) {
    var m = /^(\w+): ([\s\S]*)$/.exec((e && e.said) || "");
    if (!m || !Object.prototype.hasOwnProperty.call(FIELDS, m[1])) return null;
    var words = ask && ask[m[1]] ? ask[m[1]](m[2]) : m[1] === "agree" || m[1] === "publishResults" ? sentence(e.said) : sentence(m[2]);
    return [prefix + (INPUTS[m[1]] || m[1]), words];
  };
  var show = function (id, on) { $(id).hidden = !on; };
  var list = function (id, lines) { var ul = $(id); ul.textContent = ""; lines.forEach(function (t) { var li = document.createElement("li"); li.textContent = t; ul.appendChild(li); }); };
  // UTC everywhere, as in our mails.
  var when = function (t) { return new Date(t).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC"; };

  var form = $("sa-form");
  if (form) {
    var country = $("sa-country");
    // What a business in the chosen country is asked for: the option names it.
    var vat = function () {
      if (!$("sa-vat-row")) return;
      var o = country.options[country.selectedIndex], n = o.getAttribute("data-n"), or = o.getAttribute("data-or"), x = o.getAttribute("data-x"), none = Boolean(or) && $("sa-none").checked;
      show("sa-vat-row", Boolean(n)); show("sa-none-row", Boolean(or)); show("sa-must", Boolean(n) && !or);
      show("sa-reg-row", none); $("sa-vatId").disabled = none; ["sa-vatId", "sa-vatId-label", "sa-vatId-hint"].forEach(function (id) { show(id, !none); });
      if (n) { $("sa-vatId-label").textContent = n; $("sa-vatId-shape").textContent = x ? x.charAt(0).toUpperCase() + x.slice(1) + ". " : ""; }
      if (or) $("sa-reg-label").textContent = or;
      show("sa-tax", o.hasAttribute("data-abroad")); show("sa-tax-jp", o.value === "JP");
    };
    if ($("sa-none")) $("sa-none").addEventListener("change", vat);
    country.addEventListener("change", vat); vat();
    // What the page says of the tax number and the number given for want of one, in its own words: the server's name the fields of the API.
    var option = function () { return country.options[country.selectedIndex]; };
    var askTax = function () {
      var o = option(), n = o.getAttribute("data-n") || "tax number", x = o.getAttribute("data-x"), shape = x ? ": " + x : "";
      n = /^[A-Z]{2}/.test(n) ? n : n.charAt(0).toLowerCase() + n.slice(1);
      return ($("sa-vatId").value.trim() ? "This does not have the shape of a " + n + " there. Check it" + (x ? ": it is written " + (/^[A-Z]{2}\b/.test(x) ? x : "with " + x) : "") + "." : "Enter your " + n + shape + ".") + (o.getAttribute("data-or") ? " If your business has none, tick the box below." : "");
    };
    var askReg = function () { var or = option().getAttribute("data-or") || "Business registration number"; return "Enter your " + or.charAt(0).toLowerCase() + or.slice(1) + ($("sa-regNumber").value.trim() ? ": 3 to 60 letters and digits, with at least one digit." : "."); };
    var noNumber = function () { return Boolean($("sa-none") && $("sa-none").checked && option().getAttribute("data-or")); };
    // Another country's VAT number may be the business's own: the box to say so shows with the question.
    var other = function (on) { if ($("sa-other")) { show("sa-other-row", on); if (!on) $("sa-other").checked = false; } };
    var askOther = function (t) { other(true); return String(t).split(". ")[0] + ". If it is your business's own number, tick the box below. If not, change the number or the country."; };
    var asks = { taxNumber: askTax, otherCountryNumber: askOther, regNumber: askReg, email: function () { return ASK.email; } };
    var FIELD_IDS = ["url", "page", "name", "text", "legalName", "country", "vatId", "regNumber", "email", "code", "publish", "agree"];
    // Changed: the error no longer holds. Another country asks for another number.
    form.addEventListener("input", function (ev) { var id = ev.target && ev.target.id ? ev.target.id.slice(3) : ""; if (FIELD_IDS.indexOf(id) >= 0) mark(id, ""); if (id === "vatId") other(false); });
    form.addEventListener("change", function (ev) { var id = ev.target && ev.target.id; if (id === "sa-other") mark("vatId", ""); else if (id === "sa-country" || id === "sa-none") { other(false); mark("vatId", ""); mark("regNumber", ""); } else if (id === "sa-agree" || id === "sa-publish") mark(id.slice(3), ""); });
    /** The fields left empty, in the order of the page. */
    var missing = function () {
      var out = [], empty = function (id) { return $("sa-" + id) && !$("sa-" + id).value.trim(); };
      ["url", "name", "text", "legalName"].forEach(function (id) { if (empty(id)) out.push([id, ASK[id]]); });
      if ($("sa-vatId") && option().getAttribute("data-n")) { if (noNumber()) { if (empty("regNumber")) out.push(["regNumber", askReg()]); } else if (empty("vatId")) out.push(["vatId", askTax()]); }
      if (empty("email")) out.push(["email", ASK.email]);
      if (!$("sa-agree").checked) out.push(["agree", sentence("agree: ")]);
      return out;
    };
    fetch("/api/seller-ads").then(function (r) { return r.json(); }).then(function (j) {
      if (!j.board) return;
      $("sa-board").textContent = !j.board.full ? "A place is free now." : j.board.opensAt ? "All are taken now. The next one opens " + when(j.board.opensAt) + "." : "All are taken now.";
    }).catch(function () {});
    form.addEventListener("submit", async function (ev) {
      ev.preventDefault();
      var go = $("sa-go"), out = $("sa-out");
      if (go.disabled) return;
      FIELD_IDS.forEach(function (id) { mark(id, ""); });
      var left = missing();
      if (left.length) { markAll(left, out); return; }
      go.disabled = true; out.textContent = "Checking...";
      var v = function (k) { return $("sa-" + k).value; };
      try {
        var free = $("sa-code") && v("code").trim() ? { code: v("code"), publishResults: $("sa-publish").checked } : {};
        var j = await post("/api/seller-ads", Object.assign(free, { url: v("url"), page: v("page"), method: v("method"), name: v("name"), text: v("text"), legalName: v("legalName"), country: v("country"), taxNumber: $("sa-vatId") && !$("sa-vatId").disabled ? v("vatId") : "", otherCountryNumber: Boolean($("sa-other") && $("sa-other").checked), regNumber: $("sa-vatId") && $("sa-vatId").disabled ? v("regNumber") : "", email: v("email"), agree: $("sa-agree").checked }));
        try { sessionStorage.setItem(KEY, j.key); } catch (e) { /* the fragment carries it */ }
        location.href = j.privatePage;
      } catch (e) { go.disabled = false; var f = fieldError(e, "", asks); if (!f || !markAll([f], out)) out.textContent = e.message; }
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
  var WHY_USDC = { country: "The payment names a billing country other than the one you gave.", region: "We cannot sell ads in the billing country or region the payment names." };
  // Why we declined an ad we read (SELLER_AD_DECLINE_REASONS, src/seller-ads-copy.js).
  var DECLINED = { kind: "It is for a kind of service our advertising terms do not accept.", words: "Its words do not meet our advertising terms.", service: "We could not confirm that the service does what the ad says.", business: "We could not confirm from public records that this is a business in the country given, or that the number given belongs to it.", other: "We may refuse any ad under our advertising terms, and we refused this one." };
  // What the time for sending a refund does not cover (SELLER_AD_SEND_EXCEPT, src/seller-ads-copy.js).
  var EXCEPT = "That time does not apply while the payment is disputed, while a sanctions check holds the refund, or if the card processor refuses it.";
  // Paid, and not started: it starts once we have read it.
  var waiting = function (j) {
    if (j.free) return "placed, free. It has not started" + (j.inReview ? ", while we check this ad. We will write to you when it is done." : ": it starts once we have read it, normally within one business day, and runs for " + j.waiting.days + " days from then." + (j.waiting.readBy ? " If we have not read it by " + when(j.waiting.readBy) + ", it does not start. You paid nothing." : ""));
    if (j.waiting.disputed) return "paid. It has not started: its payment is disputed, and it waits until the bank decides.";
    if (j.inReview) return "paid. It has not started, while we check this ad. The refund time in your receipt does not apply during this check. We will write to you when it is done.";
    return "paid. It starts once we have read it, normally within one business day, and runs for " + j.waiting.days + " days from then." + (j.waiting.readBy ? " If we have not read it by " + when(j.waiting.readBy) + ", it does not start and we owe you your whole payment. A person here approves the refund, and we send it back " + (j.paidWith === "usdc" ? "in USDC to the wallet that paid" : "to your card") + " within 2 business days of that moment. " + EXCEPT : "");
  };
  var now = null;
  var render = function (j) {
    var s = $("sa-state");
    s.textContent = j.host + ": " + (j.status === "draft" ? (j.paying ? "your payment is still being confirmed. Do not pay again. This page changes once it is." : j.paymentFailed ? "your last payment did not go through. You can pay again." : j.free ? "not placed yet." : "not paid yet.") : j.status === "waiting" ? waiting(j) : j.status === "active" ? (j.showing ? "running until " + when(j.endsAt) + "." : j.inReview ? "not shown now, while we check this ad. It ends " + when(j.endsAt) + "." : "not shown now, because your endpoint did not pass today's check. We check again every hour. It ends " + when(j.endsAt) + ".") : j.status === "paused" ? "paused by us. Its time has stopped." : j.status === "ended" ? "ended " + when(j.endsAt) + ". " + (WHY[j.reason] || "") : "did not start. " + ((j.paidWith === "usdc" && WHY_USDC[j.reason]) || WHY[j.reason] || "") + (j.declined ? " " + (DECLINED[j.declined.why] || DECLINED.other) + (j.declined.words ? " The words at fault: \"" + j.declined.words + "\"." : "") + (j.declined.note ? " " + j.declined.note : "") : ""));
    show("sa-preview-row", Boolean(j.previewHtml));
    // Our own server's markup of the ad's card, every word in it escaped there (adCard, src/search-page.js).
    $("sa-preview").innerHTML = j.previewHtml || "";
    $("sa-preview-h").textContent = j.status === "active" ? "Your ad" : "Your ad, as it will look";
    var people = Boolean(j.preview && j.preview.link !== j.url);
    show("sa-page-row", people);
    show("sa-one-row", Boolean(j.preview) && !people);
    show("sa-price-row", Boolean(j.preview) && j.status === "draft" && j.preview.endpoint.priceUsd == null);
    // An ad that is over cannot be ended early.
    show("sa-early", j.status !== "refused" && j.status !== "ended");
    show("sa-again", Boolean(j.orderAgain)); $("sa-again-said").textContent = j.orderAgain || "";
    if (people) { $("sa-page-now").textContent = j.preview.link; $("sa-url-now").textContent = j.url; }
    show("sa-paid", Boolean(j.paidUsd));
    if (j.paidUsd) $("sa-paid").textContent = "You paid $" + j.paidUsd.toFixed(2) + (j.paidWith === "usdc" ? " in USDC" : " by card") + " on " + when(j.paidAt) + ". Your ad: " + j.name + ". " + j.text;
    now = j;
    show("sa-draft", j.status === "draft");
    var live = j.status === "active" || j.status === "paused", w = j.nextWords, said = w ? w : j;
    show("sa-words", j.status === "draft" || live); show("sa-words-wait", j.status === "waiting");
    show("sa-notes-row", Boolean(said.wordNotes)); list("sa-notes", said.wordNotes || []);
    show("sa-plainer-row", Boolean(said.plainerText)); $("sa-plainer").textContent = said.plainerText || "";
    show("sa-next", Boolean(w)); $("sa-next-words").textContent = w ? w.name + ". " + w.text + (w.page ? " Page for people: " + w.page : "") : "";
    show("sa-next-declined", Boolean(j.nextWordsDeclinedAt));
    show("sa-link-row", j.status === "draft");
    if (j.status === "draft") {
      if (j.free) { $("sa-step2").textContent = "2. Check and place your free ad"; show("sa-step2-free", true); show("sa-step2-paid", false); $("sa-pay").textContent = "Check and place my free ad"; }
      $("sa-link").textContent = location.origin + location.pathname + "#" + key;
      $("sa-host").textContent = j.proof.host; $("sa-record").textContent = j.proof.record;
      $("sa-path").textContent = j.proof.path; $("sa-doc").textContent = JSON.stringify(j.proof.document);
      show("sa-also", Boolean(j.proof.alsoOn)); $("sa-also-host").textContent = j.proof.alsoOn || "";
      $("sa-board").textContent = !j.board.full ? "A place is free now." : j.board.opensAt ? "Every place is taken. The next one opens " + when(j.board.opensAt) + "." : "Every place is taken, and we can't say yet when one opens.";
      $("sa-vat").textContent = j.numberReadWithAd ? "A person checks your business's number when reading your ad, after you pay. If it is not right, we decline the ad and refund you in full." : j.vatWaits ? "A person still has to check your business's number. Come back later." : j.vatAfterSite ? "A person checks your business's number once we have read the record on your site. Press the button to have it read." : j.vatChecked === false ? "We check your VAT number when you press the button." : "";
      show("sa-tax-lines", Boolean(j.tax)); $("sa-tax-lines").textContent = j.tax ? j.tax.join(" ") : "";
      $("sa-pay").disabled = j.board.full || j.vatWaits === true || j.paying === true;
      // The last payment did not go through: our server's own sentences (sellerAdPaymentNote, src/seller-ads-copy.js).
      show("sa-paynote", Boolean(j.payment));
      $("sa-paynote").textContent = j.payment ? [j.payment.said, j.payment.tryAgain, j.payment.otherWay].filter(Boolean).join(" ") : "";
    }
    show("sa-run", typeof j.shown === "number");
    if (typeof j.shown === "number") {
      list("sa-counts", j.countLines || []);
      list("sa-days", Object.keys(j.days).map(function (d) { return d + " (UTC): shown " + j.days[d].shown + ", opened " + j.days[d].opened; }));
    }
    show("sa-payments", (j.paymentLines || []).length > 0);
    list("sa-payment-lines", j.paymentLines || []);
    show("sa-newcode", j.newCode === true);
    show("sa-publishing", Boolean(j.publishing));
    if (j.publishing) $("sa-publishing").textContent = j.publishing.may ? "You agreed on " + when(j.publishing.agreedAt) + " that we may publish this ad's results. You can ask us by email at any time to stop, and we stop from then on: help@agent402.tools." : "We do not publish this ad's results. You asked us to stop, and we recorded it on " + when(j.publishing.stoppedAt) + ".";
    $("sa-refunds").textContent = (j.refunds || []).map(function (r) { return "Refund of $" + r.usd.toFixed(2) + ": " + r.state + "." + (r.returnedByBankUsd ? " The bank already returned $" + r.returnedByBankUsd.toFixed(2) + " in a dispute." : ""); }).join(" ");
  };
  var load = function () { return post("/api/seller-ads/status", { key: key }).then(render).catch(function (e) { $("sa-state").textContent = e.message; }); };
  // Back from the card page. An unpaid one is closed, so its place and this order are free at once; one that was paid first is not undone.
  if (/[?&]canceled=1/.test(location.search)) {
    history.replaceState(null, "", location.pathname);
    post("/api/seller-ads/cancel", { key: key }).then(function (j) {
      if (j.status === "draft") { $("sa-failures").textContent = "You have not paid. The card page is closed. You can change the words, or press the button again when you are ready."; return; }
      show("sa-back", true);
      $("sa-back").textContent = ["waiting", "active", "paused"].indexOf(j.status) >= 0 ? "You have already paid for this ad. Leaving the card page did not cancel it." : "This order is closed. This page says what happened to it.";
    }).catch(function (e) { $("sa-failures").textContent = e.message; }).then(load);
  } else load();
  var editing = function (on) { show("sa-edit", on); show("sa-edit-on", !on); if (on && now) { $("sa-e-name").value = now.name; $("sa-e-text").value = now.text; $("sa-e-page").value = now.page || ""; $("sa-e-name").focus(); } };
  $("sa-edit-on").addEventListener("click", function () { $("sa-edit-out").textContent = ""; editing(true); });
  $("sa-edit-off").addEventListener("click", function () { $("sa-edit-out").textContent = ""; editing(false); });
  $("sa-edit").addEventListener("input", function (ev) { var id = ev.target && ev.target.id ? ev.target.id.slice(3) : ""; if (/^e-(name|text|page)$/.test(id)) mark(id, ""); });
  // Copy what is written on the page: the private link, the DNS record, the JSON.
  var copyText = function (text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (ok, no) {
      var ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.top = "0"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      var done = false; try { done = document.execCommand("copy"); } catch (e) { /* said below */ }
      document.body.removeChild(ta); if (done) ok(); else no(new Error("not copied"));
    });
  };
  ["link", "record", "doc"].forEach(function (of) {
    var b = $("sa-copy-" + of), label = b.textContent, back = null;
    b.addEventListener("click", async function () {
      try { await copyText($("sa-" + of).textContent); b.textContent = "Copied"; }
      catch (e) { b.textContent = "Select it to copy"; }
      clearTimeout(back); back = setTimeout(function () { b.textContent = label; }, 2000);
    });
  });
  $("sa-edit").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    var b = $("sa-save"), out = $("sa-edit-out");
    if (b.disabled) return;
    ["e-name", "e-text", "e-page"].forEach(function (id) { mark(id, ""); });
    b.disabled = true; out.textContent = "Saving...";
    try { render(await post("/api/seller-ads/edit", { key: key, name: $("sa-e-name").value, text: $("sa-e-text").value, page: $("sa-e-page").value })); editing(false); $("sa-failures").textContent = ""; out.textContent = now.status === "draft" ? "Saved." : now.nextWords ? "Sent. A person here reads the new words before they are shown." : "Your ad keeps its present words."; }
    catch (e) { var f = fieldError(e, "e-"); if (!f || !markAll([f], out)) out.textContent = e.message; }
    b.disabled = false;
  });
  $("sa-pay").addEventListener("click", async function () {
    var b = $("sa-pay"), out = $("sa-failures");
    if (b.disabled) return;
    b.disabled = true; out.textContent = "Checking. This takes a few seconds.";
    try {
      var j = await post("/api/seller-ads/checkout", { key: key });
      if (j.url) { location.href = j.url; return; }
      if (j.free) { out.textContent = ""; load(); return; }
      out.textContent = "You have not paid. To fix first:";
      var ul = document.createElement("ul");
      j.failures.forEach(function (f) { var li = document.createElement("li"); li.textContent = sentence(f.reason); ul.appendChild(li); });
      out.appendChild(ul);
    } catch (e) { out.textContent = e.message; }
    b.disabled = false;
    // What the press changed is read again: a VAT number that now waits for a person holds the button.
    load();
  });
})();
