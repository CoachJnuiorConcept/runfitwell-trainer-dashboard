'use strict';
const crypto = require('node:crypto');

const env = n => (process.env[n] || '').trim();
const list = s => env(s).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const CLIENT_ID = () => env('GOOGLE_CLIENT_ID');
const CLIENT_SECRET = () => env('GOOGLE_CLIENT_SECRET');
const BASE_URL = () => env('BASE_URL').replace(/\/+$/, '');
const DASHBOARD_URL = () => env('DASHBOARD_URL');
const ROSTER_URL = () => env('ROSTER_URL') || new URL('roster.json', DASHBOARD_URL()).href;
const KV_URL = () => env('KV_REST_API_URL') || env('UPSTASH_REDIS_REST_URL');
const KV_TOKEN = () => env('KV_REST_API_TOKEN') || env('UPSTASH_REDIS_REST_TOKEN');
const SESSION_HOURS = 12;
const SCOPE = 'openid email https://www.googleapis.com/auth/calendar.readonly';

const b64u = b => Buffer.from(b).toString('base64url');
const sign = s => crypto.createHmac('sha256', 'sess:' + env('APP_SECRET')).update(s).digest('base64url');
const encKey = () => crypto.createHash('sha256').update('enc:' + env('APP_SECRET')).digest();
function same(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function pack(obj) { const p = b64u(JSON.stringify(obj)); return p + '.' + sign(p); }
function unpack(tok) {
  const [p, s] = String(tok || '').split('.');
  if (!p || !s || !same(s, sign(p))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch (e) { return null; }
}
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function decrypt(b64) {
  const raw = Buffer.from(b64, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', encKey(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

async function kv(...cmd) {
  const r = await fetch(KV_URL(), { method: 'POST', headers: { Authorization: 'Bearer ' + KV_TOKEN() }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error('storage error: ' + (j.error || r.status));
  return j.result;
}
const tokKey = e => 'rfw:tok:' + e;
async function saveToken(email, rt) { await kv('SET', tokKey(email), encrypt(JSON.stringify({ rt, at: new Date().toISOString() }))); await kv('SADD', 'rfw:emails', email); }
async function loadToken(email) { const v = await kv('GET', tokKey(email)); if (!v) return null; try { return JSON.parse(decrypt(v)); } catch (e) { return null; } }
async function dropToken(email) { await kv('DEL', tokKey(email)); await kv('SREM', 'rfw:emails', email); accessCache.delete(email); }

const accessCache = new Map();
async function googleToken(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), ...params }) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function accessTokenFor(email, force) {
  const c = accessCache.get(email);
  if (!force && c && c.exp > Date.now() + 60000) return c.token;
  const t = await loadToken(email);
  if (!t) return null;
  const { status, body } = await googleToken({ grant_type: 'refresh_token', refresh_token: t.rt });
  if (status !== 200 || !body.access_token) {
    if (body.error === 'invalid_grant') await dropToken(email);
    return null;
  }
  accessCache.set(email, { token: body.access_token, exp: Date.now() + (body.expires_in || 3600) * 1000 });
  return body.access_token;
}

let rosterCache = { t: 0, ids: [] };
async function rosterIds() {
  if (Date.now() - rosterCache.t < 60000) return rosterCache.ids;
  const r = await fetch(ROSTER_URL(), { cache: 'no-store' });
  if (!r.ok) throw new Error('roster.json HTTP ' + r.status);
  const ids = (await r.json()).map(t => String(t.calendarId || '').toLowerCase()).filter(Boolean);
  rosterCache = { t: Date.now(), ids };
  return ids;
}

const FIELDS = 'nextPageToken,items(id,status,summary,description,location,htmlLink,start,end,transparency,eventType,attendees(email,responseStatus))';
async function readCalendar(email, cal, timeMin, timeMax) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const at = await accessTokenFor(email, attempt === 1);
    if (!at) return { status: 'no-token' };
    const items = [];
    let page = '';
    for (;;) {
      const u = new URL('https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(cal) + '/events');
      u.search = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '250', showDeleted: 'false', fields: FIELDS, ...(page ? { pageToken: page } : {}) });
      const r = await fetch(u, { headers: { Authorization: 'Bearer ' + at } });
      if (r.status === 401 && attempt === 0) { page = null; break; }
      if (r.status === 429 || (r.status === 403 && /rateLimit|quota/i.test(await r.clone().text()))) return { status: 'rate' };
      if (!r.ok) return { status: 'denied' };
      const j = await r.json();
      items.push(...(j.items || []));
      page = j.nextPageToken;
      if (!page) return { status: 'ok', items };
    }
    if (page === null) continue;
  }
  return { status: 'denied' };
}

function send(res, code, obj, headers) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'private, no-store');
  Object.entries(headers || {}).forEach(([k, v]) => res.setHeader(k, v));
  res.end(JSON.stringify(obj));
}
function redirect(res, url, headers) {
  res.statusCode = 302; res.setHeader('Location', url); res.setHeader('Cache-Control', 'no-store');
  Object.entries(headers || {}).forEach(([k, v]) => res.setHeader(k, v));
  res.end();
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', new URL(DASHBOARD_URL()).origin);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Vary', 'Origin');
}
function session(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const s = m && unpack(m[1]);
  return s && list('ADMIN_EMAILS').includes(s.e) ? s : null;
}
const isOwner = e => list('OWNER_EMAILS').includes(e);
function safeReturn(r) {
  const ok = [DASHBOARD_URL(), BASE_URL() + '/manage'];
  return ok.some(p => p && String(r || '').startsWith(p)) ? String(r).split('#')[0] : DASHBOARD_URL();
}

