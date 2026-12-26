// The public address: what a visitor from the internet gets, and how the three tunnels are switched. Stand-ins
// play tailscale, cloudflared and zgrok; the real ones are never run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox, waitFor } from './helpers.js';

const { home, cleanup } = sandbox();
const state = join(home, 'tailscale.json'), ran = join(home, 'ran.json');
const fake = (name, code) => {
  const path = join(home, name);
  writeFileSync(path, `#!${process.execPath}\nconst fs = require('fs'), path = require('path'), args = process.argv.slice(2);\n${code}`);
  chmodSync(path, 0o755);
  return path;
};
// keeps what it is told to serve, like the real command
process.env.J3D_TAILSCALE = fake('tailscale', `
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8')), host = 'pc.tail1.ts.net';
const serve = (port, open) => { s.config = { TCP: { 443: { HTTPS: true } }, Web: { [host + ':443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:' + port } } } }, ...(open && { AllowFunnel: { [host + ':443']: true } }) }; };
if (args[0] === 'status') console.log(JSON.stringify({ BackendState: s.backend, Self: { DNSName: host + '.' } }));
else if (args.join(' ') === 'serve status --json') console.log(JSON.stringify(s.config));
else if (args.join(' ') === 'funnel --https=443 off') s.config = {};
else if (args[0] === 'funnel' && s.refuse) { console.log(s.refuse); process.exitCode = 1; }
else if (args[1] === '--bg') serve(args[2], args[0] === 'funnel');
fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s));
`);
// the tunnel programs note how they were started, say their address, and stay up
process.env.J3D_CLOUDFLARED = fake('cloudflared', `
fs.writeFileSync(${JSON.stringify(ran)}, JSON.stringify({ args, pid: process.pid }));
console.error('INF |  https://quick-test-words.trycloudflare.com  |');
console.error('INF Registered tunnel connection connIndex=0');
setInterval(() => {}, 1000);
`);
process.env.J3D_ZGROK = fake('zgrok', `
const key = process.env.ZGROK_API_KEY, say = name => console.error('  Forwarding:     https://' + name + '--acme-shop.zgrok.io → http://localhost:' + args[1]);
fs.writeFileSync(${JSON.stringify(ran)}, JSON.stringify({ args, pid: process.pid, key }));
if (key === 'zk_revoked_key') { console.error('  ✗ Authentication failed: API key revoked'); process.exit(1); }
console.error('  → Connecting to relay.zgrok.io:4433...');
say('a1b2c3');
// on the free plan the address changes now and then
process.on('SIGUSR2', () => say('d4e5f6'));
setInterval(() => {}, 1000);
`);
const tailscale = (change = {}) => writeFileSync(state, JSON.stringify({ backend: 'Running', config: {}, ...change }));
const served = () => JSON.parse(readFileSync(state, 'utf8')).config;
const started = () => JSON.parse(readFileSync(ran, 'utf8'));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
tailscale();

const { serve } = await import('../server/serve.js');
const auth = await import('../server/auth.js');
const tunnel = await import('../server/tunnel.js');
const { program } = await import('../server/tunnelprograms.js');
const { codeAt } = await import('../server/totp.js');
const dist = join(home, 'dist');
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'index.html'), '<title>J3D</title>');
const server = await serve({ port: 0, dist });
const { port } = server.address();
after(() => { tunnel.stop(); server.closeAllConnections(); server.close(); cleanup(); });

const call = (path, { to = port, host = '127.0.0.1', headers = {}, method = 'GET', body } = {}) => new Promise((done, fail) => {
  request({ host, port: to, path, method, headers, agent: false }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, text, location: res.headers.location, cookie: res.headers['set-cookie']?.[0] }));
  }).on('error', fail).end(body);
});
// like J3D's own page, which names itself in Origin
const post = (path, data, { headers, ...options } = {}) => call(path, { ...options, method: 'POST', body: JSON.stringify(data), headers: { origin: `http://127.0.0.1:${options.to || port}`, ...headers } });
const publicAddress = async want => JSON.parse((await (want === undefined ? call('/api/public') : post('/api/public', want))).text);
const password = p => post('/api/password', { password: p });
const LONG = 'a long enough password';
let recovery;
// the code an authenticator app shows now, or `ahead` half-minutes from now
const appCode = (secret, ahead = 0) => codeAt(secret, Math.floor(Date.now() / 30000) + ahead);

