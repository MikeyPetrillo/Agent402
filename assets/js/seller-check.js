(function () {
  // The paste box on /sell: sends what is pasted to POST /api/index/validate, or
  // with nothing pasted has the address read live (POST /api/index/check),
  // and says what a buyer could not pay. Nothing is listed or stored.
  var form = document.getElementById("check-doc");
  if (!form) return;
  var out = document.getElementById("check-out");
  var text = document.getElementById("check-text");
  function line(tag, s) { var e = document.createElement(tag); e.textContent = s; out.appendChild(e); return e; }
  function dollars(p) {
    var n = Number(String(p).replace(/^\$/, ""));
    return isFinite(n) ? "$" + n.toLocaleString("en-US", { maximumFractionDigits: 8 }) : String(p);
  }
  function kindOf(raw) {
    var d = null;
    try { d = JSON.parse(raw); } catch (e) { return "manifest"; }
    if (d && typeof d === "object") {
      if (d.openapi || d.swagger) return "openapi";
      if (Array.isArray(d.accepts) && !d.resources && !d.tools && !d.endpoints) return "paymentRequired";
    }
    return "manifest";
  }
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var raw = text.value.trim();
    out.textContent = "";
    var address = document.getElementById("check-origin").value.trim();
    if (!raw && !address) { line("p", "Give your API's address, or paste a document."); text.focus(); return; }
    if (!raw) { ask("/api/index/check", { origin: address }, null); return; }
    // A terminal paste: the prompt and curl's own lines before the answer go.
    var start = /^(?:[$%>*]|[^\n]*\bcurl )/.test(raw) ? raw.search(/^(?:< )?HTTP\/[\d.]+ \d{3}/m) : 0;
    if (start > 0) raw = raw.slice(start);
    if (/^< HTTP\//.test(raw)) raw = raw.replace(/^(?:[*>] .*|>)\r?(?:\n|$)/gm, "").replace(/\* Connection #\d+ to host \S{1,255} left intact\s*$/, "");
    // A PAYMENT-REQUIRED header is base64: the JSON inside it is the 402.
    var header = "";
    if (/^[A-Za-z0-9+\/_=-]{40,}$/.test(raw)) {
      try { var inner = atob(raw.replace(/-/g, "+").replace(/_/g, "/")); JSON.parse(inner); header = raw; raw = inner; } catch (e) { /* not a header: read as it is */ }
    }
    var body = {};
    if (address) body.origin = address;
    // A whole answer pasted with its headers ("curl -i"): a 402 is sent as it
    // is, and the server reads its headers. Of any other, the body is read.
    if (/^(?:< )?payment-required:/im.test(raw.slice(0, 65536)) || /^(?:< )?HTTP\/[\d.]+ 402\b/.test(raw)) {
      body.paymentRequired = raw;
      ask("/api/index/validate", body, "paymentRequired");
      return;
    }
    for (var head; /^(?:< )?HTTP\/[\d.]+ \d{3}/.test(raw) && (head = raw.match(/\n(?:<[ \t]*)?\r?\n/));) raw = raw.slice(head.index + head[0].length).trim();
    var kind = kindOf(raw);
    body[kind] = kind !== "paymentRequired" ? raw : header ? { status: 402, headers: { "PAYMENT-REQUIRED": header } } : { status: 402, body: raw };
    ask("/api/index/validate", body, kind);
  });
  // `kind`: the pasted document's; null: the live check, which read its own.
  function ask(url, body, kind) {
    line("p", "Checking...");
    fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (r) { return r.json(); }).then(function (j) {
      out.textContent = "";
      var checks = j.checks || {}, live = kind === null, warnings = j.warnings || [];
      if (live) kind = checks.manifest ? "manifest" : "openapi";
      var c = checks[kind] || {};
      if (!j.ok) line("p", "Not ready: " + String(c.error || j.error || "it could not be read").replace("URL host could not be resolved, or resolves to a private address", "We could not find that website").replace(/\.$/, "") + ".");
      else if (j.buyersCanPay === false) line("p", "It would be listed, but buyers could not pay it. Fix these:");
      else if (warnings.some(function (w) { return w.confirm; })) line("p", "It would be listed. Before buyers can pay it, fix or confirm these:");
      else if (warnings.length) line("p", "It reads well. Worth a look:");
      else line("p", kind === "paymentRequired" ? "This 402 reads well." : "It reads well: " + c.routes + (c.routes === 1 ? " route" : " routes") + " would be listed.");
      if (warnings.length) {
        var ul = line("ul", "");
        warnings.forEach(function (w) { var li = document.createElement("li"); li.textContent = (w.route ? w.route + ": " : "") + (w.option ? "option " + w.option + ", " : "") + w.field + " " + w.message + "."; ul.appendChild(li); });
      }
      // The price as it was read, so a slip of a few zeros shows.
      var prices = (c.sample || []).filter(function (r) { return r.priced; }).slice(0, 5).map(function (r) { return r.route + " " + dollars(r.price); });
      if (live && checks.paymentRequired && checks.paymentRequired.priced) prices = [dollars(checks.paymentRequired.price)];
      if (kind === "paymentRequired" && c.priced) prices = [dollars(c.price)];
      if (prices.length) line("p", "Price read: " + prices.join(", ") + " a call.");
      if (live && j.not402) line("p", j.not402.charAt(0).toUpperCase() + j.not402.slice(1) + ".");
      if (j.ok && !live && kind !== "paymentRequired" && j.buyersCanPay !== false) line("p", "Paste a route's own 402 too: it is what a buyer signs.");
      (c.notes || []).forEach(function (s) { line("p", s.charAt(0).toUpperCase() + s.slice(1) + "."); });
    }).catch(function () { out.textContent = ""; line("p", "The check did not answer. Try again in a moment."); });
  }
})();