async function handler(req, res) {
  const url = new URL(req.url, BASE_URL() || 'https://localhost');
  const path = url.pathname.replace(/^\/api\/rfw/, '').replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') { cors(res); res.statusCode = 204; return res.end(); }

    if (path === '/login') {
      const nonce = crypto.randomBytes(16).toString('hex');
      const state = pack({ n: nonce, r: safeReturn(url.searchParams.get('return')), exp: Date.now() + 600000 });
      const g = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      g.search = new URLSearchParams({ client_id: CLIENT_ID(), redirect_uri: BASE_URL() + '/callback', response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'false', state });
      return redirect(res, g.href, { 'Set-Cookie': 'rfw_st=' + nonce + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600' });
    }

    if (path === '/callback') {
      const st = unpack(url.searchParams.get('state'));
      const cookie = /(?:^|;\s*)rfw_st=([a-f0-9]+)/.exec(req.headers.cookie || '');
      const back = (code) => redirect(res, (st ? st.r : DASHBOARD_URL()) + '#auth_error=' + code);
      if (!st || !cookie || !same(cookie[1], st.n)) return back('bad_state');
      if (url.searchParams.get('error') || !url.searchParams.get('code')) return back('cancelled');
      const { status, body } = await googleToken({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: BASE_URL() + '/callback' });
      if (status !== 200 || !body.id_token) return back('google_error');
      const idt = JSON.parse(Buffer.from(body.id_token.split('.')[1], 'base64url').toString());
      const email = String(idt.email || '').toLowerCase();
      if (!email || idt.email_verified !== true || !list('ADMIN_EMAILS').includes(email)) return back('not_authorized');
      if (!String(body.scope || '').includes('calendar.readonly')) return back('calendar_scope_missing');
      if (body.refresh_token) await saveToken(email, body.refresh_token);
      else if (!(await loadToken(email))) return back('no_refresh_token');
      const exp = Date.now() + SESSION_HOURS * 3600000;
      return redirect(res, st.r + '#session=' + pack({ e: email, exp }) + '&email=' + encodeURIComponent(email) + '&exp=' + exp,
        { 'Set-Cookie': 'rfw_st=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax' });
    }

    if (path === '/manage') {
      res.statusCode = 200; res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-store');
      return res.end(MANAGE_HTML);
    }

    if (path === '/health') return send(res, 200, { ok: true, storage: !!KV_URL(), admins: list('ADMIN_EMAILS').length });

    cors(res);
    const s = session(req);
    if (!s) return send(res, 401, { error: 'unauthorized' });

    if (path === '/status') {
      const emails = await kv('SMEMBERS', 'rfw:emails');
      const rows = [];
      for (const e of emails || []) { const t = await loadToken(e); rows.push({ email: e, since: t && t.at }); }
      return send(res, 200, { me: s.e, owner: isOwner(s.e), connected: rows, allowed: list('ADMIN_EMAILS') });
    }

    if (path === '/revoke' && req.method === 'POST') {
      const target = String(url.searchParams.get('email') || '').toLowerCase();
      if (!target || (target !== s.e && !isOwner(s.e))) return send(res, 403, { error: 'forbidden' });
      const t = await loadToken(target);
      if (t) await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.rt }) }).catch(() => {});
      await dropToken(target);
      return send(res, 200, { ok: true, removed: target });
    }

    if (path === '/events') {
      const cal = String(url.searchParams.get('cal') || '').toLowerCase();
      const tMin = Date.parse(url.searchParams.get('timeMin')), tMax = Date.parse(url.searchParams.get('timeMax'));
      if (!cal || !(tMin < tMax) || tMax - tMin > 3 * 86400000) return send(res, 400, { error: 'bad_request' });
      if (!(await rosterIds()).includes(cal)) return send(res, 403, { error: 'not_in_roster' });
      const timeMin = new Date(tMin).toISOString(), timeMax = new Date(tMax).toISOString();
      const emails = (await kv('SMEMBERS', 'rfw:emails')) || [];
      const hint = await kv('GET', 'rfw:hint:' + cal);
      const order = [...(hint && emails.includes(hint) ? [hint] : []), ...emails.filter(e => e !== hint)];
      if (!order.length) return send(res, 404, { error: 'no_admin_connected' });
      for (const e of order) {
        const r = await readCalendar(e, cal, timeMin, timeMax);
        if (r.status === 'rate') return send(res, 429, { error: 'rate_limited' });
        if (r.status === 'ok') { await kv('SET', 'rfw:hint:' + cal, e, 'EX', '604800'); return send(res, 200, { items: r.items, via: e }); }
      }
      return send(res, 404, { error: 'not_shared' });
    }

    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('rfw error:', e && e.message);
    return send(res, 500, { error: 'server_error' });
  }
}

