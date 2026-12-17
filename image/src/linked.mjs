// 0.2.3: Baileys 7 sets creds.registered = true only when linking with a pairing code.
// After linking with a QR code the session is valid (creds.me.id is set) but registered stays false.
// A session counts as linked when either mark is present.
export const linked = creds => !!(creds && (creds.registered || (creds.me && creds.me.id)));
