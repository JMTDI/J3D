// Daily backups and putting one back, and finding a newer desktop installer.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './helpers.js';

const { home, cleanup } = sandbox();
after(cleanup);
const data = process.env.J3D_DATA;
const backups = await import('../server/backups.js');
const prefs = await import('../server/prefs.js');
const spools = await import('../server/spools.js');
const history = await import('../server/history.js');
const { replaceFiles } = await import('../server/jsonfile.js');
const installers = await import('../server/installers.js');
const { fetchInstaller, newer, pick, published, signed } = await import('../desktop/updates.js');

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

test('restoring while a print result is being recorded does not freeze saving', async () => {
  const print = await history.add({ file: 'a.gcode', type: 'flashforge', start: true }, Buffer.alloc(0));
  // recording "finished" takes filament off a spool from inside the history's own write
  const edit = history.edit({ id: print.id, outcome: 'finished' });
  let timer;
  await Promise.race([
    Promise.all([edit, replaceFiles(async () => {})]),
    new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('saving froze')), 5000); }),
  ]);
  clearTimeout(timer);
});

test('a backup that fails leaves nothing half made behind', async () => {
  const folders = () => readdirSync(backups.DIR).filter(n => n.endsWith('.part'));
  // one left by a run that was killed long ago
  mkdirSync(join(backups.DIR, '1000000000000.part'), { recursive: true });
  chmodSync(join(data, 'prefs.json'), 0);
  try {
    await assert.rejects(backups.backUp(), /EACCES|EPERM/);
    assert.deepEqual(folders(), []);
  } finally { chmodSync(join(data, 'prefs.json'), 0o600); }
});

// a signed installer as CI makes it, with a key of the test's own
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const release = (name, contents = 'x', key = privateKey) => {
  writeFileSync(join(process.env.J3D_INSTALLERS, name), contents);
  const sha512 = createHash('sha512').update(contents).digest('hex');
  writeFileSync(join(process.env.J3D_INSTALLERS, name + '.sig'), JSON.stringify({ sha512, signature: sign(null, signed(name, sha512), key).toString('base64') }));
};

test('a newer installer for this kind of computer is picked, and only a signed one', async () => {
  process.env.J3D_INSTALLERS = join(home, 'installers');
  mkdirSync(process.env.J3D_INSTALLERS);
  for (const name of ['J3D-0.3.0-linux-amd64.deb', 'J3D-0.10.0-linux-x86_64.AppImage', 'J3D-0.9.0-linux-x86_64.AppImage', 'J3D-0.9.0-mac-arm64.dmg', 'J3D-0.9.0-win-x64.exe']) release(name);
  writeFileSync(join(process.env.J3D_INSTALLERS, 'secret.txt'), 'x');
  // what an impostor could put up: unsigned, signed by someone else, or a genuine signature under a higher version
  writeFileSync(join(process.env.J3D_INSTALLERS, 'J3D-99.0.0-win-x64.exe'), 'x');
  release('J3D-98.0.0-win-x64.exe', 'evil', generateKeyPairSync('ed25519').privateKey);
  writeFileSync(join(process.env.J3D_INSTALLERS, 'J3D-97.0.0-win-x64.exe'), 'x');
  writeFileSync(join(process.env.J3D_INSTALLERS, 'J3D-97.0.0-win-x64.exe.sig'), readFileSync(join(process.env.J3D_INSTALLERS, 'J3D-0.9.0-win-x64.exe.sig')));

  const files = await installers.list();
  assert.equal(files.length, 8);
  await assert.rejects(installers.find('secret.txt'));
  await assert.rejects(installers.find('../installers/secret.txt'));
  const on = (platform, arch, current, appImage) => pick(files, { platform, arch, current, appImage, key: publicKey })?.name;
  assert.equal(on('linux', 'x64', '0.3.0', true), 'J3D-0.10.0-linux-x86_64.AppImage');
  assert.equal(on('linux', 'x64', '0.2.0', false), 'J3D-0.3.0-linux-amd64.deb');
  assert.equal(on('darwin', 'arm64', '0.3.0'), 'J3D-0.9.0-mac-arm64.dmg');
  assert.equal(on('darwin', 'x64', '0.3.0'), undefined);
  assert.equal(on('win32', 'x64', '0.8.0'), 'J3D-0.9.0-win-x64.exe');
  assert.equal(on('win32', 'x64', '0.9.0'), undefined);
  // the app's own key accepts none of these
  assert.equal(pick(files, { platform: 'win32', arch: 'x64', current: '0.1.0' }), null);
  assert.ok(newer('0.10.0', '0.9.0') && !newer('1.0.0', '1.0.0'));
});

test('GitHub releases offer signed installers, pre-releases too, but not drafts', async () => {
  const signature = await installers.find('J3D-0.9.0-win-x64.exe');
  const asset = name => ({ name, size: 1, browser_download_url: `https://github.example/${name}` });
  const releases = [
    { draft: true, assets: [asset('J3D-9.0.0-win-x64.exe'), asset('J3D-9.0.0-win-x64.exe.sig')] },
    { prerelease: true, assets: [asset('J3D-0.9.0-win-x64.exe'), asset('J3D-0.9.0-win-x64.exe.sig'), asset('J3D-0.9.0-mac-arm64.dmg')] },
  ];
  const asked = [];
  const request = async url => { asked.push(url); return Response.json(url.includes('api.github.com') ? releases : signature); };
  const computer = { platform: 'win32', arch: 'x64', current: '0.8.0' };
  const files = await published(request, computer);
  assert.equal(asked.length, 2);
  assert.equal(files[0].download, 'https://github.example/J3D-0.9.0-win-x64.exe');
  assert.equal(pick(files, { ...computer, key: publicKey }).version, '0.9.0');
  assert.deepEqual(await published(async () => new Response('', { status: 404 }), computer), []);
});

test('a download is kept only if it is the file that was signed', async () => {
  const found = pick(await installers.list(), { platform: 'win32', arch: 'x64', current: '0.8.0', key: publicKey });
  const folder = join(home, 'downloads');
  mkdirSync(folder);
  const serving = text => () => new Response(text);
  await assert.rejects(fetchInstaller(serving('something else'), 'http://pc', found, folder), /not the installer that was signed/);
  assert.deepEqual(readdirSync(folder), []);
  assert.equal(readFileSync(await fetchInstaller(serving('x'), 'http://pc', found, folder), 'utf8'), 'x');
  const appImage = pick(await installers.list(), { platform: 'linux', arch: 'x64', current: '0.8.0', appImage: true, key: publicKey });
  assert.equal(statSync(await fetchInstaller(serving('x'), 'http://pc', appImage, folder)).mode & 0o111, 0o111);
});
