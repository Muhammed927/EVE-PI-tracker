(function () {
'use strict';
const { parseDur, fmt, fmtShort, analyze, buildIcs } = window.PI;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ESI = 'https://esi.evetech.net';
const SSO = 'https://login.eveonline.com/v2/oauth';
const COMPAT = '2025-08-26';
const SCOPE = 'esi-planets.manage_planets.v1';

// ---------- storage ----------
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch (e) { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { toast('Storage is full — could not save.'); } };
let cfg = load('pi.cfg', { clientId: '', warnMin: 60, alerts: false, lastSync: 0 });
let chars = load('pi.chars', {});          // id -> {id,name,refresh,access,exp,error}
let colonies = load('pi.colonies', {});    // "char:planet" -> {charId, summary, detail, fetchedAt}
let names = load('pi.names', {});          // "p<id>" planet, "t<id>" type, "s<id>" system
let cycles = load('pi.cycles', {});        // schematic id -> seconds
let manual = load('pi.manual', []);
const saveCfg = () => save('pi.cfg', cfg);

// ---------- small helpers ----------
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const clock = t => new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
function jwtPayload(tok) { const p = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(decodeURIComponent(escape(atob(p)))); }

// ---------- SSO (PKCE, no secret) ----------
async function startLogin() {
  if (!cfg.clientId) { toast('Paste your Client ID first.'); $('clientId').focus(); return; }
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  save('pi.pkce', { verifier, state });
  location.href = SSO + '/authorize?' + new URLSearchParams({
    response_type: 'code', redirect_uri: redirectUri(), client_id: cfg.clientId, scope: SCOPE,
    code_challenge: challenge, code_challenge_method: 'S256', state
  });
}
async function tokenCall(body) {
  const r = await fetch(SSO + '/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  if (!r.ok) throw new Error('EVE login said ' + r.status + (r.status === 400 ? ' — log this character in again' : ''));
  return r.json();
}
function storeToken(t) {
  const p = jwtPayload(t.access_token);
  const id = String(p.sub).split(':').pop();
  const prev = chars[id] || {};
  chars[id] = { id, name: p.name || prev.name || id, refresh: t.refresh_token || prev.refresh, access: t.access_token, exp: Date.now() + (t.expires_in || 1199) * 1e3, error: '' };
  save('pi.chars', chars);
  return chars[id];
}
async function handleCallback() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  history.replaceState(null, '', redirectUri());
  if (q.has('error')) { toast('EVE login was cancelled.'); return; }
  const pk = load('pi.pkce', null); localStorage.removeItem('pi.pkce');
  if (!pk || pk.state !== q.get('state')) { toast('Login check failed — try adding the character again.'); return; }
  try {
    const c = storeToken(await tokenCall({ grant_type: 'authorization_code', code: q.get('code'), client_id: cfg.clientId, code_verifier: pk.verifier }));
    toast(`Added ${c.name}. Syncing…`);
    await syncChars([c.id]);
  } catch (e) { toast(String(e.message || e), null, null, true); }
}
async function accessToken(c) {
  if (c.access && c.exp > Date.now() + 60e3) return c.access;
  if (!c.refresh) throw new Error('Needs logging in again');
  return storeToken(await tokenCall({ grant_type: 'refresh_token', refresh_token: c.refresh, client_id: cfg.clientId })).access;
}

// ---------- ESI ----------
async function esi(path, token, opts = {}) {
  const headers = { 'X-Compatibility-Date': COMPAT, Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (opts.body) headers['Content-Type'] = 'application/json';
  const r = await fetch(ESI + path, { method: opts.body ? 'POST' : 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (!r.ok) { let m = ''; try { m = (await r.json()).error || ''; } catch (e) {} throw new Error(`ESI ${r.status}${m ? ': ' + m : ''}`); }
  return r.json();
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

let syncing = false;
async function syncChars(ids) {
  if (syncing) return; syncing = true; $('syncBtn').disabled = true;
  const list = (ids || Object.keys(chars)).map(id => chars[id]).filter(Boolean);
  let done = 0, fails = 0;
  try {
    for (const c of list) {
      setMsg(`Syncing ${c.name} (${++done}/${list.length})`);
      try {
        const tok = await accessToken(c);
        const planets = await esi(`/characters/${c.id}/planets`, tok);
        const keep = new Set();
        await pool(planets, 4, async p => {
          const detail = await esi(`/characters/${c.id}/planets/${p.planet_id}`, tok);
          const key = c.id + ':' + p.planet_id; keep.add(key);
          colonies[key] = { charId: c.id, summary: p, detail, fetchedAt: Date.now() };
        });
        for (const k of Object.keys(colonies)) if (colonies[k].charId === c.id && !keep.has(k)) delete colonies[k];
        c.error = '';
      } catch (e) { c.error = String(e.message || e); fails++; }
      save('pi.chars', chars);
    }
    save('pi.colonies', colonies);
    setMsg('Looking up names…');
    await fillNames();
    cfg.lastSync = Date.now(); saveCfg();
    setMsg(fails ? `${fails} character${fails > 1 ? 's' : ''} failed — see Setup` : 'Synced ' + clock(cfg.lastSync));
  } catch (e) { setMsg('Sync failed: ' + (e.message || e)); }
  finally { syncing = false; $('syncBtn').disabled = false; renderAll(); }
}
async function fillNames() {
  const cols = Object.values(colonies);
  const needP = [...new Set(cols.map(c => c.summary.planet_id))].filter(id => !names['p' + id]);
  await pool(needP, 6, async id => { try { const p = await esi(`/universe/planets/${id}`); names['p' + id] = p.name; } catch (e) {} });
  const needS = new Set(), needT = new Set();
  for (const c of cols) {
    if (!names['s' + c.summary.solar_system_id]) needS.add(c.summary.solar_system_id);
    for (const p of c.detail.pins || []) {
      const sid = p.schematic_id || (p.factory_details && p.factory_details.schematic_id);
      if (sid && !cycles[sid]) needS.add('x' + sid);
      if (p.extractor_details && p.extractor_details.product_type_id && !names['t' + p.extractor_details.product_type_id]) needT.add(p.extractor_details.product_type_id);
      for (const x of p.contents || []) if (!names['t' + x.type_id]) needT.add(x.type_id);
    }
    for (const r of c.detail.routes || []) if (!names['t' + r.content_type_id]) needT.add(r.content_type_id);
  }
  const sch = [...needS].filter(v => String(v)[0] === 'x').map(v => +String(v).slice(1));
  await pool(sch, 6, async id => { try { const s = await esi(`/universe/schematics/${id}`); cycles[id] = s.cycle_time; } catch (e) {} });
  const ids = [...[...needS].filter(v => String(v)[0] !== 'x'), ...needT].map(Number).filter(Boolean);
  for (let i = 0; i < ids.length; i += 500) {
    try { for (const r of await esi('/universe/names', null, { body: ids.slice(i, i + 500) })) names[(r.category === 'solar_system' ? 's' : 't') + r.id] = r.name; } catch (e) {}
  }
  save('pi.names', names); save('pi.cycles', cycles);
}

// ---------- model ----------
function model() {
  const now = Date.now(), warn = cfg.warnMin * 6e4;
  return Object.entries(colonies).map(([key, c]) => {
    const a = analyze(c, cycles);
    const ch = chars[c.charId];
    const times = [a.extStop, a.facStop].filter(v => v != null);
    const stopAt = times.length ? Math.min(...times) : null;
    const st = stopAt == null ? 'run' : stopAt <= now ? 'stop' : (warn && stopAt - now <= warn ? 'warn' : 'run');
    return { key, c, a, char: ch ? ch.name : c.charId, planet: names['p' + c.summary.planet_id] || 'Planet ' + c.summary.planet_id,
      system: names['s' + c.summary.solar_system_id] || '', ptype: c.summary.planet_type || '', stopAt, st };
  });
}
const stClass = (t, now) => t == null ? '' : t <= now ? 'stop' : (cfg.warnMin && t - now <= cfg.warnMin * 6e4 ? 'warn' : '');
const cdText = (t, now) => t == null ? '—' : t <= now ? 'Stopped' : fmt(t - now);

// ---------- render: planets ----------
let group = 'status';
function planetCard(m, now) {
  const a = m.a, lines = [];
  if (a.nExt) lines.push(`<div class="line"><span>Extractors ×${a.nExt}</span><b class="cd ${stClass(a.extStop, now)}" data-t="${a.extStop}">${cdText(a.extStop, now)}</b></div>
    <div class="meta">${a.extStop <= now ? 'Stopped ' + fmtShort(now - a.extStop) + ' ago' : 'Stops ' + clock(a.extStop)}${a.extLast !== a.extStop ? ' · last one ' + (a.extLast <= now ? 'stopped' : clock(a.extLast)) : ''}</div>`);
  if (a.nFac) {
    if (a.facStop != null) {
      const lim = a.limiting, nm = names['t' + lim.type] || 'input';
      lines.push(`<div class="line"><span>Factories ×${a.nFac} (est.)</span><b class="cd ${stClass(a.facStop, now)}" data-t="${a.facStop}">${cdText(a.facStop, now)}</b></div>
      <div class="meta">Runs out of ${esc(nm)} ${lim.src === 'imported' ? '(imported)' : '(from extractors)'} · ${a.facStop <= now ? 'ran out ' + fmtShort(now - a.facStop) + ' ago' : clock(a.facStop)}</div>`);
    } else lines.push(`<div class="line"><span>Factories ×${a.nFac}</span><b class="cd">${a.unknownCycle ? 'Sync names' : 'No inputs routed'}</b></div>`);
  }
  if (!a.nExt && !a.nFac) lines.push(`<div class="meta">No extractors or factories on this colony.</div>`);
  const age = now - a.lastUpdate;
  return `<div class="card ${m.st === 'run' ? '' : m.st}">
    <div class="hd"><div><div class="pl">${esc(m.planet)}</div><div class="ch">${esc(m.char)}${m.ptype ? ' · ' + esc(m.ptype) : ''}</div></div><span class="tag">${a.nFac && !a.nExt ? 'Factory' : a.nExt ? 'Extraction' : 'Idle'}</span></div>
    ${lines.join('')}
    <div class="meta ${age > 864e5 ? 'old' : ''}">Storage as of ${fmtShort(age)} ago${age > 864e5 ? ' — open this colony in game to refresh' : ''}</div>
  </div>`;
}
function renderPlanets() {
  const now = Date.now(), q = $('q').value.trim().toLowerCase(), f = $('showF').value;
  const all = model();
  const list = all.filter(m => (!f || (f === 'fac' ? m.a.nFac : m.a.nExt)) && (!q || [m.char, m.planet, m.system].join(' ').toLowerCase().includes(q)))
    .sort((x, y) => (x.stopAt ?? Infinity) - (y.stopAt ?? Infinity));
  let h = '';
  if (!Object.keys(chars).length) h = `<div class="empty"><h2>No characters yet</h2>Go to Setup, paste your EVE Client ID, and add your characters. Every colony then shows up here.</div>`;
  else if (!all.length) h = `<div class="empty"><h2>No colonies loaded</h2>Press Sync. If it fails, check Setup for errors.</div>`;
  else if (!list.length) h = `<div class="empty">Nothing matches that search.</div>`;
  else if (group === 'status') {
    const g = { stop: [], warn: [], run: [] }; list.forEach(m => g[m.st].push(m));
    const nm = { stop: 'Stopped', warn: 'Stopping soon', run: 'Running' };
    for (const k of ['stop', 'warn', 'run']) if (g[k].length) h += `<div class="group"><h2>${nm[k]}<small>${g[k].length}</small></h2></div><div class="list">${g[k].map(m => planetCard(m, now)).join('')}</div>`;
  } else {
    const by = {}; list.forEach(m => (by[m.char] = by[m.char] || []).push(m));
    for (const c of Object.keys(by).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
      const s = by[c].filter(m => m.st === 'stop').length;
      h += `<div class="group"><h2>${esc(c)}<small>${by[c].length} planets${s ? ` · <span style="color:var(--red)">${s} stopped</span>` : ''}</small></h2></div><div class="list">${by[c].map(m => planetCard(m, now)).join('')}</div>`;
    }
  }
  $('board').innerHTML = h;
  return all;
}

// ---------- render: manual timers ----------
function renderManual() {
  const now = Date.now();
  $('mBoard').innerHTML = manual.length ? manual.slice().sort((a, b) => a.endsAt - b.endsAt).map(t => `<div class="card ${stClass(t.endsAt, now)}" data-id="${esc(t.id)}">
    <div class="hd"><div class="pl">${esc(t.name)}</div><span class="tag">Timer</span></div>
    <div class="line"><span>${t.endsAt <= now ? 'Finished ' + clock(t.endsAt) : 'Ends ' + clock(t.endsAt)}</span><b class="cd ${stClass(t.endsAt, now)}" data-t="${t.endsAt}">${cdText(t.endsAt, now)}</b></div>
    <div class="acts"><button type="button" data-a="restart">Restart ${fmtShort(t.dur)}</button><button type="button" data-a="del">Delete</button></div></div>`).join('')
    : `<div class="empty" style="grid-column:1/-1">No timers yet.</div>`;
}
$('mForm').addEventListener('submit', e => {
  e.preventDefault();
  const dur = parseDur($('mDur').value);
  if (!dur) { toast('Could not read that time — try 2d 4h or 1:30:00.'); return; }
  manual.push({ id: uid(), name: $('mName').value.trim(), dur, endsAt: Date.now() + dur });
  save('pi.manual', manual); $('mName').value = ''; $('mDur').value = ''; renderAll();
});
$('mBoard').addEventListener('click', e => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  const id = b.closest('[data-id]').dataset.id, t = manual.find(x => x.id === id); if (!t) return;
  if (b.dataset.a === 'restart') t.endsAt = Date.now() + t.dur;
  else { const copy = { ...t }; manual = manual.filter(x => x !== t); toast(`Deleted ${t.name}`, 'Undo', () => { manual.push(copy); save('pi.manual', manual); renderAll(); }); }
  save('pi.manual', manual); renderAll();
});

// ---------- summary + setup ----------
function summary(all) {
  const now = Date.now();
  const items = [...all.map(m => ({ name: m.planet, at: m.stopAt })), ...manual.map(t => ({ name: t.name, at: t.endsAt }))].filter(x => x.at != null);
  const stopped = items.filter(x => x.at <= now), future = items.filter(x => x.at > now).sort((a, b) => a.at - b.at);
  $('stoppedN').textContent = stopped.length;
  $('readout').classList.toggle('alarm', stopped.length > 0);
  const sp = all.filter(m => m.st === 'stop');
  $('readSub').textContent = !Object.keys(chars).length && !manual.length ? 'Add a character in Setup.' : stopped.length
    ? `${sp.filter(m => m.a.extStop != null && m.a.extStop <= now).length} with extractors down · ${sp.filter(m => m.a.facStop != null && m.a.facStop <= now).length} with factories dry`
    : 'Everything is running.';
  $('nextName').textContent = future[0] ? future[0].name : '—';
  $('nextIn').textContent = future[0] ? fmt(future[0].at - now) : '—';
  $('warnN').textContent = future.filter(x => cfg.warnMin && x.at - now <= cfg.warnMin * 6e4).length;
  $('planetN').textContent = all.length;
  document.title = stopped.length ? `(${stopped.length}) PI Timer` : 'PI Timer';
}
function renderSetup() {
  $('cbUrl').textContent = redirectUri();
  if (document.activeElement !== $('clientId')) $('clientId').value = cfg.clientId;
  $('warnSel').value = String(cfg.warnMin);
  $('alertBtn').textContent = cfg.alerts ? 'Alerts on — test' : 'Turn on alerts';
  const cs = Object.values(chars);
  $('charList').innerHTML = cs.length ? cs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map(c => {
    const n = Object.values(colonies).filter(x => x.charId === c.id).length;
    return `<div data-id="${esc(c.id)}"><span>${esc(c.name)} <span style="color:var(--mute);font-size:13px">· ${n} planets</span>${c.error ? `<br><span class="err">${esc(c.error)}</span>` : ''}</span>
      <span style="display:flex;gap:6px">${c.error ? '<button type="button" data-a="relog">Log in again</button>' : ''}<button type="button" data-a="rm">Remove</button></span></div>`;
  }).join('') : '<p>No characters yet.</p>';
}
function renderAll() { const all = renderPlanets(); renderManual(); renderSetup(); summary(all); seenOrder = orderKey(all); }
const orderKey = all => all.map(m => m.key + m.st).join() + '|' + manual.map(t => t.id + stClass(t.endsAt, Date.now())).join();
let seenOrder = '';

$('charList').addEventListener('click', e => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  const id = b.closest('[data-id]').dataset.id;
  if (b.dataset.a === 'relog') startLogin();
  else if (b.dataset.a === 'rm') {
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Tap again to remove'; b.classList.add('red'); return; }
    delete chars[id]; for (const k of Object.keys(colonies)) if (colonies[k].charId === id) delete colonies[k];
    save('pi.chars', chars); save('pi.colonies', colonies); renderAll();
  }
});
$('clientId').addEventListener('change', () => { cfg.clientId = $('clientId').value.trim(); saveCfg(); toast('Client ID saved.'); });
$('cbCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(redirectUri()); toast('Callback URL copied.'); } catch (e) { toast('Copy failed — select the URL and copy it.'); } });
$('addChar').addEventListener('click', () => { cfg.clientId = $('clientId').value.trim(); saveCfg(); startLogin(); });
$('warnSel').addEventListener('change', () => { cfg.warnMin = +$('warnSel').value; saveCfg(); alerted.clear(); seedAlerts(); renderAll(); });
$('syncBtn').addEventListener('click', () => Object.keys(chars).length ? syncChars() : (showTab('setup'), toast('Add a character first.')));
$('q').addEventListener('input', renderPlanets); $('showF').addEventListener('change', renderPlanets);
document.querySelectorAll('[data-g]').forEach(b => b.addEventListener('click', () => { group = b.dataset.g; document.querySelectorAll('[data-g]').forEach(x => x.setAttribute('aria-pressed', x === b)); renderPlanets(); }));
function showTab(t) { document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === t)); ['planets', 'timers', 'setup'].forEach(x => $('tab-' + x).hidden = x !== t); scrollTo(0, 0); }
document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
function setMsg(s) { $('syncMsg').textContent = s; }

// ---------- calendar ----------
$('icsBtn').addEventListener('click', () => {
  const now = Date.now(), ev = [];
  for (const m of model()) {
    if (m.a.extStop > now) ev.push({ uid: `pi-ext-${m.key}@pitimer`, at: m.a.extStop, title: `PI: ${m.planet} extractors stop`, note: `${m.char}` });
    if (m.a.facStop > now) ev.push({ uid: `pi-fac-${m.key}@pitimer`, at: m.a.facStop, title: `PI: ${m.planet} factories run dry (est.)`, note: `${m.char} — runs out of ${names['t' + m.a.limiting.type] || 'input'}` });
  }
  for (const t of manual) if (t.endsAt > now) ev.push({ uid: `pi-man-${t.id}@pitimer`, at: t.endsAt, title: `Timer: ${t.name}`, note: '' });
  if (!ev.length) { toast('Nothing upcoming to add.'); return; }
  const url = URL.createObjectURL(new Blob([buildIcs(ev, cfg.warnMin, now)], { type: 'text/calendar' }));
  const a = document.createElement('a'); a.href = url; a.download = 'pi-stops.ics'; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 6e4);
  toast(`${ev.length} stop times saved — open the file to add them to your calendar.`);
});

// ---------- alerts ----------
const alerted = new Set(); let actx = null;
function beep(n) { try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); for (let i = 0; i < n; i++) { const o = actx.createOscillator(), g = actx.createGain(), t0 = actx.currentTime + i * .28; o.type = 'square'; o.frequency.value = i % 2 ? 660 : 880; g.gain.setValueAtTime(.0001, t0); g.gain.exponentialRampToValueAtTime(.18, t0 + .02); g.gain.exponentialRampToValueAtTime(.0001, t0 + .24); o.connect(g).connect(actx.destination); o.start(t0); o.stop(t0 + .26); } } catch (e) {} }
async function notify(title, body) {
  try { if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg) reg.showNotification(title, { body, tag: title + body, icon: 'icon-192.png', vibrate: [300, 100, 300] }); else new Notification(title, { body });
  } catch (e) {}
}
$('alertBtn').addEventListener('click', async () => {
  cfg.alerts = true; saveCfg();
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); await actx.resume(); } catch (e) {}
  beep(2);
  try { if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission(); } catch (e) {}
  renderSetup(); notify('PI Timer', 'Alerts are on.');
  toast('Alerts on while the app is open. For alerts when it’s closed, use “Add stops to calendar”.');
});
function alertItems() {
  const out = [];
  for (const m of model()) {
    if (m.a.extStop != null) out.push({ k: 'e' + m.key, at: m.a.extStop, name: `${m.planet} (${m.char}) extractors` });
    if (m.a.facStop != null) out.push({ k: 'f' + m.key, at: Math.round(m.a.facStop / 6e4) * 6e4, name: `${m.planet} (${m.char}) factories` });
  }
  for (const t of manual) out.push({ k: 'm' + t.id, at: t.endsAt, name: t.name });
  return out;
}
function seedAlerts() { const now = Date.now(); for (const x of alertItems()) { if (x.at <= now) alerted.add(x.k + 's' + x.at); if (cfg.warnMin && x.at - now <= cfg.warnMin * 6e4) alerted.add(x.k + 'w' + x.at); } }
const listNames = l => l.length > 4 ? l.slice(0, 3).join(', ') + ` and ${l.length - 3} more` : l.join(', ');
function checkAlerts() {
  const now = Date.now(), stops = [], warns = [];
  for (const x of alertItems()) {
    if (x.at <= now) { if (!alerted.has(x.k + 's' + x.at)) { alerted.add(x.k + 's' + x.at); stops.push(x.name); } }
    else if (cfg.warnMin && x.at - now <= cfg.warnMin * 6e4 && !alerted.has(x.k + 'w' + x.at)) { alerted.add(x.k + 'w' + x.at); warns.push(x.name); }
  }
  if (stops.length) { const msg = 'Stopped: ' + listNames(stops); toast(msg, null, null, true); if (cfg.alerts) { beep(4); notify('PI stopped', msg); } }
  if (warns.length) { const msg = `Stopping within ${fmtShort(cfg.warnMin * 6e4)}: ` + listNames(warns); toast(msg); if (cfg.alerts) { beep(2); notify('PI stopping soon', msg); } }
}

