// The model library's server side: Cults3D results, fetching from public addresses only, and which downloaded ZIPs
// are picked up.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { BlockList } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox, sleep, waitFor } from './helpers.js';

const { home, cleanup } = sandbox();
process.env.J3D_DOWNLOADS = join(home, 'Downloads');
mkdirSync(process.env.J3D_DOWNLOADS);
after(cleanup);
const library = await import('../server/library.js');
const downloads = await import('../server/downloads.js');
const research = await import('../server/research.js');
// an open folder watcher would keep the test run from ending
after(() => downloads.stopDownloads());

test('Cults3D needs a key, and its results become library cards', async t => {
  await assert.rejects(library.search('cults3d', 'benchy'), /API key/);
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  global.fetch = async (url, init) => {
    assert.equal(url, 'https://cults3d.com/graphql');
    assert.equal(init.headers.Authorization, 'Basic dXNlcjprZXk=');
    assert.equal(JSON.parse(init.body).variables.o, 18);
    const item = { name: 'Benchy', url: 'https://cults3d.com/en/3d-model/art/benchy', illustrationImageUrl: 'https://images.example/b.jpg', likesCount: 3, creator: { nick: 'maker' } };
    return Response.json({ data: { creationsSearchBatch: { results: [item, { ...item, url: 'javascript:alert(1)' }] } } });
  };
  assert.deepEqual(await library.search('cults3d', 'benchy', 2, { cults3d: 'dXNlcjprZXk=' }), [
    { provider: 'cults3d', id: 'benchy', name: 'Benchy', thumb: 'https://images.example/b.jpg', author: 'maker', url: 'https://cults3d.com/en/3d-model/art/benchy', likes: 3 },
  ]);
});

test('a model is fetched from the address that was checked, not wherever its name points a moment later', async t => {
  // 127.0.0.2 plays a public address, 127.0.0.1 a device on the local network
  const answer = (text, host, port) => new Promise(done => { const s = createServer((req, res) => res.end(text)).listen(port, host, () => done(s)); });
  const outside = await answer('checked', '127.0.0.2', 0);
  const { port } = outside.address();
  const inside = await answer('inside', '127.0.0.1', port);
  const check = BlockList.prototype.check;
  t.mock.method(BlockList.prototype, 'check', function (address, type) { return address !== '127.0.0.2' && check.call(this, address, type); });
  // the name answers with the first while it is being checked, and with the second from then on
  t.mock.method(dns.promises, 'lookup', async () => [{ address: '127.0.0.2', family: 4 }]);
  t.mock.method(dns, 'lookup', (host, options, done) => (options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); outside.close(); inside.close(); });
  assert.equal(String((await library.download(`http://rebind.test:${port}/part.stl`)).buf), 'checked');
});

test('a failed web search keeps the pages the user linked', async t => {
  // 127.0.0.2 plays a public address
  const page = createServer((req, res) => res.end('<p>The shaft diameter is 8 mm</p>'));
  await new Promise(done => page.listen(0, '127.0.0.2', done));
  const check = BlockList.prototype.check;
  t.mock.method(BlockList.prototype, 'check', function (address, type) { return address !== '127.0.0.2' && check.call(this, address, type); });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('the search is down'); });
  t.after(() => page.close());
  const url = `http://127.0.0.2:${page.address().port}/shaft`;
  const found = await research.lookup({ topic: 'shaft', links: [url] });
  assert.deepEqual(found.sources.map(s => s.url), [url]);
  await assert.rejects(research.lookup({ topic: 'shaft' }), /the search is down/);
});

// a ZIP holding one empty file of the given name
function zipOf(name) {
  const n = Buffer.from(name), local = Buffer.alloc(30), entry = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(n.length, 26);
  entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(n.length, 28);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length, 16);
  return Buffer.concat([local, n, entry, n, end]);
}

test('a downloaded ZIP is offered only when it holds models', { timeout: 30000 }, async () => {
  let text = '';
  writeFileSync(join(process.env.J3D_DOWNLOADS, 'old.stl'), 'solid old');
  downloads.startDownloads();
  downloads.subscribe({ on() {} }, { writeHead() {}, write: s => { text += s; } });
  // something about an old file changing is not a download
  chmodSync(join(process.env.J3D_DOWNLOADS, 'old.stl'), 0o600);
  writeFileSync(join(process.env.J3D_DOWNLOADS, 'software.zip'), zipOf('setup.exe'));
  writeFileSync(join(process.env.J3D_DOWNLOADS, 'model.zip'), zipOf('files/part.stl'));
  await waitFor(() => text.includes('model.zip'), 20);
  // one file brings several events; give the others time to be looked at too
  await sleep(1500);
  assert.ok(!text.includes('software.zip') && !text.includes('old.stl'));
  assert.equal(text.split('model.zip').length, 2);
});
