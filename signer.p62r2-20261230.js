/* Owner signing: ECDSA P-256, private key non-extractable, persisted in
   IndexedDB on this device. Rotation archives the old public key so old
   receipts still verify. Receipts are portable: anyone can verify one in a
   browser with no account and no server. */
(function (root) {
  "use strict";
  /* Loaded twice on the main page (classic script, then module import
     from site-actions.js): the second run must not rebuild the global.
     In the bridge, where nothing loaded it first, this still runs. */
  if (root.SecondYesSigner) return;
  var subtle = (root.crypto || {}).subtle;
  var enc = new TextEncoder();
  function b64(buf){var s="",b=new Uint8Array(buf);for(var i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);return btoa(s);}
  function unb64(s){var bin=atob(s),b=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)b[i]=bin.charCodeAt(i);return b.buffer;}
  async function fingerprintOf(publicKey){
    var spki=await subtle.exportKey("spki",publicKey);
    var digest=await subtle.digest("SHA-256",spki);
    return {spki:spki,fp:Array.from(new Uint8Array(digest).slice(0,8)).map(function(x){return x.toString(16).padStart(2,"0");}).join("")};
  }
  async function wrap(pair){
    var f=await fingerprintOf(pair.publicKey);
    return {pair:pair,publicKeyB64:b64(f.spki),fingerprint:f.fp};
  }
  async function createOwnerKey(){
    var pair=await subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
    return wrap(pair);
  }
  function idb(){
    return new Promise(function(res,rej){
      if(!root.indexedDB) return rej(new Error("no-indexeddb"));
      var rq=root.indexedDB.open("secondyes-keys",1);
      rq.onupgradeneeded=function(){rq.result.createObjectStore("keys");};
      rq.onsuccess=function(){res(rq.result);};
      rq.onerror=function(){rej(rq.error);}; rq.onblocked=function(){rej(new Error("indexeddb-blocked"));};
    });
  }
  function idbOp(mode,fn){
    return idb().then(function(db){
      return new Promise(function(res,rej){
        var tx=db.transaction("keys",mode),store=tx.objectStore("keys"),out;
        var rq=fn(store);
        if(rq) rq.onsuccess=function(){out=rq.result;};
        tx.oncomplete=function(){db.close();res(out);};
        tx.onerror=function(){db.close();rej(tx.error);};
      });
    });
  }
  var memoryFallback=null;
  async function loadOrCreateOwnerKey(){
    try{
      var saved=await idbOp("readonly",function(s){return s.get("owner");});
      if(saved&&saved.pair){var w=await wrap(saved.pair);w.persistent=true;w.createdAt=saved.createdAt;return w;}
      var fresh=await createOwnerKey();
      var rec={pair:fresh.pair,createdAt:new Date().toISOString()};
      await idbOp("readwrite",function(s){return s.put(rec,"owner");});
      fresh.persistent=true;fresh.createdAt=rec.createdAt;return fresh;
    }catch(e){
      if(!memoryFallback){memoryFallback=await createOwnerKey();memoryFallback.persistent=false;}
      return memoryFallback;
    }
  }
  async function rotateOwnerKey(){
    var current=await loadOrCreateOwnerKey();
    var archive=[];
    try{archive=(await idbOp("readonly",function(s){return s.get("archive");}))||[];}catch(e){}
    archive=archive.slice(-19); archive.push({publicKeyB64:current.publicKeyB64,fingerprint:current.fingerprint,retiredAt:new Date().toISOString()});
    var fresh=await createOwnerKey();
    try{
      await idbOp("readwrite",function(s){s.put(archive,"archive");return s.put({pair:fresh.pair,createdAt:new Date().toISOString()},"owner");});
      fresh.persistent=true;
    }catch(e){memoryFallback=fresh;fresh.persistent=false;}
    fresh.archived=archive;
    return fresh;
  }
  async function archivedKeys(){
    try{return (await idbOp("readonly",function(s){return s.get("archive");}))||[];}catch(e){return [];}
  }
  async function signTerms(owner,canonical){
    var sig=await subtle.sign({name:"ECDSA",hash:"SHA-256"},owner.pair.privateKey,enc.encode(canonical));
    return b64(sig);
  }
  async function verifyTerms(publicKeyB64,canonical,signatureB64){
    try{
      var key=await subtle.importKey("spki",unb64(publicKeyB64),{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
      return await subtle.verify({name:"ECDSA",hash:"SHA-256"},key,unb64(signatureB64),enc.encode(canonical));
    }catch(e){return false;}
  }
  function canonicalFromTerms(t){
    return ["secondyes",t.v,t.amountCents,t.currency,t.payee,t.tool,t.expiry,t.nonce]
      .map(function(v){var x=String(v);return x.length+":"+x;}).join("|");
  }
  /* Canonical base64 only: exact length+padding for the byte count and
     re-encoding the decoded bytes must reproduce the input exactly, so
     unpadded or non-canonical encodings are refused like the server. */
  function isCanonicalB64(s,bytes){
    if(typeof s!=="string") return false;
    var groups=Math.ceil(bytes/3), pad=groups*3-bytes;
    if(s.length!==groups*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false;
    if(pad===0&&s.indexOf("=")!==-1) return false;
    if(pad>0&&s.slice(-pad)!=="=".repeat(pad)) return false;
    try{var raw=unb64(s);return raw.byteLength===bytes&&b64(raw)===s;}catch(e){return false;}
  }
  async function fingerprintOfB64(publicKeyB64){
    var digest=await subtle.digest("SHA-256",unb64(publicKeyB64));
    return Array.from(new Uint8Array(digest).slice(0,8)).map(function(x){return x.toString(16).padStart(2,"0");}).join("");
  }
  /* Persistent replay registry: spent nonces live in IndexedDB next to the
     key, so a reload cannot resurrect a spent nonce. */
  async function spendNonce(nonce){
    if(typeof nonce!=="string"||nonce.length<16||nonce.length>64||(nonce.isWellFormed&&!nonce.isWellFormed())) return {ok:false,error:"invalid-nonce"};
    try{
      /* single readwrite transaction: check-and-spend is atomic across tabs */
      var db=await idb();
      var result=await new Promise(function(res,rej){
        var tx=db.transaction("keys","readwrite"),store=tx.objectStore("keys"),out;
        var rq=store.get("spent-nonces");
        rq.onsuccess=function(){
          var spent=Object.assign(Object.create(null),rq.result||{}); var cutoff=Date.now()-172800000; for(var k in spent) if(spent[k]<cutoff) delete spent[k];
          if(Object.prototype.hasOwnProperty.call(spent,nonce)){out={ok:false,error:"nonce-replay"};return;}
          spent[nonce]=Date.now(); store.put(spent,"spent-nonces"); out={ok:true,persistent:true};
        };
        tx.oncomplete=function(){db.close();res(out);};
        tx.onerror=function(){db.close();rej(tx.error);};
        tx.onabort=function(){db.close();rej(tx.error||new Error("nonce-tx-aborted"));};
      });
      return result;
    }catch(e){
      try{
        var raw=root.localStorage&&root.localStorage.getItem("secondyes-spent-nonces");
        var spent2=Object.assign(Object.create(null),raw?JSON.parse(raw):{}); var cutoff2=Date.now()-172800000; for(var k2 in spent2) if(spent2[k2]<cutoff2) delete spent2[k2];
        if(Object.prototype.hasOwnProperty.call(spent2,nonce)) return {ok:false,error:"nonce-replay"};
        spent2[nonce]=Date.now();
        root.localStorage.setItem("secondyes-spent-nonces",JSON.stringify(spent2));
        return {ok:true,persistent:true};
      }catch(e2){ return {ok:false,error:"nonce-store-failed"}; }
    }
  }
  async function nonceSpent(nonce){
    try{var spent=(await idbOp("readonly",function(s){return s.get("spent-nonces");}))||{};return Object.prototype.hasOwnProperty.call(spent,nonce);}
    catch(e){try{var raw=root.localStorage.getItem("secondyes-spent-nonces");return !!(raw&&Object.prototype.hasOwnProperty.call(JSON.parse(raw),nonce));}catch(e2){return false;}}
  }
  /* Portable receipt: recompute canonical from terms, then verify signature.
     Tampering any term breaks it. No account, no server. */
  async function verifyReceipt(receipt,opts){
    opts=opts||{};
    var now=typeof opts.nowEpochSec==="number"?opts.nowEpochSec:Math.floor(Date.now()/1000);
    /* Same schema as the server verifier (_worker.js verifyReceipt):
       unknown receipt/terms keys refused (they are not signed), expiry
       at most 24h ahead, createdAt shape checked, exact canonical
       base64 lengths. Page and server must never disagree. */
    if(!receipt||typeof receipt!=="object"||Array.isArray(receipt)||receipt.v!==2||!receipt.terms||typeof receipt.terms!=="object"||Array.isArray(receipt.terms))
      return {ok:false,error:"bad-receipt-schema"};
    if(Object.keys(receipt).some(function(k){return ["v","terms","canonical","signature","publicKeyB64","fingerprint","createdAt"].indexOf(k)===-1;}))
      return {ok:false,error:"bad-receipt-schema"};
    var t=receipt.terms;
    if(Object.keys(t).some(function(k){return ["v","amountCents","currency","payee","tool","expiry","nonce"].indexOf(k)===-1;}))
      return {ok:false,error:"bad-terms-schema"};
    if(t.v!==2||!Number.isInteger(t.amountCents)||t.amountCents<=0||t.amountCents>100000000||
       typeof t.currency!=="string"||!/^[A-Z]{3}$/.test(t.currency)||
       typeof t.payee!=="string"||!t.payee||t.payee.length>128||
       typeof t.tool!=="string"||!t.tool||t.tool.length>128||
       !Number.isInteger(t.expiry)||t.expiry<=0||t.expiry>now+86400||
       typeof t.nonce!=="string"||t.nonce.length<16||t.nonce.length>64||
       [t.payee,t.tool,t.nonce,t.currency].some(function(s){return typeof s==="string"&&s.isWellFormed&&!s.isWellFormed();}))
      return {ok:false,error:"bad-terms-schema"};
    if(receipt.createdAt!==undefined){
      var createdEpochSec=null;
      if(Number.isInteger(receipt.createdAt)) createdEpochSec=receipt.createdAt;
      else if(typeof receipt.createdAt==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(receipt.createdAt)){
        var parsed=Date.parse(receipt.createdAt);
        if(isFinite(parsed)) createdEpochSec=Math.floor(parsed/1000);
      }
      if(createdEpochSec===null||createdEpochSec<1577836800||createdEpochSec>now+300||createdEpochSec>t.expiry+300)
        return {ok:false,error:"bad-created-at"};
    }
    if(t.expiry<=now) return {ok:false,error:"receipt-expired"};
    if(!isCanonicalB64(receipt.signature,64)||!isCanonicalB64(receipt.publicKeyB64,91))
      return {ok:false,error:"bad-key-or-signature"};
    if(typeof receipt.fingerprint!=="string"||!/^[0-9a-f]{16}$/.test(receipt.fingerprint))
      return {ok:false,error:"bad-fingerprint"};
    try{ if(await fingerprintOfB64(receipt.publicKeyB64)!==receipt.fingerprint)
      return {ok:false,error:"fingerprint-mismatch"}; }catch(e){ return {ok:false,error:"bad-public-key"}; }
    var canonical=canonicalFromTerms(t);
    if(receipt.canonical!==canonical) return {ok:false,error:"terms-tampered"};
    var ok=await verifyTerms(receipt.publicKeyB64,canonical,receipt.signature);
    return {ok:ok,error:ok?null:"bad-signature"};
  }
  var api={createOwnerKey,loadOrCreateOwnerKey,rotateOwnerKey,archivedKeys,signTerms,verifyTerms,verifyReceipt,canonicalFromTerms,spendNonce,nonceSpent,fingerprintOfB64};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  root.SecondYesSigner=api;
})(typeof window!=="undefined"?window:globalThis);