// ---------- toast ----------
function toast(msg, act, fn, al) {
  const d = document.createElement('div'); if (al) d.className = 'al';
  const s = document.createElement('span'); s.textContent = msg; d.append(s);
  if (act) { const b = document.createElement('button'); b.type = 'button'; b.textContent = act; b.onclick = () => { fn(); d.remove(); }; d.append(b); }
  const x = document.createElement('button'); x.type = 'button'; x.textContent = '✕'; x.setAttribute('aria-label', 'Dismiss'); x.onclick = () => d.remove(); d.append(x);
  $('toasts').append(d); setTimeout(() => d.remove(), al ? 30000 : 6000);
}

// ---------- tick ----------
function tick() {
  const now = Date.now();
  const all = model();
  if (orderKey(all) !== seenOrder) renderAll();
  else {
    document.querySelectorAll('[data-t]').forEach(el => { const t = +el.dataset.t; el.textContent = cdText(t, now); });
    summary(all);
  }
  checkAlerts();
  if (!syncing && Object.keys(chars).length && now - cfg.lastSync > 15 * 6e4 && document.visibilityState === 'visible' && navigator.onLine !== false) syncChars();
}

// ---------- boot ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
seedAlerts(); renderAll();
handleCallback().then(() => { setInterval(tick, 1000); });
})();
