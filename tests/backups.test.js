// Daily backups and putting one back, and finding a newer desktop installer.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

const { home, cleanup } = sandbox();
after(cleanup);
const data = process.env.J3D_DATA;
const backups = await import('../server/backups.js');
const prefs = await import('../server/prefs.js');
const spools = await import('../server/spools.js');
const installers = await import('../server/installers.js');
const { newer, pick } = await import('../desktop/updates.js');

const saved = () => prefs.readPrefs().then(p => p.data['j3d-note']);

test('a backup puts settings and spools back, and keeps what was there first', async () => {
  assert.equal(await backups.backUp(), null);
  await prefs.writePrefs({ set: { 'j3d-note': 'before' } });
  await spools.save({ name: 'Black PLA', material: 'PLA', weight: 1000 });
  writeFileSync(join(data, 'auth.json'), 'password');
  mkdirSync(join(data, 'history'), { recursive: true });
  writeFileSync(join(data, 'history', 'a.3mf'), 'sliced');
  const first = await backups.backUp();
  assert.equal((await backups.list())[0].detail, '0 prints, 1 spool, 0 own profiles');
  // nothing changed since, so the daily one is skipped
  assert.equal(await backups.daily(), null);

  await prefs.writePrefs({ set: { 'j3d-note': 'after' } });
  await spools.remove((await spools.list()).spools[0].id);
  writeFileSync(join(data, 'auth.json'), 'new password');
  const { rev } = await prefs.readPrefs();
  await backups.restore(first);

  assert.equal(await saved(), 'before');
  assert.equal((await spools.list()).spools.length, 1);
  assert.equal(readFileSync(join(data, 'history', 'a.3mf'), 'utf8'), 'sliced');
  // other devices see a newer revision and reload; the password is left alone
  assert.ok((await prefs.readPrefs()).rev > rev);
  assert.equal(readFileSync(join(data, 'auth.json'), 'utf8'), 'new password');
  const kept = await backups.list();
  assert.equal(kept.length, 2);
  assert.equal(kept[0].detail, '0 prints, 0 spools, 0 own profiles');
  await assert.rejects(backups.restore('../data'), /no longer there/);
});

test('a newer installer for this kind of computer is picked', async () => {
  process.env.J3D_INSTALLERS = join(home, 'installers');
  mkdirSync(process.env.J3D_INSTALLERS);
  for (const name of ['J3D-0.3.0-linux-amd64.deb', 'J3D-0.10.0-linux-x86_64.AppImage', 'J3D-0.9.0-linux-x86_64.AppImage', 'J3D-0.9.0-mac-arm64.dmg', 'J3D-0.9.0-win-x64.exe', 'secret.txt']) {
    writeFileSync(join(process.env.J3D_INSTALLERS, name), 'x');
  }
  const files = await installers.list();
  assert.equal(files.length, 5);
  await assert.rejects(installers.find('secret.txt'));
  await assert.rejects(installers.find('../installers/secret.txt'));
  const on = (platform, arch, current, appImage) => pick(files, { platform, arch, current, appImage })?.name;
  assert.equal(on('linux', 'x64', '0.3.0', true), 'J3D-0.10.0-linux-x86_64.AppImage');
  assert.equal(on('linux', 'x64', '0.2.0', false), 'J3D-0.3.0-linux-amd64.deb');
  assert.equal(on('darwin', 'arm64', '0.3.0'), 'J3D-0.9.0-mac-arm64.dmg');
  assert.equal(on('darwin', 'x64', '0.3.0'), undefined);
  assert.equal(on('win32', 'x64', '0.9.0'), undefined);
  assert.ok(newer('0.10.0', '0.9.0') && !newer('1.0.0', '1.0.0'));
});
