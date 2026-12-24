// The server the desktop app runs (no Vite), and how that app finds J3D on other computers.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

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

const get = (path, headers = {}) => new Promise((done, fail) => {
  request({ host: '127.0.0.1', port, path, headers }, res => {
    let text = '';
    res.on('data', d => { text += d; }).on('end', () => done({ status: res.statusCode, type: res.headers['content-type'], text }));
  }).on('error', fail).end();
});

test('serves the built app and the API, and nothing outside it', async () => {
  assert.match((await get('/')).text, /<title>J3D/);
  assert.equal((await get('/assets/app.wasm')).type, 'application/wasm');
  assert.equal((await get('/api/prefs')).status, 200);
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/nothing']) assert.equal((await get(path)).status, 404, path);
  // a website that points its own name at this computer must not get the app
  assert.equal((await get('/', { host: 'evil.example.com' })).status, 403);
  assert.equal((await get('/api/prefs', { origin: 'https://evil.example.com' })).status, 403);
});

test('with a password, another device gets the sign-in page instead of the app', async () => {
  await auth.setPassword('correct horse');
  try {
    const other = { 'x-forwarded-for': '10.9.8.7', accept: 'text/html' };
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
