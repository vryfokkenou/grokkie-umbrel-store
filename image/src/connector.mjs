// Grokkie WhatsApp connector, Umbrel app edition (Baileys, no browser, no AI).
// Holds the WhatsApp linked-device connection for the Grokkie number, logs every message,
// wakes the Grok Bot webhook routine only for relevant messages, and sends through an
// API (bearer token, Tailscale addresses only by default) that enforces the per-chat approval rule.
// A setup page (behind Umbrel login plus the app password) holds all settings and secrets,
// so nothing secret lives in the image or the git repo.
// Modes: offline (API only, no WhatsApp), online (connect if paired), pair (link by pairing code or QR).
import makeWASocket, {
  useMultiFileAuthState, makeCacheableSignalKeyStore, DisconnectReason, Browsers,
  getContentType, normalizeMessageContent, downloadMediaMessage,
  isJidGroup, jidNormalizedUser, areJidsSameUser
} from 'baileys';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { decideWake } from './wake.mjs';
import { chatPolicy, ipAllowed } from './policy.mjs';
import { startUi } from './ui.mjs';
import { linked } from './linked.mjs';
import { createWatch, normalizeAlertNumber } from './unanswered.mjs';
import { memberEvents, editedContent, pollOptions, pollVoteInfo, readLogs } from './logevents.mjs';
import QRCode from 'qrcode';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const DATA = process.env.DATA_DIR || '/data';
const SECRETS = path.join(DATA, 'secrets');
const API_PORT = Number(process.env.API_PORT || 8765);
const UI_PORT = Number(process.env.UI_PORT || 3000);
// Fixed behaviour (not user settings).
const DEFAULTS = {
  port: API_PORT, debounceMs: 4000, maxBatchWaitMs: 15000, dailySendCap: 150, minGapMs: 4000,
  retentionDays: 90, mediaMaxMb: 50, autoPairOnLogout: true, maxPairCodesPerHour: 3, contextMessages: 15,
  offlineCatchupMinutes: 120, disconnectAlertSeconds: 120, alertRepeatMinutes: 30, logIgnored: true,
  dryRunTestGroupJid: '000000000000000000-dryrun@g.us'
};
// User settings, edited on the setup page and stored in DATA/settings.json (never in git or the image).
const SETTINGS_DEFAULTS = {
  phoneNumber: '', webhookUrl: '', testGroupName: 'test grok setup', testGroupJid: null,
  freeChats: [], ignoreGroupNames: ['TSK Surf EXPERIENCE'], apiTailnetOnly: true, publicApiBase: '',
  alertNumber: '' // 0.2.4: WhatsApp number that gets the backup alert when Grok Bot cannot be reached (empty = off)
};
const SETTINGS_FILE = path.join(DATA, 'settings.json');
const CONFIG = { ...DEFAULTS, ...SETTINGS_DEFAULTS };
function loadSettings() { let s = {}; try { s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {} Object.assign(CONFIG, SETTINGS_DEFAULTS, s, DEFAULTS); CONFIG.webhookSecretFile = path.join(SECRETS, 'webhook-secret'); }
loadSettings();
const SESSION = path.join(SECRETS, 'session');
const P = {
  logs: path.join(DATA, 'logs'), media: path.join(DATA, 'media'), queue: path.join(DATA, 'queue'),
  heartbeat: path.join(DATA, 'heartbeat.json'), state: path.join(DATA, 'state.json'),
  mode: path.join(DATA, 'mode'), pid: path.join(DATA, 'connector.pid'),
  pairingCode: path.join(DATA, 'pairing-code.txt'), pending: path.join(DATA, 'queue', 'pending.json'),
  sendCount: path.join(DATA, 'send-count.json'), apiLog: path.join(DATA, 'logs', 'api-requests.jsonl'),
  webhookLog: path.join(DATA, 'logs', 'webhook.jsonl'), webhookFailed: path.join(DATA, 'queue', 'webhook-failed.jsonl'),
  unanswered: path.join(DATA, 'unanswered.json')
};
for (const d of [DATA, P.logs, P.media, P.queue, path.join(P.media, 'outbox')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });

// ---------- small helpers ----------
const now = () => new Date();
const pad = n => String(n).padStart(2, '0');
const sast = d => new Date(d.getTime() + 2 * 3600000); // South Africa: UTC+2 all year
const localDay = (d = now()) => { const x = sast(d); return x.getUTCFullYear() + '-' + pad(x.getUTCMonth() + 1) + '-' + pad(x.getUTCDate()); };
const localIso = (d = now()) => { const x = sast(d); return localDay(d) + 'T' + pad(x.getUTCHours()) + ':' + pad(x.getUTCMinutes()) + ':' + pad(x.getUTCSeconds()) + '+02:00'; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = ms => Math.floor(Math.random() * ms);
const digits = jid => (jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
const appendJsonl = (file, obj) => fsp.appendFile(file, JSON.stringify(obj) + '\n', { mode: 0o600 }).catch(() => {});
const readJson = (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } };
const writeJsonAtomic = (file, obj) => { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 }); fs.renameSync(tmp, file); };
function log(level, msg, extra) {
  const line = localIso() + ' ' + level.toUpperCase() + ' ' + msg + (extra ? ' ' + JSON.stringify(extra) : '');
  console.log(line);
}
// Minimal logger handed to Baileys (warnings and errors only, to the connector log).
const baileysLogger = {
  level: 'warn',
  child() { return baileysLogger; },
  trace() {}, debug() {}, info() {},
  warn(o, m) { log('baileys-warn', String(m || ''), typeof o === 'object' ? { msg: o && o.msg, err: o && o.err && String(o.err) } : { o: String(o) }); },
  error(o, m) { log('baileys-error', String(m || ''), typeof o === 'object' ? { msg: o && o.msg, err: o && o.err && String(o.err) } : { o: String(o) }); }
};

// (single-instance lock not needed: the container runs one process)

const argMode = (process.argv.find(a => a.startsWith('--mode=')) || '').split('=')[1];
let MODE = argMode || (fs.existsSync(P.mode) ? fs.readFileSync(P.mode, 'utf8').trim() : 'online');
if (!['offline', 'online', 'pair'].includes(MODE)) MODE = 'offline';
const setMode = m => { MODE = m; fs.writeFileSync(P.mode, m + '\n', { mode: 0o600 }); };

// ---------- state ----------
const state = readJson(P.state, {});
if (CONFIG.testGroupJid) state.testGroupJid = CONFIG.testGroupJid;
const saveState = () => writeJsonAtomic(P.state, state);
let sock = null;
let connection = 'closed';
let me = { id: null, lid: null };
let lastOpenAt = null, disconnectedSince = null, alertSentForDisconnect = false;
let lastInboundAt = null, lastWebhookAt = null, lastWebhookStatus = null;
let pairCodesIssued = [];
const pairing = { code: null, codeAt: null, qr: null, qrDataUrl: null, qrAt: null };
const pairMethod = () => { try { return fs.readFileSync(path.join(DATA, 'pair-method'), 'utf8').trim() === 'qr' ? 'qr' : 'code'; } catch { return 'code'; } };
let reconnectAttempt = 0;
let stopping = false;
const msgCache = new Map(); // id -> WAMessage (for quoting and retries)
const groupCache = new Map(); // jid -> { subject, at }
const recentByChat = new Map(); // jid -> recent log records (context)

function cacheMsg(m) {
  if (!m || !m.key || !m.key.id) return;
  msgCache.set(m.key.id, m);
  if (msgCache.size > 2000) msgCache.delete(msgCache.keys().next().value);
}
function remember(rec) {
  const arr = recentByChat.get(rec.chatId) || [];
  arr.push({ at: rec.at, senderName: rec.senderName, senderNumber: rec.senderNumber, fromMe: rec.fromMe, type: rec.type, text: rec.text, messageId: rec.messageId, forwarded: !!rec.forwarded });
  while (arr.length > 40) arr.shift();
  recentByChat.set(rec.chatId, arr);
}
// Grokkie's own identities: phone-number JID and LID (WhatsApp's newer hidden id, e.g. 1234567890123@lid).
// Mentions in groups arrive as LIDs, so both must be known. Sources: auth creds (me.id, me.lid) and the socket user.
const credsMe = () => { const c = (sessionCreds && sessionCreds.me) || (readJson(path.join(SESSION, 'creds.json'), {}).me) || {}; return c; };
function refreshMe(user) {
  const c = credsMe();
  const id = (user && user.id) || c.id || me.id;
  const lid = (user && user.lid) || c.lid || me.lid;
  me = { id: id ? jidNormalizedUser(id) : null, lid: lid ? jidNormalizedUser(lid) : null };
}
const isMe = jid => {
  if (!jid) return false;
  if (!me.lid || !me.id) refreshMe(null);
  return !!((me.id && areJidsSameUser(jid, me.id)) || (me.lid && areJidsSameUser(jid, me.lid)));
};
const myNumbers = () => { if (!me.lid || !me.id) refreshMe(null); return [me.id && digits(me.id), me.lid && digits(me.lid), CONFIG.phoneNumber].filter(Boolean); };
const norm = s => (s || '').trim().toLowerCase();
function isTestGroup(jid, subject) {
  if (!jid) return false;
  if (state.testGroupJid) return jid === state.testGroupJid;
  return norm(subject) === norm(CONFIG.testGroupName);
}
const isIgnored = subject => (CONFIG.ignoreGroupNames || []).some(n => norm(n) === norm(subject));
const policyFor = (jid, subject) => chatPolicy(jid, { testGroupJid: state.testGroupJid || CONFIG.testGroupJid, isTestGroup: isTestGroup(jid, subject), freeChats: CONFIG.freeChats });

