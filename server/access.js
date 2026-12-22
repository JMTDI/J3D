// Who may call /api/*: this machine always; other devices only when J3D_LAN=1 and they know the PIN.
import { publish } from './mdns.js';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { networkInterfaces, homedir } from 'node:os';
import { join } from 'node:path';

const LAN = !!process.env.J3D_LAN;
const DIR = join(homedir(), '.cache', 'j3d');
const loopback = a => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(a || '');

function secret(name, make) {
  const f = join(DIR, name);
  if (existsSync(f)) return readFileSync(f, 'utf8').trim();
  mkdirSync(DIR, { recursive: true });
  const v = make();
  writeFileSync(f, v, { mode: 0o600 });
  return v;
}
const PIN = () => process.env.J3D_PIN || secret('pin', () => String(randomInt(100000, 1000000)));
const TOKEN = () => secret('token', () => randomBytes(24).toString('hex'));
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookieOf = req => /(?:^|;\s*)j3d=([0-9a-f]+)/.exec(req.headers.cookie || '')?.[1] || '';

export function access(req) {
  if (loopback(req.socket.remoteAddress)) return null;
  if (!LAN) return { code: 403, body: { error: 'local access only (start with J3D_LAN=1 to use another device)' } };
  const c = cookieOf(req);
  return c && same(c, TOKEN()) ? null : { code: 401, body: { error: 'PIN required', auth: true } };
}

const fails = new Map(); // ip -> { n, until }
export function login(req, pin) {
  if (loopback(req.socket.remoteAddress)) return { cookie: 'j3d=local; Path=/; SameSite=Strict' };
  if (!LAN) return { code: 403, error: 'local access only' };
  const ip = req.socket.remoteAddress, f = fails.get(ip) || { n: 0, until: 0 };
  if (Date.now() < f.until) return { code: 429, error: 'too many attempts; wait a minute' };
  if (!same(String(pin || ''), PIN())) {
    f.n++; if (f.n >= 5) { f.until = Date.now() + 60000; f.n = 0; }
    fails.set(ip, f);
    return { code: 401, error: 'wrong PIN' };
  }
  fails.delete(ip);
  return { cookie: `j3d=${TOKEN()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 24 * 90}` };
}

let mdnsHandle;
export function announce(port) {
  if (!LAN) return;
  mdnsHandle ??= publish();
  const ips = Object.values(networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log(`\n  J3D on your network. Open on the iPad:\n${ips.map(ip => `    http://${ip}:${port}/`).join('\n')}${mdnsHandle ? `\n    http://${mdnsHandle.name}:${port}/  (name works on Apple devices and most phones)` : ''}\n  PIN: ${PIN()}\n`);
}
