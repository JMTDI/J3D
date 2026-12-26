// The public address: what a visitor from the internet gets, and how the three tunnels are switched. Stand-ins
// play tailscale, cloudflared and zrok; the real ones are never run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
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
process.env.J3D_ZROK = fake('zrok', `
const env = path.join(process.env.HOME, '.zrok2');
if (args[0] === 'enable') { fs.mkdirSync(env, { recursive: true }); fs.writeFileSync(path.join(env, 'environment.json'), '{}'); }
else {
  fs.writeFileSync(${JSON.stringify(ran)}, JSON.stringify({ args, pid: process.pid }));
  console.log(JSON.stringify({ msg: 'access your zrok share at the following endpoints:\\n abc123.shares.zrok.io' }));
  setInterval(() => {}, 1000);
}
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
const dist = join(home, 'dist');
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'index.html'), '<title>J3D</title>');
const server = await serve({ port: 0, dist });
const { port } = server.address();
after(() => { tunnel.stop(); server.closeAllConnections(); server.close(); cleanup(); });

const call = (path, { to = port, headers = {}, method = 'GET', body } = {}) => new Promise((done, fail) => {
  request({ host: '127.0.0.1', port: to, path, method, headers, agent: false }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, text, cookie: res.headers['set-cookie']?.[0] }));
  }).on('error', fail).end(body);
});
// like J3D's own page, which names itself in Origin
const post = (path, data, { headers, ...options } = {}) => call(path, { ...options, method: 'POST', body: JSON.stringify(data), headers: { origin: `http://127.0.0.1:${options.to || port}`, ...headers } });
const publicAddress = async want => JSON.parse((await (want === undefined ? call('/api/public') : post('/api/public', want))).text);
const password = p => post('/api/password', { password: p });
const LONG = 'a long enough password';

test('it takes a long password, and a tunnel says where J3D is', async () => {
  await password('only-eight');
  let s = await publicAddress({ on: true, provider: 'cloudflare' });
  assert.equal(s.on, false);
  assert.match(s.error, /at least 12/);
  await password(LONG);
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
  const signedIn = await post('/api/login', { password: LONG }, { to, headers });
  assert.match(signedIn.cookie, /Secure/);
  const mine = { ...headers, cookie: signedIn.cookie.split(';')[0] };
  assert.equal((await post('/api/prefs', { changes: {} }, { to, headers: mine })).status, 200);
  assert.equal((await post('/api/prefs', { changes: {} }, { to, headers: { ...mine, origin: 'https://evil.example.com' } })).status, 403);
  // signed in from outside, J3D works but the switches stay at home
  for (const path of ['/api/public', '/api/password']) assert.equal((await post(path, { on: false, password: '' }, { to, headers: mine })).status, 403, path);
  assert.equal((await call('/api/downloads/events', { to, headers: mine })).status, 403);
  // and one set up by hand to the ordinary port is known by its mark
  for (const mark of [{ 'tailscale-funnel-request': '?1' }, { 'cf-connecting-ip': '203.0.113.9' }]) assert.equal((await call('/api/prefs', { headers: mark })).status, 401);
});

test('zrok asks for its token once, and switching provider ends the other tunnel', async () => {
  const cloudflared = started().pid;
  let s = await publicAddress({ on: true, provider: 'zrok' });
  assert.match(s.error, /account token/);
  await waitFor(() => !alive(cloudflared), 10);
  s = await publicAddress({ on: true, provider: 'zrok', token: '--help' });
  assert.match(s.error, /does not look like/);
  s = await publicAddress({ on: true, provider: 'zrok', token: 'AbC123token' });
  assert.deepEqual([s.on, s.url, s.providers.zrok.signedIn], [true, 'https://abc123.shares.zrok.io', true]);
  // only Cloudflare says whom a request is from: through the others that header is the stranger's own words
  const to = +started().args[2].split(':').pop(), guesses = [];
  for (let i = 1; i <= 6; i++) guesses.push((await post('/api/login', { password: 'wrong' }, { to, headers: { 'cf-connecting-ip': `198.51.100.${i}` } })).status);
  assert.deepEqual(guesses, [401, 401, 401, 401, 401, 429]);
  const zrok = started().pid;
  await publicAddress({ on: false });
  await waitFor(() => !alive(zrok), 10);
});

test('a short or removed password takes it down', async () => {
  await publicAddress({ on: true, provider: 'cloudflare' });
  const { pid } = started();
  await password('short one');
  assert.equal((await publicAddress()).on, false);
  await waitFor(() => !alive(pid), 10);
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

test('a downloaded tunnel program is used only if it is the official one', async () => {
  const dir = join(home, 'programs'), content = 'the program', sum = createHash('sha256').update(content).digest('hex');
  delete process.env.J3D_CLOUDFLARED;
  const request = async () => new Response(content);
  await assert.rejects(program('cloudflare', { request, dir, from: ['https://x/cloudflared', 'f'.repeat(64)] }), /not the official program/);
  assert.equal(existsSync(join(dir, 'cloudflared-2026.12.2')), false);
  assert.equal(readFileSync(await program('cloudflare', { request, dir, from: ['https://x/cloudflared', sum] }), 'utf8'), content);
});