async function groupSubject(jid) {
  const c = groupCache.get(jid);
  if (c && Date.now() - c.at < 30 * 60 * 1000) return c.subject;
  if (!sock || connection !== 'open') return c ? c.subject : null;
  try { const md = await sock.groupMetadata(jid); groupCache.set(jid, { subject: md.subject, at: Date.now() }); return md.subject; }
  catch { return c ? c.subject : null; }
}

// ---------- webhook ----------
function webhookSecret() { try { return fs.readFileSync(CONFIG.webhookSecretFile, 'utf8').trim(); } catch { return ''; } }
async function postWebhook(payload) {
  payload.source = 'grokkie-whatsapp-connector';
  payload.connectorVersion = VERSION;
  payload.sentAt = localIso();
  payload.localApi = { base: CONFIG.publicApiBase || null, auth: 'Authorization: Bearer <Grokkie API token>; /approve and /reject also need X-Approve-Token', note: 'Reach this over Tailscale. Media paths in this payload are inside the app; fetch them with GET /media?path=...' };
  if (!CONFIG.webhookUrl || !webhookSecret()) {
    await appendJsonl(P.webhookLog, { at: localIso(), eventType: payload.eventType, chatId: payload.chatId, dryRun: !!payload.dryRun, error: 'webhook not configured on the setup page' });
    await appendJsonl(P.webhookFailed, { at: localIso(), payload });
    return { ok: false, error: 'webhook not configured' };
  }
  const body = JSON.stringify(payload);
  const delays = [0, 2000, 10000, 30000];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await sleep(delays[i]);
    try {
      const res = await fetch(CONFIG.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + webhookSecret() }, body, signal: AbortSignal.timeout(15000) });
      lastWebhookAt = localIso(); lastWebhookStatus = res.status;
      const txt = (await res.text()).slice(0, 300);
      await appendJsonl(P.webhookLog, { at: localIso(), eventType: payload.eventType, chatId: payload.chatId, dryRun: !!payload.dryRun, testId: payload.testId || null, seq: payload.seq ?? null, status: res.status, attempt: i + 1, response: txt });
      if (res.ok) { let runUuid = null; try { runUuid = JSON.parse(txt).runUuid || null; } catch {} return { ok: true, status: res.status, runUuid, attempt: i + 1 }; }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
    } catch (e) {
      lastWebhookStatus = 'error: ' + e.message;
      await appendJsonl(P.webhookLog, { at: localIso(), eventType: payload.eventType, chatId: payload.chatId, error: e.message, attempt: i + 1 });
    }
  }
  await appendJsonl(P.webhookFailed, { at: localIso(), payload });
  log('error', 'webhook delivery failed, saved to queue/webhook-failed.jsonl', { eventType: payload.eventType });
  return { ok: false, status: lastWebhookStatus };
}
// 0.2.4: one attempt, 20 s timeout. Used for safety-net retries and unanswered alerts.
async function postWebhookOnce(payload, timeoutMs = 20000) {
  payload.source = 'grokkie-whatsapp-connector';
  payload.connectorVersion = VERSION;
  payload.sentAt = localIso();
  payload.localApi = { base: CONFIG.publicApiBase || null, auth: 'Authorization: Bearer <Grokkie API token>; /approve and /reject also need X-Approve-Token', note: 'Reach this over Tailscale. Media paths in this payload are inside the app; fetch them with GET /media?path=...' };
  const tag = { eventType: payload.eventType, alertType: payload.alertType || null, retry: payload.retry === true, chatId: payload.chatId || null };
  if (!CONFIG.webhookUrl || !webhookSecret()) {
    await appendJsonl(P.webhookLog, { at: localIso(), ...tag, error: 'webhook not configured on the setup page' });
    return { ok: false, status: 'webhook not configured' };
  }
  try {
    const res = await fetch(CONFIG.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + webhookSecret() }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
    lastWebhookAt = localIso(); lastWebhookStatus = res.status;
    const txt = (await res.text()).slice(0, 300);
    await appendJsonl(P.webhookLog, { at: localIso(), ...tag, status: res.status, attempt: 1, response: txt });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    lastWebhookStatus = 'error: ' + e.message;
    await appendJsonl(P.webhookLog, { at: localIso(), ...tag, error: e.message, attempt: 1 });
    return { ok: false, status: 'error: ' + e.message };
  }
}

// ---------- 0.2.4: unanswered-message safety net ----------
let watch = createWatch(readJson(P.unanswered, {}));
const watchSummary = () => { const w = watch.summary(); return { ...w, lastUnansweredAlertAt: w.lastUnansweredAlertAt ? localIso(new Date(w.lastUnansweredAlertAt)) : null, lastBackupAlertAt: w.lastBackupAlertAt ? localIso(new Date(w.lastBackupAlertAt)) : null }; };
const saveWatch = () => { try { writeJsonAtomic(P.unanswered, watch.toJSON()); } catch (e) { log('error', 'could not save unanswered state', { err: e.message }); } };
const alertNumberSet = () => !!CONFIG.alertNumber;
const hhmm = ms => { const x = sast(new Date(ms)); return pad(x.getUTCHours()) + ':' + pad(x.getUTCMinutes()); };
// Phone-number and LID forms of a chat can both appear; treat them as the same chat when marking handled.
function chatAliases(chatId) {
  const out = [chatId];
  try {
    const c = credsMe();
    if (c.id && c.lid) {
      if (areJidsSameUser(chatId, c.id)) out.push(jidNormalizedUser(c.lid));
      if (areJidsSameUser(chatId, c.lid)) out.push(jidNormalizedUser(c.id));
    }
  } catch {}
  return out;
}
function watchForwarded(recs, payload) {
  try { watch.track(recs, payload, chatAliases(recs[0].chatId)); saveWatch(); } catch (e) { log('error', 'could not track forwarded message', { err: e.message }); }
}
function watchHandled(chatId) {
  try { const n = watch.markHandled(chatAliases(chatId)); if (n) { saveWatch(); log('info', 'reply recorded, messages marked handled', { chatId, count: n }); } } catch (e) { log('error', 'could not mark handled', { err: e.message }); }
}

// Backup: WhatsApp from Grokkie straight to the alert number. Never forwarded to the webhook, never marks anything handled.
async function sendBackupWhatsApp(text, kind) {
  if (!alertNumberSet()) { log('warn', 'backup WhatsApp not sent: alert number not set', { kind }); return { sent: false, reason: 'alert number not set' }; }
  if (!sock || connection !== 'open') { log('warn', 'backup WhatsApp not sent: WhatsApp not connected', { kind }); return { sent: false, reason: 'WhatsApp not connected' }; }
  try {
    const r = await pacedSend({ chatId: CONFIG.alertNumber + '@s.whatsapp.net', text, via: 'backup-alert' });
    watch.noteBackupSent(kind); saveWatch();
    log('warn', 'backup WhatsApp sent to the alert number', { kind, messageId: r.messageId });
    return { sent: true, messageId: r.messageId };
  } catch (e) { log('error', 'backup WhatsApp failed', { kind, err: e.message }); return { sent: false, reason: e.message }; }
}
async function backupOnWebhookFailure(info) {
  if (!alertNumberSet()) { log('warn', 'webhook failed and no alert number is set, so no backup WhatsApp', { what: info.what }); return; }
  const d = watch.backupDecision(); saveWatch();
  if (d === 'skip') { log('warn', 'backup WhatsApp skipped (rate limit)', { what: info.what }); return; }
  if (d === 'still') return sendBackupWhatsApp('Grokkie still cannot reach Grok Bot. Messages may be waiting without an answer. Please check.', 'still_unreachable');
  const chat = info.chatName || info.chatId || 'a chat';
  const sender = info.senderName || (info.senderNumber ? '+' + info.senderNumber : 'someone');
  const text = info.what === 'alert'
    ? 'Grokkie could not reach Grok Bot to report an unanswered message in ' + chat + '. Please check.'
    : 'Grokkie could not reach Grok Bot to answer a message in ' + chat + ' from ' + sender + ' at ' + hhmm(info.at || Date.now()) + '. Please check.';
  return sendBackupWhatsApp(text, 'unreachable');
}
async function testAlertNumber() {
  if (!alertNumberSet()) return { error: 'No alert number saved. Enter it under Settings, "Alert WhatsApp number", and save first.' };
  if (!sock || connection !== 'open') return { error: 'WhatsApp is not connected, so the test could not be sent.' };
  try {
    const r = await pacedSend({ chatId: CONFIG.alertNumber + '@s.whatsapp.net', text: 'Grokkie test: this is the alert number. If Grok Bot cannot be reached, alerts like this will arrive here.', via: 'alert-number-test' });
    return { sent: true, messageId: r.messageId };
  } catch (e) { return { error: 'The test could not be sent: ' + e.message }; }
}