const MANAGE_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RunFitWell calendar access</title>
<style>body{font:16px system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#0d1a22}button{font:inherit;padding:8px 14px;border-radius:10px;border:1px solid #ccd;background:#fff;cursor:pointer}
button.p{background:#147f48;color:#fff;border-color:#147f48}li{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid #eee}small{color:#667}</style>
<h1>Calendar access</h1><div id="o"></div>
<script>
const K='rfw.mgr.v1',o=document.getElementById('o');
const h=new URLSearchParams(location.hash.slice(1));
if(h.get('session')){localStorage.setItem(K,JSON.stringify({t:h.get('session'),exp:+h.get('exp')}));}
if(h.get('auth_error')){o.textContent='Sign-in failed: '+h.get('auth_error');}
history.replaceState(null,'',location.pathname);
const s=JSON.parse(localStorage.getItem(K)||'null');
const api=(p,m)=>fetch(p,{method:m||'GET',headers:{Authorization:'Bearer '+(s&&s.t)}}).then(r=>r.ok?r.json():Promise.reject(r.status));
function login(){location.href='/login?return='+encodeURIComponent(location.origin+'/manage');}
async function show(){
  if(!s||s.exp<Date.now()){o.innerHTML='<p>Sign in with your admin Google account.</p>';const b=document.createElement('button');b.className='p';b.textContent='Sign in with Google';b.onclick=login;o.appendChild(b);return;}
  let d;try{d=await api('/status');}catch(e){localStorage.removeItem(K);return show();}
  o.innerHTML='';const p=document.createElement('p');p.textContent='Signed in as '+d.me+(d.owner?' (owner)':'');o.appendChild(p);
  const ul=document.createElement('ul');ul.style.cssText='list-style:none;padding:0';
  if(!d.connected.length){const l=document.createElement('p');l.textContent='No admin has connected a calendar account yet.';o.appendChild(l);}
  d.connected.forEach(c=>{const li=document.createElement('li'),t=document.createElement('span');t.textContent=c.email;
    const sm=document.createElement('small');sm.textContent=c.since?' since '+c.since.slice(0,10):'';t.appendChild(sm);li.appendChild(t);
    if(d.owner||c.email===d.me){const b=document.createElement('button');b.textContent='Remove access';b.onclick=async()=>{if(confirm('Remove '+c.email+'? Trainers shared only with this account disappear for everyone.')){await api('/revoke?email='+encodeURIComponent(c.email),'POST');show();}};li.appendChild(b);}
    ul.appendChild(li);});
  o.appendChild(ul);
}
show();
</script>`;

module.exports = handler;
module.exports._test = { pack, unpack, encrypt, decrypt };
