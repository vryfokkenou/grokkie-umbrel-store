// Per-chat rules (pure, no I/O) so they can be unit-tested.
// send: 'free' = POST /send sends straight away; 'approval' = it is queued for Hermann's approval.
// wakeAll: every message in the chat wakes Grokkie (otherwise only DMs, mentions and replies to Grokkie do).
export function chatPolicy(jid, { testGroupJid, isTestGroup, freeChats }) {
  if (!jid) return { send: 'approval', wakeAll: false, reason: 'no chat' };
  if (isTestGroup || (testGroupJid && jid === testGroupJid)) return { send: 'free', wakeAll: true, reason: 'test group' };
  const f = (freeChats || []).find(c => c && c.jid === jid);
  if (f) return { send: 'free', wakeAll: f.wakeOn === 'all', reason: 'free chat' + (f.label ? ': ' + f.label : '') };
  return { send: 'approval', wakeAll: false, reason: 'default: needs approval' };
}

// API callers must come from Tailscale: IPv4 100.64.0.0/10 or IPv6 fd7a:115c:a1e0::/48. Loopback is allowed for the container healthcheck.
export function ipAllowed(remote) {
  if (!remote) return false;
  let ip = String(remote).toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('fd7a:115c:a1e0:')) return true;
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 100 && b >= 64 && b <= 127;
}
