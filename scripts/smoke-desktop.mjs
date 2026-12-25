// Starts the packaged app from release/, checks that it serves J3D, and slices and uses CAD with what it carries.
// Run by CI on each system, where neither OrcaSlicer nor FreeCAD is installed.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { check } from './check-tools.mjs';

const app = ['release/win-unpacked/J3D.exe', 'release/mac-arm64/J3D.app/Contents/MacOS/J3D', 'release/mac/J3D.app/Contents/MacOS/J3D', 'release/linux-unpacked/j3d']
  .find(p => existsSync(p) && (p.includes('mac-arm64') ? process.arch === 'arm64' : true));
if (!app) throw new Error('no packaged app under release/');
// a CI Linux machine has no screen, and no way to set up Chromium's sandbox
const args = process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox'] : [];
const began = Date.now();
const child = spawn(app, args, { stdio: 'inherit' });
const get = path => fetch('http://127.0.0.1:6978' + path, { signal: AbortSignal.timeout(3000) });

let failed = 'the server never answered';
for (let i = 0; i < 300 && failed; i++) {
  await new Promise(r => setTimeout(r, 200));
  try {
    const hello = await (await get('/api/hello')).json();
    const page = await (await get('/')).text();
    const prefs = (await get('/api/prefs')).status;
    failed = hello.app === 'j3d' && page.includes('<title>J3D') && prefs === 200 ? '' : `unexpected answers (${hello.app}, ${prefs})`;
  } catch (e) { if (child.exitCode !== null) failed = `the app exited with ${child.exitCode}`; }
}
if (!failed) {
  console.log(`OK: ${app} started and serves J3D after ${((Date.now() - began) / 1000).toFixed(1)}s`);
  await check('http://127.0.0.1:6978').catch(e => { failed = e.message; });
}
child.kill();
if (failed) console.log(`FAILED: ${failed}`);
process.exit(failed ? 1 : 0);