let watchBusy = false;
async function unansweredTick() {
  if (watchBusy) return;
  watchBusy = true;
  try {
    const { retries, alerts } = watch.due();
    if (retries.length || alerts.length) saveWatch();
    for (const b of retries) {
      const open = b.msgs.filter(m => !m.handledAt && !m.doneAt);
      log('warn', 'no reply within 2 minutes; posting the message to Grok Bot again', { chatId: b.chatId, messages: open.length });
      const payload = { ...JSON.parse(JSON.stringify(b.payload)), retry: true, retryOf: b.payload.messageId || null, firstSentAt: localIso(new Date(b.createdAt)) };
      const r = await postWebhookOnce(payload);
      b.retryResult = r.ok ? 'ok' : String(r.status); saveWatch();
      if (!r.ok && !b.dryRun) { const last = b.msgs[b.msgs.length - 1]; await backupOnWebhookFailure({ what: 'retry', chatId: b.chatId, chatName: b.chatName, senderName: last.senderName, senderNumber: last.senderNumber, at: last.receivedAt }); }
    }
    for (const a of alerts) {
      const first = a.messages[0];
      log('warn', 'message still unanswered after the retry; alerting Grok Bot', { chatId: a.chatId, count: a.messages.length });
      const payload = {
        eventType: 'alert', alertType: 'unanswered', type: 'unanswered', dryRun: !!a.dryRun,
        chatId: a.chatId, chatName: a.chatName, count: a.messages.length,
        senderName: first.senderName, senderNumber: first.senderNumber, text: first.text, receivedAt: first.receivedAt,
        messages: a.messages,
        message: a.messages.length + ' message(s) in ' + (a.chatName || a.chatId) + ' got no reply from Grok Bot within about 4 minutes, even after the app sent them again. Please check and answer.'
      };
      const r = await postWebhookOnce(payload);
      if (!r.ok && !a.dryRun) await backupOnWebhookFailure({ what: 'alert', chatId: a.chatId, chatName: a.chatName });
    }
  } catch (e) { log('error', 'unanswered check failed', { err: e.message }); }
  finally { watchBusy = false; }
}
setInterval(unansweredTick, 5000);

const lastAlertAt = {};
async function alert(alertType, details = {}, force = false) {
  const t = Date.now();
  if (!force && lastAlertAt[alertType] && t - lastAlertAt[alertType] < CONFIG.alertRepeatMinutes * 60000) return;
  lastAlertAt[alertType] = t;
  log('warn', 'ALERT ' + alertType, details);
  await postWebhook({ eventType: 'alert', alertType, phoneNumber: CONFIG.phoneNumber, mode: MODE, connection, ...details });
}

// ---------- inbound: extract, log, filter, debounce ----------
function textOf(content) {
  if (!content) return '';
  return content.conversation || (content.extendedTextMessage && content.extendedTextMessage.text) ||
    (content.imageMessage && content.imageMessage.caption) || (content.videoMessage && content.videoMessage.caption) ||
    (content.documentMessage && content.documentMessage.caption) || (content.pollCreationMessage && content.pollCreationMessage.name) ||
    (content.pollCreationMessageV3 && content.pollCreationMessageV3.name) || '';
}
const MEDIA = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker' };
const EXT = { image: 'jpg', video: 'mp4', audio: 'ogg', sticker: 'webp', document: 'bin' };

async function onMessages({ messages, type }) {
  for (const m of messages) {
    try { await handleRaw(m, type); } catch (e) { log('error', 'inbound handling failed', { err: e.message }); }
  }
}
async function handleRaw(m, upsertType) {
  cacheMsg(m);
  const jid = m.key && m.key.remoteJid;
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return;
  const content = normalizeMessageContent(m.message);
  if (!content) return;
  const ctype = getContentType(content);
  if (!ctype || ctype === 'senderKeyDistributionMessage' || ctype === 'messageContextInfo') return;
  const isGroup = !!isJidGroup(jid);
  const subject = isGroup ? await groupSubject(jid) : null;
  const fromMe = !!m.key.fromMe;
  const senderJid = fromMe ? me.id : (isGroup ? m.key.participant : jid);
  const alts = [senderJid, m.key.participantAlt, m.key.remoteJidAlt].filter(Boolean);
  const pnJid = alts.find(j => j.endsWith('@s.whatsapp.net'));
  const inner = content[ctype] || {};
  const ctx = inner.contextInfo || null;
  let type = MEDIA[ctype] || (ctype === 'reactionMessage' ? 'reaction' : ctype === 'protocolMessage' ? 'protocol' : ctype === 'conversation' || ctype === 'extendedTextMessage' ? 'text' : ctype.replace(/Message$/, ''));
  let text = textOf(content);
  if (type === 'reaction') text = (inner.text || '') + ' (reaction to ' + (inner.key && inner.key.id) + ')';
  if (type === 'protocol') {
    if (inner.editedMessage) { type = 'edit'; text = textOf(normalizeMessageContent(inner.editedMessage)); }
    else if (inner.type === 0 || inner.type === 'REVOKE') { type = 'delete'; text = '(deleted ' + (inner.key && inner.key.id) + ')'; }
    else return;
  }
  const ts = Number(m.messageTimestamp || 0) * 1000 || Date.now();
  const rec = {
    at: localIso(new Date(ts)), loggedAt: localIso(), direction: fromMe ? 'out' : 'in', upsertType,
    chatId: jid, chatName: isGroup ? subject : (fromMe ? null : (m.pushName || digits(pnJid || senderJid))), isGroup,
    isTestGroup: isGroup && isTestGroup(jid, subject), ignored: isGroup && isIgnored(subject),
    sendPolicy: policyFor(jid, subject).send, wakeAll: policyFor(jid, subject).wakeAll,
    senderJid, senderName: fromMe ? 'Grokkie' : (m.pushName || null), senderNumber: digits(pnJid || senderJid) || null, fromMe,
    messageId: m.key.id, type, text,
    mentions: (ctx && ctx.mentionedJid) || [],
    quoted: ctx && ctx.stanzaId ? { messageId: ctx.stanzaId, participant: ctx.participant || null, participantAlt: ctx.participantAlt || null, isGrokkie: isMe(ctx.participant) || isMe(ctx.participantAlt), text: textOf(normalizeMessageContent(ctx.quotedMessage)) } : null,
    offline: upsertType === 'append',
    mediaPath: null
  };
  if (rec.isTestGroup && !state.testGroupJid) { state.testGroupJid = jid; saveState(); log('info', 'pinned test group jid', { jid }); }
  if (rec.ignored && !CONFIG.logIgnored) return;
  if (MEDIA[ctype] && !rec.ignored) {
    const size = Number(inner.fileLength || 0);
    if (size <= CONFIG.mediaMaxMb * 1024 * 1024) {
      try {
        const dir = path.join(P.media, localDay());
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        let ext = EXT[type];
        if (type === 'document' && inner.fileName && inner.fileName.includes('.')) ext = inner.fileName.split('.').pop().replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
        const file = path.join(dir, m.key.id + '.' + ext);
        const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage });
        fs.writeFileSync(file, buf, { mode: 0o600 });
        rec.mediaPath = file;
        rec.mediaMime = inner.mimetype || null;
        if (type === 'audio') rec.voiceNote = !!inner.ptt;
      } catch (e) { rec.mediaError = e.message; }
    } else rec.mediaError = 'too large';
  }
  await handleRecord(rec);
}

// ---------- 0.2.5: extra log events (logged only; they never wake Grok Bot and never change replies) ----------
// Member changes, edits and poll votes are written to the same daily file logs/messages-YYYY-MM-DD.jsonl,
// with direction 'event' so they are easy to tell apart from messages.
async function chatFields(jid) {
  const isGroup = !!isJidGroup(jid);
  const subject = isGroup ? await groupSubject(jid) : null;
  return { chatId: jid, chatName: isGroup ? subject : null, isGroup, isTestGroup: isGroup && isTestGroup(jid, subject), ignored: isGroup && isIgnored(subject) };
}
async function appendEvent(rec) {
  if (rec.ignored && !CONFIG.logIgnored) return;
  await appendJsonl(path.join(P.logs, 'messages-' + localDay() + '.jsonl'), rec);
}
async function onGroupParticipants(u) {
  try {
    const evs = memberEvents(u);
    if (!evs.length) return;
    const cf = await chatFields(u.id);
    for (const e of evs) await appendEvent({ at: localIso(), loggedAt: localIso(), direction: 'event', ...cf, ...e });
  } catch (e) { log('error', 'could not log member change', { err: e.message }); }
}
async function onMessagesUpdate(updates) {
  for (const u of updates || []) {
    try {
      const key = (u && u.key) || {};
      const jid = key.remoteJid;
      if (!jid || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) continue;
      const upd = u.update || {};
      const edited = editedContent(upd, normalizeMessageContent);
      if (edited) {
        const cf = await chatFields(jid);
        const orig = msgCache.get(key.id);
        const senderJid = key.fromMe ? me.id : (cf.isGroup ? key.participant : jid);
        const pn = [senderJid, key.participantAlt, key.remoteJidAlt].filter(Boolean).find(j => j.endsWith('@s.whatsapp.net'));
        const ctype = getContentType(edited);
        const ts = Number(upd.messageTimestamp || 0) * 1000;
        await appendEvent({
          at: localIso(ts ? new Date(ts) : now()), loggedAt: localIso(), direction: 'event', event: 'edit', type: 'edit', ...cf,
          messageId: key.id || null, fromMe: !!key.fromMe,
          senderJid: senderJid || null, senderName: key.fromMe ? 'Grokkie' : ((orig && orig.pushName) || null), senderNumber: digits(pn || senderJid) || null,
          text: textOf(edited), newType: ctype || null,
          previousText: orig ? textOf(normalizeMessageContent(orig.message)) : null
        });
      }
      if (Array.isArray(upd.pollUpdates) && upd.pollUpdates.length) {
        const cf = await chatFields(jid);
        const pollMsg = msgCache.get(key.id);
        const poll = pollMsg ? pollOptions(normalizeMessageContent(pollMsg.message)) : null;
        for (const pu of upd.pollUpdates) {
          const v = pollVoteInfo(pu, poll);
          v.pollMessageId = key.id || null;
          const chosen = v.selectedOptions.map((n, i) => n === null ? 'unknown option (' + v.selectedHashes[i].slice(0, 8) + ')' : n);
          await appendEvent({
            at: localIso(pu.senderTimestampMs ? new Date(Number(pu.senderTimestampMs)) : now()), loggedAt: localIso(), direction: 'event', event: 'poll_vote', type: 'poll_vote', ...cf,
            ...v, senderName: v.voterFromMe ? 'Grokkie' : null, senderNumber: v.voterNumber,
            text: v.voteRemoved ? '(vote removed)' : chosen.join(', ')
          });
        }
      }
    } catch (e) { log('error', 'could not log message update', { err: e.message }); }
  }
}

