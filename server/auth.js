// The password for other devices. Nothing on the network is served until one is set, and only the computer running
// J3D can set or remove it, so forgetting it never locks you out: that computer is not asked. Signing in from the
// internet (the public address) also takes a second step: a code from an authenticator app, set up at that computer.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isLocal, outside } from './downloads.js';
import { writeAtomic } from './jsonfile.js';
import { DATA } from './paths.js';
import * as totp from './totp.js';

const FILE = join(DATA, 'auth.json');
const TWO = join(DATA, 'totp.json');
// a sign-in from the internet lasts a month, one at home a year
const COOKIE = 'j3d_session', AGE = 365 * 86400, PUBLIC_AGE = 30 * 86400;
const derive = promisify(scrypt);
let saved = null;
try { saved = JSON.parse(readFileSync(FILE, 'utf8')); } catch (e) {
  // a damaged file must not silently drop the password
  if (e.code !== 'ENOENT') saved = { salt: '', hash: '', secret: randomBytes(32).toString('hex') };
}
// the second step: { secret, id, last (time step of the newest code used), recovery (hashes of unused codes) }
let two = null;
try { two = JSON.parse(readFileSync(TWO, 'utf8')); } catch (e) {
  // damaged: still on, so no code is accepted until it is set up again
  if (e.code !== 'ENOENT') two = { secret: '', id: randomBytes(8).toString('hex'), last: 0, recovery: [] };
}

export const enabled = () => !!saved;
// long enough to stand between the internet and this computer
export const strong = () => !!saved?.strong;
// this computer itself; a proxy on it (tailscale serve) is someone else
export const here = req => isLocal(req) && !/\.ts\.net(:\d+)?$/i.test(req.headers.host || '');
export const twoStep = () => !!two;
export const recoveryLeft = () => two?.recovery.length || 0;

// one write at a time, always of what is current, so overlapping changes can't bring back an old secret
let writing = Promise.resolve();
function saveTwo() {
  const done = writing.then(() => two ? writeAtomic(TWO, JSON.stringify(two)) : rm(TWO, { force: true }));
  writing = done.catch(() => {});
  return done;
}

export async function setPassword(password) {
  if (!password) { saved = null; return rm(FILE, { force: true }); }
  if (password.length < 6 || password.length > 200) throw new Error('Use a password of 6 to 200 characters');
  const salt = randomBytes(16).toString('hex');
  // a new secret signs out every device
  saved = { salt, hash: (await derive(password, salt, 32)).toString('hex'), secret: randomBytes(32).toString('hex'), strong: password.length >= 12 };
  await writeAtomic(FILE, JSON.stringify(saved));
}

// ---- setting up the second step (at the computer running J3D) ----
let pending = null;

export function beginSetup() {
  pending = { secret: totp.newSecret(), at: Date.now() };
  const uri = totp.setupUri(pending.secret, hostname());
  return { secret: pending.secret, uri, qr: totp.qrImage(uri) };
}

// turned on once the app shows it makes the right codes; returns the recovery codes, which are shown only now
export async function confirmSetup(code) {
  if (!pending || Date.now() - pending.at > 600000) throw new Error('Start the setup again');
  const step = totp.match(pending.secret, String(code).replace(/\s/g, ''));
  if (step === null) throw new Error('That code isn’t right. Use the newest one, and check the phone’s clock');
  const recovery = totp.newRecoveryCodes();
  // a new id signs out every device that got in with the old second step
  two = { secret: pending.secret, id: randomBytes(8).toString('hex'), last: step, recovery: recovery.map(totp.recoveryHash) };
  pending = null;
  await saveTwo();
  return recovery;
}

export async function turnOff() {
  two = null;
  pending = null;
  await saveTwo();
}

// an authenticator code or a recovery code, each good once; spends it at once, so it can't be used twice at the same time
function spend(code) {
  const text = String(code || '').replace(/\s/g, '');
  const step = two?.secret ? totp.match(two.secret, text, two.last) : null;
  if (step !== null) { two.last = step; return true; }
  const i = text ? two?.recovery.indexOf(totp.recoveryHash(text)) ?? -1 : -1;
  if (i < 0) return false;
  two.recovery.splice(i, 1);
  return true;
}

const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const sign = (expires, second) => createHmac('sha256', saved.secret).update(second ? `${expires}.2.${two.id}` : String(expires)).digest('hex');

