// Unit tests for chat rules and wake rules. Run: node test/unit.mjs
import assert from 'node:assert/strict';
import { chatPolicy, ipAllowed } from '../src/policy.mjs';
import { decideWake } from '../src/wake.mjs';
import { linked } from '../src/linked.mjs';
const TG = '120363000000000001@g.us';
const free = [{ jid: '111@g.us', label: 'Team', wakeOn: 'all' }, { jid: '222@g.us', label: 'Vendors', wakeOn: 'addressed' }];
assert.deepEqual(chatPolicy(TG, { testGroupJid: TG, freeChats: free }).send, 'free');
assert.equal(chatPolicy(TG, { testGroupJid: TG, freeChats: free }).wakeAll, true);
assert.equal(chatPolicy('111@g.us', { testGroupJid: TG, freeChats: free }).wakeAll, true);
assert.equal(chatPolicy('222@g.us', { testGroupJid: TG, freeChats: free }).send, 'free');
assert.equal(chatPolicy('222@g.us', { testGroupJid: TG, freeChats: free }).wakeAll, false);
assert.equal(chatPolicy('333@g.us', { testGroupJid: TG, freeChats: free }).send, 'approval');
assert.equal(chatPolicy('27820000000@s.whatsapp.net', { testGroupJid: TG, freeChats: [] }).send, 'approval');
for (const ok of ['100.64.0.1', '100.101.102.103', '100.127.255.254', '::ffff:100.80.1.2', '127.0.0.1', '::1', 'fd7a:115c:a1e0::1234']) assert.equal(ipAllowed(ok), true, ok);
for (const no of ['100.63.255.255', '100.128.0.1', '172.17.0.1', '192.168.1.10', '10.21.0.5', '::ffff:172.18.0.3', '', null]) assert.equal(ipAllowed(no), false, String(no));
const now = Date.now();
const env = { now, catchupMinutes: 120, isMe: () => false, alreadySeen: () => false, myNumbers: ['27820000099'] };
const base = { at: new Date(now - 5000).toISOString(), upsertType: 'notify', type: 'text', fromMe: false, isGroup: true, text: 'hello', mentions: [] };
assert.equal(decideWake({ ...base, chatId: '111@g.us', wakeAll: true }, env).wake, 'free_chat');
assert.equal(decideWake({ ...base, chatId: '222@g.us', wakeAll: false }, env).wake, null);
assert.equal(decideWake({ ...base, chatId: '222@g.us', mentionsMe: true }, env).wake, 'mention');
assert.equal(decideWake({ ...base, chatId: TG, isTestGroup: true, wakeAll: true }, env).wake, 'test_group');
assert.equal(decideWake({ ...base, chatId: '333@g.us' }, env).wake, null);
assert.equal(decideWake({ ...base, isGroup: false, chatId: '2782@s.whatsapp.net' }, env).wake, 'direct_message');
assert.equal(decideWake({ ...base, chatId: '111@g.us', wakeAll: true, ignored: true }, env).wake, null);
// 0.2.4: linked(). Baileys 7.2.1 sets creds.me before a pairing code is confirmed, and sets creds.account on pair-success (QR or code).
const ME = { id: '27820000099:3@s.whatsapp.net' };
const ACC = { details: 'x', accountSignature: 'y' };
assert.equal(linked({ registered: false, me: ME, account: ACC }), true, 'QR-linked session (account set, registered false)');
assert.equal(linked({ registered: true }), true, 'pairing-code linked session');
assert.equal(linked({ registered: true, me: ME }), true, 'registered, e.g. saved by 0.2.3 after connection open');
assert.equal(linked({ registered: true, me: ME, account: ACC }), true);
assert.equal(linked({ registered: false, me: ME }), false, 'pairing code requested but not confirmed: me set, no account');
assert.equal(linked({ registered: false }), false, 'fresh session');
assert.equal(linked({ registered: false, me: undefined }), false);
assert.equal(linked({ registered: false, me: {} }), false);
assert.equal(linked({ registered: false, account: ACC }), false, 'account without me');
assert.equal(linked({}), false);
assert.equal(linked(null), false);
assert.equal(linked(undefined), false);