// message ids already handled (woken or deliberately skipped), persisted so a restart or redelivery never wakes twice
const SEEN = path.join(DATA, 'seen-ids.json');
const seenIds = new Map(Object.entries(readJson(SEEN, {})));
let seenDirty = false;
function markSeen(id) { if (!id) return; seenIds.set(id, Date.now()); seenDirty = true; }
function saveSeen() {
  if (!seenDirty) return;
  const cutoff = Date.now() - 3 * 86400000;
  for (const [k, t] of seenIds) if (t < cutoff) seenIds.delete(k);
  try { writeJsonAtomic(SEEN, Object.fromEntries(seenIds)); seenDirty = false; } catch (e) { log('error', 'could not save seen ids', { err: e.message }); }
}
setInterval(saveSeen, 30000);
// ids already logged before this version (so a redelivery of an old message, e.g. today's missed ones, never wakes late): read from the message logs of the last 3 days
(function seedSeen() {
  try {
    for (const f of fs.readdirSync(P.logs)) {
      if (!/^messages-.*\.jsonl$/.test(f)) continue;
      if (fs.statSync(path.join(P.logs, f)).mtimeMs < Date.now() - 3 * 86400000) continue;
      for (const line of fs.readFileSync(path.join(P.logs, f), 'utf8').split('\n')) {
        if (!line) continue;
        try { const j = JSON.parse(line); if (j.messageId && j.direction === 'in' && !seenIds.has(j.messageId)) seenIds.set(j.messageId, Date.parse(j.loggedAt) || Date.now()); } catch {}
      }
    }
    seenDirty = true;
  } catch {}
})();

const missed = []; // relevant messages that did not wake Grokkie, reported by the missed-wake alert
async function handleRecord(rec) {
  lastInboundAt = localIso();
  let d;
  try {
    d = decideWake(rec, { now: Date.now(), catchupMinutes: CONFIG.offlineCatchupMinutes, isMe, alreadySeen: id => seenIds.has(id), myNumbers: myNumbers() });
  } catch (e) {
    d = { wake: null, skip: 'wake_decision_error: ' + e.message, relevant: true, offline: rec.upsertType === 'append' };
    log('error', 'wake decision failed', { err: e.message, messageId: rec.messageId });
  }
  rec.wake = d.wake;
  rec.wakeSkip = d.skip;
  if (d.wake) markSeen(rec.messageId);
  if (!rec.ignored) remember(rec);
  await appendJsonl(path.join(P.logs, 'messages-' + localDay() + '.jsonl'), rec);
  if (d.wake) queueForWebhook(rec);
  else if (d.relevant && !rec.dryRun) {
    log('warn', 'relevant message did not wake Grokkie', { messageId: rec.messageId, chat: rec.chatName || rec.chatId, skip: d.skip, upsertType: rec.upsertType, ageMinutes: d.ageMinutes });
    if (d.skip !== 'duplicate_already_handled') missed.push({ at: rec.at, loggedAt: rec.loggedAt, chatName: rec.chatName, chatId: rec.chatId, senderName: rec.senderName, text: (rec.text || '').slice(0, 120), type: rec.type, skip: d.skip, upsertType: rec.upsertType });
  }
}
// Missed-wake alert: if a message that should have woken Grokkie did not, tell the webhook within about a minute.
setInterval(async () => {
  if (!missed.length) return;
  const items = missed.splice(0, missed.length);
  await alert('missed_wake', { count: items.length, messages: items.slice(-20), message: items.length + ' message(s) that should have woken Grokkie were logged without waking it. Hermann decides whether to answer them late.' }, true);
}, 60000);

const batches = new Map(); // chatId -> { recs, timer, first }
function queueForWebhook(rec) {
  let b = batches.get(rec.chatId);
  if (!b) { b = { recs: [], timer: null, first: Date.now() }; batches.set(rec.chatId, b); }
  b.recs.push(rec);
  clearTimeout(b.timer);
  const wait = Math.max(0, Math.min(CONFIG.debounceMs, CONFIG.maxBatchWaitMs - (Date.now() - b.first)));
  b.timer = setTimeout(() => flushBatch(rec.chatId), wait);
}
async function flushBatch(chatId) {
  const b = batches.get(chatId);
  if (!b) return;
  batches.delete(chatId);
  const last = b.recs[b.recs.length - 1];
  const ids = new Set(b.recs.map(r => r.messageId));
  const context = (recentByChat.get(chatId) || []).filter(r => !ids.has(r.messageId)).slice(-CONFIG.contextMessages);
  const dryRun = b.recs.some(r => r.dryRun);
  const payload = {
    eventType: 'message', dryRun, test: dryRun,
    chatId, chatName: last.chatName, isGroup: last.isGroup, isTestGroup: last.isTestGroup,
    wakeReason: last.wake, senderName: last.senderName, senderNumber: last.senderNumber, senderJid: last.senderJid,
    text: b.recs.length === 1 ? last.text : b.recs.map(r => (r.senderName || r.senderNumber) + ': ' + r.text).join('\n'),
    messageId: last.messageId, quoted: last.quoted, mediaPath: last.mediaPath, mediaType: MEDIA_TYPES(last), voiceNote: !!last.voiceNote,
    messageCount: b.recs.length, messages: b.recs, recentContext: context,
    deliveredWhileOffline: b.recs.some(r => r.upsertType === 'append'),
    sendPolicy: last.sendPolicy === 'free' ? 'free chat: POST /send sends after a short typing pause' : 'approval chat: POST /send only queues a draft for Hermann to approve in the Grok Bot chat'
  };
  if (dryRun) payload.probe = { note: 'dry run: nothing may be sent. To prove the API is reachable, call GET ' + (CONFIG.publicApiBase || '<api base>') + '/health?probe=' + (last.probeId || 'dryrun') + ' and/or POST /send with "dryRun": true.', probeId: last.probeId || null };
  for (const r of b.recs) r.forwarded = true;
  // Dry runs (/dev/fake-inbound) are not watched, except in a local test (GROKKIE_TEST_WATCH_DRYRUN=1, never set in the image).
  const watched = !dryRun || process.env.GROKKIE_TEST_WATCH_DRYRUN === '1';
  if (watched) watchForwarded(b.recs, payload);
  const res = await postWebhook(payload);
  if (watched && !(res && res.ok)) await backupOnWebhookFailure({ what: 'original', chatId, chatName: last.chatName, senderName: last.senderName, senderNumber: last.senderNumber, at: Date.now() });
}
function MEDIA_TYPES(r) { return r.mediaPath ? r.type : null; }

// ---------- outbound: pending queue, pacing, cap ----------
const pendingStore = () => readJson(P.pending, { seq: 0, items: [] });
function addPending(req, why) {
  const st = pendingStore();
  st.seq += 1;
  const item = { id: st.seq, createdAt: localIso(), status: 'pending', reason: why, chatId: req.chatId, chatName: req.chatName || null, text: req.text || '', quotedMessageId: req.quotedMessageId || null, mediaPath: req.mediaPath || null, mediaType: req.mediaType || null, note: req.note || null };
  st.items.push(item);
  writeJsonAtomic(P.pending, st);
  return item;
}
function sendsToday() { const c = readJson(P.sendCount, {}); return c[localDay()] || 0; }
function countSend() { const c = readJson(P.sendCount, {}); const d = localDay(); const out = { [d]: (c[d] || 0) + 1 }; writeJsonAtomic(P.sendCount, out); }
let sendChain = Promise.resolve();
let lastSendAt = 0;
function pacedSend(req) {
  const run = sendChain.then(() => doSend(req));
  sendChain = run.catch(() => {});
  return run;
}
async function doSend(req) {
  if (!sock || connection !== 'open') {
    for (let i = 0; i < 10 && (!sock || connection !== 'open'); i++) await sleep(1000);
    if (!sock || connection !== 'open') { const e = new Error('WhatsApp is not connected'); e.status = 503; throw e; }
  }
  if (sendsToday() >= CONFIG.dailySendCap) { const e = new Error('daily send cap reached (' + CONFIG.dailySendCap + ')'); e.status = 429; throw e; }
  const gap = CONFIG.minGapMs + jitter(2000) - (Date.now() - lastSendAt);
  if (gap > 0) await sleep(gap);
  const chat = req.chatId;
  try { if (!isJidGroup(chat)) await sock.presenceSubscribe(chat); } catch {}
  try { await sock.sendPresenceUpdate(req.mediaType === 'audio' ? 'recording' : 'composing', chat); } catch {}
  await sleep(Math.min(1500 + 35 * (req.text || '').length, 8000) + jitter(1200));
  try { await sock.sendPresenceUpdate('paused', chat); } catch {}
  let content;
  if (req.mediaPath && req.mediaType === 'image') content = { image: { url: req.mediaPath }, caption: req.text || undefined };
  else if (req.mediaPath && req.mediaType === 'video') content = { video: { url: req.mediaPath }, caption: req.text || undefined };
  else if (req.mediaPath && req.mediaType === 'audio') content = { audio: { url: req.mediaPath }, ptt: true, mimetype: 'audio/ogg; codecs=opus' };
  else if (req.mediaPath) content = { document: { url: req.mediaPath }, fileName: path.basename(req.mediaPath), caption: req.text || undefined, mimetype: req.mimetype || 'application/octet-stream' };
  else content = { text: req.text };
  if (Array.isArray(req.mentions) && req.mentions.length) content.mentions = req.mentions;
  const opts = {};
  if (req.quotedMessageId && msgCache.get(req.quotedMessageId)) opts.quoted = msgCache.get(req.quotedMessageId);
  const sent = await sock.sendMessage(chat, content, opts);
  lastSendAt = Date.now();
  countSend();
  if (sent) cacheMsg(sent);
  const rec = { at: localIso(), loggedAt: localIso(), direction: 'out', chatId: chat, chatName: req.chatName || null, isGroup: !!isJidGroup(chat), fromMe: true, senderName: 'Grokkie', messageId: sent && sent.key && sent.key.id, type: req.mediaPath ? req.mediaType || 'document' : 'text', text: req.text || '', via: req.via || 'api', approvedId: req.approvedId || null };
  remember(rec);
  await appendJsonl(path.join(P.logs, 'messages-' + localDay() + '.jsonl'), rec);
  return { messageId: rec.messageId };
}