// 0: not signed in; 1: with the password; 2: with the second step as well
function session(req) {
  const [, expires, second, mac] = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)(\\.2)?\\.([0-9a-f]{64})`).exec(req.headers.cookie || '') || [];
  if (!mac || +expires <= Date.now() / 1000 || second && !two) return 0;
  return same(Buffer.from(mac, 'hex'), Buffer.from(sign(expires, second), 'hex')) ? (second ? 2 : 1) : 0;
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
// and from the internet, ten wrong codes with the right password in an hour pause signing in from there, so that
// someone who has the password still can't guess a code
let wrongCodes = [];
const paused = () => (wrongCodes = wrongCodes.filter(t => Date.now() - t < 3600000)).length >= 10;
const PAUSED = 'Too many wrong codes. Signing in from the internet is paused for up to an hour.';

async function login(req, res, { password, code }) {
  // only what arrives by this computer's proxies can be from the internet
  const address = who(req), external = outside(req), stranger = external && loopback(req.socket.remoteAddress);
  // counted apart, so guesses from the internet can't use up the tries of devices at home, whatever address they claim
  const mine = t => t.address === address && t.stranger === stranger;
  tries = tries.filter(t => Date.now() - t.at < 60000);
  if (tries.filter(t => t.stranger === stranger).length >= 30 || tries.filter(mine).length >= 5) return reply(res, 429, { error: 'Too many tries. Wait a minute.' });
  if (external && paused()) return reply(res, 429, { error: PAUSED });
  // counted before the slow hash, so a burst can't all get in
  tries.push({ address, stranger, at: Date.now() });
  // from the internet the answer doesn't say which of the two was wrong
  const wrong = () => reply(res, 401, { error: external ? 'Wrong password or code' : 'Wrong password' });
  if (!saved.hash || !same(await derive(String(password).slice(0, 200), saved.salt, 32), Buffer.from(saved.hash, 'hex'))) return wrong();
  if (external) {
    // asked again after the slow hash, so a burst can't get more tries at the code
    if (paused()) return wrong();
    if (!spend(code)) {
      wrongCodes.push(Date.now());
      console.warn('[sign-in] the right password but a wrong code, from the internet');
      return wrong();
    }
    await saveTwo();
  }
  tries = tries.filter(t => !mine(t));
  const age = external ? PUBLIC_AGE : AGE, expires = Math.floor(Date.now() / 1000) + age;
  const value = external ? `${expires}.2.${sign(expires, true)}` : `${expires}.${sign(expires)}`;
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${secure}`);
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

const SIGN_IN_SCRIPT = `document.querySelector('form').onsubmit=async e=>{e.preventDefault();const f=e.target,r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:f.password.value,code:f.code?.value})});
if(r.ok)location.reload();else document.querySelector('p').textContent=(await r.json().catch(()=>({}))).error||'Could not sign in'}`;
const signInPage = code => PAGE(`<form><h1>J3D</h1><input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>${code ? '<input name="code" placeholder="Code from your authenticator app" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" required>' : ''}<button>Sign in</button><p></p></form>
<script>${SIGN_IN_SCRIPT}</script>`);
const SIGN_IN = signInPage(false), SIGN_IN_WITH_CODE = signInPage(true);
// for the Content-Security-Policy, which otherwise lets no inline script run
export const SIGN_IN_HASH = `'sha256-${createHash('sha256').update(SIGN_IN_SCRIPT).digest('base64')}'`;

const UNSET = 'Set a password first: on the computer running J3D, open Settings → Password for other devices. Then reload this page.';
const NO_TWO_STEP = 'Set up two-step sign-in first: on the computer running J3D, open Settings → Two-step sign-in. Then reload this page.';
const notice = text => PAGE(`<form><h1>J3D</h1><div>${text}</div></form>`);

// icons and the manifest are fetched without the cookie, and say nothing
const PUBLIC = /^\/(favicon\.svg|apple-touch-icon\.png|icon-\d+\.png|manifest\.webmanifest)$/;

// J3D runs programs on this computer, so another device on the network is never served without a password. A proxy
// on this computer (tailscale serve) connects from loopback: only your own tailnet reaches it. A visitor from the
// internet needs the password and the second step.
export const allowed = req => here(req) || (outside(req) ? enabled() && twoStep() && session(req) === 2
  : enabled() ? session(req) > 0 : loopback(req.socket.remoteAddress));

// Runs before everything else the server does. Returns true when it has answered the request.
export async function gate(req, res, pathname) {
  // judged by the address as sent: "/__open-in-editor/../favicon.svg" reads as an icon here but not to Vite
  if (PUBLIC.test((req.url || pathname).split('?')[0]) || allowed(req)) return false;
  const external = outside(req), ready = enabled() && (!external || twoStep());
  if (ready && pathname === '/api/login' && req.method === 'POST') {
    try { await login(req, res, JSON.parse(await readBody(req))); } catch { if (!res.writableEnded) reply(res, 400, { error: 'bad request' }); }
    return true;
  }
  if (req.method === 'GET' && !pathname.startsWith('/api/') && /text\/html/.test(req.headers.accept || '')) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(!enabled() ? notice(UNSET) : !ready ? notice(NO_TWO_STEP) : external ? SIGN_IN_WITH_CODE : SIGN_IN);
  } else {
    // tells an app that is already open to show the sign-in page
    res.setHeader('X-J3D-Signin', '1');
    reply(res, 401, { error: ready ? 'sign in to use J3D' : !enabled() ? UNSET : NO_TWO_STEP });
  }
  return true;
}
