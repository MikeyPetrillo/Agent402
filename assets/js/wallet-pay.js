(function () {
  // "Pay with your wallet" on a tool page (src/wallet-pay.js draws it).
  // One press is one signed payment: the route's 402 is read with no payment,
  // its Base USDC line is shown, the wallet signs that one transfer (EIP-3009:
  // exact amount, one receiver, one nonce, a short life; no allowance), and
  // the call is sent with it. Whatever happens next, only that same signed
  // payment is ever sent again: its nonce can settle once, and the server
  // answers a resend from the first answer. It is kept in this browser until
  // the answer is read, so a closed page can still fetch what it paid for.
  // Two tabs of one tool send one payment between them (alone(), lastSent()):
  // the one whose approval comes second is never sent.
  // Only this origin is called; the wallet's own network reads the balance.
  var box = document.querySelector('[data-wallet-pay]');
  if (!box || !window.fetch || !window.Promise || typeof BigInt !== 'function' || !(window.crypto && crypto.getRandomValues)) return;
  var cfg;
  try { cfg = JSON.parse(box.getAttribute('data-wallet-pay')); } catch (e) { return; }
  var $ = function (n) { return box.querySelector('[data-wp-' + n + ']'); };
  // Two tabs send one payment only with both of these: without them the page
  // offers no wallet, and keeps the card where it is sold.
  var both = !!(navigator.locks && navigator.locks.request);
  try { localStorage.setItem('a402-wallet-pay:test', '1'); both = both && localStorage.getItem('a402-wallet-pay:test') === '1'; localStorage.removeItem('a402-wallet-pay:test'); } catch (e) { both = false; }
  if (!both) {
    if (cfg.card) { $('form').hidden = true; box.hidden = false; }
    return;
  }
  var form = $('form'), start = $('start'), pick = $('pick'), confirmBox = $('confirm'), sign = $('sign'), cancel = $('cancel');
  var status = $('status'), againRow = $('again-row'), again = $('again'), forget = $('forget'), media = $('media'), out = $('out'), pre = out.querySelector('pre');
  var paidFor = $('for'), keepNote = $('keep'), receiptBox = $('receipt');

  var BASE = 'eip155:8453', BASE_HEX = '0x2105';
  var USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  var DOMAIN = { name: 'USD Coin', version: '2', chainId: 8453 };
  var KEY = 'a402-wallet-pay:' + cfg.slug;
  var REPLAY_MS = 10 * 60 * 1000; // how long the server keeps an answer for a resend
  var CREDIT_MS = 24 * 3600 * 1000; // how long a charged call that failed can be run again (CREDIT_TTL_MS)
  var MAX_SHOWN = 20000;
  var CARD = cfg.card ? ' You do not need a wallet: you can pay by card instead.' : '';
  // Said when this page cannot tell whether money moved: where to look, never a promise.
  var LOOKUP = 'If your wallet shows the payment went out, look its transaction up at ' + location.host + '/refunds, or write to us from ' + location.host + '/support.';
  var OWED = 'the amount is owed back to you and refunded after review.';
  var busy = false, quote = null, wallet = null, pending = null;

  // ---- what is kept while a payment is out ----
  function load() { try { var p = JSON.parse(localStorage.getItem(KEY)); return p && p.header && p.url && p.at ? p : null; } catch (e) { return null; } }
  // Another tab's record is neither written over nor removed.
  function theirs(p) { var k = load(); return !!k && !!p && k.header !== p.header; }
  function keep(p) { pending = p; if (theirs(p)) return; try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) { /* checked by kept() before a payment is sent */ } }
  function drop() { var p = pending; pending = null; if (theirs(p)) return; try { localStorage.removeItem(KEY); } catch (e) { /* nothing kept */ } }
  // Whether sending `p` again can still bring its answer.
  function fresh(p) { var now = Date.now(); return now - p.at < (p.charged ? CREDIT_MS : REPLAY_MS) || now < Number(p.until); }
  // A random mark for the last payment this tool sent from this browser, so a
  // tab whose approval was open meanwhile knows, even once the record is gone.
  function lastSent() { try { return localStorage.getItem(KEY + ':sent'); } catch (e) { return null; } }
  function markSent(id) { try { localStorage.setItem(KEY + ':sent', JSON.stringify({ at: Date.now(), id: id })); } catch (e) { /* checked by kept() */ } }
  // Both are written: a payment this browser cannot remember is not sent.
  function kept(p, id) { var k = load(), m = null; try { m = JSON.parse(lastSent()); } catch (e) { m = null; } return !!k && k.header === p.header && !!m && m.id === id; }
  // What other tools' pages left here and can no longer use.
  function sweep() {
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (k.indexOf('a402-wallet-pay:') !== 0 || k === KEY) return;
        var p = null; try { p = JSON.parse(localStorage.getItem(k)); } catch (e) { p = null; }
        if (!p || !fresh(p)) localStorage.removeItem(k);
      });
    } catch (e) { /* nothing kept */ }
  }
  // Runs `fn(free)` holding this tool's lock across tabs; free is false, at
  // once, when another tab holds it, and null when the lock itself failed.
  async function alone(fn) {
    var ran = false;
    try { await navigator.locks.request(KEY, { ifAvailable: true }, function (l) { ran = true; return fn(!!l); }); }
    catch (e) { if (!ran) await fn(null); }
  }

  // ---- what the person sees ----
  function say(t) { status.textContent = t; }
  function setBusy(b) {
    busy = b;
    [start, sign, again, forget].forEach(function (x) { x.disabled = b; if (b) x.setAttribute('aria-busy', 'true'); else x.removeAttribute('aria-busy'); });
    cancel.disabled = b;
  }
  // The same payment buys the same input only: while it is offered the page
  // shows that input, locked. A payment known not to be taken can be left for
  // a new start; a taken one can be stopped, since its refund needs no record.
  var free = function (p) { return !!p && p.seen === 'free' && !p.charged; };
  function offerAgain(label) {
    var p = label ? pending : null;
    again.textContent = label || ''; againRow.hidden = !label; start.hidden = !!label;
    forget.hidden = !(p && (p.charged || free(p)));
    forget.textContent = free(p) ? 'Start over' : 'Stop and remove it from this browser';
    lock(p);
  }
  function clearAnswer() { out.hidden = true; media.hidden = true; media.textContent = ''; keepNote.hidden = true; receiptBox.hidden = true; }
  // The answer and its receipt are nowhere but on this page: said beside them.
  function showProof(r) {
    keepNote.hidden = false;
    var jws = (r.headers.get('agent402-receipt') || '').trim();
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jws)) return;
    receiptBox.querySelector('pre').textContent = jws; receiptBox.hidden = false;
  }
  function show(text, bad) {
    pre.textContent = text.length > MAX_SHOWN ? text.slice(0, MAX_SHOWN) + '\n...' : text;
    pre.classList.toggle('err', !!bad);
    pre.setAttribute('tabindex', '0');
    pre.setAttribute('aria-label', bad ? 'What the server answered' : 'The answer');
    out.hidden = false;
  }
  function amountText(units) {
    var s = String(units).padStart(7, '0');
    return s.slice(0, -6) + '.' + s.slice(-6).replace(/0{1,4}$/, '');
  }

  // ---- the input ----
  function draw() {
    var host = $('fields'), more = null;
    cfg.fields.forEach(function (f, i) {
      var d = document.createElement('div'); d.className = 'wp-field';
      var id = 'wp-f' + i, l = document.createElement('label'); l.htmlFor = id; l.textContent = f.key + (f.required ? ' (required)' : '');
      var c, v = f.value;
      if (f.choices || f.type === 'boolean') {
        c = document.createElement('select');
        [''].concat(f.choices || ['true', 'false']).forEach(function (o) { var x = document.createElement('option'); x.value = o; x.textContent = o || 'not set'; c.appendChild(x); });
      } else if (f.type === 'json' || (f.type === 'string' && typeof v === 'string' && (v.length > 80 || v.indexOf('\n') >= 0))) c = document.createElement('textarea');
      else { c = document.createElement('input'); c.type = 'text'; if (f.type === 'number' || f.type === 'integer') c.inputMode = 'decimal'; }
      c.id = id; c.name = f.key; c.autocomplete = 'off';
      if (v !== undefined) c.value = typeof v === 'string' ? v : JSON.stringify(v, null, f.type === 'json' ? 1 : 0);
      d.appendChild(l); d.appendChild(c);
      if (f.help) { var h = document.createElement('p'); h.id = id + 'h'; h.textContent = f.help; c.setAttribute('aria-describedby', h.id); d.appendChild(h); }
      f.el = c;
      if (v !== undefined || f.required) host.appendChild(d);
      else {
        if (!more) { more = document.createElement('details'); more.className = 'wp-field'; var s = document.createElement('summary'); s.textContent = 'More options'; more.appendChild(s); }
        more.appendChild(d);
      }
    });
    if (more) host.appendChild(more);
    var box2 = $('inputs');
    if (!cfg.fields.length) box2.hidden = true; else box2.open = true;
  }
  // Put a kept payment's own input in the fields and lock them, or unlock them.
  function lock(p) {
    if (p) {
      var o = {};
      try { if (p.body != null) o = JSON.parse(p.body) || {}; else new URLSearchParams(p.url.split('?')[1] || '').forEach(function (v, k) { o[k] = v; }); } catch (e) { o = {}; }
      cfg.fields.forEach(function (f) { var v = o[f.key]; f.el.value = v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, f.type === 'json' ? 1 : 0); f.el.removeAttribute('aria-invalid'); });
    }
    cfg.fields.forEach(function (f) { if (f.el.tagName === 'SELECT') f.el.disabled = !!p; else f.el.readOnly = !!p; });
    paidFor.hidden = !(p && cfg.fields.length);
  }
  function readInput() {
    var o = {};
    for (var i = 0; i < cfg.fields.length; i++) {
      var f = cfg.fields[i], raw = f.el.value, t = raw.trim(), bad = '';
      f.el.removeAttribute('aria-invalid');
      if (!t) { if (f.required) bad = f.key + ' is required.'; else continue; }
      else if (f.type === 'number' || f.type === 'integer') { var n = Number(t); if (!isFinite(n)) bad = f.key + ' takes a number.'; else o[f.key] = n; }
      else if (f.type === 'boolean') o[f.key] = t === 'true';
      else if (f.type === 'json') { try { o[f.key] = JSON.parse(t); } catch (e) { if (/^[[{"]/.test(t) || (f.value !== undefined && typeof f.value !== 'string')) bad = f.key + ' is not valid JSON.'; else o[f.key] = raw; } }
      else o[f.key] = raw;
      if (bad) { f.el.setAttribute('aria-invalid', 'true'); f.el.focus(); throw stop(bad + ' Nothing was charged.'); }
    }
    return o;
  }
  // The input on the page is still the one the price was read for.
  function sameInput() {
    var q = null;
    try { q = requestOf(readInput()); } catch (e) { q = null; }
    if (q && quote && q.url === quote.q.url && q.body === quote.q.body) return;
    unquote();
    throw stop('Your input changed after the price was read, so nothing was sent and nothing was charged. Press the button again to read the price for the new input.');
  }
  function unquote() { quote = null; confirmBox.hidden = true; start.hidden = false; }
  function stop(message) { var e = new Error(message); e.said = true; return e; }

  function requestOf(input) {
    var q = { url: cfg.path, method: cfg.method, body: null };
    if (cfg.method === 'GET') {
      var s = new URLSearchParams(Object.keys(input).map(function (k) { return [k, typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k])]; })).toString();
      if (s) q.url += '?' + s;
    } else q.body = JSON.stringify(input);
    return q;
  }
  function send(q, header) {
    var h = { accept: 'application/json' };
    if (q.body != null) h['content-type'] = 'application/json';
    if (cfg.prefer) h.prefer = cfg.prefer;
    if (header) h['payment-signature'] = header;
    return fetch(q.url, { method: q.method, headers: h, body: q.body == null ? undefined : q.body, cache: 'no-store' });
  }
  function fromB64(h) {
    if (!h) return null;
    try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(h), function (c) { return c.charCodeAt(0); }))); } catch (e) { return null; }
  }
  function toB64(o) {
    var b = new TextEncoder().encode(JSON.stringify(o)), s = '';
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  }

  // ---- the wallet ----
  var found = [];
  window.addEventListener('eip6963:announceProvider', function (e) {
    var d = e && e.detail;
    if (d && d.provider && typeof d.provider.request === 'function' && !found.some(function (w) { return w.provider === d.provider || (d.info && w.id === d.info.uuid); })) {
      found.push({ id: d.info && d.info.uuid, name: String((d.info && d.info.name) || 'Browser wallet').slice(0, 40), provider: d.provider });
    }
  });
  function wallets() {
    try { window.dispatchEvent(new Event('eip6963:requestProvider')); } catch (e) { /* the older way below */ }
    if (found.length) return found;
    return window.ethereum && typeof window.ethereum.request === 'function' ? [{ name: 'Browser wallet', provider: window.ethereum }] : [];
  }
  function choose(list) {
    if (list.length === 1) return Promise.resolve(list[0]);
    return new Promise(function (res) {
      pick.textContent = '';
      list.forEach(function (w) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-secondary'; b.textContent = w.name;
        b.addEventListener('click', function () { pick.hidden = true; res(w); });
        pick.appendChild(b);
      });
      pick.hidden = false; say('Choose the wallet to pay with.'); pick.firstChild.focus();
    });
  }
  var refusedByPerson = function (e) { return !!e && (e.code === 4001 || e.code === 'ACTION_REJECTED' || (e.data && e.data.originalError && e.data.originalError.code === 4001)); };
  function ask(method, params) { return wallet.provider.request(params ? { method: method, params: params } : { method: method }); }
  async function onBase() { return Number(await ask('eth_chainId')) === 8453; }
  async function toBase() {
    if (await onBase()) return;
    say('Your wallet is on another network. Approve the switch to Base in your wallet.');
    try { await ask('wallet_switchEthereumChain', [{ chainId: BASE_HEX }]); }
    catch (e) {
      if (refusedByPerson(e)) throw stop('Your wallet stayed on another network, so nothing was signed and nothing was charged. This payment is made on Base.');
      throw stop('Your wallet could not switch to Base. Add the Base network in your wallet, then try again. Nothing was charged.');
    }
    if (!(await onBase())) throw stop('Your wallet is still on another network, so nothing was signed and nothing was charged. Switch it to Base, then try again.');
  }

  // ---- 1: the price ----
  async function getQuote() {
    var q = requestOf(readInput());
    say('Reading the price');
    var r = await send(q);
    if (r.status !== 402) {
      if (r.ok) { await answer(r); say('This call was free. Nothing was charged.'); return null; }
      var b = await bodyOf(r);
      show(b.text, true);
      var told = b.json && (b.json.message || b.json.error || b.json.hint);
      // Only these answers are about the input; any other (a region, a limit) is not.
      var input = r.status === 400 || r.status === 404 || r.status === 413 || r.status === 422;
      throw stop(told ? (input ? 'The tool refused this input: ' : 'The server did not take this call: ') + String(told).slice(0, 300) + (/nothing was charged/i.test(told) ? '' : ' Nothing was charged.') : 'The tool answered HTTP ' + r.status + ' before any payment. Nothing was charged.');
    }
    var body = fromB64(r.headers.get('payment-required'));
    if (!body) { try { body = await r.json(); } catch (e) { body = null; } }
    var a = body && Array.isArray(body.accepts) ? body.accepts.filter(function (x) {
      return x && x.scheme === 'exact' && x.network === BASE && String(x.asset).toLowerCase() === USDC && /^[1-9]\d{0,14}$/.test(String(x.amount)) && /^0x[0-9a-fA-F]{40}$/.test(String(x.payTo));
    })[0] : null;
    if (!a) throw stop('This call cannot be paid with USDC on Base right now. Nothing was charged.' + CARD);
    // The server's clock, so a wrong clock on this device does not spoil the payment's dates.
    var d = Date.parse(r.headers.get('date') || '');
    return { q: q, accept: a, resource: body.resource, skew: isFinite(d) ? d - Date.now() : 0 };
  }
  async function begin() {
    if (busy) return;
    setBusy(true); clearAnswer(); confirmBox.hidden = true; quote = null;
    try {
      // A payment another tab of this page has out is finished first.
      var p = load();
      if (p) { pending = p; resume(); return; }
      var list = wallets();
      if (!list.length) throw stop('No browser wallet was found.' + CARD + ' On a phone, open this page in the browser inside your wallet app.');
      quote = await getQuote();
      if (!quote) return;
      wallet = await choose(list);
      var a = quote.accept;
      $('amount').textContent = amountText(a.amount) + ' USDC';
      $('asset').textContent = a.asset;
      $('payto').textContent = a.payTo;
      sign.textContent = 'Sign and pay ' + amountText(a.amount) + ' USDC';
      confirmBox.hidden = false; start.hidden = true;
      say(''); $('confirm-h').focus();
    } catch (e) { say(e && e.said ? e.message : 'The price could not be read. Nothing was charged. Check your connection and try again.'); }
    finally { setBusy(false); }
  }

  // ---- 2: the signature ----
  async function signAndPay() {
    if (busy || !quote || !wallet) return;
    setBusy(true);
    var a = quote.accept, now, auth, sig, before;
    try {
      sameInput();
      say('Open your wallet to connect');
      var from = String((await ask('eth_requestAccounts') || [])[0] || '');
      if (!/^0x[0-9a-fA-F]{40}$/.test(from)) throw stop('Your wallet shared no address. Nothing was charged.');
      await toBase();
      var held = null;
      try { held = BigInt(await ask('eth_call', [{ to: a.asset, data: '0x70a08231' + from.slice(2).toLowerCase().padStart(64, '0') }, 'latest'])); } catch (e) { held = null; /* unread: the server checks it before it takes a payment */ }
      if (held !== null && held < BigInt(a.amount)) throw stop('This wallet holds ' + amountText(held) + ' USDC on Base, and the call costs ' + amountText(a.amount) + '. Nothing was signed and nothing was charged.' + CARD);
      if (load()) throw stop('A payment for this tool is already on its way in another tab. Finish it there, or reload this page. Nothing new was signed.');
      sameInput();
      var free = null;
      await alone(function (f) { free = f; });
      if (free === null) throw stop('Your browser could not check for other open tabs. Nothing was signed and nothing was charged. Try again.');
      if (!free) throw stop('Another tab of this tool still has a call open. Close that tab or wait for its answer, then try again. Nothing was signed and nothing was charged.');
      before = lastSent();
      now = Math.floor((Date.now() + quote.skew) / 1000);
      auth = {
        from: from, to: a.payTo, value: String(a.amount),
        validAfter: String(now - 600), validBefore: String(now + (Number(a.maxTimeoutSeconds) || 300)),
        nonce: '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)), function (b) { return b.toString(16).padStart(2, '0'); }).join(''),
      };
      var F = function (n, t) { return { name: n, type: t }; };
      say('Approve the payment of ' + amountText(a.amount) + ' USDC from ' + from.slice(0, 6) + '...' + from.slice(-4) + ' in your wallet');
      sig = await ask('eth_signTypedData_v4', [from, JSON.stringify({
        types: {
          EIP712Domain: [F('name', 'string'), F('version', 'string'), F('chainId', 'uint256'), F('verifyingContract', 'address')],
          TransferWithAuthorization: [F('from', 'address'), F('to', 'address'), F('value', 'uint256'), F('validAfter', 'uint256'), F('validBefore', 'uint256'), F('nonce', 'bytes32')],
        },
        primaryType: 'TransferWithAuthorization',
        domain: { name: DOMAIN.name, version: DOMAIN.version, chainId: DOMAIN.chainId, verifyingContract: a.asset },
        message: auth,
      })]);
      if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]+$/.test(sig)) throw stop('Your wallet returned no signature. Nothing was charged.');
      // A wallet switched to another account meanwhile may have signed as that
      // one. (A signature that is not the payer's own is refused uncharged by
      // the server's check: the token itself takes no other.)
      var accounts = null;
      try { accounts = await ask('eth_accounts'); } catch (e) { accounts = null; }
      if (Array.isArray(accounts) && accounts.length && !accounts.some(function (x) { return String(x).toLowerCase() === from.toLowerCase(); })) throw stop('Your wallet changed to another account while this approval was open, so the payment was not sent. Nothing was charged. Try again.');
      sameInput();
    } catch (e) {
      setBusy(false);
      say(e && e.said ? e.message : refusedByPerson(e) ? 'You declined in your wallet. Nothing was charged.' : e && e.code === -32002 ? 'Your wallet already has a request waiting. Open it to answer. Nothing was charged.' : 'Your wallet did not sign. Nothing was charged.');
      if (confirmBox.hidden && !box.contains(document.activeElement)) start.focus();
      return;
    }
    var p = {
      at: Date.now(), until: Number(auth.validBefore) * 1000 - quote.skew, amount: String(a.amount), url: quote.q.url, method: quote.q.method, body: quote.q.body,
      header: toB64({ x402Version: 2, resource: quote.resource, accepted: a, payload: { signature: sig, authorization: auth } }),
    };
    // Checked, kept and sent as one step: held until the answer is read, so no
    // other tab can send a second payment between the check and the record.
    await alone(async function (free) {
      var sent = lastSent(), id = Math.random().toString(36).slice(2);
      if (free === null) { unquote(); setBusy(false); say('Your browser could not check for other open tabs, so the payment was not sent. Nothing was charged. Try again.'); return; }
      if (!free || load() || (sent && sent !== before)) {
        unquote(); setBusy(false);
        say('Another tab sent a payment for this tool while this approval was open, so this one was not sent and is not charged. The other tab has the answer.');
        return;
      }
      if (Date.now() > p.until - 30000) { setBusy(false); say('The approval took too long, so the payment was not sent. Nothing was charged. Try again.'); return; }
      markSent(id); keep(p);
      if (!kept(p, id)) {
        drop(); unquote(); setBusy(false);
        say('Your browser could not keep a record of the payment, so it was not sent. Nothing was charged. Its storage for this site may be full.');
        return;
      }
      confirmBox.hidden = true; quote = null;
      await deliver(true);
    });
  }

  // ---- 3: the call, and the same payment again when it is needed ----
  async function bodyOf(r) {
    var text = '', json = null;
    try { text = await r.text(); } catch (e) { text = ''; }
    try { json = JSON.parse(text); } catch (e) { json = null; }
    return { text: json ? JSON.stringify(json, null, 2) : text.slice(0, 2000) || 'HTTP ' + r.status, json: json && typeof json === 'object' ? json : null };
  }
  async function answer(r) {
    var ct = (r.headers.get('content-type') || '').split(';')[0].trim();
    if (/json/i.test(ct)) { show(JSON.stringify(await r.json(), null, 2)); return; }
    if (/^text\/|xml|javascript/i.test(ct)) { show(await r.text()); return; }
    var blob = await r.blob();
    var url = await new Promise(function (res, rej) { var f = new FileReader(); f.onload = function () { res(String(f.result)); }; f.onerror = rej; f.readAsDataURL(blob); });
    media.textContent = '';
    if (/^image\/(png|jpeg|webp|gif|avif)$/i.test(ct)) { var im = document.createElement('img'); im.alt = 'The answer'; im.src = url; media.appendChild(im); }
    var p = document.createElement('p'), l = document.createElement('a');
    l.href = url; l.download = cfg.slug + '.' + (ct.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, ''); l.textContent = 'Save the file (' + blob.size + ' bytes)';
    p.appendChild(l); media.appendChild(p); media.hidden = false;
  }
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  // `first`: the payment has never been sent. On any later send, only an
  // answer that says so settles whether the earlier one was charged.
  async function deliver(first) {
    if (!pending) { setBusy(false); return; }
    setBusy(true); offerAgain(''); start.hidden = true; clearAnswer();
    var p = pending, cost = amountText(p.amount) + ' USDC';
    var clean = first === true || p.seen === 'free', failed = 0;
    p.seen = 'sent'; keep(p);
    try {
      say(first === true ? 'Payment signed. Calling the tool; keep this page open.' : 'Asking for the answer with the same payment.');
      var r = null, began = Date.now();
      for (;;) {
        r = await send(p, p.header);
        // This same payment is already being answered: wait for that answer.
        if (r.status !== 409 || Date.now() - began > REPLAY_MS) break;
        var c = await r.clone().json().catch(function () { return null; });
        if (!c || c.error !== 'idempotent_request_in_flight') break;
        say('Your call is still running. Waiting for its answer.');
        await wait(Math.min(10, Math.max(2, Number(r.headers.get('retry-after')) || 2)) * 1000);
      }
      var receipt = fromB64(r.headers.get('payment-response')), took = !!receipt && receipt.success === true;
      if (r.ok) {
        await answer(r); showProof(r);
        drop(); start.hidden = false;
        say((took || r.headers.get('x-idempotent-replay') === 'true' ? 'Paid ' + cost + '.' : 'The server reported no charge for this call.')
          + (r.status === 202 ? ' The tool is still working; its answer below says where the result will be.' : ' The answer is below.')
          + (took && /^0x[0-9a-f]{64}$/i.test(String(receipt.transaction)) ? ' Transaction ' + receipt.transaction : ''));
        return;
      }
      var b = await bodyOf(r), j = b.json || {}, why = String(j.reason || (receipt && receipt.errorReason) || '');
      // Ours: an answer this server wrote. A proxy's page or error in between says nothing about the money.
      // The host's edge writes {"status":"error"} with no `error` of ours.
      var ours = !!b.json && !(j.status === 'error' && !j.error) && (r.status < 500 || j.charged === false || !!j.errorCode);
      // An error page is not an answer: its markup is never shown.
      if (b.json || !/html|xml/i.test(r.headers.get('content-type') || '') && !/^\s*</.test(b.text)) show(b.text, true);
      if (/unconfirmed/.test(why)) {
        say('The payment was sent but is not confirmed, so we cannot say yet whether ' + cost + ' was taken. If it was, it is owed back to you and refunded after review. Do not pay again yet; check with the same payment first.');
        offerAgain('Check again with the same payment');
      } else if (/settled.refund.owed|resend_limit_reached/.test(why + ' ' + j.error)) {
        drop(); start.hidden = false;
        say('The call failed after ' + cost + ' was taken. T' + OWED.slice(1));
      } else if (j.error === 'idempotent_request_in_flight') {
        throw new Error('still running');
      } else if (took || j.charged === true) {
        p.charged = true; keep(p);
        say('The call failed after ' + cost + ' was taken. Try again with the same payment at no further charge, or leave it: ' + OWED);
        offerAgain('Try again with the same payment');
      } else if (!ours) {
        failed = r.status;
        throw new Error('no answer from the tool');
      } else if (!clean && (r.status >= 500 || r.status === 429)) {
        say('The server could not answer yet, so we still cannot say whether ' + cost + ' was taken. Try again in a minute with the same payment: it cannot be charged twice.');
        offerAgain('Get the answer');
      } else if (!clean && r.status === 409) {
        // The server ends a call whose reader left before the payment settled,
        // uncharged, and closes that payment; one that settled is answered above.
        drop(); start.hidden = false;
        say('The call stopped when this page lost its connection, so there is no answer to fetch. A call that stops before its payment settles is not charged. ' + LOOKUP);
      } else if (!clean) {
        drop(); start.hidden = false;
        say('The server did not take the same payment again, so there is no answer to fetch. ' + LOOKUP);
      } else if (r.status >= 500 && Date.now() < p.until - 30000) {
        p.seen = 'free'; keep(p);
        say('The call failed. You were not charged. Try again with the same payment for the input shown, or start over to change it.');
        offerAgain('Try again with the same payment');
      } else if (r.status === 400 || r.status === 404 || r.status === 413 || r.status === 422) {
        drop(); start.hidden = false;
        say('The tool refused this input. You were not charged. Change it and try again.');
      } else {
        // Card is named for a money reason only, never to a region or a wallet that was refused.
        drop(); start.hidden = false;
        say('The payment was not accepted. You were not charged.' + (r.status === 402 && /insufficient|quota/.test(why) ? CARD : ''));
      }
    } catch (e) {
      // No answer reached this page: the call may have run and been charged.
      var lost = failed >= 500 ? 'The server failed (HTTP ' + failed + ') before it gave an answer' : failed ? 'The server gave no usable answer (HTTP ' + failed + ')' : 'The connection was lost before the answer arrived';
      say(p.charged ? lost + '. ' + cost + ' was taken once and nothing more can be. Try again with the same payment.' : lost + ', so we cannot say whether ' + cost + ' was taken. Get the answer with the same payment: it cannot be charged twice.');
      offerAgain('Get the answer');
    } finally { setBusy(false); }
  }

  // A payment this browser still holds: after a closed page, or another tab.
  function resume() {
    var p = pending, cost = amountText(p.amount) + ' USDC', at = new Date(p.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setBusy(false); confirmBox.hidden = true;
    if (fresh(p)) {
      say(free(p) ? 'A call signed here at ' + at + ' failed. You were not charged. Try again with the same payment for the input shown, or start over to change it.'
        : p.charged ? 'A call paid here at ' + at + ' failed after ' + cost + ' was taken. Try again with the same payment at no further charge, or leave it: ' + OWED
        : 'A payment of ' + cost + ' signed here at ' + at + ' for the input shown has no answer on this page yet. Get it with the same payment: it cannot be charged twice.');
      offerAgain(p.charged || free(p) ? 'Try again with the same payment' : 'Get the answer');
    } else {
      drop(); offerAgain('');
      say('A payment of ' + cost + ' signed here at ' + at + ' never got its answer on this page, and it is too late to fetch it. ' + LOOKUP);
    }
  }

  draw();
  form.addEventListener('submit', function (e) { e.preventDefault(); begin(); });
  form.addEventListener('input', function () {
    if (busy || !quote) return;
    unquote(); say('Your input changed. Press the button to read the price for it. Nothing was charged.');
  });
  sign.addEventListener('click', signAndPay);
  again.addEventListener('click', function () { if (busy || !pending) return; if (fresh(pending)) deliver(); else resume(); });
  // Offered only for a payment known to be charged (its refund does not need
  // this record) or known not to be: never while that is open.
  forget.addEventListener('click', function () {
    if (busy || !pending || !(pending.charged || free(pending))) return;
    var uncharged = free(pending);
    drop(); offerAgain(''); clearAnswer();
    if (uncharged) { say('Nothing was charged, and that payment will not be sent again. Change your input if you like, then pay for a new call.'); start.focus(); return; }
    say('Removed from this browser, so the free retry is gone. T' + OWED.slice(1)); start.focus();
  });
  cancel.addEventListener('click', function () { if (busy) return; unquote(); say('Cancelled. Nothing was charged.'); start.focus(); });
  box.hidden = false;
  wallets();
  sweep();
  pending = load();
  if (pending) resume();
})();
