// The password for other devices. Nothing on the network is served until one is set, and only the computer running
// J3D can set or remove it, so forgetting it never locks you out: that computer is not asked.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isLocal, outside } from './downloads.js';
import { writeAtomic } from './jsonfile.js';
import { DATA } from './paths.js';

const FILE = join(DATA, 'auth.json');
const COOKIE = 'j3d_session', AGE = 365 * 86400;
const derive = promisify(scrypt);
let saved = null;
try { saved = JSON.parse(readFileSync(FILE, 'utf8')); } catch (e) {
  // a damaged file must not silently drop the password
  if (e.code !== 'ENOENT') saved = { salt: '', hash: '', secret: randomBytes(32).toString('hex') };
}

export const enabled = () => !!saved;
// long enough to stand between the internet and this computer
export const strong = () => !!saved?.strong;
// this computer itself; a proxy on it (tailscale serve) is someone else
export const here = req => isLocal(req) && !/\.ts\.net(:\d+)?$/i.test(req.headers.host || '');

export async function setPassword(password) {
  if (!password) { saved = null; return rm(FILE, { force: true }); }
  if (password.length < 6 || password.length > 200) throw new Error('Use a password of 6 to 200 characters');
  const salt = randomBytes(16).toString('hex');
  // a new secret signs out every device
  saved = { salt, hash: (await derive(password, salt, 32)).toString('hex'), secret: randomBytes(32).toString('hex'), strong: password.length >= 12 };
  await writeAtomic(FILE, JSON.stringify(saved));
}

const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const sign = expires => createHmac('sha256', saved.secret).update(String(expires)).digest('hex');

function signedIn(req) {
  const [, expires, mac] = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([0-9a-f]{64})`).exec(req.headers.cookie || '') || [];
  return !!mac && +expires > Date.now() / 1000 && same(Buffer.from(mac, 'hex'), Buffer.from(sign(expires), 'hex'));
}

const loopback = a => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(a || '');
// only a proxy on this computer may say whom it is asking for; anyone else could make it up. Cf-Connecting-Ip counts
// only where the tunnels arrive, and tunnel.js drops it there unless the tunnel is Cloudflare's
const who = req => {
  const from = req.socket.remoteAddress;
  const via = loopback(from) && ((req.socket.j3dOutside && req.headers['cf-connecting-ip']) || req.headers['x-forwarded-for']);
  return String(via || from).split(',').pop().trim();
};
// wrong guesses: five a minute from one address, thirty from all of them together
let tries = [];

async function login(req, res, password) {
  // only what arrives by this computer's proxies can be from the internet
  const address = who(req), stranger = outside(req) && loopback(req.socket.remoteAddress);
  // counted apart, so guesses from the internet can't use up the tries of devices at home, whatever address they claim
  const mine = t => t.address === address && t.stranger === stranger;
  tries = tries.filter(t => Date.now() - t.at < 60000);
  if (tries.filter(t => t.stranger === stranger).length >= 30 || tries.filter(mine).length >= 5) return reply(res, 429, { error: 'Too many tries. Wait a minute.' });
  // counted before the slow hash, so a burst can't all get in
  tries.push({ address, stranger, at: Date.now() });
  if (!saved.hash || !same(await derive(String(password).slice(0, 200), saved.salt, 32), Buffer.from(saved.hash, 'hex'))) {
    return reply(res, 401, { error: 'Wrong password' });
  }
  tries = tries.filter(t => !mine(t));
  const expires = Math.floor(Date.now() / 1000) + AGE;
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${expires}.${sign(expires)}; Path=/; Max-Age=${AGE}; HttpOnly; SameSite=Strict${secure}`);
  reply(res, 200, { ok: true });
}

function reply(res, code, data) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

const readBody = req => new Promise((done, fail) => {
  let text = '';
  req.on('data', d => { text += d; if (text.length > 2000) { req.destroy(); fail(new Error('too long')); } }).on('end', () => done(text)).on('error', fail);
});

const PAGE = body => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>J3D</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#12111b;color:#edebf7;font:15px system-ui,sans-serif}
form{width:min(300px,calc(100vw - 40px));display:flex;flex-direction:column;gap:10px}h1{margin:0;font-size:20px}
input,button{font:inherit;font-size:16px;padding:10px;border-radius:8px;border:1px solid #322f49;background:#252337;color:inherit}
button{background:#6d4aff;border-color:#6d4aff;color:#fff}p{margin:0;color:#ff6b6b;min-height:1.3em}</style>
${body}</html>`;

const SIGN_IN_SCRIPT = `document.querySelector('form').onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:e.target.password.value})});
if(r.ok)location.reload();else document.querySelector('p').textContent=(await r.json().catch(()=>({}))).error||'Could not sign in'}`;
const SIGN_IN = PAGE(`<form><h1>J3D</h1><input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus><button>Sign in</button><p></p></form>
<script>${SIGN_IN_SCRIPT}</script>`);
// for the Content-Security-Policy, which otherwise lets no inline script run
export const SIGN_IN_HASH = `'sha256-${createHash('sha256').update(SIGN_IN_SCRIPT).digest('base64')}'`;

const UNSET = 'Set a password first: on the computer running J3D, open Settings → Password for other devices. Then reload this page.';
const NO_PASSWORD = PAGE(`<form><h1>J3D</h1><div>${UNSET}</div></form>`);

// icons and the manifest are fetched without the cookie, and say nothing
const PUBLIC = /^\/(favicon\.svg|apple-touch-icon\.png|icon-\d+\.png|manifest\.webmanifest)$/;

// J3D runs programs on this computer, so another device on the network is never served without a password. A proxy
// on this computer (tailscale serve) connects from loopback: only your own tailnet reaches it. A visitor from the
// internet is never let in without one.
export const allowed = req => here(req) || (enabled() ? signedIn(req) : !outside(req) && loopback(req.socket.remoteAddress));

// Runs before everything else the server does. Returns true when it has answered the request.
export async function gate(req, res, pathname) {
  // judged by the address as sent: "/__open-in-editor/../favicon.svg" reads as an icon here but not to Vite
  if (PUBLIC.test((req.url || pathname).split('?')[0]) || allowed(req)) return false;
  if (enabled() && pathname === '/api/login' && req.method === 'POST') {
    try { await login(req, res, JSON.parse(await readBody(req)).password); } catch { if (!res.writableEnded) reply(res, 400, { error: 'bad request' }); }
    return true;
  }
  if (req.method === 'GET' && !pathname.startsWith('/api/') && /text\/html/.test(req.headers.accept || '')) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(enabled() ? SIGN_IN : NO_PASSWORD);
  } else {
    // tells an app that is already open to show the sign-in page
    res.setHeader('X-J3D-Signin', '1');
    reply(res, 401, { error: enabled() ? 'sign in to use J3D' : UNSET });
  }
  return true;
}
