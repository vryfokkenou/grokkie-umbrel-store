// Pure wake decision for the Grokkie connector (no I/O), so it can be unit-tested and replayed.
// rec: a logged message record. env: { now, catchupMinutes, isMe(jid), alreadySeen(id), myNumbers: [digits] }

export const WAKEABLE_TYPES = ['text', 'image', 'video', 'audio', 'document', 'sticker', 'poll', 'pollCreationV3', 'location', 'contact', 'contactsArray', 'liveLocation'];

// Returns { wake, skip, relevant, offline, ageMinutes }
//  wake: 'test_group' | 'free_chat' | 'direct_message' | 'mention' | 'reply_to_grokkie' | null
//  skip: why it did not wake (null when it woke)
//  relevant: true when this message SHOULD have woken Grokkie under the rules, so a skip is worth alerting about
export function decideWake(rec, env) {
  const ageMinutes = (env.now - Date.parse(rec.at)) / 60000;
  const offline = rec.upsertType === 'append';
  const res = (wake, skip, relevant) => ({ wake, skip: wake ? null : skip, relevant: !!relevant, offline, ageMinutes: Math.round(ageMinutes * 10) / 10 });
  if (rec.fromMe) return res(null, 'own_message', false);
  if (rec.ignored) return res(null, 'ignored_group', false);
  if (!WAKEABLE_TYPES.includes(rec.type)) return res(null, 'not_a_new_message:' + rec.type, false);

  // Which rule applies?
  let rule = null;
  if (rec.isTestGroup) rule = 'test_group';
  else if (rec.wakeAll) rule = 'free_chat';
  else if (!rec.isGroup) rule = 'direct_message';
  else {
    const mentioned = !!rec.mentionsMe || (rec.mentions || []).some(env.isMe) || textMentionsMe(rec.text, env);
    const replied = !!rec.replyToMe || !!(rec.quoted && (rec.quoted.isGrokkie || env.isMe(rec.quoted.participant)));
    if (mentioned) rule = 'mention';
    else if (replied) rule = 'reply_to_grokkie';
  }
  if (!rule) return res(null, 'group_chatter_not_addressed_to_grokkie', false);

  // Delivery kind: 'notify' = live. 'append' = delivered by WhatsApp as an offline message
  // (it arrived while this linked device was disconnected, frozen or stopped). Recent offline
  // messages are real new messages and must wake Grokkie too.
  if (rec.upsertType && rec.upsertType !== 'notify' && rec.upsertType !== 'append') return res(null, 'unexpected_delivery_type:' + rec.upsertType, true);
  if (env.alreadySeen && env.alreadySeen(rec.messageId)) return res(null, 'duplicate_already_handled', false);
  if (ageMinutes > env.catchupMinutes && !rec.dryRun) return res(null, 'older_than_catchup_window_' + env.catchupMinutes + 'min', true);
  return res(rule, null, true);
}

function textMentionsMe(text, env) {
  if (!text) return false;
  const nums = (env.myNumbers || []).filter(Boolean);
  return nums.some(n => new RegExp('@' + n + '(?!\\d)').test(text));
}
