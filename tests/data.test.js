import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

const { home, cleanup } = sandbox();
after(cleanup);
const { migrate } = await import('../server/paths.js');
const prefs = await import('../server/prefs.js');
const spools = await import('../server/spools.js');
const history = await import('../server/history.js');
const { cleanNtfy, printers } = await import('../server/monitor.js');
const { importProfiles } = await import('../server/profiles.js');

test('old cache files move to the data folder, and never over newer ones', () => {
  const from = join(home, 'old'), to = join(home, 'new');
  const put = (dir, name, text) => { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), text); };
  put(from, 'prefs.json', 'old prefs');
  put(from, 'spools.json', 'old spools');
  put(from, 'profiles/filament/a.json', 'profile');
  put(from, 'freecad/autosave.FCStd', 'cad');
  put(from, 'vendor/big', 'stays');
  put(to, 'spools.json', 'newer spools');
  assert.deepEqual(migrate(from, to).sort(), ['freecad/autosave.FCStd', 'prefs.json', 'profiles']);
  const read = f => readFileSync(join(to, f), 'utf8');
  assert.equal(read('prefs.json'), 'old prefs');
  assert.equal(read('profiles/filament/a.json'), 'profile');
  assert.equal(read('cad/autosave.FCStd'), 'cad');
  assert.equal(read('spools.json'), 'newer spools');
  assert.ok(existsSync(join(from, 'spools.json')) && existsSync(join(from, 'vendor/big')));
  assert.deepEqual(migrate(from, to), []);
});

test('settings are private to your user', async () => {
  await prefs.writePrefs({ set: { 'j3d-settings': '{"ai-key":"x"}' } });
  assert.equal(statSync(join(home, 'data', 'prefs.json')).mode & 0o777, 0o600);
});

test('a print takes filament off its spool, and a stopped one only part of it', async () => {
  const roll = await spools.save({ name: 'PLA', total: 1000, left: 100 });
  await spools.assign('p1', 1, roll.id);
  const left = async () => (await spools.list()).spools[0].left;
  const send = () => history.add({ printerId: 'p1', type: 'flashforge', file: 'a.gcode', start: true, slotGrams: [20] }, Buffer.from('G1'));
  await send();
  assert.equal(await left(), 80);
  await history.report('p1', 'a.gcode', 'running', { progress: 0.25 });
  await history.report('p1', 'a.gcode', 'stopped', { progress: 0.25, watched: true });
  assert.equal(await left(), 95);
  await send();
  await history.report('p1', 'a.gcode', 'finished', { watched: true });
  assert.equal(await left(), 75);
});

test('a printer id that names something every object has is refused', async () => {
  const roll = await spools.save({ name: 'PETG' });
  for (const id of ['__proto__', 'constructor']) await assert.rejects(async () => spools.assign(id, 1, roll.id), /unknown printer slot/);
  assert.equal({}[1], undefined);
  await prefs.writePrefs({ set: { 'j3d-fleet': JSON.stringify({ printers: [{ id: '__proto__', 'pr-type': 'flashforge', 'pr-serial': 's', 'pr-url': '192.168.1.5' }] }) } });
  assert.deepEqual(await printers(), []);
});

test('phone alert settings are checked', () => {
  assert.deepEqual(cleanNtfy({ server: 'https://ntfy.sh/', topic: 'j3d-abc' }), { server: 'https://ntfy.sh', topic: 'j3d-abc' });
  assert.throws(() => cleanNtfy({ server: 'file:///etc', topic: 'a' }));
  assert.throws(() => cleanNtfy({ server: 'https://ntfy.sh', topic: 'a/b' }));
});

test('a setting that could not be written is written when asked again', async () => {
  const file = join(home, 'data', 'prefs.json');
  mkdirSync(file + '.tmp');
  await assert.rejects(prefs.writePrefs({ set: { 'j3d-note': 'kept' } }));
  rmdirSync(file + '.tmp');
  await prefs.writePrefs({ set: { 'j3d-note': 'kept' } });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).data['j3d-note'], 'kept');
});

test('a damaged settings file is kept aside, not written over', async () => {
  const file = join(home, 'data', 'prefs.json');
  await prefs.replacePrefs(() => writeFileSync(file, '{"data":'));
  assert.equal(readFileSync(file + '.broken', 'utf8'), '{"data":');
});

test('an imported profile cannot take the place of a built-in preset', async t => {
  // built-in presets as J3D_ORCA_PROFILES names them (the sandbox's OrcaSlicer folders are the real ones)
  const maker = join(home, 'stock', 'system', 'Flashforge');
  mkdirSync(join(maker, 'filament'), { recursive: true });
  writeFileSync(join(maker, 'filament', 'Stock PLA @System.json'), '{}');
  process.env.J3D_ORCA_PROFILES = maker;
  t.after(() => delete process.env.J3D_ORCA_PROFILES);
  const profile = name => Buffer.from(JSON.stringify({ type: 'filament', name, nozzle_temperature: ['260'] }));
  const refused = await importProfiles(profile('stock pla @system'));
  assert.deepEqual(refused.added, []);
  assert.match(refused.skipped[0], /built-in preset/);
  // your own goes in, and again to update it
  for (let i = 0; i < 2; i++) assert.equal((await importProfiles(profile('My PLA'))).added.length, 1);
  // and can't name an OrcaSlicer plugin to run
  await importProfiles(Buffer.from(JSON.stringify({ type: 'process', name: 'Mine', layer_height: '0.2', plugins: ['x;1;gcode'], slicing_pipeline_plugin: ['x'] })));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, 'data', 'profiles', 'process', 'Mine.json'), 'utf8'))).filter(k => /plugin/.test(k)), []);
  const { machineOverridesFrom } = await import('../server/orca.js');
  assert.deepEqual(machineOverridesFrom(new URLSearchParams({ mextra: 'slicing_pipeline_plugin = x\nplugins = y\nretraction_length = 1' })), { retraction_length: '1' });
});