// ---------- tokens ----------
function tokenFile(name) {
  const f = path.join(SECRETS, name);
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}
const apiToken = () => tokenFile('api-token');
const approveToken = () => tokenFile('approve-token');
function rotateToken(name) { fs.writeFileSync(path.join(SECRETS, name), crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600 }); return tokenFile(name); }
apiToken(); approveToken();
function safeEq(a, b) { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function readBody(req, limit = 2e6) { return new Promise((res, rej) => { let s = ''; req.on('data', c => { s += c; if (s.length > limit) { rej(new Error('body too large')); req.destroy(); } }); req.on('end', () => { try { res(s ? JSON.parse(s) : {}); } catch (e) { rej(new Error('invalid JSON')); } }); }); }
function reply(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj, null, 1)); }
function health() {
  const st = pendingStore();
  return { ok: true, version: VERSION, mode: MODE, connection, paired: isRegistered(), me: me.id ? digits(me.id) : null,
    testGroupJid: state.testGroupJid, freeChats: (CONFIG.freeChats || []).map(c => c.jid), myLid: me.lid ? digits(me.lid) : null, lastFreeze: state.lastFreeze || null, lastOpenAt, disconnectedSince, lastInboundAt, lastWebhookAt, lastWebhookStatus,
    webhookConfigured: !!(CONFIG.webhookUrl && webhookSecret()), sendsToday: sendsToday(), dailySendCap: CONFIG.dailySendCap, pendingCount: st.items.filter(i => i.status === 'pending').length,
    wakeTest: wakeTestSummary(), ...watchSummary(), alertNumberSet: alertNumberSet(), time: localIso() };
}
let sessionCreds = null;
const isRegistered = () => linked(sessionCreds) || linked(readJson(path.join(SESSION, 'creds.json'), {}));

// Media paths given to /send must be inside this app's media folder (never other files, e.g. secrets).
function safeMediaPath(p) {
  if (!p) return null;
  const abs = path.resolve(P.media, String(p).startsWith('/') ? path.relative(P.media, p) : p);
  if (!abs.startsWith(P.media + path.sep)) { const e = new Error('mediaPath must be inside ' + P.media); e.status = 400; throw e; }
  if (!fs.existsSync(abs)) { const e = new Error('mediaPath does not exist'); e.status = 400; throw e; }
  return abs;
}
function stageUpload(body) {
  // Optional: mediaBase64 + fileName lets a caller on another machine send a file.
  if (!body.mediaBase64) return body;
  const buf = Buffer.from(String(body.mediaBase64), 'base64');
  if (buf.length > CONFIG.mediaMaxMb * 1024 * 1024) { const e = new Error('media too large'); e.status = 413; throw e; }
  const name = (crypto.randomBytes(6).toString('hex') + '-' + String(body.fileName || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')).slice(0, 80);
  const f = path.join(P.media, 'outbox', name);
  fs.writeFileSync(f, buf, { mode: 0o600 });
  const out = { ...body, mediaPath: f }; delete out.mediaBase64; return out;
}

const secretSetCalls = []; // rate limit for POST /config/webhook-secret
// ---------- API (bearer token; Tailscale addresses only unless turned off on the setup page) ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const remote = req.socket.remoteAddress;
  if (req.method === 'GET' && url.pathname === '/healthz') return reply(res, 200, { ok: true, version: VERSION, connection, paired: isRegistered() });
  if (CONFIG.apiTailnetOnly && !ipAllowed(remote)) { appendJsonl(P.apiLog, { at: localIso(), method: req.method, path: url.pathname, remote, denied: 'not a Tailscale address' }); return reply(res, 403, { error: 'API accepts Tailscale addresses only (100.64.0.0/10). Change this on the setup page if needed.' }); }
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ') || !safeEq(auth.slice(7).trim(), apiToken())) { appendJsonl(P.apiLog, { at: localIso(), method: req.method, path: url.pathname, remote, denied: 'bad or missing bearer token' }); return reply(res, 401, { error: 'bearer token missing or wrong' }); }
  let body = {};
  try { if (req.method === 'POST') body = await readBody(req, 75e6); } catch (e) { return reply(res, 400, { error: e.message }); }
  await appendJsonl(P.apiLog, { at: localIso(), method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), remote, ua: req.headers['user-agent'] || null,
    chatId: body.chatId || null, dryRun: body.dryRun === true, id: body.id || null, textPreview: typeof body.text === 'string' ? body.text.slice(0, 120) : null });
  // 0.2.1: set the Grok Bot webhook secret over the API, so it never has to go through chat or the setup page.
  // Needs the API bearer token (checked above), the approve token, and the tailnet check (above). The value is never logged or echoed.
  if (req.method === 'POST' && url.pathname === '/config/webhook-secret') {
    const now = Date.now();
    while (secretSetCalls.length && secretSetCalls[0] < now - 10 * 60000) secretSetCalls.shift();
    if (secretSetCalls.length >= 10) { appendJsonl(P.apiLog, { at: localIso(), method: req.method, path: url.pathname, remote, denied: 'rate limited' }); return reply(res, 429, { error: 'too many attempts, wait 10 minutes' }); }
    secretSetCalls.push(now);
    if (!safeEq(req.headers['x-approve-token'], approveToken())) { appendJsonl(P.apiLog, { at: localIso(), method: req.method, path: url.pathname, remote, denied: 'approve token missing or wrong' }); return reply(res, 403, { error: 'approve token missing or wrong (send it as X-Approve-Token)' }); }
    const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
    if (!secret || secret.length > 1000 || /[\r\n]/.test(secret)) return reply(res, 400, { error: 'body must be {"secret": "..."} with a non-empty secret' });
    const f = path.join(SECRETS, 'webhook-secret');
    fs.writeFileSync(f, secret + '\n', { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    appendJsonl(P.apiLog, { at: localIso(), method: req.method, path: url.pathname, remote, result: 'webhook secret saved' });
    log('info', 'webhook secret saved through the API');
    return reply(res, 200, { webhookSecretSet: !!webhookSecret() });
  }
  try {
    const p = url.pathname;
    if (req.method === 'GET' && p === '/health') return reply(res, 200, health());
    // 0.2.5: read-only view of the daily message log. GET only; there is no route that changes or deletes logs.
    if (req.method === 'GET' && p === '/logs') return reply(res, 200, readLogs(P.logs, Object.fromEntries(url.searchParams)));
    if (req.method === 'GET' && p === '/pending') { const st = pendingStore(); const all = url.searchParams.get('all') === '1'; return reply(res, 200, { items: all ? st.items : st.items.filter(i => i.status === 'pending') }); }
    if (req.method === 'GET' && p === '/chats') return reply(res, 200, { groups: await listGroups(url.searchParams.get('q')) });
    if (req.method === 'GET' && p === '/media') {
      const f = safeMediaPath(url.searchParams.get('path'));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(f).size }); return fs.createReadStream(f).pipe(res);
    }
    if (req.method === 'POST' && (p === '/send' || p === '/queue')) {
      body = stageUpload(body);
      if (!body.chatId || (!body.text && !body.mediaPath)) return reply(res, 400, { error: 'chatId and text (or mediaPath / mediaBase64) are required' });
      if (body.mediaPath) body.mediaPath = safeMediaPath(body.mediaPath);
      const subject = isJidGroup(body.chatId) ? (groupCache.get(body.chatId) || {}).subject : null;
      const pol = policyFor(body.chatId, subject);
      const free = pol.send === 'free' || (body.dryRun === true && body.chatId === CONFIG.dryRunTestGroupJid);
      if (body.dryRun === true) return reply(res, 200, { result: 'dry_run', wouldDo: p === '/queue' || !free ? 'queue_for_approval' : 'send_now', policy: pol, sent: false });
      if (p === '/send' && free) { const r = await pacedSend({ ...body, via: 'free-chat-auto' }); watchHandled(body.chatId); return reply(res, 200, { result: 'sent', ...r }); }
      const item = addPending(body, p === '/queue' ? 'queued on request' : 'approval chat: needs Hermann approval');
      watchHandled(body.chatId);
      return reply(res, 202, { result: 'queued', id: item.id, note: 'Not sent. Waiting for Hermann to approve the exact wording in the Grok Bot chat.' });
    }
    if (req.method === 'POST' && (p === '/approve' || p === '/reject')) {
      if (!safeEq(req.headers['x-approve-token'], approveToken())) return reply(res, 403, { error: 'approve token missing or wrong' });
      const st = pendingStore();
      const item = st.items.find(i => i.id === Number(body.id));
      if (!item) return reply(res, 404, { error: 'no such pending id' });
      if (item.status !== 'pending') return reply(res, 409, { error: 'item is ' + item.status, item });
      if (p === '/reject') { item.status = 'rejected'; item.decidedAt = localIso(); writeJsonAtomic(P.pending, st); return reply(res, 200, { result: 'rejected', item }); }
      if (body.dryRun === true) return reply(res, 200, { result: 'dry_run', wouldSend: item });
      item.status = 'sending'; writeJsonAtomic(P.pending, st);
      try {
        const r = await pacedSend({ ...item, via: 'approved', approvedId: item.id });
        const st2 = pendingStore(); const it2 = st2.items.find(i => i.id === item.id); it2.status = 'sent'; it2.sentAt = localIso(); it2.messageId = r.messageId; writeJsonAtomic(P.pending, st2);
        return reply(res, 200, { result: 'sent', item: it2 });
      } catch (e) {
        const st2 = pendingStore(); const it2 = st2.items.find(i => i.id === item.id); it2.status = 'pending'; it2.lastError = e.message; writeJsonAtomic(P.pending, st2);
        return reply(res, e.status || 500, { error: e.message, item: it2 });
      }
    }
    if (req.method === 'POST' && p === '/wake-test/start') return reply(res, 200, startWakeTest(body));
    if (req.method === 'POST' && p === '/wake-test/stop') return reply(res, 200, stopWakeTest('stopped via API'));
    if (req.method === 'POST' && p === '/wake-test/ack') return reply(res, 200, ackWakeTest(body));
    if (req.method === 'GET' && p === '/wake-test') return reply(res, 200, readJson(P.wakeTest, null) || { none: true });
    if (req.method === 'POST' && p === '/dev/fake-inbound') {
      const probeId = 'probe-' + Date.now();
      const rec = { at: localIso(), loggedAt: localIso(), direction: 'in', upsertType: 'notify', dryRun: true, test: true, probeId,
        chatId: body.chatId || CONFIG.dryRunTestGroupJid, chatName: body.chatName || null, isGroup: !!body.isGroup,
        isTestGroup: !!body.isTestGroup, ignored: !!body.isGroup && isIgnored(body.chatName),
        sendPolicy: policyFor(body.chatId || CONFIG.dryRunTestGroupJid, body.chatName).send, wakeAll: policyFor(body.chatId || CONFIG.dryRunTestGroupJid, body.chatName).wakeAll,
        senderJid: (body.senderNumber || '0') + '@s.whatsapp.net', senderName: body.senderName || 'Dry run', senderNumber: body.senderNumber || null, fromMe: false,
        messageId: 'DRYRUN-' + crypto.randomBytes(6).toString('hex'), type: 'text', text: body.text || '(dry run)', mentions: [], mentionsMe: !!body.mentionsMe, replyToMe: !!body.replyToMe,
        quoted: body.quoted || null, mediaPath: null };
      await handleRecord(rec);
      return reply(res, 200, { result: 'accepted', wake: rec.wake, probeId, messageId: rec.messageId, note: rec.wake ? 'will be posted to the webhook after the debounce window' : 'logged only, would not wake Grokkie' });
    }
    return reply(res, 404, { error: 'unknown endpoint' });
  } catch (e) { return reply(res, e.status || 500, { error: e.message }); }
});
server.on('error', e => { log('error', 'API could not start', { err: e.message }); process.exit(4); });
server.listen(API_PORT, '0.0.0.0', () => log('info', 'API listening on port ' + API_PORT, { mode: MODE, tailnetOnly: CONFIG.apiTailnetOnly }));

