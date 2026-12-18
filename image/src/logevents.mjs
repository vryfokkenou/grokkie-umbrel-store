// 0.2.5: extra log events for the daily message log (member changes, edits, poll votes),
// and the read-only reader behind GET /logs. Nothing here sends, wakes or changes anything.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const digits = jid => (jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
const userOf = jid => (jid || '').split('@')[0].split(':')[0];
// Same person? Compares the user part only, so a LID and its phone-number form cannot be told apart here,
// but the same id written as LID, phone number or with a device suffix matches.
const sameUser = (a, b) => !!a && !!b && userOf(a) === userOf(b);

// A participant from 'group-participants.update' is a Contact-like object ({ id, lid, phoneNumber, ... }) or, rarely, a plain jid string.
export function participantInfo(p) {
  if (!p) return { jid: null, number: null, lid: null, name: null };
  if (typeof p === 'string') return { jid: p, number: p.endsWith('@lid') ? null : digits(p) || null, lid: p.endsWith('@lid') ? userOf(p) : null, name: null };
  const pn = p.phoneNumber || (p.id && p.id.endsWith('@s.whatsapp.net') ? p.id : null);
  const lid = p.lid || (p.id && p.id.endsWith('@lid') ? p.id : null);
  return { jid: p.id || pn || lid || null, number: pn ? digits(pn) || null : null, lid: lid ? userOf(lid) : null, name: p.notify || p.name || p.username || null };
}
const idsOf = p => typeof p === 'string' ? [p] : p ? [p.id, p.lid, p.phoneNumber].filter(Boolean) : [];

// 'group-participants.update' -> one log record per participant, or null for promote/demote/modify (not membership changes).
// Baileys reports both "left" and "removed by an admin" as action 'remove'. If the author is the participant, they left.
export function memberEvents(u) {
  if (!u || !u.id) return [];
  const action = u.action;
  if (action !== 'add' && action !== 'remove') return [];
  const authorIds = [u.author, u.authorPn].filter(Boolean);
  return (u.participants || []).map(p => {
    const info = participantInfo(p);
    const self = authorIds.some(a => idsOf(p).some(x => sameUser(a, x)));
    const ev = action === 'add' ? 'added' : (self ? 'left' : 'removed');
    return {
      event: 'member', type: 'member_' + ev, memberAction: ev, baileysAction: action,
      chatId: u.id,
      participant: info,
      author: u.author || null, authorNumber: u.authorPn ? digits(u.authorPn) || null : (u.author && !u.author.endsWith('@lid') ? digits(u.author) || null : null),
      text: (info.name || info.number || info.lid || info.jid || 'someone') + ' ' + ev + (u.author && !self ? ' (by ' + (u.authorPn ? digits(u.authorPn) : userOf(u.author)) + ')' : '')
    };
  });
}

// New wording of an edited message. Baileys puts edits on 'messages.update' as update.message = { editedMessage: { message } }.
export function editedContent(update, normalize) {
  const m = update && update.message;
  if (!m) return null;
  const e = m.editedMessage && m.editedMessage.message ? m.editedMessage.message : (m.protocolMessage && m.protocolMessage.editedMessage ? m.protocolMessage.editedMessage : null);
  if (!e) return null;
  return normalize ? normalize(e) : e;
}

export function pollOptions(pollMessage) {
  const c = pollMessage || {};
  const pc = c.pollCreationMessage || c.pollCreationMessageV2 || c.pollCreationMessageV3 || c.pollCreationMessageV5 || c.pollCreationMessageV6 || null;
  if (!pc) return null;
  return { name: pc.name || '', options: (pc.options || []).map(o => o.optionName || '') };
}

// One vote from 'messages.update' pollUpdates. vote.selectedOptions holds SHA-256 hashes of the chosen option names.
// An empty selection means the voter took their vote back.
export function pollVoteInfo(pu, poll) {
  const vote = (pu && pu.vote) || {};
  const sel = vote.selectedOptions || [];
  const opts = poll ? poll.options : [];
  const byHash = new Map(opts.map(n => [crypto.createHash('sha256').update(Buffer.from(n)).digest('hex'), n]));
  const chosen = [], hashes = [];
  for (const o of sel) {
    const h = Buffer.from(o).toString('hex');
    hashes.push(h);
    chosen.push(byHash.get(h) || null);
  }
  const k = (pu && pu.pollUpdateMessageKey) || {};
  const voterJid = k.fromMe ? null : (k.participant || k.remoteJid || null);
  const voterPn = k.participantAlt || k.remoteJidAlt || null;
  return {
    pollMessageId: null,
    voterFromMe: !!k.fromMe,
    voterJid, voterNumber: digits(voterPn && voterPn.endsWith('@s.whatsapp.net') ? voterPn : (voterJid && !voterJid.endsWith('@lid') ? voterJid : voterPn)) || null,
    voteMessageId: k.id || null,
    selectedOptions: chosen,
    selectedHashes: hashes,
    voteRemoved: sel.length === 0,
    pollKnown: !!poll,
    pollName: poll ? poll.name : null,
    pollOptions: poll ? poll.options : null
  };
}

