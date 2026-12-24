// Old data is moved when a server starts, not when the code is merely loaded (a build once moved a live
// installation's settings away from the server that was running).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

const { home, cleanup } = sandbox();
after(cleanup);
delete process.env.J3D_DATA;

test('loading the config moves nothing; starting a server does', async () => {
  const old = join(home, '.cache/j3d/prefs.json'), moved = join(home, '.local/share/j3d/prefs.json');
  mkdirSync(join(old, '..'), { recursive: true });
  writeFileSync(old, '{}');
  await import('../vite.config.js');
  assert.ok(existsSync(old) && !existsSync(moved));
  const { prepareData } = await import('../server/paths.js');
  prepareData();
  assert.ok(!existsSync(old) && existsSync(moved));
});
