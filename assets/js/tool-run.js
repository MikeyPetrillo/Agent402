(function () {
  // The tool page's run control (src/pages.js toolRunHtml). A proof-of-work
  // tool: fetch a challenge, solve it here (sha256, the same puzzle as the
  // page's snippet), send the published example and show the answer. Any
  // other tool: send the published example with no payment and show the 402
  // quote the route answers. No wallet is read and nothing is charged.
  var box = document.querySelector('[data-tool-run]');
  if (!box || !window.fetch) return;
  var btn = box.querySelector('button[data-run-url]');
  var status = box.querySelector('.tp-run-status');
  var out = box.querySelector('[data-run-out]');
  var pre = out && out.querySelector('pre');
  if (!btn || !status || !out || !pre) return;
  var pow = btn.getAttribute('data-run-pow');
  if (pow && !(window.crypto && crypto.subtle && window.TextEncoder)) return;
  box.hidden = false;

  var MAX_SHOWN = 20000;

  function leadingZeroBits(buf) {
    var n = 0;
    for (var i = 0; i < buf.length; i++) {
      var b = buf[i];
      if (b === 0) { n += 8; continue; }
      n += Math.clz32(b) - 24;
      break;
    }
    return n;
  }
  async function solve(challenge, difficulty) {
    var enc = new TextEncoder();
    for (var nonce = 0; ; nonce++) {
      var d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(challenge + ':' + nonce)));
      if (leadingZeroBits(d) >= difficulty) return nonce;
      if (nonce % 5000 === 4999) await new Promise(function (r) { setTimeout(r, 0); });
    }
  }
  function decodeQuote(h) {
    if (!h) return null;
    try { return JSON.parse(atob(h)); } catch (e) { return null; }
  }
  function show(text, failed) {
    pre.textContent = text.length > MAX_SHOWN ? text.slice(0, MAX_SHOWN) + '\n...' : text;
    pre.classList.toggle('err', !!failed);
    pre.setAttribute('tabindex', '0');
    pre.setAttribute('aria-label', pow ? 'The answer' : 'The 402 quote');
    out.hidden = false;
  }

  btn.addEventListener('click', async function () {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    out.hidden = true;
    var method = btn.getAttribute('data-run-method') || 'GET';
    var body = btn.getAttribute('data-run-body');
    var headers = { accept: 'application/json' };
    if (body != null) headers['content-type'] = 'application/json';
    var prefer = btn.getAttribute('data-run-prefer');
    if (prefer) headers.prefer = prefer;
    try {
      if (pow) {
        status.textContent = 'Solving the proof-of-work challenge';
        var c = await fetch('/api/pow/challenge?slug=' + encodeURIComponent(pow), { headers: { accept: 'application/json' } });
        if (!c.ok) throw new Error('The challenge request answered HTTP ' + c.status);
        var cj = await c.json();
        var nonce = await solve(String(cj.challenge), Number(cj.difficulty));
        headers['x-pow-solution'] = cj.token + ':' + nonce;
      }
      status.textContent = pow ? 'Calling the tool' : 'Requesting the quote';
      var t0 = performance.now();
      var r = await fetch(btn.getAttribute('data-run-url'), { method: method, headers: headers, body: body == null ? undefined : body });
      var ms = Math.round(performance.now() - t0);
      var ct = r.headers.get('content-type') || '';
      var text;
      if (/json/i.test(ct)) {
        var j = await r.json();
        if (r.status === 402) {
          var quote = decodeQuote(r.headers.get('payment-required'));
          if (quote && (!j || typeof j !== 'object' || !Object.keys(j).length)) j = quote;
          else if (quote) j = { body: j, 'PAYMENT-REQUIRED (decoded)': quote };
        }
        text = JSON.stringify(j, null, 2);
      } else if (/^(text\/|application\/(xml|javascript))/i.test(ct)) {
        text = await r.text();
      } else {
        var bytes = (await r.arrayBuffer()).byteLength;
        text = bytes + ' bytes of ' + (ct || 'binary data');
      }
      show('HTTP ' + r.status + '\n' + text, !(r.ok || r.status === 402));
      status.textContent = 'HTTP ' + r.status + ' in ' + ms + ' ms' + (r.status === 402 ? ', nothing charged' : '');
    } catch (err) {
      show(String(err && err.message || err), true);
      status.textContent = 'The request did not complete';
    } finally {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  });
})();
