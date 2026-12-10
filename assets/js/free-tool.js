/* The free tool pages (src/free-tool-pages.js). One script for every page:
   the page's ft-config island names the tool, how it runs and how its
   answer is drawn. Every value from a tool, a token or a pasted answer is
   set with textContent; nothing here writes HTML from a string. */
(function(){
  var cfgEl=document.getElementById('ft-config');
  if(!cfgEl)return;
  var cfg={};
  try{cfg=JSON.parse(cfgEl.textContent)||{}}catch(e){return}
  var form=document.getElementById('ftForm');
  var out=document.getElementById('ftOut');
  var statusEl=document.getElementById('ftStatus');
  var runBtn=document.getElementById('ftRun');
  if(!form||!out)return;

  function el(tag,cls,text){
    var n=document.createElement(tag);
    if(cls)n.className=cls;
    if(text!==undefined&&text!==null)n.textContent=String(text);
    return n;
  }
  function clear(n){while(n.firstChild)n.removeChild(n.firstChild)}
  function status(text,bad){
    if(!statusEl)return;
    statusEl.textContent=text||'';
    statusEl.className='ft-status'+(bad?' ft-bad':'');
  }
  function bind(){try{if(window.a402BindWidows)window.a402BindWidows(out)}catch(e){}}
  function num(v,d){
    var n=Number(v);
    if(!isFinite(n))return String(v);
    return n.toLocaleString('en-US',{minimumFractionDigits:d||0,maximumFractionDigits:d===undefined?6:d});
  }
  function facts(pairs){
    var dl=el('dl','ft-facts');
    pairs.forEach(function(p){
      var d=el('div');
      d.appendChild(el('dt',null,p[0]));
      d.appendChild(el('dd',null,p[1]));
      dl.appendChild(d);
    });
    return dl;
  }
  function table(heads,rows,numCols){
    var wrap=el('div','ft-tw');
    wrap.setAttribute('role','region');
    wrap.setAttribute('tabindex','0');
    var t=el('table','ft-table');
    var thead=el('thead'),tr=el('tr');
    heads.forEach(function(h,i){var th=el('th',numCols&&numCols[i]?'ft-num':null,h);th.scope='col';tr.appendChild(th)});
    thead.appendChild(tr);t.appendChild(thead);
    var tb=el('tbody');
    rows.forEach(function(r){
      var row=el('tr');
      r.forEach(function(c,i){row.appendChild(el('td',numCols&&numCols[i]?'ft-num':null,c))});
      tb.appendChild(row);
    });
    t.appendChild(tb);wrap.appendChild(t);
    return wrap;
  }
  function codeBlock(text,label){
    var box=el('div','ml-code'+(label?' ml-code-labeled':''));
    if(label){box.setAttribute('data-name',label);var h=el('div','ml-code-head');h.appendChild(el('span',null,label));box.appendChild(h)}
    box.appendChild(el('pre',null,text));
    return box;
  }
  function rawJson(body){
    var d=el('details','ft-raw');
    d.appendChild(el('summary',null,'The answer as JSON'));
    d.appendChild(codeBlock(JSON.stringify(body,null,2)));
    return d;
  }
  function showError(msg){
    clear(out);
    var p=el('p','ft-empty ft-bad-text',msg);
    out.appendChild(p);
    status('',false);
    bind();
  }

  /* ---- readers: the form's values, typed ---- */
  function readForm(){
    var params={};
    var inputs=form.querySelectorAll('[data-key]');
    for(var i=0;i<inputs.length;i++){
      var n=inputs[i],k=n.getAttribute('data-key'),tp=n.getAttribute('data-type');
      if(tp==='boolean'){params[k]=!!n.checked;continue}
      var v=String(n.value||'').trim();
      if(v==='')continue;
      if(tp==='number'){
        var x=Number(v);
        if(!isFinite(x))throw new Error('"'+(n.labels&&n.labels[0]?n.labels[0].textContent:k)+'" must be a number');
        var sc=n.getAttribute('data-scale');
        if(sc)x=Math.round(x*Number(sc)*1e10)/1e10;
        params[k]=x;
      }else params[k]=v;
    }
    var fixed=cfg.fixed||{};
    Object.keys(fixed).forEach(function(k){params[k]=fixed[k]});
    return params;
  }
  /* A link may prefill the fields the page names in cfg.query (never a
     credential field); with one present, the page runs on load. */
  function prefill(){
    var q=cfg.query||[];
    if(!q.length)return false;
    var sp;try{sp=new URLSearchParams(location.search)}catch(e){return false}
    var any=false;
    q.forEach(function(k){
      if(!sp.has(k))return;
      var n=form.querySelector('[data-key="'+k+'"]');
      if(!n)return;
      var v=String(sp.get(k)).slice(0,40);
      if(n.getAttribute('data-scale')&&isFinite(Number(v)))v=String(Math.round(Number(v)/Number(n.getAttribute('data-scale'))*1e8)/1e8);
      n.value=v;any=true;
    });
    if(any){
      /* the other fields keep their examples only when the link names none of them */
      q.forEach(function(k){if(!sp.has(k)){var n=form.querySelector('[data-key="'+k+'"]');if(n&&n.tagName==='INPUT')n.value=''}});
    }
    return any;
  }

  /* ---- proof of work: the flow /api/pow documents ---- */
  function sha256(msg){return crypto.subtle.digest('SHA-256',new TextEncoder().encode(msg)).then(function(b){return new Uint8Array(b)})}
  function zeroBits(buf){var n=0;for(var i=0;i<buf.length;i++){var b=buf[i];if(b===0){n+=8;continue}n+=Math.clz32(b)-24;break}return n}
  function solve(challenge,difficulty){
    var nonce=0;
    function step(){
      var batch=[];
      for(var i=0;i<400;i++)batch.push(nonce+i);
      return Promise.all(batch.map(function(nn){return sha256(challenge+':'+nn)})).then(function(hs){
        for(var j=0;j<hs.length;j++)if(zeroBits(hs[j])>=difficulty)return batch[j];
        nonce+=batch.length;
        return new Promise(function(r){setTimeout(r,0)}).then(step);
      });
    }
    return step();
  }
  function callRoute(params){
    status('Solving the proof of work...');
    return fetch('/api/pow/challenge?slug='+encodeURIComponent(cfg.slug)).then(function(r){
      if(!r.ok)throw new Error('The challenge could not be fetched ('+r.status+'). Try again.');
      return r.json();
    }).then(function(c){
      return solve(c.challenge,c.difficulty).then(function(nonce){
        status('Running...');
        var headers={'X-Pow-Solution':c.token+':'+nonce};
        if(cfg.method==='GET'){
          var qs=new URLSearchParams();
          Object.keys(params).forEach(function(k){qs.set(k,String(params[k]))});
          return fetch(cfg.path+'?'+qs.toString(),{headers:headers});
        }
        headers['Content-Type']='application/json';
        return fetch(cfg.path,{method:'POST',headers:headers,body:JSON.stringify(params)});
      });
    }).then(function(r){
      return r.json().catch(function(){return {}}).then(function(body){
        if(!r.ok){var m=body&&(body.error||body.hint||body.message);throw new Error(m?String(m):'The tool answered '+r.status+'.')}
        return body;
      });
    });
  }

  /* ---- renderers, one per page ---- */
  var R={};
  R.aqi=function(b){
    clear(out);
    var big=el('div','ft-big');
    big.appendChild(el('span','ft-big-n',b.aqi));
    big.appendChild(el('span','ft-big-l',b.category));
    var dom=(b.pollutants||[]).filter(function(p){return p.pollutant===b.dominantPollutant})[0];
    big.appendChild(el('span','ft-big-s','Set by '+(dom?dom.name:b.dominantPollutant)+'.'));
    out.appendChild(big);
    out.appendChild(table(['Pollutant','Concentration','Averaging','AQI','Category'],(b.pollutants||[]).map(function(p){
      return [p.name,num(p.concentration)+' '+p.unit,p.averaging,String(p.aqi),p.category+(p.beyondScale?' (beyond the scale)':'')];
    }),[false,true,false,true,false]));
    if(b.scale)out.appendChild(el('p','ft-note',b.scale+'.'));
    out.appendChild(rawJson(b));
  };
  R.amortization=function(b){
    clear(out);
    out.appendChild(facts([['Payment',num(b.payment,2)],['Total interest',num(b.totalInterest,2)],['Total paid',num(b.totalPaid,2)],['Payments',num(b.periods,0)]]));
    out.appendChild(el('h2','ft-h2','Schedule'));
    out.appendChild(table(['Period','Payment','Interest','Principal','Balance'],(b.schedule||[]).map(function(r){
      return [String(r.period),num(r.payment,2),num(r.interest,2),num(r.principal,2),num(r.balance,2)];
    }),[true,true,true,true,true]));
    out.appendChild(rawJson(b));
  };
  R.json=function(b){
    clear(out);
    if(b.valid===false){
      out.appendChild(el('p','ft-empty ft-bad-text','Not valid JSON: '+(b.error||'parsing stopped')+(b.position!=null?' (position '+b.position+')':'')));
      out.appendChild(rawJson(b));return;
    }
    out.appendChild(el('p','ft-note ft-ok-text','Valid JSON.'));
    out.appendChild(codeBlock(typeof b.formatted==='string'?b.formatted:JSON.stringify(b,null,2),'Formatted'));
    out.appendChild(rawJson(b));
  };

  /* jwt-decode's answer, built in the page (the same fields as the route) */
  function b64urlBytes(seg){
    var s=String(seg).replace(/-/g,'+').replace(/_/g,'/');
    while(s.length%4)s+='=';
    var bin=atob(s),a=new Uint8Array(bin.length);
    for(var i=0;i<bin.length;i++)a[i]=bin.charCodeAt(i);
    return a;
  }
  function decodeJwt(token){
    token=String(token||'').trim();
    if(!token)throw new Error('Paste a token.');
    if(token.length>16384)throw new Error('The token is longer than 16,384 characters.');
    var parts=token.split('.');
    if(parts.length<2)throw new Error('Not a JWT: a token has at least two parts separated by dots.');
    function asJson(seg){try{return JSON.parse(new TextDecoder().decode(b64urlBytes(seg)))}catch(e){return undefined}}
    var header=asJson(parts[0]);
    if(!header||typeof header!=='object')throw new Error('The first part is not base64url JSON, so this is not a JWT.');
    if(parts.length===5||typeof header.enc==='string'){
      return {header:header,payload:null,encrypted:true,segments:parts.length,verified:false,expired:null,expiresInSeconds:null,note:'JWE: the payload is encrypted and cannot be read without the key; only the header is decoded.'};
    }
    var payload=asJson(parts[1]),payloadRaw;
    if(payload===undefined||payload===null||typeof payload!=='object'){
      var bytes;try{bytes=b64urlBytes(parts[1])}catch(e){bytes=new Uint8Array(0)}
      var text=new TextDecoder().decode(bytes);
      payloadRaw=/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)?text:parts[1];
      payload=null;
    }
    var now=Math.floor(Date.now()/1000);
    var exp=payload&&typeof payload.exp==='number'?payload.exp:null;
    var o={header:header,payload:payload};
    if(payloadRaw!==undefined){o.payloadRaw=payloadRaw;o.note='The payload is not a JSON claims set; payloadRaw carries it as text or base64url.'}
    o.signaturePresent=parts.length===3&&parts[2].length>0;
    o.verified=false;
    o.expired=exp!==null?exp<now:null;
    o.expiresInSeconds=exp!==null?exp-now:null;
    return o;
  }
  function when(sec){
    if(typeof sec!=='number'||!isFinite(sec))return null;
    try{return new Date(sec*1000).toISOString().replace('T',' ').replace(/\.\d+Z$/,' UTC')}catch(e){return null}
  }
  R.jwt=function(b){
    clear(out);
    var p=b.payload||{};
    var pairs=[['Algorithm',b.header&&b.header.alg?String(b.header.alg):'none named']];
    if(b.encrypted)pairs.push(['Payload','encrypted']);
    else pairs.push(['Expired',b.expired===null?'no expiry claim':(b.expired?'yes':'no')]);
    if(when(p.exp))pairs.push(['Expires',when(p.exp)]);
    if(when(p.iat))pairs.push(['Issued',when(p.iat)]);
    if(p.sub!==undefined)pairs.push(['Subject',String(p.sub)]);
    if(p.iss!==undefined)pairs.push(['Issuer',String(p.iss)]);
    out.appendChild(facts(pairs));
    out.appendChild(el('p','ft-note','Decoded only: the signature is '+(b.signaturePresent?'present and ':'')+'not checked.'+(b.note?' '+b.note:'')));
    out.appendChild(codeBlock(JSON.stringify(b.header,null,2),'Header'));
    if(b.payload)out.appendChild(codeBlock(JSON.stringify(b.payload,null,2),'Claims'));
    else if(b.payloadRaw!==undefined)out.appendChild(codeBlock(String(b.payloadRaw),'Payload'));
  };

  /* ---- x402: read a 402 the browser fetched, or a pasted one ---- */
  var CHAINS=cfg.chains||{};
  function b64Json(s){
    var t=String(s||'').trim();
    try{return JSON.parse(new TextDecoder().decode(b64urlBytes(t)))}catch(e){return null}
  }
  function headerOf(text,name){
    var re=new RegExp('^\\s*'+name+'\\s*:\\s*(.+)$','im');
    var m=re.exec(text);return m?m[1].trim():null;
  }
  /* What a 402 offers, from its PAYMENT-REQUIRED header, its JSON body or a
     pasted answer: { version, accepts, resource, mpp, error } */
  function readOffer(opts){
    var o={version:null,accepts:null,resource:null,mpp:null,error:null};
    var hdr=opts.header?b64Json(opts.header):null;
    if(hdr&&Array.isArray(hdr.accepts)){o.version=hdr.x402Version||null;o.accepts=hdr.accepts;o.resource=hdr.resource||null;o.error=hdr.error||null}
    var body=opts.body;
    if(!o.accepts&&body&&Array.isArray(body.accepts)&&body.accepts.length){o.version=body.x402Version||null;o.accepts=body.accepts;o.resource=body.resource||null;o.error=body.error||null}
    if(opts.wwwAuth&&/^\s*Payment\b/i.test(opts.wwwAuth))o.mpp=opts.wwwAuth.slice(0,400);
    return o;
  }
  function parsePasted(text){
    text=String(text||'').trim();
    if(!text)throw new Error('Paste a 402 answer: the PAYMENT-REQUIRED header, the whole response or its JSON body.');
    var header=headerOf(text,'payment-required');
    var www=headerOf(text,'www-authenticate');
    var body=null;
    var brace=text.indexOf('{');
    if(brace>=0){try{body=JSON.parse(text.slice(brace))}catch(e){body=null}}
    if(!header&&!body&&/^[A-Za-z0-9+/_=-]+$/.test(text))header=text;
    var o=readOffer({header:header,body:body,wwwAuth:www});
    if(!o.accepts&&!o.mpp)throw new Error('No x402 offer found: no PAYMENT-REQUIRED header, no JSON body with accepts and no MPP challenge.');
    return o;
  }
  function chainName(net){return CHAINS[net]||null}
  function amountText(a){
    var raw=a.amount!=null?a.amount:a.maxAmountRequired;
    if(raw==null)return 'not stated';
    var extra=a.extra||{};
    var dec=typeof extra.decimals==='number'?extra.decimals:(/usd/i.test(String(extra.name||''))?6:null);
    var s=String(raw);
    if(dec!==null&&/^\d+$/.test(s)){
      var v=Number(s)/Math.pow(10,dec);
      return v.toLocaleString('en-US',{maximumFractionDigits:dec})+' '+(extra.name?String(extra.name):'')+' ('+s+' base units)';
    }
    return s+' base units';
  }
  function renderOffer(o,src){
    clear(out);
    if(!o.accepts&&!o.mpp){showError(src.status?'The endpoint answered '+src.status+', not a 402 with an x402 offer.':'No x402 offer found.');return}
    var pairs=[];
    if(src.status)pairs.push(['Status',String(src.status)]);
    pairs.push(['x402 version',o.version!=null?String(o.version):(o.accepts?'1 (offer in the body)':'none')]);
    pairs.push(['Options',o.accepts?String(o.accepts.length):'0']);
    pairs.push(['MPP challenge',o.mpp?'yes':'no']);
    var nets=[];
    (o.accepts||[]).forEach(function(a){var n=chainName(a.network)||a.network;if(n&&nets.indexOf(n)<0)nets.push(n)});
    if(nets.length)pairs.push(['Networks',nets.join(', ')]);
    out.appendChild(facts(pairs));
    if(o.resource&&(o.resource.description||o.resource.url)){
      out.appendChild(el('p','ft-note',(o.resource.description?String(o.resource.description).slice(0,300):'')+(o.resource.url?' '+String(o.resource.url).slice(0,300):'')));
    }
    if(o.accepts&&o.accepts.length){
      out.appendChild(el('h2','ft-h2','What it accepts'));
      out.appendChild(table(['Scheme','Network','Amount','Pay to','Valid for'],o.accepts.map(function(a){
        var net=chainName(a.network);
        return [String(a.scheme||''),net?net+' ('+a.network+')':String(a.network||''),amountText(a),String(a.payTo||''),a.maxTimeoutSeconds!=null?a.maxTimeoutSeconds+' s':'not stated'];
      }),[false,false,false,false,true]));
    }
    if(o.mpp)out.appendChild(codeBlock(o.mpp,'WWW-Authenticate'));
    if(o.error)out.appendChild(el('p','ft-note','The server says: '+String(o.error).slice(0,300)));
    out.appendChild(rawJson({x402Version:o.version,resource:o.resource,accepts:o.accepts}));
  }
  function curlFor(url,method){
    var q=String(url).replace(/'/g,"'\\''");
    return 'curl -si -X '+method+" '"+q+"'"+(method==='POST'?" -H 'content-type: application/json' -d '{}'":'');
  }
  function probe(url,method){
    var u;
    try{u=new URL(url)}catch(e){throw new Error('Enter a full address that starts with https://.')}
    if(u.protocol!=='https:'&&u.origin!==location.origin)throw new Error('The address must start with https://.');
    status('Requesting...');
    var init={method:method,headers:{'Accept':'application/json'},credentials:'omit',redirect:'follow'};
    if(method==='POST'){init.headers['Content-Type']='application/json';init.body='{}'}
    return fetch(u.href,init).then(function(r){
      return r.text().then(function(t){
        var body=null;try{body=t?JSON.parse(t):null}catch(e){body=null}
        var o=readOffer({header:r.headers.get('payment-required'),body:body,wwwAuth:r.headers.get('www-authenticate')});
        status('');
        if(r.status===402&&!o.accepts&&!o.mpp){
          clear(out);
          out.appendChild(el('p','ft-empty','The endpoint answered 402, but this page cannot read its payment header: the server does not expose it to browsers. Run this command and paste what it prints below.'));
          out.appendChild(codeBlock(curlFor(u.href,method),'Command'));
          bind();return;
        }
        renderOffer(o,{status:r.status});bind();
      });
    },function(){
      status('');
      clear(out);
      out.appendChild(el('p','ft-empty','The server does not let a browser read its answer. Run this command and paste what it prints below.'));
      out.appendChild(codeBlock(curlFor(u.href,method),'Command'));
      bind();
    });
  }

  /* ---- wiring ---- */
  var busy=false;
  function run(){
    if(busy)return;
    var p;
    try{
      if(cfg.run==='x402'){
        var urlEl=form.querySelector('[data-key="url"]'),mEl=form.querySelector('[data-key="method"]');
        busy=true;if(runBtn)runBtn.disabled=true;
        p=Promise.resolve().then(function(){return probe(String(urlEl.value||'').trim(),mEl?mEl.value:'GET')});
      }else if(cfg.run==='browser'){
        var tok=form.querySelector('[data-key="token"]');
        var b=decodeJwt(tok?tok.value:'');
        R[cfg.render](b);status('Decoded.');bind();return;
      }else{
        var params=readForm();
        busy=true;if(runBtn)runBtn.disabled=true;
        p=callRoute(params).then(function(body){R[cfg.render](body);status('Done.');bind()});
      }
    }catch(e){showError(e&&e.message?e.message:String(e));return}
    p.catch(function(e){showError(e&&e.message?e.message:String(e))}).then(function(){busy=false;if(runBtn)runBtn.disabled=false});
  }
  form.addEventListener('submit',function(ev){ev.preventDefault();run()});
  var paste=document.getElementById('ftPaste');
  if(paste)paste.addEventListener('submit',function(ev){
    ev.preventDefault();
    var raw=document.getElementById('ft-raw');
    try{renderOffer(parsePasted(raw?raw.value:''),{});bind()}catch(e){showError(e&&e.message?e.message:String(e))}
  });
  if(prefill())run();
})();
