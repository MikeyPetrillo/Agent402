(function(){
  var err=document.getElementById('pk-err'), add=document.getElementById('pk-add'), label=document.getElementById('pk-label');
  function toBuf(s){ s=s.replace(/-/g,'+').replace(/_/g,'/'); while(s.length%4){ s+='='; } var b=atob(s), u=new Uint8Array(b.length); for(var i=0;i<b.length;i++){ u[i]=b.charCodeAt(i); } return u.buffer; }
  function toB64u(buf){ var u=new Uint8Array(buf), s=''; for(var i=0;i<u.length;i++){ s+=String.fromCharCode(u[i]); } return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
  function post(path, body){ return fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}); }
  if(add){
    add.addEventListener('click', function(){
      err.textContent='';
      if(!window.PublicKeyCredential || !navigator.credentials){ err.textContent='Passkeys are not available in this browser.'; return; }
      post('/__operator/passkeys/options',{})
        .then(function(r){ return r.json(); })
        .then(function(o){
          if(!o.ok){ throw new Error(o.error||'refused'); }
          var p=o.publicKey;
          return navigator.credentials.create({publicKey:{
            challenge:toBuf(p.challenge), rp:p.rp, user:{id:toBuf(p.user.id), name:p.user.name, displayName:p.user.displayName},
            pubKeyCredParams:p.pubKeyCredParams, timeout:p.timeout, attestation:p.attestation, authenticatorSelection:p.authenticatorSelection,
            excludeCredentials:(p.excludeCredentials||[]).map(function(x){ return {type:x.type, id:toBuf(x.id)}; })
          }});
        })
        .then(function(c){
          var r=c.response;
          return post('/__operator/passkeys/register',{label:label?label.value:'', credential:{id:c.id, rawId:toB64u(c.rawId), type:c.type, response:{clientDataJSON:toB64u(r.clientDataJSON), attestationObject:toB64u(r.attestationObject)}}});
        })
        .then(function(r){ if(r.ok){ location.href='/__operator/login'; } else { err.textContent='The passkey was not added.'; } })
        .catch(function(){ err.textContent='The passkey was not added.'; });
    });
  }
  var rm=document.querySelectorAll('.op-pk-rm');
  for(var i=0;i<rm.length;i++){
    rm[i].addEventListener('click', function(ev){
      err.textContent='';
      post('/__operator/passkeys/remove',{id:ev.currentTarget.getAttribute('data-id')})
        .then(function(r){ if(r.ok){ location.reload(); } else { err.textContent='The passkey was not removed.'; } })
        .catch(function(){ err.textContent='The passkey was not removed.'; });
    });
  }
})();
