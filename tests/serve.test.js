// The server the desktop app runs (no Vite), and how that app finds J3D on other computers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ROOT, sandbox } from './helpers.js';

const { home, cleanup } = sandbox();
const { serve } = await import('../server/serve.js');
const auth = await import('../server/auth.js');
const { discover, hello, normalize } = await import('../desktop/discover.js');

const dist = join(home, 'dist');
mkdirSync(join(dist, 'assets'), { recursive: true });
writeFileSync(join(dist, 'index.html'), '<title>J3D</title>');
writeFileSync(join(dist, 'assets', 'app.wasm'), 'wasm');
writeFileSync(join(home, 'secret.txt'), 'secret');
const server = await serve({ port: 0, dist });
const { port } = server.address();
after(() => { server.closeAllConnections(); server.close(); cleanup(); });

const get = (path, headers = {}, { method = 'GET', body } = {}) => new Promise((done, fail) => {
  request({ host: '127.0.0.1', port, path, headers, method, agent: false }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, type: res.headers['content-type'], headers: res.headers, text }));
  }).on('error', fail).end(body);
});
// without `headers` this is how J3D's own server-side requests arrive: with no Origin
const post = (path, data, headers = {}) => get(path, headers, { method: 'POST', body: JSON.stringify(data) });
const page = { origin: `http://127.0.0.1:${port}` };
const other = { 'x-forwarded-for': '10.9.8.7', accept: 'text/html' };

test('serves the built app and the API, and nothing outside it', async () => {
  assert.match((await get('/')).text, /<title>J3D/);
  assert.equal((await get('/assets/app.wasm')).type, 'application/wasm');
  assert.equal((await get('/api/prefs')).status, 200);
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/nothing']) assert.equal((await get(path)).status, 404, path);
  // a website that points its own name at this computer must not get the app
  assert.equal((await get('/', { host: 'evil.example.com' })).status, 403);
  assert.equal((await get('/api/prefs', { origin: 'https://evil.example.com' })).status, 403);
});

test('only names that can’t be pointed elsewhere are answered to', async () => {
  // anyone on the network can announce a .local name of their own, and then point it at this computer
  for (const host of ['evil.local', 'evil.local:6978', 'j3d.local.evil.com', 'localhost.local']) assert.equal((await get('/', { host })).status, 403, host);
  const own = hostname().toLowerCase().split('.')[0];
  for (const host of [`localhost:${port}`, '127.0.0.1', '192.168.1.20:6978', `[::1]:${port}`, '3d.local:6978', '3D.local.', hostname(), `${own}.local:6978`, 'pc.tail1.ts.net']) assert.equal((await get('/', { host })).status, 200, host);
});

test('pages let only J3D’s own scripts run, and can’t be framed', async () => {
  const csp = (await get('/')).headers['content-security-policy'];
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(csp, /unsafe-inline|'unsafe-eval'/);
  assert.match(csp, /frame-ancestors 'none'/);
  // the scripts written into the two pages run only if their hash is named there; handlers written into tags never do
  await auth.setPassword('correct horse');
  const signIn = await get('/', other).finally(() => auth.setPassword(''));
  const index = readFileSync(join(ROOT, 'index.html'), 'utf8').replace(/\r\n?/g, '\n');
  const inline = [index, signIn.text].flatMap(html => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]));
  assert.equal(inline.length, 2);
  for (const script of inline) assert.ok(signIn.headers['content-security-policy'].includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`), script);
  assert.doesNotMatch(index, /<[a-z][^<>]*\son[a-z]+=/i);
});

test('only J3D’s own page can change what only this computer may', async () => {
  for (const path of ['/api/password', '/api/public', '/api/backups', '/api/backups/restore', '/api/downloads/take']) assert.equal((await post(path, {})).status, 403, path);
  assert.equal((await post('/api/password', { password: '' }, page)).status, 200);
});

test('J3D does not send a caller’s requests to itself', async () => {
  // a caller's request made by J3D arrives from this computer, so it would pass for the owner's
  const stub = createServer((req, res) => (req.url === '/over' ? res.writeHead(302, { location: `http://127.0.0.1:${port}/api/prefs` }) : res).end(`stub ${req.method}`));
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const there = `http://127.0.0.1:${stub.address().port}`;
  const ai = body => post('/api/ai', body, page);
  try {
    assert.equal((await ai({ url: there, path: '/v1/models', method: 'GET' })).text, 'stub GET');
    for (const host of ['127.0.0.1', 'localhost', '127.1', '[::ffff:127.0.0.1]', '0.0.0.0']) {
      const r = await ai({ url: `http://${host}:${port}`, path: '/api/password', body: { password: 'theirs-now' } });
      assert.match(r.text, /itself/, host);
    }
    // nor by way of an address that only sends it there
    assert.match((await ai({ url: there, path: '/over', method: 'GET' })).text, /itself/);
    assert.match((await post('/api/monitor/test', { server: `http://127.0.0.1:${port}/api/password`, topic: 'x' }, page)).text, /itself/);
  } finally { stub.close(); }
});

test('with a password, another device gets the sign-in page instead of the app', async () => {
  await auth.setPassword('correct horse');
  try {
    assert.match((await get('/', other)).text, /type="password"/);
    // it can still be found, so it can be connected to and signed in
    assert.deepEqual(JSON.parse((await get('/api/hello', other)).text).password, true);
  } finally { await auth.setPassword(''); }
});

test('other computers are found by asking the addresses around this one', async () => {
  const found = await hello(`http://127.0.0.1:${port}`);
  assert.equal(found.url, `http://127.0.0.1:${port}`);
  assert.equal(await hello('http://127.0.0.1:1', 500), null);
  // .2 stands for this computer, which is left out; .1 is where the server is
  assert.deepEqual((await discover(port, ['127.0.0.2'])).map(f => f.url), [`http://127.0.0.1:${port}`]);
});

test('a typed address becomes a J3D address', () => {
  assert.equal(normalize(' 192.168.1.20 '), 'http://192.168.1.20:6978');
  assert.equal(normalize('pc.local:7000/anything'), 'http://pc.local:7000');
  assert.equal(normalize('https://pc.tail1.ts.net/'), 'https://pc.tail1.ts.net');
  for (const bad of ['', 'not an address', 'file:///etc/passwd', 'javascript:alert(1)']) assert.equal(normalize(bad), null, bad);
});
