(function(){
  var f=document.getElementById('f'), t=document.getElementById('t'), e=document.getElementById('e'), pk=document.getElementById('pk');
  function toBuf(s){ s=s.replace(/-/g,'+').replace(/_/g,'/'); while(s.length%4){ s+='='; } var b=atob(s), u=new Uint8Array(b.length); for(var i=0;i<b.length;i++){ u[i]=b.charCodeAt(i); } return u.buffer; }
  function toB64u(buf){ var u=new Uint8Array(buf), s=''; for(var i=0;i<u.length;i++){ s+=String.fromCharCode(u[i]); } return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
  function post(body){ return fetch('/__operator/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}); }
  f.addEventListener('submit', function(ev){
    ev.preventDefault(); e.textContent='';
    post({token:t.value})
      .then(function(r){ if(r.ok){ location.href='/__operator'; } else if(r.status===403){ e.textContent='Sign in with a passkey.'; } else { e.textContent='Invalid token.'; } })
      .catch(function(){ e.textContent='Sign-in failed.'; });
  });
  if(!pk){ return; }
  if(!window.PublicKeyCredential || !navigator.credentials){ pk.disabled=true; pk.textContent='Passkeys are not available in this browser'; return; }
  pk.addEventListener('click', function(){
    e.textContent='';
    post({passkey:'options'})
      .then(function(r){ return r.json(); })
      .then(function(o){
        var p=o.publicKey;
        return navigator.credentials.get({publicKey:{challenge:toBuf(p.challenge), rpId:p.rpId, timeout:p.timeout, userVerification:'required', allowCredentials:[]}});
      })
      .then(function(c){
        var r=c.response;
        return post({passkey:{id:c.id, rawId:toB64u(c.rawId), type:c.type, response:{clientDataJSON:toB64u(r.clientDataJSON), authenticatorData:toB64u(r.authenticatorData), signature:toB64u(r.signature), userHandle:r.userHandle?toB64u(r.userHandle):null}}});
      })
      .then(function(r){ if(r.ok){ location.href='/__operator'; } else { e.textContent='Passkey not accepted.'; } })
      .catch(function(){ e.textContent='Passkey sign-in did not finish.'; });
  });
})();
