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
      if (req.method === 'POST' && p === '/ui/logout') return json(res, 200, { ok: true }, { 'set-cookie': 'gk_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      return json(res, 404, { error: 'unknown' });
    } catch (e) { return json(res, 400, { error: e.message }); }
  });
  server.listen(h.port, '0.0.0.0', () => h.log('info', 'setup page listening on port ' + h.port));
  return server;
}

const PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Grokkie WhatsApp</title><style>' +
'body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f5f7;color:#1d2330}main{max-width:860px;margin:0 auto;padding:18px}' +
'h1{font-size:22px;margin:6px 0 2px}h2{font-size:17px;margin:0 0 10px}.card{background:#fff;border-radius:12px;padding:16px 18px;margin:14px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}' +
'label{display:block;font-weight:600;margin:12px 0 4px}input[type=text],input[type=password],input[type=url],textarea,select{width:100%;box-sizing:border-box;padding:9px;border:1px solid #c9ced8;border-radius:8px;font:inherit}' +
'.hint{color:#5b6475;font-size:13px;margin-top:3px}button{background:#f7931a;color:#fff;border:0;border-radius:8px;padding:9px 14px;font-weight:600;cursor:pointer;margin:8px 8px 0 0}button.grey{background:#6b7280}button.red{background:#b91c1c}' +
'.ok{color:#15803d;font-weight:700}.bad{color:#b91c1c;font-weight:700}.warn{color:#b45309;font-weight:700}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e7eb;padding:5px;text-align:left;vertical-align:top}' +
'.code{font-size:34px;letter-spacing:4px;font-weight:800;font-family:ui-monospace,monospace}.mono{font-family:ui-monospace,monospace;word-break:break-all}#msg{position:fixed;top:10px;right:10px;background:#111827;color:#fff;padding:10px 14px;border-radius:8px;display:none}' +
'.row{display:grid;grid-template-columns:2fr 1.3fr 1fr auto;gap:6px;align-items:center;margin:6px 0}</style></head><body><main>' +
'<h1>Grokkie WhatsApp</h1><div class="hint">Version __VERSION__. Everything you type here stays on this Umbrel.</div>' +
'<div id="login" class="card" style="display:none"><h2>Sign in</h2><label>App password</label><input id="pw" type="password" autocomplete="current-password"><div class="hint">Umbrel shows this password on the Grokkie WhatsApp app page in the App Store (under the app\'s default password).</div><button onclick="login()">Sign in</button></div>' +
'<div id="app" style="display:none">' +
'<div class="card"><h2>Status</h2><div id="status">Loading...</div></div>' +
'<div class="card"><h2>Step 1. Settings</h2>' +
'<label>Grokkie phone number</label><input id="phoneNumber" type="text" placeholder="27..."><div class="hint">Country code and number, digits only. Needed only for linking with a code.</div>' +
'<label>Grok Bot webhook URL</label><input id="webhookUrl" type="url" placeholder="https://..."><div class="hint">Paste the webhook URL Grok Bot gave you.</div>' +
'<label>Grok Bot webhook secret</label><input id="webhookSecret" type="password" autocomplete="off" placeholder="leave empty to keep the saved one"><div class="hint" id="secretState"></div>' +
'<label>This app\'s API address on your Tailscale network</label><input id="publicApiBase" type="text" placeholder="http://umbrel:18765"><div class="hint">Grok Bot uses this to send replies. Usually http://&lt;your Umbrel\'s Tailscale name&gt;:18765</div>' +
'<label><input id="apiTailnetOnly" type="checkbox"> Only accept API calls that come over Tailscale (recommended)</label>' +
'<label>Test group id</label><input id="testGroupJid" type="text" placeholder="1203...@g.us"><div class="hint">Grokkie replies freely here and every message wakes it.</div>' +
'<label>Groups to ignore completely (one name per line)</label><textarea id="ignoreGroupNames" rows="2"></textarea>' +
'<button onclick="save()">Save settings</button></div>' +
'<div class="card"><h2>Step 2. Link WhatsApp</h2><div id="pairBox"></div><button onclick="pair(\'code\')">Link with a code</button><button class="grey" onclick="pair(\'qr\')">Link with a QR code</button>' +
'<div class="hint">On the Grokkie phone: WhatsApp, three dots (Settings), Linked devices, Link a device. For a code, tap "Link with phone number instead" and type the code shown here.</div></div>' +
'<div class="card"><h2>Free chats</h2><div class="hint">Grokkie may reply in these chats without asking. Every other chat gets a draft that waits for your approval. The test group is always free.</div><div id="free"></div>' +
'<button class="grey" onclick="addFree()">Add a chat</button><button onclick="saveFree()">Save free chats</button><button class="grey" onclick="groups()">Show my groups</button><div id="groups"></div></div>' +
'<div class="card"><h2>Wake test</h2><div class="hint">Sends 8 test messages to Grok Bot, one every 20 minutes for 2.5 hours, and measures how fast Grok Bot answers. Nothing is sent on WhatsApp.</div><div id="wt"></div><button onclick="wt(\'start\')">Start wake test</button><button class="grey" onclick="wt(\'stop\')">Stop</button></div>' +
'<div class="card"><h2>Tokens for Grok Bot</h2><div class="hint">Grok Bot needs the API token to send replies. The approve token is only for sending drafts you approved. Never post these anywhere.</div>' +
'<div id="tok"></div><button class="grey" onclick="tok(\'api\')">Show API token</button><button class="grey" onclick="tok(\'approve\')">Show approve token</button><button class="red" onclick="rot(\'api\')">New API token</button><button class="red" onclick="rot(\'approve\')">New approve token</button></div>' +
'<div class="card"><h2>Drafts waiting for approval</h2><div id="pending"></div></div>' +
'<div class="card"><h2>Recent posts to Grok Bot</h2><div id="hooks"></div></div>' +
'<button class="grey" onclick="logout()">Sign out</button></div><div id="msg"></div>' +
'<script>' + String.raw`
const $=id=>document.getElementById(id);const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let free=[],loaded=false;
function toast(t){const m=$('msg');m.textContent=t;m.style.display='block';setTimeout(()=>m.style.display='none',3500)}
async function api(p,b){const r=await fetch(p,b===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});const j=await r.json().catch(()=>({}));if(r.status===401&&p!=='/ui/login'){show(false);throw new Error('login')}if(!r.ok)throw new Error(j.error||('error '+r.status));return j}
function show(on){$('login').style.display=on?'none':'block';$('app').style.display=on?'block':'none'}
async function login(){try{await api('/ui/login',{password:$('pw').value});$('pw').value='';show(true);refresh(true)}catch(e){toast(e.message)}}
async function logout(){await api('/ui/logout',{});show(false)}
function yes(v,t,f){return v?'<span class="ok">'+t+'</span>':'<span class="bad">'+f+'</span>'}
async function refresh(first){let d;try{d=await api('/ui/status')}catch(e){return}show(true);const s=d.status;
$('status').innerHTML='<table><tr><td>WhatsApp linked</td><td>'+yes(s.paired,'Yes'+(s.me?' ('+esc(s.me)+')':''),'No, do step 2')+'</td></tr><tr><td>Connection</td><td>'+(s.connection==='open'?'<span class="ok">Connected</span>':'<span class="warn">'+esc(s.connection)+'</span>')+'</td></tr>'+
'<tr><td>Grok Bot webhook</td><td>'+yes(s.webhookConfigured,'Set','Not set, do step 1')+'</td></tr><tr><td>Last post to Grok Bot</td><td>'+esc(s.lastWebhookAt||'none')+' '+esc(s.lastWebhookStatus||'')+'</td></tr>'+
'<tr><td>Drafts waiting</td><td>'+esc(s.pendingCount)+'</td></tr><tr><td>Last freeze</td><td>'+esc(s.lastFreeze?s.lastFreeze.gapMinutes+' min at '+s.lastFreeze.detectedAt:'none')+'</td></tr></table>';
if(first||!loaded){const st=d.settings;for(const k of ['phoneNumber','webhookUrl','publicApiBase','testGroupJid'])$(k).value=st[k]||'';$('apiTailnetOnly').checked=!!st.apiTailnetOnly;$('ignoreGroupNames').value=(st.ignoreGroupNames||[]).join('\n');free=(st.freeChats||[]).slice();drawFree();loaded=true}
$('secretState').innerHTML=d.settings.webhookSecretSet?'<span class="ok">A secret is saved.</span>':'<span class="bad">No secret saved yet.</span>';
const pr=s.pairing||{};let pb='';if(s.paired)pb='<p class="ok">Linked. Nothing to do here.</p>';else if(s.mode==='pair'&&pr.method==='code'&&pr.code)pb='<p>Type this code on the Grokkie phone:</p><div class="code">'+esc(pr.code)+'</div>';else if(s.mode==='pair'&&pr.method==='qr'&&pr.qrDataUrl)pb='<p>Scan this with the Grokkie phone:</p><img alt="QR code" src="'+esc(pr.qrDataUrl)+'">';else if(s.mode==='pair')pb='<p>Getting a code from WhatsApp...</p>';$('pairBox').innerHTML=pb;
const w=d.wakeTest;if(!w)$('wt').innerHTML='<p>No wake test yet.</p>';else{const sm=s.wakeTest||{};$('wt').innerHTML='<p>Test '+esc(w.testId)+': <b>'+esc(w.status)+'</b>, '+esc(sm.posted)+' of '+esc(w.planned)+' sent, '+esc(sm.acked)+' answered'+(sm.medianLatencySeconds!=null?', typical answer after '+esc(sm.medianLatencySeconds)+' s, slowest '+esc(sm.maxLatencySeconds)+' s':'')+'.</p><table><tr><th>#</th><th>Sent</th><th>Grok Bot accepted</th><th>Answered after</th></tr>'+w.posts.map(p=>'<tr><td>'+p.seq+'</td><td>'+esc(p.sentAt)+'</td><td>'+(p.webhookOk?'<span class="ok">yes</span>':esc(p.webhookStatus??'...'))+'</td><td>'+(p.latencySeconds!=null?esc(p.latencySeconds)+' s':'not yet')+'</td></tr>').join('')+'</table>'}
$('pending').innerHTML=d.pending.length?'<table>'+d.pending.map(i=>'<tr><td>#'+esc(i.id)+'</td><td>'+esc(i.status)+'</td><td>'+esc(i.chatName||i.chatId)+'</td><td>'+esc(i.text).slice(0,300)+'</td></tr>').join('')+'</table>':'<p>None.</p>';
$('hooks').innerHTML=d.webhooks.length?'<table>'+d.webhooks.map(x=>'<tr><td>'+esc(x.at)+'</td><td>'+esc(x.eventType)+(x.dryRun?' (test)':'')+'</td><td>'+esc(x.status??x.error??'')+'</td></tr>').join('')+'</table>':'<p>None yet.</p>'}
function drawFree(){$('free').innerHTML=free.map((c,i)=>'<div class="row"><input type="text" placeholder="chat id (...@g.us)" value="'+esc(c.jid)+'" oninput="free['+i+'].jid=this.value"><input type="text" placeholder="name" value="'+esc(c.label)+'" oninput="free['+i+'].label=this.value"><select onchange="free['+i+'].wakeOn=this.value"><option value="addressed"'+(c.wakeOn!=='all'?' selected':'')+'>wake when addressed</option><option value="all"'+(c.wakeOn==='all'?' selected':'')+'>wake on every message</option></select><button class="red" onclick="free.splice('+i+',1);drawFree()">x</button></div>').join('')||'<p class="hint">No extra free chats.</p>'}
function addFree(){free.push({jid:'',label:'',wakeOn:'addressed'});drawFree()}
async function saveFree(){try{const r=await api('/ui/settings',{freeChats:free});free=r.settings.freeChats;drawFree();toast('Free chats saved')}catch(e){toast(e.message)}}
async function save(){try{await api('/ui/settings',{phoneNumber:$('phoneNumber').value,webhookUrl:$('webhookUrl').value,webhookSecret:$('webhookSecret').value,publicApiBase:$('publicApiBase').value,apiTailnetOnly:$('apiTailnetOnly').checked,testGroupJid:$('testGroupJid').value,ignoreGroupNames:$('ignoreGroupNames').value});$('webhookSecret').value='';toast('Saved');refresh()}catch(e){toast(e.message)}}
async function pair(m){try{const r=await api('/ui/pair',{method:m});if(r.error)toast(r.error);else toast('Linking started');refresh()}catch(e){toast(e.message)}}
async function groups(){try{const r=await api('/ui/groups');$('groups').innerHTML='<table>'+r.groups.map(g=>'<tr><td>'+esc(g.subject)+'</td><td class="mono">'+esc(g.jid)+'</td><td>'+esc(g.policy.reason)+'</td></tr>').join('')+'</table>'}catch(e){toast(e.message)}}
async function tok(w){try{const r=await api('/ui/token',{which:w});$('tok').innerHTML='<p>'+(w==='api'?'API token':'Approve token')+': <span class="mono">'+esc(r.token)+'</span></p>'}catch(e){toast(e.message)}}
async function rot(w){if(!confirm('Make a new '+w+' token? Grok Bot stops working until it gets the new one.'))return;try{const r=await api('/ui/token',{which:w,rotate:true});$('tok').innerHTML='<p>New '+w+' token: <span class="mono">'+esc(r.token)+'</span></p>'}catch(e){toast(e.message)}}
async function wt(a){try{const r=await api('/ui/wake-test/'+a,{});if(r.error)toast(r.error);refresh()}catch(e){toast(e.message)}}
refresh(true);setInterval(()=>{if($('app').style.display==='block')refresh()},4000);
` + '<\/script></body></html>';