// 0.2.4: unanswered-message safety net timing, with an injectable clock
import { createWatch, normalizeAlertNumber } from '../src/unanswered.mjs';
let clock = Date.parse('2026-12-17T10:00:00+02:00');
const MIN = 60000;
const mk = () => createWatch({}, { now: () => clock });
const rec = (id, chatId = 'A@g.us', text = 'hello') => ({ messageId: id, chatId, chatName: 'Chat ' + chatId, senderName: 'Sam', senderNumber: '27820000001', text, loggedAt: new Date(clock).toISOString() });
const payloadFor = r => ({ eventType: 'message', chatId: r.chatId, messageId: r.messageId, text: r.text });

// handled before 2 minutes: no retry, no alert
{
  const w = mk(); const r = rec('m1'); w.track([r], payloadFor(r));
  clock += 1 * MIN; assert.equal(w.markHandled('A@g.us'), 1);
  clock += 5 * MIN; const d = w.due();
  assert.equal(d.retries.length, 0, 'handled before 2 min: no retry');
  assert.equal(d.alerts.length, 0, 'handled before 2 min: no alert');
  assert.equal(w.summary().unansweredWatching, 0);
}
// retry at 2 minutes, once; alert about 2 minutes after the retry, once
{
  const w = mk(); const r = rec('m2'); w.track([r], payloadFor(r));
  clock += 119000; let d = w.due();
  assert.equal(d.retries.length, 0, 'no retry before 2 min');
  clock += 1000; d = w.due();
  assert.equal(d.retries.length, 1, 'retry at 2 min');
  assert.equal(d.retries[0].payload.messageId, 'm2', 'retry carries the same payload');
  clock += 5000; d = w.due();
  assert.equal(d.retries.length, 0, 'retry only once');
  assert.equal(d.alerts.length, 0, 'no alert yet');
  clock += 115000; d = w.due();
  assert.equal(d.alerts.length, 1, 'alert about 2 min after the retry');
  assert.equal(d.alerts[0].messages[0].messageId, 'm2');
  assert.equal(d.alerts[0].messages[0].text, 'hello');
  assert.ok(w.summary().lastUnansweredAlertAt);
  clock += 60000; d = w.due();
  assert.equal(d.alerts.length, 0, 'one alert per message');
  assert.equal(w.summary().unansweredWatching, 0, 'alerted messages are no longer watched');
}
// handled between retry and alert: no alert
{
  const w = mk(); const r = rec('m3'); w.track([r], payloadFor(r));
  clock += 2 * MIN; assert.equal(w.due().retries.length, 1);
  clock += 1 * MIN; w.markHandled('A@g.us');
  clock += 2 * MIN; assert.equal(w.due().alerts.length, 0, 'handled after retry: no alert');
}
// a /send in another chat does not count; an alias of the same chat does
{
  const w = mk(); const r = rec('m4', '111@lid'); w.track([r], payloadFor(r), ['111@lid', '27820000001@s.whatsapp.net']);
  w.markHandled('B@g.us');
  clock += 2 * MIN; assert.equal(w.due().retries.length, 1, 'other chat reply does not handle');
  w.markHandled('27820000001@s.whatsapp.net');
  clock += 3 * MIN; assert.equal(w.due().alerts.length, 0, 'alias reply handles');
}
// a reply that came before the message arrived does not handle it
{
  const w = mk(); w.markHandled('A@g.us', clock - 1000);
  const r = rec('m5'); w.track([r], payloadFor(r));
  clock += 2 * MIN; assert.equal(w.due().retries.length, 1);
}
// grouping and at most one alert per chat per 10 minutes
{
  const w = mk(); const x = rec('g1'); w.track([x], payloadFor(x));
  clock += 2 * MIN; let d = w.due();
  assert.equal(d.retries.length, 1);
  clock += 2 * MIN; d = w.due();
  assert.equal(d.alerts.length, 1, 'first alert for chat');
  const y = rec('g2'); w.track([y], payloadFor(y));
  const z = rec('g3'); w.track([z], payloadFor(z));
  const o = rec('g4', 'OTHER@g.us'); w.track([o], payloadFor(o));
  clock += 2 * MIN; d = w.due();
  assert.equal(d.retries.length, 3, 'each unhandled batch is retried once');
  clock += 2 * MIN; d = w.due();
  assert.equal(d.alerts.length, 1, 'only the other chat: same chat is under 10 min since its last alert');
  assert.equal(d.alerts[0].chatId, 'OTHER@g.us');
  clock += 6 * MIN; d = w.due();
  assert.equal(d.alerts.length, 1, 'held alerts go out 10 min after the last alert for this chat');
  assert.equal(d.alerts[0].chatId, 'A@g.us');
  assert.equal(d.alerts[0].messages.length, 2, 'grouped');
}
// persistence: state survives a restart
{
  const w = mk(); const r = rec('p1'); w.track([r], payloadFor(r));
  clock += 2 * MIN; w.due();
  const saved = JSON.parse(JSON.stringify(w.toJSON()));
  const w2 = createWatch(saved, { now: () => clock });
  clock += 2 * MIN; const d = w2.due();
  assert.equal(d.retries.length, 0, 'retry not repeated after restart');
  assert.equal(d.alerts.length, 1, 'alert still happens after restart');
}
// bounded
{
  const w = mk(); for (let i = 0; i < 600; i++) { const r = rec('b' + i); w.track([r], payloadFor(r)); }
  assert.ok(w.state.batches.length <= 500, 'bounded');
}
// backup rate limits: one per 15 min, plus one "still unreachable" per hour
{
  const w = mk();
  assert.equal(w.backupDecision(), 'send');
  clock += 1 * MIN; assert.equal(w.backupDecision(), 'still', 'within 15 min: combined message instead');
  clock += 1 * MIN; assert.equal(w.backupDecision(), 'skip', 'combined message at most once an hour');
  clock += 14 * MIN; assert.equal(w.backupDecision(), 'send', 'after 15 min a new specific message');
  clock += 1 * MIN; assert.equal(w.backupDecision(), 'skip', 'still-unreachable already used this hour');
  clock += 60 * MIN; assert.equal(w.backupDecision(), 'send');
}
// alert number validation
assert.equal(normalizeAlertNumber(''), '');
assert.equal(normalizeAlertNumber('  '), '');
assert.equal(normalizeAlertNumber('+27 82 123 4567'), '27821234567');
assert.equal(normalizeAlertNumber('0027821234567'), '27821234567');
assert.equal(normalizeAlertNumber('27821234567'), '27821234567');
for (const bad of ['0821234567', 'abc', '27', '+27-abc-1234567', '1234567890123456']) assert.throws(() => normalizeAlertNumber(bad), /Alert WhatsApp number/, 'rejects ' + bad);

