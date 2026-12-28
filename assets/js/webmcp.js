/* Page tools for a browser agent (WebMCP).
   Spec followed: WebMCP (Web Machine Learning Community Group),
   Draft Community Group Report, 10 December 2026
   (https://webmachinelearning.github.io/webmcp/):
   document.modelContext.registerTool(tool, { signal }) with a tool of
   { name, title, description, inputSchema, execute(input, { signal }), annotations }.
   An earlier preview exposed the same object as navigator.modelContext; either
   is read. A browser with neither gets nothing from this file: no request, no
   listener.
   The list comes from /api/page-tools (src/webmcp-tools.js): catalog.search,
   catalog.find and the proof-of-work tools, nothing that can be paid for. A
   free tool runs as the free tool pages run it (assets/js/free-tool.js): a
   challenge from /api/pow/challenge, solved here with Web Crypto, then the
   tool's own route with the X-Pow-Solution header. */
(function(){
  var mc=(typeof document!=='undefined'&&document.modelContext)||(typeof navigator!=='undefined'&&navigator.modelContext);
  if(!mc||typeof mc.registerTool!=='function')return;
  if(!window.crypto||!crypto.subtle||typeof fetch!=='function')return;

  /* ---- proof of work: the same solver as assets/js/free-tool.js ---- */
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

  /* Only a same-origin /api/ path is ever called. */
  function safePath(p){return typeof p==='string'&&/^\/api\/[a-z0-9/-]+$/.test(p)}
  function readAnswer(r){
    var type=String(r.headers.get('content-type')||'');
    if(/json/i.test(type))return r.json().then(function(body){
      if(!r.ok){var m=body&&(body.error||body.hint||body.message);throw new Error(m?String(m):'The tool answered '+r.status+'.')}
      return body;
    });
    if(!r.ok)throw new Error('The tool answered '+r.status+'.');
    return r.blob().then(function(blob){
      return new Promise(function(ok,no){
        var fr=new FileReader();
        fr.onload=function(){ok({contentType:type.split(';')[0],dataUrl:String(fr.result)})};
        fr.onerror=function(){no(new Error('The answer could not be read.'))};
        fr.readAsDataURL(blob);
      });
    });
  }
  function query(params){
    var qs=new URLSearchParams();
    Object.keys(params||{}).forEach(function(k){var v=params[k];if(v===undefined||v===null)return;qs.set(k,typeof v==='object'?JSON.stringify(v):String(v))});
    return qs.toString();
  }
  function runFree(t,input,signal){
    var ep=t.endpoint||{};
    if(!safePath(ep.path)||!t.slug)return Promise.reject(new Error('Not a page tool.'));
    var params=input&&typeof input==='object'?input:{};
    return fetch('/api/pow/challenge?slug='+encodeURIComponent(t.slug),{signal:signal}).then(function(r){
      if(!r.ok)throw new Error('The challenge could not be fetched ('+r.status+').');
      return r.json();
    }).then(function(c){
      return solve(c.challenge,c.difficulty).then(function(nonce){
        if(signal&&signal.aborted)throw new Error('Canceled.');
        var headers={'X-Pow-Solution':c.token+':'+nonce};
        if(ep.method==='GET'){var q=query(params);return fetch(ep.path+(q?'?'+q:''),{headers:headers,signal:signal})}
        headers['Content-Type']='application/json';
        return fetch(ep.path,{method:'POST',headers:headers,body:JSON.stringify(params),signal:signal});
      });
    }).then(readAnswer);
  }
  function runFind(t,input,signal){
    var ep=t.endpoint||{};
    if(!safePath(ep.path))return Promise.reject(new Error('Not a page tool.'));
    var one=t.name==='catalog.find';
    var q=String((input&&(one?input.task:input.query))||'').trim();
    if(!q)return Promise.reject(new Error(one?'A task is required.':'A query is required.'));
    var k=one?1:Math.min(Math.max(parseInt(input&&input.limit,10)||5,1),10);
    return fetch(ep.path+'?'+query({q:q,k:k})+(input.record===false?'&record=false':''),{signal:signal}).then(readAnswer);
  }

  function register(list){
    var regs=[];
    (list||[]).forEach(function(t){
      if(!t||typeof t.name!=='string')return;
      var isFind=t.name==='catalog.search'||t.name==='catalog.find';
      if(!isFind&&t.name.indexOf('free.')!==0)return;
      var tool={
        name:t.name,
        title:t.title,
        description:t.description,
        inputSchema:t.inputSchema||{type:'object',properties:{}},
        annotations:t.annotations||{readOnlyHint:true},
        execute:function(input,opts){var s=opts&&opts.signal;return isFind?runFind(t,input,s):runFree(t,input,s)}
      };
      var ctl=typeof AbortController==='function'?new AbortController():null;
      try{
        var p=mc.registerTool(tool,ctl?{signal:ctl.signal}:undefined);
        if(p&&typeof p.then==='function')regs.push(p.catch(function(){}));
      }catch(e){/* a tool this browser refuses is left out */}
    });
    return Promise.all(regs);
  }
  var loaded=fetch('/api/page-tools',{credentials:'same-origin'}).then(function(r){return r.ok?r.json():null}).then(function(body){return body?register(body.tools):null}).catch(function(){});
  if(typeof mc.waitForToolsUntil==='function'){try{mc.waitForToolsUntil(loaded)}catch(e){}}
})();
