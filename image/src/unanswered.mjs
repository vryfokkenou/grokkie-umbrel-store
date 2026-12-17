// 0.2.4: unanswered-message safety net (pure timing and bookkeeping, no I/O), so it can be unit-tested.
//
// Every inbound message that was forwarded to the Grok Bot webhook is watched.
// - It counts as handled when a /send (or /queue) call for the same chat is accepted after it arrived.
// - Unhandled 2 minutes after arrival: the same webhook payload is posted again once, with retry: true.
// - Still unhandled about 2 minutes after that retry: an alert of type "unanswered" is posted to the webhook.
//   One alert per message; messages that pile up are grouped; at most one alert per chat per 10 minutes.
// The clock is injectable (opts.now) for tests.

export const LIMITS = {
  retryAfterMs: 2 * 60000,
  alertAfterRetryMs: 2 * 60000,
  alertPerChatMs: 10 * 60000,
  backupGapMs: 15 * 60000,
  stillUnreachableGapMs: 60 * 60000,
  maxWatched: 500,
  maxFinished: 50,
  dropUnansweredAfterMs: 6 * 3600000
};

export function createWatch(saved = {}, opts = {}) {
  const now = opts.now || (() => Date.now());
  const L = { ...LIMITS, ...(opts.limits || {}) };
  const st = {
    batches: Array.isArray(saved.batches) ? saved.batches : [],
    lastChatAlertAt: saved.lastChatAlertAt && typeof saved.lastChatAlertAt === 'object' ? saved.lastChatAlertAt : {},
    lastUnansweredAlertAt: saved.lastUnansweredAlertAt || null,
    lastBackupAlertAt: saved.lastBackupAlertAt || null,
    lastBackupDecisionAt: saved.lastBackupDecisionAt || null,
    lastStillUnreachableAt: saved.lastStillUnreachableAt || null
  };
  let seq = st.batches.reduce((m, b) => Math.max(m, Number(b.id) || 0), 0);

  const watching = m => !m.handledAt && !m.doneAt;

  function bound() {
    // keep finished batches only briefly (for inspection), and cap the total
    let finished = st.batches.filter(b => !b.msgs.some(watching));
    finished.sort((a, b) => a.createdAt - b.createdAt);
    while (finished.length > L.maxFinished) { const b = finished.shift(); st.batches.splice(st.batches.indexOf(b), 1); }
    while (st.batches.length > L.maxWatched) st.batches.shift();
    const cutoff = now() - 24 * 3600000;
    for (const [k, t] of Object.entries(st.lastChatAlertAt)) if (t < cutoff) delete st.lastChatAlertAt[k];
  }

  // recs: the logged records in one forwarded batch; payload: the exact webhook payload (before postWebhook adds its fields)
  function track(recs, payload, aliases = []) {
    if (!recs.length) return null;
    const t = now();
    const b = {
      id: ++seq, chatId: recs[0].chatId, aliases: [...new Set([recs[0].chatId, ...aliases].filter(Boolean))],
      chatName: recs[recs.length - 1].chatName || null, dryRun: recs.some(r => r.dryRun), createdAt: t,
      payload: JSON.parse(JSON.stringify(payload)), retriedAt: null, retryResult: null,
      msgs: recs.map(r => ({ messageId: r.messageId, senderName: r.senderName || null, senderNumber: r.senderNumber || null, text: String(r.text || (r.type ? '(' + r.type + ')' : '')).slice(0, 100), receivedAt: t, receivedIso: r.loggedAt || null, handledAt: null, doneAt: null }))
    };
    st.batches.push(b);
    bound();
    return b;
  }

  // A /send or /queue call for this chat was accepted: every message in the chat that arrived before the call is handled.
  function markHandled(chatIds, at = now()) {
    const ids = new Set((Array.isArray(chatIds) ? chatIds : [chatIds]).filter(Boolean));
    let n = 0;
    for (const b of st.batches) {
      if (!b.aliases.some(a => ids.has(a))) continue;
      for (const m of b.msgs) if (watching(m) && m.receivedAt <= at) { m.handledAt = at; n++; }
    }
    return n;
  }

  // Decide what is due now. Returns { retries: [batch], alerts: [{ chatId, chatName, dryRun, messages: [...] }] }.
  // Retries and alerts are marked as done here, so each happens once even if the post itself fails.
  function due() {
    const t = now();
    const retries = [];
    for (const b of st.batches) {
      const open = b.msgs.filter(watching);
      if (!open.length || b.retriedAt) continue;
      if (open.some(m => t - m.receivedAt >= L.retryAfterMs)) { b.retriedAt = t; retries.push(b); }
    }
    // give up on messages nobody handled long after their alert (keeps the watch bounded in time)
    for (const b of st.batches) for (const m of b.msgs) if (watching(m) && m.alertedAt && t - m.receivedAt > L.dropUnansweredAfterMs) m.doneAt = t;

    const byChat = new Map();
    for (const b of st.batches) {
      if (!b.retriedAt || t - b.retriedAt < L.alertAfterRetryMs) continue;
      for (const m of b.msgs) {
        if (!watching(m) || m.alertedAt) continue;
        const k = b.chatId;
        if (!byChat.has(k)) byChat.set(k, { chatId: b.chatId, chatName: b.chatName, dryRun: b.dryRun, messages: [] });
        const g = byChat.get(k);
        g.chatName = b.chatName || g.chatName;
        g.messages.push({ m, b });
      }
    }
    const alerts = [];
    for (const g of byChat.values()) {
      const last = st.lastChatAlertAt[g.chatId];
      if (last && t - last < L.alertPerChatMs) continue; // group: stays pending and goes out with the next alert for this chat
      st.lastChatAlertAt[g.chatId] = t;
      st.lastUnansweredAlertAt = t;
      for (const x of g.messages) { x.m.alertedAt = t; x.m.doneAt = t; }
      alerts.push({ chatId: g.chatId, chatName: g.chatName, dryRun: g.dryRun, messages: g.messages.map(x => ({ messageId: x.m.messageId, senderName: x.m.senderName, senderNumber: x.m.senderNumber, text: x.m.text, receivedAt: x.m.receivedIso, waitedSeconds: Math.round((t - x.m.receivedAt) / 1000) })) });
    }
    bound();
    return { retries, alerts };
  }

  // Backup WhatsApp rate limits: one specific message per 15 minutes overall; while that is used up,
  // one combined "still unreachable" message per hour at most.
  function backupDecision() {
    const t = now();
    if (!st.lastBackupDecisionAt || t - st.lastBackupDecisionAt >= L.backupGapMs) { st.lastBackupDecisionAt = t; return 'send'; }
    if (!st.lastStillUnreachableAt || t - st.lastStillUnreachableAt >= L.stillUnreachableGapMs) { st.lastStillUnreachableAt = t; return 'still'; }
    return 'skip';
  }
  // called only when a backup WhatsApp really went out
  function noteBackupSent(kind) { if (kind === 'still') st.lastStillUnreachableAt = now(); st.lastBackupAlertAt = now(); }

  function summary() {
    let n = 0;
    for (const b of st.batches) for (const m of b.msgs) if (watching(m)) n++;
    return { unansweredWatching: n, lastUnansweredAlertAt: st.lastUnansweredAlertAt ? new Date(st.lastUnansweredAlertAt).toISOString() : null, lastBackupAlertAt: st.lastBackupAlertAt ? new Date(st.lastBackupAlertAt).toISOString() : null };
  }
  const toJSON = () => JSON.parse(JSON.stringify(st));
  return { track, markHandled, due, backupDecision, noteBackupSent, summary, toJSON, state: st };
}

// Alert WhatsApp number: empty (backup off) or digits in international format, e.g. 27821234567.
export function normalizeAlertNumber(v) {
  let s = String(v ?? '').trim();
  if (!s) return '';
  s = s.replace(/[\s\-().]/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  else if (s.startsWith('00')) s = s.slice(2);
  if (!/^[1-9][0-9]{7,14}$/.test(s)) throw new Error('Alert WhatsApp number must be digits with the country code, for example 27..., or empty to switch the backup off.');
  return s;
}
