import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

const { cleanup } = sandbox();
const auth = await import('../server/auth.js');
const server = createServer(async (req, res) => {
  if (!await auth.gate(req, res, new URL(req.url, 'http://x').pathname)) res.end('served');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
after(() => { server.close(); cleanup(); });

// a proxy header makes a request from this computer count as another device's
const call = (path, { from = '10.9.8.7', host = 'localhost', method = 'GET', body, cookie, accept } = {}) => new Promise((done, fail) => {
  const headers = { host, ...(from && { 'x-forwarded-for': from }), ...(cookie && { cookie }), ...(accept && { accept }) };
  const req = request({ port: server.address().port, path, method, headers }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, text, cookie: res.headers['set-cookie']?.[0] }));
  });
  req.on('error', fail).end(body);
});
const login = (password, from) => call('/api/login', { method: 'POST', body: JSON.stringify({ password }), from });
const { codeAt } = await import('../server/totp.js');
const setUpTwoStep = () => auth.confirmSetup(codeAt(auth.beginSetup().secret, Math.floor(Date.now() / 30000)));

test('without a password only this computer is served', async () => {
  assert.equal((await call('/api/prefs')).text, 'served', 'through tailscale serve, or from this computer');
  // a device on the network, connecting directly
  const answer = (path, accept, url = path) => new Promise(done => {
    const req = { url, method: path === '/api/login' ? 'POST' : 'GET', socket: { remoteAddress: '192.168.1.50' }, headers: { host: 'pc.local', accept } };
    const res = { setHeader() {}, end(text) { done({ status: res.statusCode, text }); } };
    auth.gate(req, res, path).then(answered => answered || done({ status: 200 }));
  });
  assert.equal((await answer('/api/fc/rpc')).status, 401);
  assert.equal((await answer('/api/login')).status, 401);
  assert.match((await answer('/', 'text/html')).text, /Set a password first/);
  assert.equal((await answer('/favicon.svg')).status, 200);
  assert.equal((await answer('/favicon.svg', undefined, '/__open-in-editor/../favicon.svg?file=x')).status, 401);
});

test('with a password other devices sign in first; this computer does not', async () => {
  await assert.rejects(auth.setPassword('short'));
  await auth.setPassword('correct horse');
  assert.equal((await call('/api/prefs')).status, 401);
  assert.match((await call('/', { accept: 'text/html' })).text, /type="password"/);
  assert.equal((await call('/src/main.js')).status, 401);
  assert.equal((await call('/favicon.svg')).text, 'served');
  assert.equal((await call('/api/prefs', { from: '' })).text, 'served');
  // tailscale serve connects from this computer on someone else's behalf
  assert.equal((await call('/api/prefs', { from: '', host: 'pc.tail1.ts.net' })).status, 401);

  assert.equal((await login('wrong')).status, 401);
  const ok = await login('correct horse');
  assert.equal(ok.status, 200);
  assert.match(ok.cookie, /HttpOnly; SameSite=Strict/);
  const cookie = ok.cookie.split(';')[0];
  assert.equal((await call('/api/prefs', { cookie })).text, 'served');
  assert.equal((await call('/api/prefs', { cookie: cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0') })).status, 401);

  await auth.setPassword('another one');
  assert.equal((await call('/api/prefs', { cookie })).status, 401, 'a new password signs everyone out');
});

test('guessing is slowed down', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await login('nope', '10.1.1.1')).status, 401);
  assert.equal((await login('another one', '10.1.1.1')).status, 429);
});

test('a forged proxy header does not reset the guess limit', async () => {
  // another device on the network, claiming to be a different one every time
  const guess = i => new Promise(done => {
    const req = Object.assign(Readable.from([JSON.stringify({ password: 'nope' })]), {
      method: 'POST', socket: { remoteAddress: '192.168.1.50' }, headers: { host: 'pc.local', 'x-forwarded-for': `10.2.0.${i}` },
    });
    const res = { setHeader() {}, end() { done(res.statusCode); } };
    auth.gate(req, res, '/api/login');
  });
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push(await guess(i));
  assert.deepEqual(answers, [401, 401, 401, 401, 401, 429]);
});

test('guesses from the internet are counted apart from those at home, whatever they claim', async () => {
  // signing in from there is possible at all only with two-step sign-in set up
  await setUpTwoStep();
  const guess = (socket, headers = {}) => new Promise(done => {
    const req = Object.assign(Readable.from([JSON.stringify({ password: 'nope' })]), { method: 'POST', socket, headers: { host: 'localhost', ...headers } });
    const res = { setHeader() {}, end() { done(res.statusCode); } };
    auth.gate(req, res, '/api/login');
  });
  // a Funnel set up by hand to the ordinary port passes a stranger's own Cf-Connecting-Ip on
  const answers = [];
  for (let i = 1; i <= 6; i++) answers.push(await guess({ remoteAddress: '127.0.0.1' }, { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.5', 'cf-connecting-ip': `198.51.100.${i}` }));
  assert.deepEqual(answers, [401, 401, 401, 401, 401, 429]);
  // and one who claims the address of a device at home doesn't use up its tries
  for (let i = 0; i < 5; i++) await guess({ remoteAddress: '127.0.0.1', j3dOutside: true }, { 'x-forwarded-for': '192.168.1.61' });
  assert.equal(await guess({ remoteAddress: '192.168.1.61' }), 401);
});

test('from the internet, wrong codes with the right password pause signing in from there, not at home', async () => {
  const [spare] = await setUpTwoStep();
  const guess = (code, from) => new Promise(done => {
    const socket = { remoteAddress: '127.0.0.1', j3dOutside: true };
    const req = Object.assign(Readable.from([JSON.stringify({ password: 'another one', code })]), { method: 'POST', socket, headers: { host: 'localhost', 'x-forwarded-for': from } });
    const res = { setHeader() {}, end() { done(res.statusCode); } };
    auth.gate(req, res, '/api/login');
  });
  for (let i = 0; i < 10; i++) assert.equal(await guess('000000', `203.0.113.${10 + i}`), 401);
  assert.equal(await guess(spare, '203.0.113.50'), 429);
  assert.equal((await login('another one', '192.168.1.62')).status, 200);
});

test('turning two-step sign-in off while it is still being saved leaves nothing behind', async () => {
  await Promise.all([setUpTwoStep(), auth.turnOff()]);
  assert.equal(auth.twoStep(), false);
  assert.equal(existsSync(join(process.env.J3D_DATA, 'totp.json')), false, 'the old secret must not come back after a restart');
});

test('removing the password opens it again', async () => {
  await auth.setPassword('');
  assert.equal((await call('/api/prefs')).text, 'served');
});
