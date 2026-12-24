// Real OrcaSlicer runs.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { box, hasOrca, sandbox } from './helpers.js';

const skip = !hasOrca() && 'OrcaSlicer is not installed';
const { cleanup } = sandbox();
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
