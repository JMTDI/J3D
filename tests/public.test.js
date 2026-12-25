// The public address: what a visitor from the internet gets, and how Tailscale Funnel is switched. A stand-in
// plays the tailscale command; the real one is never run.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

const { home, cleanup } = sandbox();
const state = join(home, 'tailscale.json');
const fake = join(home, 'tailscale');
// keeps what it is told to serve, like the real command, and notes what it was asked
writeFileSync(fake, `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8')), host = 'pc.tail1.ts.net';
s.asked.push(args.join(' '));
const serve = (port, open) => { s.config = { TCP: { 443: { HTTPS: true } }, Web: { [host + ':443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:' + port } } } }, ...(open && { AllowFunnel: { [host + ':443']: true } }) }; };
if (args[0] === 'status') console.log(JSON.stringify({ BackendState: s.backend, Self: { DNSName: host + '.' } }));
else if (args.join(' ') === 'serve status --json') console.log(JSON.stringify(s.config));
else if (args.join(' ') === 'funnel --https=443 off') s.config = {};
else if (args[1] === '--bg' && args[0] === 'funnel' && s.refuse) { console.log(s.refuse); process.exitCode = 1; }
else if (args[1] === '--bg') serve(args[2], args[0] === 'funnel');
fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s));
`);
chmodSync(fake, 0o755);
process.env.J3D_TAILSCALE = fake;
const tailscale = (change = {}) => {
  const s = { backend: 'Running', config: {}, asked: [], ...change };
  writeFileSync(state, JSON.stringify(s));
};
const now = () => JSON.parse(readFileSync(state, 'utf8'));
tailscale();

const { serve } = await import('../server/serve.js');
const auth = await import('../server/auth.js');
const funnel = await import('../server/funnel.js');
const dist = join(home, 'dist');
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'index.html'), '<title>J3D</title>');
const server = await serve({ port: 0, dist });
const { port } = server.address();
after(() => { server.closeAllConnections(); server.close(); cleanup(); });

const call = (path, { headers = {}, method = 'GET', body } = {}) => new Promise((done, fail) => {
  request({ host: '127.0.0.1', port, path, method, headers }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, text, cookie: res.headers['set-cookie']?.[0].split(';')[0] }));
  }).on('error', fail).end(body);
});
// as tailscale passes on a visitor from the internet, who may claim anything in the Host header
const visitor = { 'tailscale-funnel-request': '?1', 'x-forwarded-for': '203.0.113.9', host: 'pc.tail1.ts.net' };
const post = (path, data, headers) => call(path, { method: 'POST', body: JSON.stringify(data), headers });
const publicAddress = async on => JSON.parse((await (on === undefined ? call('/api/public') : post('/api/public', { on }))).text);

test('a visitor from the internet is never let in without a password', async () => {
  for (const headers of [visitor, { ...visitor, host: 'localhost', 'x-forwarded-for': '127.0.0.1' }]) {
    for (const path of ['/', '/api/prefs', '/api/hello', '/api/public']) assert.equal((await call(path, { headers })).status, 401, path);
    assert.equal((await post('/api/fc/rpc', { method: 'ping' }, headers)).status, 401);
  }
});

test('it takes a long password to switch on, and only this computer can', async () => {
  await post('/api/password', { password: 'only-eight' });
  let s = await publicAddress(true);
  assert.equal(s.on, false);
  assert.match(s.error, /at least 12/);
  await post('/api/password', { password: 'a long enough password' });
  s = await publicAddress(true);
  assert.deepEqual([s.on, s.url], [true, 'https://pc.tail1.ts.net']);
  assert.ok(now().asked.includes(`funnel --bg ${port}`));

  // signed in from outside: J3D works, but the switches stay at home
  const { cookie } = await post('/api/login', { password: 'a long enough password' }, visitor);
  assert.equal((await call('/api/prefs', { headers: { ...visitor, cookie } })).status, 200);
  for (const path of ['/api/public', '/api/password']) assert.equal((await post(path, { on: false, password: '' }, { ...visitor, cookie })).status, 403, path);
  assert.equal((await call('/api/prefs', { headers: visitor })).status, 401);
});

test('a short or removed password takes the public address down', async () => {
  await post('/api/password', { password: 'short one' });
  assert.equal((await publicAddress()).on, false);
  assert.deepEqual(now().config, {});
  await post('/api/password', { password: 'a long enough password' });
  await publicAddress(true);
  await post('/api/password', { password: '' });
  assert.deepEqual(now().config, {});
});

test('what Tailscale already did is respected', async () => {
  await auth.setPassword('a long enough password');
  const served = (proxy, open) => ({ TCP: { 443: { HTTPS: true } }, Web: { 'pc.tail1.ts.net:443': { Handlers: { '/': { Proxy: proxy } } } }, ...(open && { AllowFunnel: { 'pc.tail1.ts.net:443': true } }) });
  tailscale({ config: served('http://127.0.0.1:3000') });
  assert.match((await publicAddress(true)).error, /something else/);
  assert.deepEqual(now().config, served('http://127.0.0.1:3000'));
  // a private address set up by hand is back after the public one is switched off
  tailscale({ config: served(`http://127.0.0.1:${port}`) });
  await publicAddress(true);
  await publicAddress(false);
  assert.deepEqual(now().config, served(`http://127.0.0.1:${port}`));
  tailscale({ refuse: 'Funnel is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/funnel?node=abc' });
  assert.match((await publicAddress(true)).error, /open https:\/\/login\.tailscale\.com\/f\/funnel\?node=abc and/);
  tailscale({ backend: 'NeedsLogin' });
  assert.equal((await publicAddress()).signedIn, false);
});

test('it goes away with J3D and comes back with it', async () => {
  tailscale();
  await publicAddress(true);
  funnel.stop();
  assert.deepEqual(now().config, {});
  await funnel.start(port);
  assert.equal((await publicAddress()).on, true);
  await publicAddress(false);
});