test('it takes a long password and two-step sign-in, and a tunnel says where J3D is', async () => {
  await password('only-eight');
  let s = await publicAddress({ on: true, provider: 'cloudflare' });
  assert.equal(s.on, false);
  assert.match(s.error, /at least 12/);
  await password(LONG);
  s = await publicAddress({ on: true, provider: 'cloudflare' });
  assert.deepEqual([s.on, s.twoStep], [false, false]);
  assert.match(s.error, /two-step sign-in/);
  // set up at this computer: the app has to show a right code before it counts
  const { setup } = JSON.parse((await post('/api/2fa', { action: 'setup' })).text);
  assert.match(setup.qr, /^data:image\/gif;base64,/);
  assert.equal((await post('/api/2fa', { action: 'confirm', code: '000000' === appCode(setup.secret) ? '000001' : '000000' })).status, 400);
  const confirmed = JSON.parse((await post('/api/2fa', { action: 'confirm', code: appCode(setup.secret) })).text);
  assert.deepEqual([confirmed.on, confirmed.recovery, confirmed.codes.length], [true, 10, 10]);
  recovery = confirmed.codes;
  s = await publicAddress({ on: true, provider: 'cloudflare' });
  assert.deepEqual([s.on, s.url], [true, 'https://quick-test-words.trycloudflare.com']);
  assert.ok(!started().args.at(-1).endsWith(`:${port}`), 'the tunnel gets a port of its own');
});

test('what arrives through the tunnel is a stranger, whatever it says', async () => {
  const to = +started().args.at(-1).split(':').pop();
  const lies = { host: 'localhost', 'x-forwarded-for': '127.0.0.1' };
  for (const headers of [{ host: 'quick-test-words.trycloudflare.com' }, lies]) {
    for (const path of ['/', '/api/prefs', '/api/public', '/api/downloads/events']) assert.equal((await call(path, { to, headers })).status, 401, path);
    assert.equal((await post('/api/fc/rpc', { method: 'ping' }, { to, headers })).status, 401);
    // enough for the desktop app to know it may show the sign-in page, and nothing about the computer
    assert.deepEqual(JSON.parse((await call('/api/hello', { to, headers })).text), { app: 'j3d' });
  }
  const origin = 'https://quick-test-words.trycloudflare.com', headers = { host: 'quick-test-words.trycloudflare.com', origin };
  // the sign-in page asks for both; neither alone gets in, and the answer doesn't say which was wrong
  assert.match((await call('/', { to, headers: { ...headers, accept: 'text/html' } })).text, /name="code"/);
  for (const attempt of [{ password: LONG }, { password: LONG, code: '123456' }, { password: 'wrong', code: recovery[0] }]) {
    const refused = await post('/api/login', attempt, { to, headers });
    assert.deepEqual([refused.status, JSON.parse(refused.text).error, refused.cookie], [401, 'Wrong password or code', undefined], JSON.stringify(attempt));
  }
  // nor does a sign-in from home, where the password is enough
  const home = await post('/api/login', { password: LONG }, { headers: { 'x-forwarded-for': '192.168.1.30' } });
  assert.equal(home.status, 200);
  assert.equal((await call('/api/prefs', { to, headers: { ...headers, cookie: home.cookie.split(';')[0] } })).status, 401);
  // the wrong password above didn't spend the recovery code
  const signedIn = await post('/api/login', { password: LONG, code: recovery[0].toUpperCase() }, { to, headers });
  assert.match(signedIn.cookie, /j3d_session=\d+\.2\.[0-9a-f]{64}; .*Max-Age=2592000;.*Secure/);
  assert.equal((await post('/api/login', { password: LONG, code: recovery[0] }, { to, headers: { ...headers, 'x-forwarded-for': '203.0.113.20' } })).status, 401, 'a recovery code works once');
  const mine = { ...headers, cookie: signedIn.cookie.split(';')[0] };
  assert.equal((await post('/api/prefs', { changes: {} }, { to, headers: mine })).status, 200);
  assert.equal((await post('/api/prefs', { changes: {} }, { to, headers: { ...mine, origin: 'https://evil.example.com' } })).status, 403);
  // signed in from outside, J3D works but the switches stay at home
  for (const path of ['/api/public', '/api/password', '/api/2fa']) assert.equal((await post(path, { on: false, password: '', action: 'off' }, { to, headers: mine })).status, 403, path);
  assert.equal((await call('/api/downloads/events', { to, headers: mine })).status, 403);
  // and one set up by hand to the ordinary port is known by its mark
  for (const mark of [{ 'tailscale-funnel-request': '?1' }, { 'cf-connecting-ip': '203.0.113.9' }]) assert.equal((await call('/api/prefs', { headers: mark })).status, 401);
  // Cloudflare also answers plain http: pages are sent to https, and nothing is taken in
  const plain = { 'x-forwarded-proto': 'http' };
  const moved = await call('/?a=1', { to, headers: plain });
  assert.deepEqual([moved.status, moved.location], [308, `${origin}/?a=1`]);
  assert.equal((await post('/api/login', { password: LONG }, { to, headers: { ...headers, ...plain } })).status, 403);
  // "localhost" may mean ::1, and visitors there are strangers too
  assert.equal((await call('/api/prefs', { to, host: '::1' })).status, 401);
});

