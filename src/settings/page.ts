/**
 * The settings page itself: one self-contained HTML document (no outside requests), shared by the
 * business and developer servers. The token placeholder is filled in when the page is served.
 */
export interface PageOptions {
  title: string;
  /** Several named connections (developer server) rather than one. */
  multi: boolean;
  /** Show the sandbox switch and the gateway check-out user (developer server). */
  devFields: boolean;
  /** One line under the title. */
  subtitle: string;
  /** Label of the remove button for a saved connection. */
  removeLabel: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function settingsPage(o: PageOptions, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)}</title>
<style>
:root{--ink:#1b2430;--muted:#5d6b7a;--line:#d9e0e7;--bg:#f5f7f9;--card:#fff;--accent:#1f4e79;--ok:#1d7a46;--bad:#b3261e;--soft:#eaf1f8}
@media (prefers-color-scheme:dark){:root{--ink:#e6ebf0;--muted:#9aa8b6;--line:#33404d;--bg:#141a20;--card:#1c242c;--accent:#8cc1f0;--ok:#5cc98b;--bad:#f28b82;--soft:#22303d}}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:880px;margin:0 auto;padding:28px 20px 40px}
h1{font-size:22px;margin:0 0 2px}.sub{color:var(--muted);margin:0 0 18px}
.status{display:flex;align-items:center;gap:8px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:var(--card);margin-bottom:18px}
.dot{width:10px;height:10px;border-radius:50%;background:var(--muted);flex:none}.dot.on{background:var(--ok)}.dot.off{background:var(--bad)}
.layout{display:grid;grid-template-columns:${o.multi ? '200px 1fr' : '1fr'};gap:18px}
@media (max-width:680px){.layout{grid-template-columns:1fr}}
.list{display:flex;flex-direction:column;gap:6px}.list button{text-align:left;width:100%}
.item{padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);cursor:pointer;font:inherit}
.item.sel{border-color:var(--accent);background:var(--soft)}.item small{display:block;color:var(--muted)}
.card{border:1px solid var(--line);border-radius:12px;background:var(--card);padding:20px}
label{display:block;font-weight:600;margin:14px 0 4px}label small{font-weight:400;color:var(--muted)}
input[type=text],input[type=url],input[type=password],textarea{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit}
textarea{min-height:110px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px}
input:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:1px}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:9px;overflow:hidden}
.seg button{border:0;background:transparent;color:var(--ink);padding:8px 16px;font:inherit;cursor:pointer}.seg button.on{background:var(--accent);color:var(--card)}
.drop{margin-top:6px;border:2px dashed var(--line);border-radius:10px;padding:22px;text-align:center;color:var(--muted);cursor:pointer}
.drop.hot{border-color:var(--accent);background:var(--soft)}.drop b{color:var(--ink)}
.ion{margin-top:8px;padding:10px 12px;border-radius:8px;background:var(--soft);font-size:14px}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:20px}
.btn{padding:9px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);font:inherit;cursor:pointer}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--card)}.btn.danger{color:var(--bad)}.btn:disabled{opacity:.55;cursor:wait}
.msg{margin-top:16px;padding:10px 12px;border-radius:8px;display:none;white-space:pre-wrap}.msg.ok{display:block;background:color-mix(in srgb,var(--ok) 14%,transparent)}.msg.bad{display:block;background:color-mix(in srgb,var(--bad) 14%,transparent)}
.check{display:flex;gap:8px;align-items:center;margin-top:14px;font-weight:600}.check small{font-weight:400;color:var(--muted)}
.link{background:none;border:0;color:var(--accent);cursor:pointer;padding:0;font:inherit;text-decoration:underline}
.hide{display:none!important}footer{margin-top:22px;color:var(--muted);font-size:13px}
</style></head><body><main>
<h1>${esc(o.title)}</h1><p class="sub">${esc(o.subtitle)}</p>
<div class="status"><span class="dot" id="dot"></span><span id="status">Loading…</span></div>
<div class="layout">
${o.multi ? '<div><div class="list" id="list"></div><button class="btn" id="add" style="margin-top:10px;width:100%">+ Add connection</button></div>' : ''}
<div class="card">
<div class="${o.multi ? '' : 'hide'}"><label for="name" style="margin-top:0">Name <small>how Claude refers to it, e.g. dsdemo or trn</small></label><input type="text" id="name" autocomplete="off" spellcheck="false"></div>
<label ${o.multi ? '' : 'style="margin-top:0"'}>How to connect</label>
<div class="seg"><button id="m-direct" type="button">Direct (IDO Request Service)</button><button id="m-ion" type="button">ION API gateway (.ionapi)</button></div>
<div id="direct">
<label for="baseUrl">IDO Request Service URL <small>ends in /IDORequestService/ido</small></label><input type="url" id="baseUrl" placeholder="https://erp.example.com/IDORequestService/ido" spellcheck="false">
<label for="username">SyteLine user</label><input type="text" id="username" autocomplete="off" spellcheck="false">
<label for="password">Password <small id="pwhint"></small></label><input type="password" id="password" autocomplete="new-password">
</div>
<div id="ionbox" class="hide">
<label>.ionapi file <small>from API Gateway &gt; Authorized Apps</small></label>
<div class="drop" id="drop" tabindex="0"><b>Drop the .ionapi file here</b><br>or click to choose it</div>
<input type="file" id="file" accept=".ionapi,.json,application/json" class="hide">
<div class="ion hide" id="ioninfo"></div>
${o.devFields ? '<label for="devUser">SyteLine user for check-out <small>optional; the gateway login has no SyteLine user name</small></label><input type="text" id="devUser" autocomplete="off" spellcheck="false">' : ''}
</div>
<label for="config">Configuration <small id="cfghint">the Mongoose configuration (site), e.g. SL_PROD</small></label><input type="text" id="config" autocomplete="off" spellcheck="false">
${o.devFields ? '<div class="check"><input type="checkbox" id="sandbox"><label for="sandbox" style="margin:0">Sandbox <small>turn on the write tools (imports, builds, moves) for this configuration</small></label></div>' : ''}
<p style="margin:16px 0 0"><button class="link" id="pastetoggle" type="button">Paste .env lines or .ionapi contents instead</button></p>
<div id="pastebox" class="hide"><textarea id="paste" placeholder="SYTELINE_BASE_URL=...&#10;SYTELINE_CONFIG=...&#10;SYTELINE_USERNAME=...&#10;SYTELINE_PASSWORD=...&#10;&#10;or the whole .ionapi file"></textarea><button class="btn" id="pasteuse" type="button" style="margin-top:8px">Fill in from this</button></div>
<div class="row"><button class="btn" id="test" type="button">Test connection</button><button class="btn primary" id="save" type="button">Save and apply</button><button class="btn danger hide" id="remove" type="button">${esc(o.removeLabel)}</button></div>
<div class="msg" id="msg"></div>
</div></div>
<footer id="foot"></footer>
</main>
<script nonce="${nonce}">
(() => {
const TOKEN = '__TOKEN__';
history.replaceState(null, '', '/');
const MULTI = ${o.multi}, DEV = ${o.devFields};
const $ = (id) => document.getElementById(id);
let state = null, current = null, mode = 'direct', ionJson = null;

async function api(path, body) {
  const res = await fetch(path, body === undefined ? { headers: { 'X-Settings-Token': TOKEN } } :
    { method: 'POST', headers: { 'X-Settings-Token': TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ ok: false, message: 'No answer from the server. Is it still running?' }));
  if (!res.ok && data.ok === undefined) data.ok = false;
  return data;
}
function show(r) { const m = $('msg'); m.className = 'msg ' + (r.ok ? 'ok' : 'bad'); m.textContent = r.message; }
function setMode(m) {
  mode = m; $('m-direct').classList.toggle('on', m === 'direct'); $('m-ion').classList.toggle('on', m === 'ion');
  $('direct').classList.toggle('hide', m !== 'direct'); $('ionbox').classList.toggle('hide', m !== 'ion');
  $('cfghint').textContent = m === 'ion' ? 'optional: left blank, the gateway is asked which one belongs to the tenant' : 'the Mongoose configuration (site), e.g. SL_PROD';
}
function ionInfo(text) {
  const box = $('ioninfo'); box.classList.remove('hide'); box.textContent = text;
}
function fill(c) {
  current = c; ionJson = null; $('msg').className = 'msg';
  $('name').value = c ? c.name : (MULTI ? '' : 'default'); $('name').disabled = Boolean(c && c.name === 'default');
  $('baseUrl').value = c ? c.baseUrl : ''; $('config').value = c ? c.config : '';
  $('username').value = c ? c.username : ''; $('password').value = '';
  $('pwhint').textContent = c && (c.hasPassword || c.passwordEnv) ? (c.passwordEnv ? 'from ' + c.passwordEnv + '; type one to replace it' : 'saved; leave blank to keep it') : '';
  const inherit = MULTI && (!c || c.name !== 'default');
  $('baseUrl').placeholder = inherit ? 'blank: same as default' : 'https://erp.example.com/IDORequestService/ido';
  $('username').placeholder = inherit ? 'blank: same as default' : '';
  if (inherit && !$('pwhint').textContent) $('pwhint').textContent = 'blank: same as default, for the same user and server';
  if (DEV) { $('devUser').value = c && c.devUser || ''; $('sandbox').checked = Boolean(c && c.sandbox); }
  setMode(c ? c.connection : 'direct');
  $('ioninfo').classList.add('hide');
  if (c && c.ion) ionInfo(c.ion.error ? 'Saved file problem: ' + c.ion.error : 'Saved: ' + c.ion.file + ', tenant ' + c.ion.tenant + ', gateway ' + c.ion.gateway + (c.ion.serviceAccount ? ', with service account' : ''));
  $('remove').classList.toggle('hide', !c || !c.saved);
  renderList();
}
function renderList() {
  if (!MULTI) return;
  const list = $('list'); list.textContent = '';
  for (const c of state.connections) {
    const b = document.createElement('button'); b.className = 'item' + (current && current.name === c.name ? ' sel' : '');
    b.textContent = c.name; const s = document.createElement('small');
    s.textContent = (c.connection === 'ion' ? 'ION' : 'direct') + (c.config ? ' · ' + c.config : '') + (c.sandbox ? ' · sandbox' : '');
    b.appendChild(s); b.onclick = () => fill(c); list.appendChild(b);
  }
}
function spec() {
  const s = { name: $('name').value.trim(), connection: mode, config: $('config').value.trim() };
  if (mode === 'direct') { s.baseUrl = $('baseUrl').value.trim(); s.username = $('username').value.trim(); if ($('password').value) s.password = $('password').value; }
  else if (ionJson) s.ionapiJson = ionJson;
  if (DEV) { const u = $('devUser').value.trim(); if (u && mode === 'ion') s.devUser = u; s.sandbox = $('sandbox').checked; }
  for (const k of Object.keys(s)) if (s[k] === '' && k !== 'config') delete s[k];
  if (s.config === '' && !(current && current.config)) delete s.config;
  return s;
}
function takeIon(text) {
  try {
    const j = JSON.parse(text.replace(/^\\uFEFF/, ''));
    if (!j.ti || !j.iu || !j.ci) throw new Error();
    if (current && current.connection === 'direct' && $('config').value === current.config) $('config').value = '';
    ionJson = text; setMode('ion'); ionInfo('New file: tenant ' + j.ti + ', gateway ' + j.iu + (j.saak ? ', with service account' : '') + '. Not saved yet.');
    return true;
  } catch { show({ ok: false, message: 'That is not a .ionapi file (it needs ti, iu, ci, cs, pu and ot).' }); return false; }
}
function takeEnv(text) {
  const map = { SYTELINE_BASE_URL: 'baseUrl', BASE_URL: 'baseUrl', SYTELINE_CONFIG: 'config', SYTELINE_USERNAME: 'username', SYTELINE_PASSWORD: 'password' };
  let n = 0;
  for (const line of text.split(/\\r?\\n/)) {
    const m = line.match(/^\\s*(?:export\\s+)?([A-Z_]+)\\s*=\\s*(.*)\\s*$/); if (!m) continue;
    let v = m[2]; if (/^(["']).*\\1$/.test(v)) v = v.slice(1, -1);
    if (m[1] === 'SYTELINE_CONNECTION') { setMode(v.trim().toLowerCase() === 'ion' ? 'ion' : 'direct'); n++; }
    else if (map[m[1]]) { $(map[m[1]]).value = v; n++; if (map[m[1]] !== 'config') setMode('direct'); }
  }
  show(n ? { ok: true, message: 'Filled in ' + n + ' value' + (n > 1 ? 's' : '') + '. Check them, then Test or Save.' } : { ok: false, message: 'Found no SYTELINE_ settings in that text.' });
}
// Test leaves the form as typed; Save and Remove reload it from the server, then show the result.
async function run(btn, fn, reload) {
  for (const b of document.querySelectorAll('.btn')) b.disabled = true;
  const label = btn.textContent; btn.textContent = 'Working…';
  try { const r = await fn(); if (r.ok && reload) await load(r.name ?? (current && current.name)); show(r); } finally { btn.textContent = label; for (const b of document.querySelectorAll('.btn')) b.disabled = false; }
}
async function load(select) {
  state = await api('/api/state');
  if (!state.connections) { show(state); return; }
  $('dot').className = 'dot ' + (state.connected ? 'on' : 'off'); $('status').textContent = state.status;
  $('foot').textContent = 'Saved to ' + state.savedTo + ' (only your user can read it). Passwords and secrets are never shown here.';
  const pick = state.connections.find((c) => c.name === select) ?? (MULTI ? state.connections[0] : state.connections[0]);
  fill(pick ?? null);
}
$('m-direct').onclick = () => setMode('direct'); $('m-ion').onclick = () => setMode('ion');
const drop = $('drop');
drop.onclick = () => $('file').click(); drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') $('file').click(); };
$('file').onchange = async () => { const f = $('file').files[0]; if (f) takeIon(await f.text()); $('file').value = ''; };
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('hot'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('hot'));
drop.addEventListener('drop', async (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) takeIon(await f.text()); });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => { e.preventDefault(); const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) takeIon(await f.text()); });
$('pastetoggle').onclick = () => $('pastebox').classList.toggle('hide');
$('pasteuse').onclick = () => { const t = $('paste').value.trim(); if (!t) return; if (t.startsWith('{')) takeIon(t); else takeEnv(t); $('paste').value = ''; };
$('test').onclick = () => run($('test'), () => api('/api/test', { spec: spec(), previousName: current && current.saved ? current.name : undefined }), false);
$('save').onclick = () => run($('save'), async () => { const s = spec(); const r = await api('/api/save', { spec: s, previousName: current && current.saved ? current.name : undefined }); r.name = s.name; return r; }, true);
$('remove').onclick = () => { if (current && confirm('${o.multi ? 'Remove the connection ' : 'Forget the saved connection '}' + (MULTI ? current.name : '') + '?')) run($('remove'), () => api('/api/remove', { name: current.name }), true); };
if (MULTI) $('add').onclick = () => fill(null);
load();
})();
</script></body></html>`;
}