// ---------- read-only log reader for GET /logs ----------
const FILE_RE = /^messages-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const pad = n => String(n).padStart(2, '0');
const sastDay = ms => { const x = new Date(ms + 2 * 3600000); return x.getUTCFullYear() + '-' + pad(x.getUTCMonth() + 1) + '-' + pad(x.getUTCDate()); };

// Accepts YYYY-MM-DD (start or end of that SAST day), an ISO time (no zone = SAST), or epoch milliseconds.
export function parseTime(v, endOfDay = false) {
  if (v === null || v === undefined || v === '') return null;
  v = String(v).trim();
  if (/^\d{13}$/.test(v)) return Number(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { const t = Date.parse(v + (endOfDay ? 'T23:59:59.999' : 'T00:00:00.000') + '+02:00'); return Number.isNaN(t) ? NaN : t; }
  let s = v.replace(' ', '+');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s += '+02:00';
  const t = Date.parse(s);
  return Number.isNaN(t) ? NaN : t;
}

export function readLogs(logsDir, q = {}) {
  const bad = msg => { const e = new Error(msg); e.status = 400; throw e; };
  let from = null, to = null;
  if (q.date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(q.date)) bad('date must be YYYY-MM-DD (South African day)');
    from = parseTime(q.date); to = parseTime(q.date, true);
  }
  if (q.from) { from = parseTime(q.from); if (Number.isNaN(from)) bad('from must be YYYY-MM-DD, an ISO time or epoch milliseconds'); }
  if (q.to) { to = parseTime(q.to, true); if (Number.isNaN(to)) bad('to must be YYYY-MM-DD, an ISO time or epoch milliseconds'); }
  let limit = q.limit ? Number(q.limit) : 1000;
  if (!Number.isInteger(limit) || limit < 1) bad('limit must be a whole number from 1 to 5000');
  limit = Math.min(limit, 5000);
  const offset = q.offset ? Number(q.offset) : 0;
  if (!Number.isInteger(offset) || offset < 0) bad('offset must be 0 or more');
  const chat = q.chat ? String(q.chat).trim() : '';
  const chatLc = chat.toLowerCase();
  const chatDigits = chat.replace(/[^0-9]/g, '');
  const types = q.type ? String(q.type).split(',').map(s => s.trim()).filter(Boolean) : null;
  const direction = q.direction ? String(q.direction) : null;
  const events = q.event ? String(q.event).split(',').map(s => s.trim()).filter(Boolean) : null;

  let files = [];
  try { files = fs.readdirSync(logsDir).filter(f => FILE_RE.test(f)).sort(); } catch {}
  // Only open daily files that can hold records in the range (a record is filed by the SAST day it was logged).
  const fromDay = from !== null ? sastDay(from) : null, toDay = to !== null ? sastDay(to) : null;
  const out = [];
  const used = [];
  for (const f of files) {
    const day = f.match(FILE_RE)[1];
    if (fromDay && day < fromDay) continue;
    if (toDay && day > toDay) continue;
    used.push(f);
    let txt = '';
    try { txt = fs.readFileSync(path.join(logsDir, f), 'utf8'); } catch { continue; }
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      const t = Date.parse(r.at || r.loggedAt || '');
      if (from !== null && !(t >= from)) continue;
      if (to !== null && !(t <= to)) continue;
      if (chat) {
        const idHit = r.chatId && (r.chatId === chat || (chatDigits && chatDigits.length >= 6 && !chat.includes('@') && digits(r.chatId) === chatDigits));
        const nameHit = r.chatName && String(r.chatName).toLowerCase() === chatLc;
        if (!idHit && !nameHit) continue;
      }
      if (types && !types.includes(r.type)) continue;
      if (events && !events.includes(r.event || 'message')) continue;
      if (direction && r.direction !== direction) continue;
      out.push(r);
    }
  }
  out.sort((a, b) => (Date.parse(a.at || a.loggedAt || '') || 0) - (Date.parse(b.at || b.loggedAt || '') || 0));
  const page = out.slice(offset, offset + limit);
  return {
    count: page.length, total: out.length, offset, limit, hasMore: offset + page.length < out.length,
    filter: { chat: chat || null, from: from !== null ? new Date(from).toISOString() : null, to: to !== null ? new Date(to).toISOString() : null, type: types, event: events, direction },
    files: used, records: page
  };
}