// 0.2.5: extra log events and the read-only log reader
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { memberEvents, editedContent, pollOptions, pollVoteInfo, readLogs, parseTime } from '../src/logevents.mjs';
const G = '120363000000000001@g.us';
// member changes
{
  const add = memberEvents({ id: G, author: '111@lid', authorPn: '27820000001@s.whatsapp.net', action: 'add', participants: [{ id: '222@lid', phoneNumber: '27820000002@s.whatsapp.net', notify: 'Chuma' }] });
  assert.equal(add.length, 1); assert.equal(add[0].memberAction, 'added'); assert.equal(add[0].type, 'member_added');
  assert.equal(add[0].participant.number, '27820000002'); assert.equal(add[0].participant.name, 'Chuma'); assert.equal(add[0].authorNumber, '27820000001');
  const left = memberEvents({ id: G, author: '222@lid', action: 'remove', participants: [{ id: '222@lid', phoneNumber: '27820000002@s.whatsapp.net' }] });
  assert.equal(left[0].memberAction, 'left', 'author is the participant: left');
  const leftPn = memberEvents({ id: G, author: '222@lid', authorPn: '27820000002@s.whatsapp.net', action: 'remove', participants: [{ id: '222@lid' }] });
  assert.equal(leftPn[0].memberAction, 'left', 'author phone form matches participant');
  const removed = memberEvents({ id: G, author: '111@lid', authorPn: '27820000001@s.whatsapp.net', action: 'remove', participants: [{ id: '222@lid' }, '333@s.whatsapp.net'] });
  assert.equal(removed.length, 2); assert.equal(removed[0].memberAction, 'removed'); assert.equal(removed[1].memberAction, 'removed'); assert.equal(removed[1].participant.number, '333');
  assert.equal(memberEvents({ id: G, action: 'promote', participants: [{ id: '222@lid' }] }).length, 0, 'promote is not a membership change');
  assert.equal(memberEvents({ id: G, action: 'demote', participants: [] }).length, 0);
}
// edits
{
  const e1 = editedContent({ message: { editedMessage: { message: { conversation: 'No, Ben can\'t make it' } } } });
  assert.equal(e1.conversation, 'No, Ben can\'t make it');
  const e2 = editedContent({ message: { protocolMessage: { editedMessage: { extendedTextMessage: { text: 'new' } } } } });
  assert.equal(e2.extendedTextMessage.text, 'new');
  assert.equal(editedContent({ message: null, pollUpdates: [] }), null);
  assert.equal(editedContent({ status: 4 }), null);
}
// poll votes
{
  const poll = pollOptions({ pollCreationMessageV3: { name: 'Coming Saturday?', options: [{ optionName: 'Yes' }, { optionName: 'No' }] } });
  assert.deepEqual(poll, { name: 'Coming Saturday?', options: ['Yes', 'No'] });
  assert.equal(pollOptions({ conversation: 'hi' }), null);
  const h = s => crypto.createHash('sha256').update(Buffer.from(s)).digest();
  const v = pollVoteInfo({ pollUpdateMessageKey: { id: 'V1', participant: '444@lid', participantAlt: '27820000004@s.whatsapp.net' }, vote: { selectedOptions: [h('No')] } }, poll);
  assert.deepEqual(v.selectedOptions, ['No']); assert.equal(v.voteRemoved, false); assert.equal(v.voterNumber, '27820000004'); assert.equal(v.pollKnown, true);
  const un = pollVoteInfo({ pollUpdateMessageKey: { id: 'V2' }, vote: { selectedOptions: [h('No')] } }, null);
  assert.deepEqual(un.selectedOptions, [null]); assert.equal(un.pollKnown, false);
  const rm = pollVoteInfo({ pollUpdateMessageKey: { id: 'V3' }, vote: { selectedOptions: [] } }, poll);
  assert.equal(rm.voteRemoved, true);
}
// reader
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gk-logs-'));
  const L = (f, rows) => fs.writeFileSync(path.join(dir, f), rows.map(r => JSON.stringify(r)).join('\n') + '\nnot json\n');
  L('messages-2026-12-17.jsonl', [
    { at: '2026-12-17T18:21:00+02:00', loggedAt: '2026-12-17T18:21:00+02:00', direction: 'out', chatId: G, chatName: 'test grok setup', type: 'text', text: 'steps' },
    { at: '2026-12-17T19:00:00+02:00', loggedAt: '2026-12-17T19:00:00+02:00', direction: 'in', chatId: '999@g.us', chatName: 'Other', type: 'text', text: 'x' }
  ]);
  L('messages-2026-12-18.jsonl', [
    { at: '2026-12-18T07:00:00+02:00', loggedAt: '2026-12-18T07:00:00+02:00', direction: 'event', event: 'member', type: 'member_left', chatId: G, chatName: 'test grok setup', text: 'Chuma left' },
    { at: '2026-12-18T07:05:00+02:00', loggedAt: '2026-12-18T07:05:00+02:00', direction: 'event', event: 'edit', type: 'edit', chatId: G, chatName: 'test grok setup', text: 'No, Ben' },
    { at: '2026-12-18T07:10:00+02:00', loggedAt: '2026-12-18T07:10:00+02:00', direction: 'event', event: 'poll_vote', type: 'poll_vote', chatId: G, chatName: 'test grok setup', text: 'Yes' },
    { at: '2026-12-18T08:00:00+02:00', loggedAt: '2026-12-18T08:00:00+02:00', direction: 'in', chatId: G, chatName: 'test grok setup', type: 'text', text: 'hi' }
  ]);
  fs.writeFileSync(path.join(dir, 'webhook.jsonl'), JSON.stringify({ at: '2026-12-18T07:00:00+02:00' }) + '\n');
  const before = fs.readdirSync(dir).map(f => f + fs.statSync(path.join(dir, f)).size).join();
  let r = readLogs(dir, {});
  assert.equal(r.total, 6, 'all message-log records, bad lines skipped, other logs not read');
  assert.equal(r.records[0].text, 'steps', 'sorted by time');
  r = readLogs(dir, { chat: G }); assert.equal(r.total, 5);
  r = readLogs(dir, { chat: 'Test Grok Setup' }); assert.equal(r.total, 5, 'chat by name, case-insensitive');
  r = readLogs(dir, { chat: '120363000000000001' }); assert.equal(r.total, 5, 'chat by digits');
  r = readLogs(dir, { date: '2026-12-18' }); assert.equal(r.total, 4);
  r = readLogs(dir, { chat: G, date: '2026-12-17' }); assert.equal(r.total, 1);
  r = readLogs(dir, { from: '2026-12-18T07:05:00+02:00', to: '2026-12-18T07:10:00+02:00' }); assert.equal(r.total, 2, 'inclusive time range');
  r = readLogs(dir, { from: '2026-12-18T07:05:00', to: '2026-12-18T07:10:00' }); assert.equal(r.total, 2, 'time without zone is SAST');
  r = readLogs(dir, { from: '2026-12-18T05:05:00Z', to: '2026-12-18T05:10:00Z' }); assert.equal(r.total, 2, 'UTC time');
  r = readLogs(dir, { from: '2026-12-17', to: '2026-12-17' }); assert.equal(r.total, 2, 'to=date means end of that day');
  r = readLogs(dir, { event: 'member,edit,poll_vote' }); assert.equal(r.total, 3);
  r = readLogs(dir, { event: 'message' }); assert.equal(r.total, 3);
  r = readLogs(dir, { type: 'poll_vote' }); assert.equal(r.total, 1);
  r = readLogs(dir, { direction: 'in' }); assert.equal(r.total, 2);
  r = readLogs(dir, { limit: '2' }); assert.equal(r.count, 2); assert.equal(r.hasMore, true);
  r = readLogs(dir, { limit: '2', offset: '5' }); assert.equal(r.count, 1); assert.equal(r.hasMore, false);
  for (const bad of [{ date: 'yesterday' }, { from: 'soon' }, { limit: '0' }, { limit: 'x' }, { offset: '-1' }]) assert.throws(() => readLogs(dir, bad), e => e.status === 400, JSON.stringify(bad));
  assert.equal(fs.readdirSync(dir).map(f => f + fs.statSync(path.join(dir, f)).size).join(), before, 'reading never changes the log files');
  assert.equal(readLogs(path.join(dir, 'missing'), {}).total, 0);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('ALL UNIT ASSERTIONS PASSED');
