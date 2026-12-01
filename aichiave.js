/* Chiave Groq protetta.
   Prima: la chiave dell'account stava in chiaro sul telefono e, mascherata ma leggibile, nel database del
   ricettario, dove chiunque della brigata poteva rileggerla.
   Ora: appena incollata, il server (/api/ai) la cifra e nell'app restano solo «enc1.…» sul telefono e nel
   ricettario. La brigata continua a usare l'AI del ricettario, ma nessuno può rileggere la chiave.
   Le chiamate a Groq con la chiave cifrata passano dal server, che controlla l'account, decifra e inoltra.
   Tutto il resto dell'app non cambia: legge e salva «groq_key» come prima.
   Se il server non può cifrare (manca il segreto su Vercel) l'app funziona come prima. */
(function () {
  'use strict';
  var GROQ = /^https:\/\/api\.groq\.com\/openai\/v1\/(chat\/completions|audio\/transcriptions)(\?|$)/;
  var natFetch = window.fetch;
  function isEnc(k) { return /^enc1\./.test(String(k || '')); }
  function tok() { try { return (window.WL && WL.token && WL.token()) || ''; } catch (e) { return ''; } }
  function ws() { try { return (window.WL && WL.ws) || ''; } catch (e) { return ''; } }
  function local() { try { return localStorage.getItem('groq_key') || ''; } catch (e) { return ''; } }

  // il server può proteggere le chiavi?
  var pronto = null;
  function puo() {
    if (!pronto) pronto = natFetch.call(window, '/api/ai', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { return !!(d && d.cifra); }).catch(function () { pronto = null; return false; });
    return pronto;
  }
  function cifra(k) {
    return natFetch.call(window, '/api/ai', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok() }, body: JSON.stringify({ azione: 'cifra', key: k, ws: ws() }) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok || !d.enc) throw new Error((d.error && d.error.message) || 'cifratura non riuscita'); return d.enc; }); });
  }
  // salva sul telefono senza ricondividere (la condivisione la fa aiKeyShare con la chiave cifrata)
  function salvaQui(v) {
    var f = window.aiKeyShare, was = f && f._busy;
    if (f) f._busy = 1;
    try { localStorage.setItem('groq_key', v); } catch (e) {}
    if (f) f._busy = was;
    ['aiKey', 'MDL_GROQ', 'drawerGroqKey'].forEach(function (id) { var i = document.getElementById(id); if (i && i.value && !isEnc(i.value) && i !== document.activeElement) i.value = v; });
  }

  // condivisione con gli altri dispositivi e la brigata: solo la chiave cifrata
  function avvolgi() {
    var orig = window.aiKeyShare;
    if (typeof orig !== 'function' || orig._wlEnc) return;
    var w = function (k) {
      if (!k || isEnc(k)) return orig.apply(this, arguments);
      var self = this;
      return puo().then(function (ok) {
        if (!ok) return orig.call(self, k);   // server senza segreto: come prima
        return cifra(k).then(function (enc) { salvaQui(enc); return orig.call(self, enc); });
      });
    };
    w._wlEnc = 1; w._busy = orig._busy;
    window.aiKeyShare = w;
  }

  // chiamate a Groq con la chiave cifrata: passano dal server
  function header(init) {
    var h = (init && init.headers) || {};
    var a = typeof h.get === 'function' ? h.get('Authorization') : (h.Authorization || h.authorization || '');
    return String(a || '').replace(/^Bearer\s+/i, '').trim();
  }
  function b64(blob) {
    return new Promise(function (ok, ko) { var fr = new FileReader(); fr.onload = function () { ok(String(fr.result).replace(/^data:[^,]*,/, '')); }; fr.onerror = ko; fr.readAsDataURL(blob); });
  }
  function viaServer(p, body, k) {
    var go = function (b) {
      return natFetch.call(window, '/api/ai?p=' + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok(), 'x-ai-key': k }, body: b });
    };
    if (p === 'chat') return go(body);
    var campi = {}, file = null, nome = 'audio.wav';
    if (body && typeof body.forEach === 'function') body.forEach(function (v, key) { if (key === 'file' && typeof v !== 'string') { file = v; nome = v.name || nome; } else campi[key] = v; });
    if (!file) return go(JSON.stringify({ campi: campi }));
    return b64(file).then(function (s) { return go(JSON.stringify({ file: s, name: nome, type: file.type || 'audio/wav', campi: campi })); });
  }
  window.fetch = function (input, init) {
    try {
      var u = typeof input === 'string' ? input : (input && input.url) || '';
      var m = GROQ.exec(u);
      if (m && init) { var k = header(init); if (isEnc(k)) return viaServer(m[1].charAt(0) === 'c' ? 'chat' : 'stt', init.body, k); }
    } catch (e) {}
    return natFetch.apply(this, arguments);
  };

  // le chiavi già salvate in chiaro (sul telefono o nel ricettario) si cifrano appena possibile
  var giri = 0;
  function migra() {
    avvolgi();
    var k = local();
    if (!k || isEnc(k) || !ws() || !tok() || migra._busy) return;
    migra._busy = 1;
    puo().then(function (ok) {
      if (!ok) return;
      return cifra(k).then(function (enc) {
        if (local() !== k) return;   // cambiata nel frattempo
        salvaQui(enc);
        try { if (window._dbConnected && typeof window.aiKeyShare === 'function') return window.aiKeyShare(enc); } catch (e) {}
      });
    }).catch(function () {}).then(function () { migra._busy = 0; });
  }
  function avvia() {
    avvolgi(); migra();
    var t = setInterval(function () { giri++; migra(); if (giri > 40) clearInterval(t); }, 3000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', avvia); else avvia();
  window.WLAiChiave = { isEnc: isEnc, migra: migra };
})();