test('zgrok asks for its API key once, and switching provider ends the other tunnel', async () => {
  const cloudflared = started().pid;
  let s = await publicAddress({ on: true, provider: 'zgrok' });
  assert.match(s.error, /API key/);
  await waitFor(() => !alive(cloudflared), 10);
  s = await publicAddress({ on: true, provider: 'zgrok', token: '--help me' });
  assert.match(s.error, /does not look like/);
  s = await publicAddress({ on: true, provider: 'zgrok', token: 'zk_revoked_key' });
  assert.match(s.error, /did not accept the API key \(API key revoked\)/);
  assert.equal(s.providers.zgrok.signedIn, false, 'a refused key is forgotten');
  s = await publicAddress({ on: true, provider: 'zgrok', token: 'zk_abc123def456' });
  assert.deepEqual([s.on, s.url, s.providers.zgrok.signedIn], [true, 'https://a1b2c3--acme-shop.zgrok.io', true]);
  const { args, pid, key } = started();
  assert.equal(key, 'zk_abc123def456');
  assert.ok(args.includes('--no-inspect') && !args.join(' ').includes('zk_'), 'no request inspector, no key on the command line');
  process.kill(pid, 'SIGUSR2');
  await waitFor(async () => (await publicAddress()).url === 'https://d4e5f6--acme-shop.zgrok.io', 10);
  // only Cloudflare says whom a request is from: through the others that header is the stranger's own words
  const to = +args[1], guesses = [];
  for (let i = 1; i <= 6; i++) guesses.push((await post('/api/login', { password: 'wrong' }, { to, headers: { 'cf-connecting-ip': `198.51.100.${i}` } })).status);
  assert.deepEqual(guesses, [401, 401, 401, 401, 401, 429]);
  await publicAddress({ on: false });
  await waitFor(() => !alive(pid), 10);
  // the next time the saved key is used, and a program that has taken that port on ::1 gets no visitors
  const squatter = createServer((req, res) => res.end('not J3D'));
  await new Promise(r => squatter.listen(to, '::1', r));
  try {
    await publicAddress({ on: true, provider: 'zgrok' });
    assert.equal(started().key, 'zk_abc123def456');
    assert.notEqual(+started().args[1], to);
  } finally { squatter.close(); }
  await publicAddress({ on: false });
});