async function listGroups(q) {
  if (sock && connection === 'open') { try { const g = await sock.groupFetchAllParticipating(); for (const [jid, md] of Object.entries(g)) groupCache.set(jid, { subject: md.subject, at: Date.now() }); } catch {} }
  q = norm(q);
  return [...groupCache.entries()].map(([jid, v]) => ({ jid, subject: v.subject, isTestGroup: isTestGroup(jid, v.subject), ignored: isIgnored(v.subject), policy: policyFor(jid, v.subject) })).filter(g => !q || norm(g.subject).includes(q));
}

// ---------- wake test: dry-run webhooks on a timer, to measure how fast Grok Bot reacts ----------
P.wakeTest = path.join(DATA, 'wake-test.json');
const WT_LOG = path.join(P.logs, 'wake-test.jsonl');
const FAST_OK = process.env.ALLOW_FAST_WAKE_TEST === '1';
function wakeTestSummary() {
  const t = readJson(P.wakeTest, null);
  if (!t) return null;
  const acks = t.posts.filter(x => x.ackAt);
  const lat = acks.map(x => x.latencySeconds).sort((a, b) => a - b);
  return { testId: t.testId, status: t.status, startedAt: t.startedAt, intervalMinutes: t.intervalMinutes, durationMinutes: t.durationMinutes, planned: t.planned, posted: t.posts.length, acked: acks.length,
    medianLatencySeconds: lat.length ? lat[Math.floor(lat.length / 2)] : null, maxLatencySeconds: lat.length ? lat[lat.length - 1] : null, nextDueAt: t.status === 'running' ? new Date(t.startMs + t.posts.length * t.intervalMinutes * 60000).toISOString() : null };
}
function startWakeTest(opts = {}) {
  const cur = readJson(P.wakeTest, null);
  if (cur && cur.status === 'running') return { error: 'a wake test is already running', summary: wakeTestSummary() };
  let intervalMinutes = 20, durationMinutes = 150;
  if (FAST_OK && opts.intervalMinutes) intervalMinutes = Math.max(0.05, Number(opts.intervalMinutes));
  if (FAST_OK && opts.durationMinutes) durationMinutes = Math.max(intervalMinutes, Number(opts.durationMinutes));
  // posts at 0, 20, 40 ... up to and including the duration: 8 posts over 2.5 hours
  const planned = Math.floor(durationMinutes / intervalMinutes + 1e-9) + 1;
  const t = { testId: 'wt-' + localDay().replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex'), status: 'running', startedAt: localIso(), startMs: Date.now(), intervalMinutes, durationMinutes, planned, posts: [] };
  writeJsonAtomic(P.wakeTest, t);
  appendJsonl(WT_LOG, { at: localIso(), event: 'start', testId: t.testId, intervalMinutes, durationMinutes, planned: t.planned });
  log('info', 'wake test started', { testId: t.testId, intervalMinutes, durationMinutes });
  setTimeout(wakeTestTick, 200);
  return { started: true, summary: wakeTestSummary() };
}
function stopWakeTest(why) {
  const t = readJson(P.wakeTest, null);
  if (!t || t.status !== 'running') return { stopped: false, note: 'no running wake test' };
  t.status = 'stopped'; t.stoppedAt = localIso(); t.stopReason = why; writeJsonAtomic(P.wakeTest, t);
  appendJsonl(WT_LOG, { at: localIso(), event: 'stop', testId: t.testId, reason: why });
  return { stopped: true, summary: wakeTestSummary() };
}
function ackWakeTest(b) {
  const t = readJson(P.wakeTest, null);
  if (!t || t.testId !== b.testId) return { error: 'unknown testId' };
  const post = t.posts.find(x => x.seq === Number(b.seq));
  if (!post) return { error: 'unknown seq' };
  if (!post.ackAt) {
    post.ackAt = new Date().toISOString(); post.runStartedAt = b.runStartedAt || null;
    post.latencySeconds = Math.round((Date.parse(post.ackAt) - Date.parse(post.sentAtUtc)) / 100) / 10;
    writeJsonAtomic(P.wakeTest, t);
    appendJsonl(WT_LOG, { at: localIso(), event: 'ack', testId: t.testId, seq: post.seq, sentAtUtc: post.sentAtUtc, ackAt: post.ackAt, runStartedAt: post.runStartedAt, latencySeconds: post.latencySeconds });
  }
  return { ok: true, seq: post.seq, latencySeconds: post.latencySeconds };
}
let wtBusy = false;
async function wakeTestTick() {
  if (wtBusy) return; wtBusy = true;
  try {
    const t = readJson(P.wakeTest, null);
    if (!t || t.status !== 'running') return;
    const seq = t.posts.length + 1;
    if (seq > t.planned) {
      t.status = 'finished'; t.finishedAt = localIso(); writeJsonAtomic(P.wakeTest, t);
      appendJsonl(WT_LOG, { at: localIso(), event: 'finished', testId: t.testId, summary: wakeTestSummary() });
      log('info', 'wake test finished', wakeTestSummary());
      return;
    }
    const dueMs = t.startMs + (seq - 1) * t.intervalMinutes * 60000;
    if (Date.now() < dueMs) return;
    const sentAtUtc = new Date().toISOString();
    const post = { seq, dueAt: new Date(dueMs).toISOString(), sentAtUtc, sentAt: localIso(), lateBySeconds: Math.round((Date.now() - dueMs) / 1000) };
    t.posts.push(post); writeJsonAtomic(P.wakeTest, t);
    const r = await postWebhook({ eventType: 'wake_test', dryRun: true, test: true, testId: t.testId, seq, of: t.planned, sentAt: post.sentAt, sentAtUtc,
      instructions: 'DRY RUN wake test. Do not send or queue any WhatsApp message and do not reply anywhere. As your first action, POST ' + (CONFIG.publicApiBase || '<api base>') + '/wake-test/ack with JSON {"testId":"' + t.testId + '","seq":' + seq + ',"runStartedAt":"<ISO time your run started>"} and header Authorization: Bearer <Grokkie API token>. Then append one line to /workspace/whatsapp/wake-test-log.md with testId, seq, sentAt and the time your run started. Then stop.' });
    const t2 = readJson(P.wakeTest, t); const p2 = t2.posts.find(x => x.seq === seq);
    Object.assign(p2, { webhookOk: !!(r && r.ok), webhookStatus: r && r.status, runUuid: r && r.runUuid || null, webhookDoneAt: new Date().toISOString() });
    writeJsonAtomic(P.wakeTest, t2);
    appendJsonl(WT_LOG, { at: localIso(), event: 'post', testId: t.testId, seq, sentAtUtc, webhookOk: p2.webhookOk, status: p2.webhookStatus, runUuid: p2.runUuid });
  } catch (e) { log('error', 'wake test tick failed', { err: e.message }); }
  finally { wtBusy = false; }
}
setInterval(wakeTestTick, 5000);

// ---------- WhatsApp connection ----------
async function connect() {
  if (stopping) return;
  const { state: auth, saveCreds } = await useMultiFileAuthState(SESSION);
  sessionCreds = auth.creds;
  if (MODE === 'online' && !linked(auth.creds)) { connection = 'not_paired'; log('warn', 'online mode but not paired; staying idle. Open the setup page and click Link WhatsApp.'); return; }
  if (MODE === 'pair' && !linked(auth.creds) && !CONFIG.phoneNumber && pairMethod() === 'code') { connection = 'needs_phone_number'; log('warn', 'pair mode needs the phone number on the setup page'); return; }
  if (MODE === 'pair' && linked(auth.creds)) { log('info', 'already paired; switching to online'); setMode('online'); }
  let codeRequested = false;
  sock = makeWASocket({
    auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, baileysLogger) },
    logger: baileysLogger, browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false,
    syncFullHistory: false, shouldSyncHistoryMessage: () => false,
    getMessage: async key => (msgCache.get(key.id) || {}).message || undefined,
    cachedGroupMetadata: async () => undefined
  });
  const mySock = sock;
  mySock.ev.on('creds.update', saveCreds);
  mySock.ev.on('messages.upsert', onMessages);
  mySock.ev.on('groups.update', ups => { for (const u of ups) if (u.id && u.subject) groupCache.set(u.id, { subject: u.subject, at: Date.now() }); });
  // 0.2.5: log only (no wake, no reply)
  mySock.ev.on('group-participants.update', onGroupParticipants);
  mySock.ev.on('messages.update', onMessagesUpdate);
  mySock.ev.on('connection.update', async u => {
    if (mySock !== sock) return;
    if (u.qr && MODE === 'pair' && !linked(auth.creds)) {
      if (pairMethod() === 'qr') { pairing.qr = u.qr; pairing.qrAt = Date.now(); pairing.code = null; try { pairing.qrDataUrl = await QRCode.toDataURL(u.qr, { margin: 2, width: 320 }); } catch {} }
      else if (!codeRequested) { codeRequested = true; await issuePairingCode(mySock, u.reason || 'pairing mode started'); }
    }
    if (u.connection === 'connecting') connection = 'connecting';
    if (u.connection === 'open') {
      connection = 'open'; reconnectAttempt = 0; lastOpenAt = localIso();
      refreshMe(mySock.user);
      // 0.2.3: after QR linking Baileys leaves creds.registered false; record it so the saved session is consistent.
      if (!auth.creds.registered && (auth.creds.me?.id || mySock.user?.id)) {
        auth.creds.registered = true;
        try { await saveCreds(); } catch (e) { log('warn', 'could not save linked mark', { err: e.message }); }
      }
      log('info', 'connected to WhatsApp', { me: digits(me.id), lid: me.lid ? digits(me.lid) : null });
      checkResumeGap('after reconnect');
      try { fs.unlinkSync(P.pairingCode); } catch {}
      pairing.qr = null; pairing.qrDataUrl = null; pairing.code = null;
      if (MODE === 'pair') { setMode('online'); await alert('paired', { message: 'Grokkie connector is linked and online.' }, true); }
      else if (alertSentForDisconnect) await alert('recovered', { message: 'Connection restored.', downSince: disconnectedSince }, true);
      disconnectedSince = null; alertSentForDisconnect = false;
      try { const g = await mySock.groupFetchAllParticipating(); for (const [jid, md] of Object.entries(g)) { groupCache.set(jid, { subject: md.subject, at: Date.now() }); if (!state.testGroupJid && isTestGroup(jid, md.subject)) { state.testGroupJid = jid; saveState(); log('info', 'pinned test group jid', { jid }); } } } catch {}
      backupSession();
    }
    if (u.connection === 'close') {
      connection = 'closed';
      const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output ? u.lastDisconnect.error.output.statusCode : undefined;
      log('warn', 'connection closed', { code, err: u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.message });
      if (!disconnectedSince) disconnectedSince = localIso();
      if (stopping) return;
      if (code === DisconnectReason.loggedOut) return onLoggedOut();
      if (code === DisconnectReason.connectionReplaced) { await alert('connection_replaced', { message: 'Another client took over this linked session. Not reconnecting automatically.' }, true); return; }
      if (code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) { await alert('connection_refused', { statusCode: code, message: 'WhatsApp refused the connection. Not reconnecting automatically.' }, true); return; }
      if (MODE === 'pair' && !linked(auth.creds) && code !== DisconnectReason.restartRequired && pairing.startedAt && Date.now() - pairing.startedAt > 5 * 60000) {
        log('warn', 'linking not finished within 5 minutes; stopped. Click Link WhatsApp again on the setup page.');
        setMode('online'); connection = 'not_paired'; pairing.qr = null; pairing.qrDataUrl = null; pairing.code = null; return;
      }
      if (MODE === 'pair' && !linked(auth.creds) && code !== DisconnectReason.restartRequired) {
        // pairing code expired or socket dropped before linking; issue a new code (rate-limited)
        setTimeout(connect, 3000); return;
      }
      const delay = code === DisconnectReason.restartRequired ? 0 : Math.min(30000, 1000 * Math.pow(2, reconnectAttempt)) + jitter(500);
      reconnectAttempt++;
      setTimeout(connect, delay);
    }
  });
}
async function issuePairingCode(s, reason, alertType) {
  const hourAgo = Date.now() - 3600000;
  pairCodesIssued = pairCodesIssued.filter(t => t > hourAgo);
  if (pairCodesIssued.length >= CONFIG.maxPairCodesPerHour) {
    log('warn', 'pairing code limit reached for this hour; stopping pairing attempts');
    await alert('pairing_paused', { message: 'Too many pairing codes this hour. Click Link WhatsApp on the setup page again later.' }, true);
    stopping = true; try { s.end(undefined); } catch {} stopping = false; connection = 'pairing_paused';
    return null;
  }
  try {
    if (!CONFIG.phoneNumber) throw new Error('no phone number set on the setup page');
    const code = await s.requestPairingCode(String(CONFIG.phoneNumber).replace(/[^0-9]/g, ''));
    pairCodesIssued.push(Date.now());
    const pretty = code.length === 8 ? code.slice(0, 4) + '-' + code.slice(4) : code;
    fs.writeFileSync(P.pairingCode, pretty + '\n' + localIso() + '\n', { mode: 0o600 });
    pairing.code = pretty; pairing.codeAt = Date.now();
    log('info', 'pairing code issued (shown on the setup page)');
    const instructions = 'On the Grokkie phone: WhatsApp > three dots (Settings) > Linked devices > Link a device > Link with phone number instead > type the code. Use it within a few minutes.';
    if (alertType) await alert(alertType, { needsRelink: true, pairingCode: pretty, instructions, reason }, true);
    else await postWebhook({ eventType: 'pairing_code', pairingCode: pretty, phoneNumber: CONFIG.phoneNumber, instructions, reason });
    return pretty;
  } catch (e) {
    log('error', 'could not get pairing code', { err: e.message });
    if (alertType) await alert(alertType, { needsRelink: true, pairingCode: null, error: e.message, message: 'Could not get a pairing code automatically. Open the Grokkie app on the Umbrel and click Link WhatsApp.' }, true);
    return null;
  }
}
async function onLoggedOut() {
  log('error', 'logged out by WhatsApp (device removed)');
  const aside = path.join(SECRETS, 'session-loggedout-' + Date.now());
  try { fs.renameSync(SESSION, aside); } catch {}
  if (!CONFIG.autoPairOnLogout) { setMode('online'); connection = 'not_paired'; return alert('logged_out', { needsRelink: true, pairingCode: null, message: 'Logged out. Open the Grokkie app on the Umbrel and click Link WhatsApp.' }, true); }
  setMode('pair');
  const { state: auth, saveCreds } = await useMultiFileAuthState(SESSION);
  sessionCreds = auth.creds;
  sock = makeWASocket({ auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, baileysLogger) }, logger: baileysLogger, browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false, syncFullHistory: false, shouldSyncHistoryMessage: () => false });
  const s = sock; let done = false;
  s.ev.on('creds.update', saveCreds);
  s.ev.on('connection.update', async u => {
    if (u.qr && !done) { done = true; await issuePairingCode(s, 'logged out by WhatsApp', 'logged_out'); }
    if (u.connection === 'close' && s === sock && !stopping) setTimeout(connect, 3000);
  });
}

