// Alerts and the AI watcher against stand-ins for the printer, its camera, ntfy and the model.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { inflateSync } from 'node:zlib';
import { after, test } from 'node:test';
import { sandbox, sleep, waitFor } from './helpers.js';

const { cleanup } = sandbox();
const prefs = await import('../server/prefs.js');
const monitor = await import('../server/monitor.js');

const printer = { status: 'printing', printFileName: 'cube.gcode', printProgress: 0.4, printLayer: 5, targetPrintLayer: 50 };
const sent = [];
let failed = false, blind = false;
const NAMES = { '220,20,20': 'red', '20,170,40': 'green', '20,50,220': 'blue', '240,220,20': 'yellow' };
const serve = async (port, handler) => {
  const s = createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    handler(req, res, body);
  });
  await new Promise((r, no) => s.once('error', no).listen(port, '127.0.0.1', r));
  return s;
};
// the printer's API port is fixed
const servers = [
  await serve(8898, (req, res) => res.end(JSON.stringify({ code: 0, detail: { ...printer, cameraStreamUrl: `http://10.0.0.2:${servers[1].address().port}/` } }))),
  await serve(0, (req, res) => res.end(Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9]))),
  await serve(0, (req, res, body) => { sent.push(JSON.parse(body).title); res.end('{}'); }),
  await serve(0, (req, res, body) => {
    const url = JSON.parse(body).messages[0].content[1].image_url.url;
    let content = JSON.stringify({ failed, reason: 'test' });
    if (url.startsWith('data:image/png')) {
      // the model has to name the two colours of a test picture
      const png = Buffer.from(url.split(',')[1], 'base64'), rows = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
      content = blind ? 'red red' : [1, 301].map(o => NAMES[rows.subarray(o, o + 3).join()]).join(' ');
    }
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }),
];
after(async () => {
  monitor.stop();
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  // a save still on its way would bring the folder back
  await sleep(1000);
  cleanup();
});
const url = i => `http://127.0.0.1:${servers[i].address().port}`;

await prefs.writePrefs({
  set: {
    'j3d-fleet': JSON.stringify({ printers: [{ id: 'p1', name: 'Test', 'pr-type': 'flashforge', 'pr-url': '127.0.0.1', 'pr-serial': 'SN', 'pr-key': '1' }] }),
    'j3d-settings': JSON.stringify({ 'ai-url': url(3) + '/v1', 'ai-model': 'stub' }),
  },
});

test('a model that cannot see pictures is refused', async () => {
  blind = true;
  await assert.rejects(monitor.testVision(), /read images/);
  blind = false;
  assert.equal((await monitor.testVision()).model, 'stub');
});

test('the camera is checked', async () => {
  assert.equal((await monitor.checkNow('p1')).verdict, 'ok');
  failed = true;
  assert.equal((await monitor.checkNow('p1')).verdict, 'bad');
});

test('a finished print reaches the phone', { timeout: 90000 }, async () => {
  await monitor.setConfig({ alerts: { on: true, server: url(2), topic: 'test' } });
  monitor.start();
  await waitFor(async () => (await monitor.status()).printers[0].status === 'printing', 30);
  Object.assign(printer, { status: 'completed', printProgress: 1 });
  await waitFor(() => sent.includes('Test: finished'), 45);
});

test('restoring a backup with alerts on starts the watching again', { timeout: 60000 }, async t => {
  const backups = await import('../server/backups.js');
  const saved = await backups.backUp();
  // a minute on, so that the monitor may stop once nothing needs it
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 60000);
  await monitor.setConfig({ alerts: { on: false } });
  await waitFor(async () => !(await monitor.status()).polling, 20);
  await backups.restore(saved);
  await waitFor(async () => (await monitor.status()).polling, 5);
});
