// Real OrcaSlicer runs.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { box, hasOrca, sandbox, waitFor } from './helpers.js';

const skip = !hasOrca() && 'OrcaSlicer is not installed';
const { home, cleanup } = sandbox();
after(cleanup);

describe('slicing', { skip, timeout: 600000 }, async () => {
  const orca = skip ? null : await import('../server/orca.js');
  const catalog = skip ? null : await import('../server/catalog.js');
  const plate = events => ({ objects: [{ name: 'cube', volumes: [{ role: 'part', tris: box([20, 20, 6], [90, 90, 0]) }] }], events });
  const slice = async (model, events = []) => (await orca.slice(plate(events), new URLSearchParams({ model }), { keep: false })).toString();

  for (const model of ['ad5x', 'ender3v3se']) {
    test(`${model}: slices, with a pause at a height`, async () => {
      await catalog.use(model);
      const gcode = await slice(model, [{ z: 4, type: 'pause' }]);
      assert.match(gcode, /^;PAUSE_PRINT/m);
    });
  }

  test('calibration results collect in one profile per filament', async () => {
    const make = (base, settings) => orca.createProfile({ model: 'ad5x', kind: 'filament', base, name: 'Test cal', settings, update: true });
    const base = 'Flashforge PLA Basic @FF AD5X';
    const first = await make(base, { nozzle_temperature: '205' });
    const second = await make(base, { filament_flow_ratio: '0.95' });
    const third = await make(second.name, { pressure_advance: '0.03' });
    assert.deepEqual([second.name, third.name], [first.name, first.name]);
    const { readFile } = await import('node:fs/promises');
    const { userDir } = await import('../server/profiles.js');
    const saved = JSON.parse(await readFile(`${userDir('filament')}/${first.name}.json`, 'utf8'));
    assert.deepEqual([saved.nozzle_temperature, saved.filament_flow_ratio, saved.pressure_advance], [['205'], ['0.95'], ['0.03']]);
  });
});

test('long start G-code from the settings reaches the slicer whole', async () => {
  const { machineOverridesFrom } = await import('../server/orca.js');
  const read = lines => machineOverridesFrom(new URLSearchParams({ mextra: 'machine_start_gcode = ' + 'G1 X10 Y10\\n'.repeat(lines) })).machine_start_gcode;
  assert.equal(read(2000).split('\n').length, 2001);
  assert.throws(() => read(100000), /machine_start_gcode is too long/);
});

test('a slice that takes too long is stopped with everything it started', { timeout: 60000 }, async () => {
  const orca = await import('../server/orca.js');
  // stands in for a launcher (flatpak, an AppImage's script) with the slicer running under it
  const fake = join(home, 'fake-orca.cjs'), pidfile = join(home, 'slicer.pid'), stock = join(home, 'stock', 'Flashforge');
  writeFileSync(fake, `const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
    require('fs').writeFileSync(process.argv[2], String(child.pid));`);
  for (const [kind, name] of [['machine', 'Flashforge AD5X 0.4 nozzle'], ['process', '0.20mm Standard @FF AD5X'], ['filament', 'Flashforge PLA Basic @FF AD5X']]) {
    mkdirSync(join(stock, kind), { recursive: true });
    writeFileSync(join(stock, kind, name + '.json'), '{}');
  }
  Object.assign(process.env, { J3D_ORCA: `${process.execPath} ${fake} ${pidfile}`, J3D_ORCA_PROFILES: stock });
  await assert.rejects(orca.slice(Buffer.from('solid x\nendsolid x\n'), new URLSearchParams({ model: 'ad5x' }), { keep: false, timeout: 3000 }), /was stopped/);
  assert.ok(existsSync(pidfile));
  const pid = +readFileSync(pidfile, 'utf8');
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5);
});