test('a short or removed password, or two-step sign-in turned off, takes it down', async () => {
  await publicAddress({ on: true, provider: 'cloudflare' });
  const { pid } = started();
  await password('short one');
  assert.equal((await publicAddress()).on, false);
  await waitFor(() => !alive(pid), 10);
  await password(LONG);
  await publicAddress({ on: true, provider: 'cloudflare' });
  const second = started().pid;
  await post('/api/2fa', { action: 'off' });
  assert.deepEqual([(await publicAddress()).on, (await publicAddress()).twoStep], [false, false]);
  await waitFor(() => !alive(second), 10);
  await auth.confirmSetup(appCode(auth.beginSetup().secret));
});

test('what Tailscale already did is respected', async () => {
  await auth.setPassword(LONG);
  const to = (target, open) => ({ TCP: { 443: { HTTPS: true } }, Web: { 'pc.tail1.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${target}` } } } }, ...(open && { AllowFunnel: { 'pc.tail1.ts.net:443': true } }) });
  tailscale({ config: to(3000) });
  assert.match((await publicAddress({ on: true, provider: 'tailscale' })).error, /something else/);
  assert.deepEqual(served(), to(3000));
  // a private address set up by hand is back after the public one is switched off
  tailscale({ config: to(port) });
  assert.equal((await publicAddress({ on: true, provider: 'tailscale' })).url, 'https://pc.tail1.ts.net');
  assert.ok(served().AllowFunnel);
  await publicAddress({ on: false });
  assert.deepEqual(served(), to(port));
  tailscale({ refuse: 'Funnel is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/funnel?node=abc' });
  assert.match((await publicAddress({ on: true, provider: 'tailscale' })).error, /open https:\/\/login\.tailscale\.com\/f\/funnel\?node=abc and/);
});

test('it goes away with J3D and comes back with it', async () => {
  tailscale();
  await publicAddress({ on: true, provider: 'tailscale' });
  tunnel.stop();
  assert.deepEqual(served(), {});
  await tunnel.attach(server, port);
  assert.equal((await publicAddress()).on, true);
  await publicAddress({ on: false });
});

test('a Tailscale address left open by a crash is closed when another provider takes over', async () => {
  tailscale();
  await publicAddress({ on: true, provider: 'tailscale' });
  // a second copy of the module knows only what was saved, like J3D after a crash
  const restarted = await import('../server/tunnel.js?after-a-crash');
  await restarted.set(true, 'cloudflare');
  assert.deepEqual(served(), {});
  restarted.stop();
  await publicAddress({ on: false });
});

test('settings from the zrok days come up as zgrok, switched off; a `zgrok login` counts', async () => {
  writeFileSync(join(process.env.J3D_DATA, 'public.json'), JSON.stringify({ on: true, provider: 'zrok' }));
  mkdirSync(join(process.env.HOME, '.zgrok'), { recursive: true });
  writeFileSync(join(process.env.HOME, '.zgrok', 'config.yaml'), 'api_key: zk_from_the_cli\n');
  const later = await import('../server/tunnel.js?from-zrok');
  const s = await later.status();
  assert.deepEqual([s.provider, s.on, s.providers.zgrok.signedIn], ['zgrok', false, true]);
});

test('a downloaded tunnel program is used only if it is the official one', async () => {
  const dir = join(home, 'programs'), content = 'the program', sum = createHash('sha256').update(content).digest('hex');
  delete process.env.J3D_CLOUDFLARED;
  const request = async () => new Response(content);
  await assert.rejects(program('cloudflare', { request, dir, from: ['https://x/cloudflared', 'f'.repeat(64)] }), /not the official program/);
  assert.equal(existsSync(join(dir, 'cloudflared-2026.12.2')), false);
  assert.equal(readFileSync(await program('cloudflare', { request, dir, from: ['https://x/cloudflared', sum] }), 'utf8'), content);
});
