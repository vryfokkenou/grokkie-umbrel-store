// Is this WhatsApp session linked?
// Baileys 7.2.1 (checked in node_modules):
// - Linking with a pairing code calls requestPairingCode, which sets creds.me = { id: <typed number> } BEFORE the
//   phone has confirmed anything. Only when the phone finishes does Baileys set creds.registered = true.
// - Linking with a QR code never sets creds.registered, but the "pair-success" step sets creds.account
//   (the signed device identity) together with creds.me.
// So creds.me.id alone is not proof of a link. A session counts as linked when it is registered, or when
// creds.me.id and creds.account are both set. Since 0.2.3 the app also saves registered = true once the
// connection has opened, so sessions linked by QR code before this version stay linked.
export const linked = creds => !!(creds && (creds.registered || (creds.account && creds.me && creds.me.id)));