// ---------- housekeeping ----------
// Freeze detection. The heartbeat runs every 30 s. If the wall clock jumps far more than that between
// two heartbeats, this process (or the whole box) was frozen or paused in between.
let lastBeatWall = Date.now();
let startedAt = Date.now();
function noteFreeze(gapMs, how) {
  const gapMin = Math.round(gapMs / 6000) / 10;
  state.lastFreeze = { detectedAt: localIso(), gapMinutes: gapMin, how };
  saveState();
  log('warn', 'freeze detected', state.lastFreeze);
  alert('connector_frozen', { gapMinutes: gapMin, how, frozenFromAbout: localIso(new Date(Date.now() - gapMs)), message: 'The Grokkie connector (Umbrel app) was frozen or stopped for about ' + gapMin + ' minutes. It is running again. Messages that arrived meanwhile are delivered by WhatsApp as offline ("append") messages.' }, true);
}
function checkResumeGap(how) {
  const gap = Date.now() - lastBeatWall;
  lastBeatWall = Date.now();
  if (gap > 120000) noteFreeze(gap, how);
}
function heartbeat() {
  checkResumeGap('heartbeat gap in the running connector');
  try { writeJsonAtomic(P.heartbeat, { ts: Date.now(), ...health() }); } catch (e) { log('error', 'heartbeat write failed', { err: e.message }); }
  if (MODE !== 'offline' && connection !== 'open' && disconnectedSince && !alertSentForDisconnect && MODE === 'online' && isRegistered()) {
    if (Date.now() - Date.parse(disconnectedSince) > CONFIG.disconnectAlertSeconds * 1000) { alertSentForDisconnect = true; alert('disconnected', { since: disconnectedSince, message: 'Grokkie connector has been disconnected and is retrying.' }, true); }
  }
}
function cleanup() {
  const cutoff = Date.now() - CONFIG.retentionDays * 86400000;
  for (const dir of [P.logs, P.media]) {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      try { const st = fs.statSync(fp); if (st.mtimeMs < cutoff) fs.rmSync(fp, { recursive: true, force: true }); } catch {}
    }
  }
}
let lastBackupDay = null;
function backupSession() {
  if (!isRegistered() || lastBackupDay === localDay()) return;
  lastBackupDay = localDay();
  const bdir = path.join(SECRETS, 'backups');
  fs.mkdirSync(bdir, { recursive: true, mode: 0o700 });
  const out = path.join(bdir, 'session-' + localDay() + '.tgz');
  execFile('tar', ['-czf', out, '-C', SECRETS, 'session'], err => {
    if (err) return log('warn', 'session backup failed', { err: err.message });
    fs.chmodSync(out, 0o600);
    const files = fs.readdirSync(bdir).filter(f => f.startsWith('session-')).sort();
    while (files.length > 3) fs.rmSync(path.join(bdir, files.shift()));
  });
}
// On startup: if the previous heartbeat is old, the previous connector was frozen, stopped or the box was paused.
(function startupFreezeCheck() {
  const hb = readJson(P.heartbeat, null);
  heartbeat();
  if (hb && hb.ts && Date.now() - hb.ts > 120000 && MODE !== 'offline') {
    setTimeout(() => noteFreeze(Date.now() - hb.ts, 'previous heartbeat was ' + Math.round((Date.now() - hb.ts) / 60000) + ' minutes old at startup (the app was restarted, stopped or the Umbrel was off)'), 15000);
  }
})();
setInterval(heartbeat, 30000);
// Self-check: Docker restarts the container when this process exits with an error (restart: on-failure).
// If a paired connector has been unable to reconnect for 15 minutes, exit so it starts fresh.
setInterval(() => {
  if (MODE === 'online' && isRegistered() && connection !== 'open' && disconnectedSince && Date.now() - Date.parse(disconnectedSince) > 15 * 60000) {
    log('error', 'not connected for 15 minutes; exiting so Docker restarts the app'); process.exit(1);
  }
}, 60000);
setInterval(cleanup, 12 * 3600000); cleanup();
setInterval(backupSession, 3600000);

