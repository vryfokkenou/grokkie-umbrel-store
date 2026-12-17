// Setup page for the Grokkie WhatsApp Umbrel app.
// Served on UI_PORT behind Umbrel's app proxy (Umbrel login). As a second lock it asks for the app password
// (Umbrel shows it on the app's page; it comes in as UI_PASSWORD = Umbrel's APP_PASSWORD), because other
// containers on the Umbrel network could otherwise reach this port directly.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function startUi(h) {
  const keyFile = path.join(h.secretsDir, 'ui-cookie-key');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const KEY = fs.readFileSync(keyFile, 'utf8').trim();
  let PASSWORD = process.env.UI_PASSWORD || '';
  if (!PASSWORD) {
    const pf = path.join(h.secretsDir, 'ui-password');
    if (!fs.existsSync(pf)) fs.writeFileSync(pf, crypto.randomBytes(12).toString('hex') + '\n', { mode: 0o600 });
    PASSWORD = fs.readFileSync(pf, 'utf8').trim();
    h.log('warn', 'UI_PASSWORD not set; using the generated password in secrets/ui-password');
  }
  const sign = v => crypto.createHmac('sha256', KEY).update(v).digest('hex');
  const makeCookie = () => { const exp = String(Date.now() + 12 * 3600000); return exp + '.' + sign(exp); };
  const okCookie = c => { if (!c) return false; const [exp, sig] = c.split('.'); if (!exp || !sig || Number(exp) < Date.now()) return false; const a = Buffer.from(sig), b = Buffer.from(sign(exp)); return a.length === b.length && crypto.timingSafeEqual(a, b); };
  const cookieOf = req => { const m = String(req.headers.cookie || '').match(/(?:^|;\s*)gk_session=([^;]+)/); return m ? m[1] : null; };
  const failures = []; // simple login throttle
  const send = (res, code, type, body, extra = {}) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'SAMEORIGIN', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra }); res.end(body); };
  const json = (res, code, obj, extra) => send(res, code, 'application/json', JSON.stringify(obj), extra);
  const body = req => new Promise((ok, bad) => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) { bad(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { bad(new Error('invalid JSON')); } }); });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, 'text/html; charset=utf-8', PAGE.replace('__VERSION__', h.version));
      if (req.method === 'POST' && p === '/ui/login') {
        const now = Date.now(); while (failures.length && failures[0] < now - 600000) failures.shift();
        if (failures.length >= 10) return json(res, 429, { error: 'Too many wrong passwords. Wait 10 minutes.' });
        if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'json only' });
        const b = await body(req);
        const a = Buffer.from(String(b.password || '')), e = Buffer.from(PASSWORD);
        if (a.length !== e.length || !crypto.timingSafeEqual(a, e)) { failures.push(now); return json(res, 401, { error: 'Wrong password' }); }
        return json(res, 200, { ok: true }, { 'set-cookie': 'gk_session=' + makeCookie() + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200' });
      }
      if (!p.startsWith('/ui/')) return send(res, 404, 'text/plain', 'not found');
      if (!okCookie(cookieOf(req))) return json(res, 401, { error: 'login required' });
      if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'json only' });
      if (req.method === 'GET' && p === '/ui/status') return json(res, 200, { status: h.status(), settings: h.settings(), pending: h.pending(), webhooks: h.recentWebhooks(), wakeTest: h.wakeTest.get() });
      if (req.method === 'POST' && p === '/ui/settings') return json(res, 200, { ok: true, settings: h.saveSettings(await body(req)) });
      if (req.method === 'POST' && p === '/ui/pair') { const b = await body(req); return json(res, 200, h.startPairing(b.method === 'qr' ? 'qr' : 'code')); }
      if (req.method === 'GET' && p === '/ui/groups') return json(res, 200, { groups: await h.listGroups(url.searchParams.get('q')) });
      if (req.method === 'POST' && p === '/ui/token') { const b = await body(req); const which = b.which === 'approve' ? 'approve' : 'api'; return json(res, 200, { which, token: b.rotate === true ? h.rotateToken(which) : h.revealToken(which) }); }
      if (req.method === 'POST' && p === '/ui/wake-test/start') return json(res, 200, h.wakeTest.start());
      if (req.method === 'POST' && p === '/ui/wake-test/stop') return json(res, 200, h.wakeTest.stop());
      if (req.method === 'POST' && p === '/ui/test-alert-number') return json(res, 200, await h.testAlertNumber());
      if (req.method === 'POST' && p === '/ui/logout') return json(res, 200, { ok: true }, { 'set-cookie': 'gk_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      return json(res, 404, { error: 'unknown' });
    } catch (e) { return json(res, 400, { error: e.message }); }
  });
  server.listen(h.port, '0.0.0.0', () => h.log('info', 'setup page listening on port ' + h.port));
  return server;
}

const PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Grokkie WhatsApp</title><style>' +
'body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f5f7;color:#1d2330}' +
'header{background:#fff;border-bottom:1px solid #e5e7eb;padding:10px 18px;display:flex;align-items:baseline;gap:10px}header h1{font-size:20px;margin:0}header .hint{margin:0}' +
'.wrap{display:flex;max-width:1100px;margin:0 auto;align-items:flex-start}' +
'nav{width:180px;flex:none;padding:16px 10px;position:sticky;top:0}nav a{display:block;padding:10px 12px;margin:2px 0;border-radius:8px;color:#1d2330;text-decoration:none;font-weight:600}nav a.on{background:#f7931a;color:#fff}nav a:hover:not(.on){background:#e9ebef}nav .out{margin:18px 0 0 12px;background:#6b7280;padding:7px 12px}' +
'main{flex:1;min-width:0;padding:4px 18px 18px}' +
'h2{font-size:19px;margin:0 0 4px}h3{font-size:15px;margin:16px 0 6px}.card{background:#fff;border-radius:12px;padding:16px 18px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}' +
'.tab{display:none}.tab.on{display:block}' +
'label{display:block;font-weight:600;margin:10px 0 3px}input[type=text],input[type=password],input[type=url],textarea,select{width:100%;box-sizing:border-box;padding:8px;border:1px solid #c9ced8;border-radius:8px;font:inherit}' +
'.hint{color:#5b6475;font-size:13px;margin-top:3px}button{background:#f7931a;color:#fff;border:0;border-radius:8px;padding:9px 14px;font-weight:600;cursor:pointer;margin:8px 8px 0 0}button.grey{background:#6b7280}button.red{background:#b91c1c}' +
'.ok{color:#15803d;font-weight:700}.bad{color:#b91c1c;font-weight:700}.warn{color:#b45309;font-weight:700}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e7eb;padding:5px;text-align:left;vertical-align:top}' +
'.code{font-size:34px;letter-spacing:4px;font-weight:800;font-family:ui-monospace,monospace}.mono{font-family:ui-monospace,monospace;word-break:break-all}#msg{position:fixed;top:10px;right:10px;background:#111827;color:#fff;padding:10px 14px;border-radius:8px;display:none}' +
'.row{display:grid;grid-template-columns:2fr 1.3fr 1.6fr auto;gap:6px;align-items:center;margin:6px 0}' +
'.hero{display:flex;align-items:center;gap:14px;margin:4px 0 12px}.hero .big{font-size:28px;font-weight:800}.dot{width:26px;height:26px;border-radius:50%;flex:none;background:#9ca3af}.dot.green{background:#16a34a}.dot.amber{background:#f59e0b}.dot.red{background:#dc2626}' +
'.facts{display:grid;grid-template-columns:1fr 1fr;gap:8px 18px}.fact{border-top:1px solid #eef0f3;padding-top:6px}.fact .k{font-size:12px;color:#5b6475;text-transform:uppercase;letter-spacing:.03em}.fact .v{font-size:18px;font-weight:700;margin-top:1px}' +
'.action{margin-top:14px;padding:10px 12px;border-radius:8px;background:#fff7ed;border:1px solid #fed7aa;font-size:16px}.action.red{background:#fef2f2;border-color:#fecaca}.action button{margin-top:8px}' +
'details{margin-top:10px}summary{cursor:pointer;color:#5b6475;font-size:13px}details .more{font-size:13px;color:#374151;margin-top:6px}.scroll{max-height:260px;overflow:auto}.two{display:grid;grid-template-columns:1fr 1fr;gap:0 18px}' +
'@media (max-width:700px){.wrap{display:block}nav{width:auto;position:static;display:flex;flex-wrap:wrap;gap:4px;padding:8px}nav a{padding:7px 10px}.facts,.two{grid-template-columns:1fr}.row{grid-template-columns:1fr 1fr}}' +
'</style></head><body>' +
'<header><h1>Grokkie WhatsApp</h1><span class="hint">Version __VERSION__</span></header>' +
'<div id="login" class="card" style="display:none;max-width:520px;margin:18px auto"><h2>Sign in</h2><label>App password</label><input id="pw" type="password" autocomplete="current-password"><div class="hint">Umbrel shows this password on the Grokkie WhatsApp app page in the App Store (under the app\'s default password).</div><button onclick="login()">Sign in</button></div>' +
'<div id="app" class="wrap" style="display:none">' +
'<nav id="menu">' +
'<a href="#status" data-tab="status">Status</a>' +
'<a href="#link" data-tab="link">Link WhatsApp</a>' +
'<a href="#settings" data-tab="settings">Settings</a>' +
'<a href="#tests" data-tab="tests">Tests</a>' +
'<a href="#advanced" data-tab="advanced">Advanced</a>' +
'<button class="out" onclick="logout()">Sign out</button></nav>' +
'<main>' +
'<section class="tab" id="tab-status"><div class="card">' +
'<div class="hero"><span id="dot" class="dot"></span><span id="big" class="big">Loading...</span></div>' +
'<div class="facts">' +
'<div class="fact"><div class="k">WhatsApp linked</div><div class="v" id="fLinked">-</div></div>' +
'<div class="fact"><div class="k">Connection</div><div class="v" id="fConn">-</div></div>' +
'<div class="fact"><div class="k">Phone number</div><div class="v" id="fPhone">-</div></div>' +
'<div class="fact"><div class="k">Last message received</div><div class="v" id="fLast">-</div></div>' +
'<div class="fact"><div class="k">Grok Bot webhook</div><div class="v" id="fHook">-</div></div>' +
'<div class="fact"><div class="k">Version</div><div class="v" id="fVer">-</div></div>' +
'</div>' +
'<div id="action" class="action" style="display:none"><div id="actionText"></div><button id="actionBtn" onclick="go(this.dataset.tab)">Open</button></div>' +
'</div>' +
'<div class="card"><details><summary>More info: drafts waiting and recent posts to Grok Bot</summary>' +
'<h3>Drafts waiting for approval <span class="hint" id="pendCount"></span></h3><div id="pending" class="scroll"></div>' +
'<h3>Unanswered messages</h3><div id="unans" class="more"></div>' +
'<h3>Recent posts to Grok Bot</h3><div id="hooks" class="scroll"></div></details></div>' +
'</section>' +
'<section class="tab" id="tab-link"><div class="card"><h2>Link WhatsApp</h2><div id="pairBox"></div>' +
'<div id="pairButtons"><button onclick="pair(\'code\')">Link with a code</button><button class="grey" onclick="pair(\'qr\')">Link with a QR code</button></div>' +
'<h3>On the Grokkie phone</h3><ol style="margin:4px 0 0 18px;padding:0"><li>Open WhatsApp.</li><li>Tap the three dots, then Settings (on iPhone: Settings).</li><li>Tap Linked devices, then Link a device.</li><li>For a code: tap "Link with phone number instead" and type the code shown here. For a QR code: scan it.</li></ol>' +
'<details><summary>More info</summary><div class="more">Linking with a code needs the Grokkie phone number saved under Settings. The code or QR code changes every so often; use the newest one shown. You only need to link once. After that WhatsApp stays linked on this Umbrel.</div></details>' +
'</div></section>' +
'<section class="tab" id="tab-settings"><div class="card"><h2>Settings</h2><div class="two"><div>' +
'<label>Grokkie phone number</label><input id="phoneNumber" type="text" placeholder="27..."><div class="hint">Digits only, with country code. Only needed to link with a code.</div>' +
'<label>Grok Bot webhook URL</label><input id="webhookUrl" type="url" placeholder="https://..."><div class="hint">Where new messages are sent to Grok Bot.</div>' +
'<label>This app\'s API address on your Tailscale network</label><input id="publicApiBase" type="text" placeholder="http://umbrel:18765"><div class="hint">Where Grok Bot sends replies. Usually http://&lt;your Umbrel\'s Tailscale name&gt;:18765</div>' +
'</div><div>' +
'<label>Test group id</label><input id="testGroupJid" type="text" placeholder="1203...@g.us"><div class="hint">Grokkie replies freely here and every message wakes it.</div>' +
'<label>Groups to ignore completely (one name per line)</label><textarea id="ignoreGroupNames" rows="3"></textarea><div class="hint">Grokkie never reacts to messages in these groups.</div>' +
'<label>Alert WhatsApp number</label><input id="alertNumber" type="text" placeholder="27..."><div class="hint">Your own WhatsApp number, digits only with country code. If Grokkie cannot reach Grok Bot, it sends a short WhatsApp here. Leave empty to switch this off.</div>' +
'</div></div>' +
'<button onclick="save()">Save settings</button>' +
'<details><summary>More info</summary><div class="more">The webhook secret is under Advanced. Saving here does not change it.</div></details>' +
'</div>' +
'<div class="card"><h2>Free chats</h2><div class="hint">Grokkie may reply in these chats without asking. Every other chat gets a draft that waits for your approval. The test group is always free.</div><div id="free" class="scroll"></div>' +
'<button class="grey" onclick="addFree()">Add a chat</button><button onclick="saveFree()">Save free chats</button><button class="grey" onclick="groups()">Show my groups</button><div id="groups" class="scroll"></div></div>' +
'</section>' +
'<section class="tab" id="tab-tests"><div class="card"><h2>Wake test</h2><div class="hint">Sends 8 test messages to Grok Bot, one every 20 minutes, and times the answers. Nothing is sent on WhatsApp.</div>' +
'<div id="wt" class="scroll"></div><button onclick="wt(\'start\')">Start wake test</button><button class="grey" onclick="wt(\'stop\')">Stop</button>' +
'<details><summary>More info</summary><div class="more">The whole test takes about 2.5 hours. You can close this page; the test keeps running on the Umbrel.</div></details>' +
'</div><div class="card"><h2>Test alert number</h2><div class="hint">Sends one test WhatsApp from Grokkie to the alert number saved under Settings.</div>' +
'<button onclick="testAlert()">Test alert number</button><div id="alertTest" class="hint"></div>' +
'</div></section>' +
'<section class="tab" id="tab-advanced"><div class="card"><h2>Advanced</h2><div class="hint">Rarely needed. Change these only when Grok Bot asks you to.</div>' +
'<label>Grok Bot webhook secret</label><input id="webhookSecret" type="password" autocomplete="off" placeholder="leave empty to keep the saved one"><div class="hint" id="secretState"></div>' +
'<label><input id="apiTailnetOnly" type="checkbox"> Only accept API calls that come over Tailscale (recommended)</label>' +
'<button onclick="saveAdv()">Save</button></div>' +
'<div class="card"><h2>Tokens for Grok Bot</h2><div class="hint">Grok Bot needs these to send replies and approved drafts. Never post them anywhere.</div>' +
'<div id="tok"></div><button class="grey" onclick="tok(\'api\')">Show API token</button><button class="grey" onclick="tok(\'approve\')">Show approve token</button><button class="red" onclick="rot(\'api\')">New API token</button><button class="red" onclick="rot(\'approve\')">New approve token</button>' +
'<details><summary>More info</summary><div class="more">The API token lets Grok Bot send replies. The approve token is only for sending drafts you approved. Making a new token stops Grok Bot working until it gets the new one.</div></details>' +
'</div></section>' +
'</main></div><div id="msg"></div>' +
'<script>' + String.raw`
const $=id=>document.getElementById(id);const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let free=[],loaded=false;
const TABS=['status','link','settings','tests','advanced'];
function go(t){location.hash='#'+t}
function route(){let t=(location.hash||'').slice(1);if(!TABS.includes(t))t='status';for(const x of TABS)$('tab-'+x).classList.toggle('on',x===t);for(const a of document.querySelectorAll('#menu a'))a.classList.toggle('on',a.dataset.tab===t);window.scrollTo(0,0)}
window.addEventListener('hashchange',route);route();
function toast(t){const m=$('msg');m.textContent=t;m.style.display='block';setTimeout(()=>m.style.display='none',3500)}
async function api(p,b){const r=await fetch(p,b===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});const j=await r.json().catch(()=>({}));if(r.status===401&&p!=='/ui/login'){show(false);throw new Error('login')}if(!r.ok)throw new Error(j.error||('error '+r.status));return j}
function show(on){$('login').style.display=on?'none':'block';$('app').style.display=on?'':'none'}
async function login(){try{await api('/ui/login',{password:$('pw').value});$('pw').value='';show(true);refresh(true)}catch(e){toast(e.message)}}
async function logout(){await api('/ui/logout',{});show(false)}
function yes(v,t,f){return v?'<span class="ok">'+t+'</span>':'<span class="bad">'+f+'</span>'}
function when(t){if(!t)return 'None yet';const d=new Date(t);if(isNaN(d))return esc(t);return esc(d.toLocaleString('en-ZA',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}))}
const CONN={open:'Connected',connecting:'Connecting...',closed:'Not connected',not_paired:'Not linked',needs_phone_number:'Phone number missing',pairing_paused:'Paused while linking'};
function drawStatus(s){
const linked=!!s.paired,open=s.connection==='open',hook=!!s.webhookConfigured;
const ls=s.lastWebhookStatus;const hookBad=hook&&ls!=null&&ls!==''&&!(Number(ls)>=200&&Number(ls)<300);
$('fLinked').innerHTML=linked?'<span class="ok">Yes</span>':'<span class="bad">No</span>';
$('fConn').innerHTML=open?'<span class="ok">Connected</span>':'<span class="'+(s.connection==='connecting'?'warn':'bad')+'">'+esc(CONN[s.connection]||s.connection||'Unknown')+'</span>';
$('fPhone').textContent=s.me?'+'+s.me:'-';
$('fLast').innerHTML=when(s.lastInboundAt);
$('fHook').innerHTML=!hook?'<span class="bad">Not set</span>':hookBad?'<span class="warn">Problem ('+esc(ls)+')</span>':'<span class="ok">OK</span>';
$('fVer').textContent=s.version||'';
let level='green',big='All good',text='',tab='',btn='';
if(!linked){level='red';big='WhatsApp not linked';text='WhatsApp is not linked yet. Open Link WhatsApp and link the Grokkie phone.';tab='link';btn='Go to Link WhatsApp'}
else if(!hook){level='red';big='Grok Bot not set up';text='The Grok Bot webhook is not set. Open Settings and paste the Grok Bot webhook URL.';tab='settings';btn='Go to Settings'}
else if(s.connection==='connecting'){level='amber';big='Connecting';text='WhatsApp is connecting. Wait a minute, then look again.'}
else if(!open){level='red';big='Not connected';if(s.connection==='needs_phone_number'){text='The Grokkie phone number is missing. Open Settings and enter it.';tab='settings';btn='Go to Settings'}else text='WhatsApp is linked but not connected. If this stays for more than a few minutes, tell Grok Bot.'}
else if(hookBad){level='amber';big='Check Grok Bot';text='The last post to Grok Bot did not go through. Open "More info" below to see recent posts.'}
$('dot').className='dot '+level;$('big').textContent=big;
$('action').style.display=text?'block':'none';$('action').className='action '+(level==='red'?'red':'');$('actionText').textContent=text;
$('actionBtn').style.display=tab?'inline-block':'none';$('actionBtn').dataset.tab=tab;$('actionBtn').textContent=btn;
$('pendCount').textContent='('+esc(s.pendingCount??0)+')';
$('unans').innerHTML=(s.alertNumberSet?'':'<p class="warn">Alert number not set</p>')+'<p>Unanswered messages being watched: <b>'+esc(s.unansweredWatching??0)+'</b><br>Last unanswered alert to Grok Bot: '+when(s.lastUnansweredAlertAt)+'<br>Last backup WhatsApp to the alert number: '+when(s.lastBackupAlertAt)+'</p>';
}
async function refresh(first){let d;try{d=await api('/ui/status')}catch(e){return}show(true);const s=d.status;
drawStatus(s);
if(first||!loaded){const st=d.settings;for(const k of ['phoneNumber','webhookUrl','publicApiBase','testGroupJid','alertNumber'])$(k).value=st[k]||'';$('apiTailnetOnly').checked=!!st.apiTailnetOnly;$('ignoreGroupNames').value=(st.ignoreGroupNames||[]).join('\n');free=(st.freeChats||[]).slice();drawFree();loaded=true}
$('secretState').innerHTML=d.settings.webhookSecretSet?'<span class="ok">A secret is saved.</span>':'<span class="bad">No secret saved yet.</span>';
const pr=s.pairing||{};let pb='';if(s.paired)pb='<p class="ok">Linked'+(s.me?' as +'+esc(s.me):'')+'. Nothing to do here.</p>';else if(s.mode==='pair'&&pr.method==='code'&&pr.code)pb='<p>Type this code on the Grokkie phone:</p><div class="code">'+esc(pr.code)+'</div>';else if(s.mode==='pair'&&pr.method==='qr'&&pr.qrDataUrl)pb='<p>Scan this with the Grokkie phone:</p><img alt="QR code" src="'+esc(pr.qrDataUrl)+'">';else if(s.mode==='pair')pb='<p>Getting a code from WhatsApp...</p>';else pb='<p>Not linked yet. Choose how to link below.</p>';$('pairBox').innerHTML=pb;
$('pairButtons').style.display=s.paired?'none':'block';
const w=d.wakeTest;if(!w)$('wt').innerHTML='<p>No wake test yet.</p>';else{const sm=s.wakeTest||{};$('wt').innerHTML='<p>Test '+esc(w.testId)+': <b>'+esc(w.status)+'</b>, '+esc(sm.posted)+' of '+esc(w.planned)+' sent, '+esc(sm.acked)+' answered'+(sm.medianLatencySeconds!=null?', typical answer after '+esc(sm.medianLatencySeconds)+' s, slowest '+esc(sm.maxLatencySeconds)+' s':'')+'.</p><table><tr><th>#</th><th>Sent</th><th>Grok Bot accepted</th><th>Answered after</th></tr>'+w.posts.map(p=>'<tr><td>'+p.seq+'</td><td>'+esc(p.sentAt)+'</td><td>'+(p.webhookOk?'<span class="ok">yes</span>':esc(p.webhookStatus??'...'))+'</td><td>'+(p.latencySeconds!=null?esc(p.latencySeconds)+' s':'not yet')+'</td></tr>').join('')+'</table>'}
$('pending').innerHTML=d.pending.length?'<table>'+d.pending.map(i=>'<tr><td>#'+esc(i.id)+'</td><td>'+esc(i.status)+'</td><td>'+esc(i.chatName||i.chatId)+'</td><td>'+esc(i.text).slice(0,300)+'</td></tr>').join('')+'</table>':'<p>None.</p>';
$('hooks').innerHTML=d.webhooks.length?'<table>'+d.webhooks.map(x=>'<tr><td>'+esc(x.at)+'</td><td>'+esc(x.eventType)+(x.dryRun?' (test)':'')+'</td><td>'+esc(x.status??x.error??'')+'</td></tr>').join('')+'</table>':'<p>None yet.</p>'}
function drawFree(){$('free').innerHTML=free.map((c,i)=>'<div class="row"><input type="text" placeholder="chat id (...@g.us)" value="'+esc(c.jid)+'" oninput="free['+i+'].jid=this.value"><input type="text" placeholder="name" value="'+esc(c.label)+'" oninput="free['+i+'].label=this.value"><select onchange="free['+i+'].wakeOn=this.value"><option value="addressed"'+(c.wakeOn!=='all'?' selected':'')+'>wake when addressed</option><option value="all"'+(c.wakeOn==='all'?' selected':'')+'>wake on every message</option></select><button class="red" onclick="free.splice('+i+',1);drawFree()">x</button></div>').join('')||'<p class="hint">No extra free chats.</p>'}
function addFree(){free.push({jid:'',label:'',wakeOn:'addressed'});drawFree()}
async function saveFree(){try{const r=await api('/ui/settings',{freeChats:free});free=r.settings.freeChats;drawFree();toast('Free chats saved')}catch(e){toast(e.message)}}
async function save(){try{await api('/ui/settings',{phoneNumber:$('phoneNumber').value,webhookUrl:$('webhookUrl').value,publicApiBase:$('publicApiBase').value,testGroupJid:$('testGroupJid').value,alertNumber:$('alertNumber').value,ignoreGroupNames:$('ignoreGroupNames').value});toast('Saved');refresh()}catch(e){toast(e.message)}}
async function saveAdv(){try{await api('/ui/settings',{webhookSecret:$('webhookSecret').value,apiTailnetOnly:$('apiTailnetOnly').checked});$('webhookSecret').value='';toast('Saved');refresh()}catch(e){toast(e.message)}}
async function pair(m){try{const r=await api('/ui/pair',{method:m});if(r.error)toast(r.error);else toast('Linking started');refresh()}catch(e){toast(e.message)}}
async function groups(){try{const r=await api('/ui/groups');$('groups').innerHTML='<table>'+r.groups.map(g=>'<tr><td>'+esc(g.subject)+'</td><td class="mono">'+esc(g.jid)+'</td><td>'+esc(g.policy.reason)+'</td></tr>').join('')+'</table>'}catch(e){toast(e.message)}}
async function tok(w){try{const r=await api('/ui/token',{which:w});$('tok').innerHTML='<p>'+(w==='api'?'API token':'Approve token')+': <span class="mono">'+esc(r.token)+'</span></p>'}catch(e){toast(e.message)}}
async function rot(w){if(!confirm('Make a new '+w+' token? Grok Bot stops working until it gets the new one.'))return;try{const r=await api('/ui/token',{which:w,rotate:true});$('tok').innerHTML='<p>New '+w+' token: <span class="mono">'+esc(r.token)+'</span></p>'}catch(e){toast(e.message)}}
async function wt(a){try{const r=await api('/ui/wake-test/'+a,{});if(r.error)toast(r.error);refresh()}catch(e){toast(e.message)}}
async function testAlert(){if(!confirm('Send one test WhatsApp to the saved alert number?'))return;try{const r=await api('/ui/test-alert-number',{});$('alertTest').textContent=r.error?r.error:'Test sent. Check WhatsApp on the alert number.'}catch(e){$('alertTest').textContent=e.message}}
refresh(true);setInterval(()=>{if($('app').style.display!=='none')refresh()},4000);
` + '<\/script></body></html>';
