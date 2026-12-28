// Newsletter signup forms (src/newsletter-form.js): posts the form and answers
// in place. Without this script the same form posts to a page. The address is
// sent in the request body only and never handed to an analytics counter.
(function () {
  if (window.a402Newsletter) return;
  window.a402Newsletter = true;
  document.querySelectorAll("form[data-newsletter]").forEach(function (form) {
    var msg = form.querySelector(".nl-msg"), btn = form.querySelector("button"), input = form.elements.email, agree = form.elements.agree, typed = "";
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true; msg.textContent = "Sending…"; input.removeAttribute("aria-invalid");
      fetch("/api/newsletter", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: input.value, typed: typed || undefined, source: form.elements.source.value, website: form.elements.website.value, agree: agree ? (agree.checked ? "yes" : "") : undefined }) })
        .then(function (r) { return r.json().then(function (j) { if (!r.ok && !(j && j.error)) throw new Error("answer"); return { ok: r.ok, status: r.status, j: j }; }); })
        .then(function (a) {
          msg.textContent = a.ok ? a.j.message : (a.j && a.j.error) || "That did not work. Please try again.";
          typed = (a.j && a.j.typed) || "";
          if (a.ok) { input.value = ""; if (agree) agree.checked = false; } else if (a.status === 400) { input.setAttribute("aria-invalid", "true"); input.focus(); }
        })
        .catch(function () { msg.textContent = "We could not reach the server. Please try again."; })
        .then(function () { btn.disabled = false; });
    });
  });
})();