function shutdown(sig) {
  stopping = true;
  log('info', 'shutting down on ' + sig);
  try { if (sock) sock.end(undefined); } catch {}
  try { fs.unlinkSync(P.pid); } catch {}
  server.close();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => log('error', 'unhandled rejection', { err: e && e.message }));

// ---------- setup page (separate port, behind Umbrel login + app password) ----------
startUi({
  port: UI_PORT, dataDir: DATA, secretsDir: SECRETS, version: VERSION, log, localIso,
  status: () => ({ ...health(), mode: MODE, pairing: { method: pairMethod(), code: pairing.code, codeAt: pairing.codeAt || null, qrDataUrl: pairing.qrDataUrl, qrAt: pairing.qrAt || null } }),
  settings: () => ({ ...pickSettings(CONFIG), webhookSecretSet: !!webhookSecret() }),
  saveSettings, startPairing, listGroups: q => listGroups(q),
  revealToken: which => which === 'approve' ? approveToken() : apiToken(),
  rotateToken: which => rotateToken(which === 'approve' ? 'approve-token' : 'api-token'),
  testAlertNumber,
  wakeTest: { start: () => startWakeTest({}), stop: () => stopWakeTest('stopped on the setup page'), get: () => readJson(P.wakeTest, null) },
  pending: () => pendingStore().items.slice(-30).reverse(),
  recentWebhooks: () => { try { return fs.readFileSync(P.webhookLog, 'utf8').trim().split('\n').slice(-15).reverse().map(l => JSON.parse(l)); } catch { return []; } }
});
function pickSettings(c) { const o = {}; for (const k of Object.keys(SETTINGS_DEFAULTS)) o[k] = c[k]; return o; }
function saveSettings(input) {
  const cur = (() => { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; } })();
  const next = { ...SETTINGS_DEFAULTS, ...cur };
  const str = v => String(v ?? '').trim();
  if ('phoneNumber' in input) next.phoneNumber = str(input.phoneNumber).replace(/[^0-9]/g, '');
  if ('alertNumber' in input) next.alertNumber = normalizeAlertNumber(input.alertNumber);
  if ('webhookUrl' in input) { const u = str(input.webhookUrl); if (u && !/^https:\/\//.test(u)) throw new Error('webhook URL must start with https://'); next.webhookUrl = u; }
  if ('testGroupName' in input) next.testGroupName = str(input.testGroupName);
  if ('testGroupJid' in input) { const j = str(input.testGroupJid); if (j && !/@g\.us$/.test(j)) throw new Error('test group id must end in @g.us'); next.testGroupJid = j || null; }
  if ('publicApiBase' in input) { const u = str(input.publicApiBase).replace(/\/+$/, ''); if (u && !/^https?:\/\//.test(u)) throw new Error('API address must start with http:// or https://'); next.publicApiBase = u; }
  if ('apiTailnetOnly' in input) next.apiTailnetOnly = !!input.apiTailnetOnly;
  if ('ignoreGroupNames' in input) next.ignoreGroupNames = (Array.isArray(input.ignoreGroupNames) ? input.ignoreGroupNames : str(input.ignoreGroupNames).split('\n')).map(str).filter(Boolean);
  if ('freeChats' in input) {
    const arr = Array.isArray(input.freeChats) ? input.freeChats : [];
    next.freeChats = arr.map(c => ({ jid: str(c.jid), label: str(c.label).slice(0, 80), wakeOn: c.wakeOn === 'all' ? 'all' : 'addressed' })).filter(c => /@(g\.us|s\.whatsapp\.net|lid)$/.test(c.jid));
  }
  if ('webhookSecret' in input && str(input.webhookSecret)) fs.writeFileSync(path.join(SECRETS, 'webhook-secret'), str(input.webhookSecret) + '\n', { mode: 0o600 });
  writeJsonAtomic(SETTINGS_FILE, next);
  loadSettings();
  if (CONFIG.testGroupJid) { state.testGroupJid = CONFIG.testGroupJid; saveState(); }
  log('info', 'settings saved on the setup page', { webhookConfigured: !!(CONFIG.webhookUrl && webhookSecret()), freeChats: CONFIG.freeChats.length, tailnetOnly: CONFIG.apiTailnetOnly });
  return pickSettings(CONFIG);
}
function startPairing(method) {
  if (isRegistered()) return { error: 'Already linked. Nothing to do.' };
  if (method !== 'qr' && !CONFIG.phoneNumber) return { error: 'Enter the Grokkie phone number first (needed for a pairing code), or choose QR.' };
  fs.writeFileSync(path.join(DATA, 'pair-method'), method === 'qr' ? 'qr\n' : 'code\n', { mode: 0o600 });
  pairing.code = null; pairing.qr = null; pairing.qrDataUrl = null; pairing.startedAt = Date.now();
  setMode('pair');
  try { if (sock) { stopping = true; sock.end(undefined); stopping = false; } } catch { stopping = false; }
  setTimeout(() => connect().catch(e => log('error', 'connect failed', { err: e.message })), 500);
  return { started: true, method: method === 'qr' ? 'qr' : 'code' };
}

log('info', 'connector starting', { version: VERSION, mode: MODE, node: process.version });
if (MODE !== 'offline') connect().catch(e => log('error', 'connect failed', { err: e.message }));
