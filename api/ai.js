// Chiave Groq dell'account senza mostrarla a nessuno.
// La chiave che l'account incolla viene cifrata qui (AES-256-GCM, segreto solo su Vercel) e nell'app resta solo
// il testo cifrato «enc1.…»: si può condividere con la brigata, ma nessuno può rileggerne la chiave.
// Le richieste all'AI fatte con la chiave cifrata passano da qui: si controlla l'account, si decifra e si inoltra a Groq.
//   GET                                   -> { ok, cifra }  (cifra: il server può proteggere le chiavi)
//   POST { azione:'cifra', key }          -> { enc }        (Authorization: Bearer <token Supabase>)
//   POST ?p=chat   corpo come Groq        -> risposta di Groq  (x-ai-key: enc1.…)
//   POST ?p=stt    { file, name, type, campi } (audio in base64) -> risposta di Groq
// Segreto: AI_KEY_SECRET (consigliato), altrimenti la chiave di servizio di Supabase o CRON_SECRET.
const crypto = require('crypto');
const SB_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/(rest|auth|storage)\/v1.*$/i, '').replace(/\/+$/, '');
const SB_ANON = process.env.SUPABASE_ANON_KEY || '';
const GROQ = 'https://api.groq.com/openai/v1/';

function segreti() {
  return [process.env.AI_KEY_SECRET, process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY, process.env.CRON_SECRET]
    .filter(Boolean).map((s) => crypto.createHash('sha256').update('wl-ai-v1:' + s).digest());
}
function cifra(obj) {
  const k = segreti()[0], iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return 'enc1.' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64url');
}
function decifra(enc) {
  const m = /^enc1\.([A-Za-z0-9_-]{40,4000})$/.exec(String(enc || '').trim());
  if (!m) return null;
  const b = Buffer.from(m[1], 'base64url');
  for (const k of segreti()) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', k, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
    } catch (e) { /* segreto successivo */ }
  }
  return null;
}
function stessoSito(req) {
  const o = req.headers.origin || req.headers.referer || '';
  if (!o) return false;
  try {
    const h = new URL(o).host;
    const extra = String(process.env.IMPORT_ALLOWED_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean);
    return h === req.headers.host || extra.includes(h) || /^localhost(:\d+)?$/.test(h);
  } catch (e) { return false; }
}
function token(req) { return String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim(); }
async function utente(tok) {
  if (!tok || !SB_URL || !SB_ANON) return null;
  try {
    const r = await fetch(SB_URL + '/auth/v1/user', { headers: { apikey: SB_ANON, Authorization: 'Bearer ' + tok } });
    if (!r.ok) return null;
    const u = await r.json(); return u && u.id ? u : null;
  } catch (e) { return null; }
}
// la chiave appartiene a un ricettario (ws): la usa solo chi ne fa parte
async function puoLeggere(tok, ws) {
  if (!/^[0-9a-f-]{36}$/i.test(String(ws || ''))) return false;
  try {
    const r = await fetch(SB_URL + '/rest/v1/rpc/wl_can_read', { method: 'POST', headers: { apikey: SB_ANON, Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_owner: ws }) });
    return r.ok && (await r.json()) === true;
  } catch (e) { return false; }
}
const errore = (res, s, msg) => res.status(s).json({ error: { message: msg } });
function corpo(req) {
  let b = req.body;
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b === 'object' ? b : null;
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') return res.status(200).json({ ok: true, cifra: segreti().length > 0 });
  if (req.method !== 'POST') return errore(res, 405, 'Metodo non consentito');
  if (!stessoSito(req)) return errore(res, 403, 'Richiesta non autorizzata');
  if (!segreti().length) return errore(res, 503, 'Su Vercel manca AI_KEY_SECRET: la chiave AI non si può proteggere');
  const tok = token(req), u = await utente(tok);
  if (!u) return errore(res, 401, 'Accedi di nuovo per usare l’AI');
  const b = corpo(req) || {};
  const p = String((req.query && req.query.p) || '');

  if (b.azione === 'cifra') {
    const key = String(b.key || '').trim(), ws = String(b.ws || '');
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(key)) return errore(res, 400, 'Chiave non valida');
    if (!(await puoLeggere(tok, ws))) return errore(res, 403, 'Non fai parte di questo ricettario');
    return res.status(200).json({ enc: cifra({ k: key, ws: ws, by: u.id, at: Date.now() }) });
  }

  const c = decifra(req.headers['x-ai-key']);
  if (!c || !c.k) return errore(res, 401, 'Chiave Groq non valida: incollala di nuovo nelle impostazioni');
  if (!(await puoLeggere(tok, c.ws))) return errore(res, 403, 'Questa chiave AI è di un ricettario di cui non fai parte');
  try {
    let r;
    if (p === 'chat') {
      r = await fetch(GROQ + 'chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.k }, body: JSON.stringify(b) });
    } else if (p === 'stt') {
      const fd = new FormData();
      Object.keys(b.campi || {}).forEach((k) => fd.append(k, String(b.campi[k])));
      fd.append('file', new Blob([Buffer.from(String(b.file || ''), 'base64')], { type: String(b.type || 'audio/wav') }), String(b.name || 'audio.wav'));
      r = await fetch(GROQ + 'audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + c.k }, body: fd });
    } else return errore(res, 400, 'Richiesta non valida');
    const t = await r.text();
    res.status(r.status); res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    return res.send(t);
  } catch (e) { return errore(res, 502, 'AI non raggiungibile: ' + String(e && e.message || e).slice(0, 120)); }
}
module.exports = handler;
module.exports._t = { cifra, decifra };
