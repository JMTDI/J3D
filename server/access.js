// Who may call /api/*: this machine always; other devices on the home network when J3D_LAN=1; your own devices
// through `tailscale serve`, which forwards to localhost. A password, if one is set, is checked first (auth.js).
// The endpoints run local programs, so requests from outside private address ranges, or carrying a foreign Host
// header (DNS rebinding), are still refused.
import { publish } from './mdns.js';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';

const LAN = !!process.env.J3D_LAN;
const loopback = a => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(a || '');
const v4 = a => (a || '').replace(/^::ffff:/, '');
const privateAddr = a => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|f[cd][0-9a-f]{2}:)/i.test(v4(a));
// Names that nobody else on the network can point at this computer (DNS rebinding): localhost, its own name (also
// as .local) and the name J3D announces (mdns.js).
export function ownNames() {
  const own = hostname().toLowerCase(), short = own.split('.')[0];
  return ['localhost', own, short, `${short}.local`, (process.env.J3D_HOST || '3d.local').toLowerCase()];
}
// an address, one of those names or a Tailscale one
const hostOk = h => {
  const n = (h || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return !!isIP(n) || /^[\w-]+\.[\w-]+\.ts\.net$/.test(n) || ownNames().includes(n);
};

// why this request may not reach J3D at all, or null
export function reachable(req) {
  if (!hostOk(req.headers.host)) return { code: 403, body: { error: 'unexpected Host header' } };
  if (loopback(req.socket.remoteAddress)) return null;
  if (!LAN) return { code: 403, body: { error: 'local access only (start with J3D_LAN=1 to use another device)' } };
  return privateAddr(req.socket.remoteAddress) ? null : { code: 403, body: { error: 'only devices on your home network may connect' } };
}

export function access(req) {
  const no = reachable(req);
  if (no) return no;
  // A web page on another site must not be able to drive this API: it runs programs and holds API keys.
  const origin = req.headers.origin;
  let from = origin;
  try { from = new URL(origin).host; } catch { /* no Origin, or "null" */ }
  if ((origin && from !== req.headers.host) || req.headers['sec-fetch-site'] === 'cross-site') return { code: 403, body: { error: 'cross-site request refused' } };
  return null;
}

let mdnsHandle;
export function announce(port) {
  if (!LAN) return;
  mdnsHandle ??= publish();
  const ips = Object.values(networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log(`\n  J3D on your network. Open on the iPad:\n${ips.map(ip => `    http://${ip}:${port}/`).join('\n')}${mdnsHandle ? `\n    http://${mdnsHandle.name}:${port}/  (name works on Apple devices and most phones)` : ''}\n`);
}
