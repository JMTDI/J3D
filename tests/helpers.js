// Shared set-up for the tests. Each test file runs in its own process with a throwaway home folder, so nothing
// here reads or writes your real settings, projects or printers. Import server modules only after sandbox().
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const REAL = homedir();
export const ROOT = new URL('..', import.meta.url).pathname;

const works = (cmd, args) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; } };
export const hasOrca = () => !!process.env.J3D_ORCA || works('flatpak', ['info', 'com.orcaslicer.OrcaSlicer']) || works('orca-slicer', ['--help']);
export const freecadRoot = () => process.env.J3D_FREECAD_ROOT || join(REAL, '.cache/j3d/freecad/squashfs-root');
export const hasFreecad = () => existsSync(join(freecadRoot(), 'AppRun')) || !!process.env.J3D_FREECADCMD;

export function sandbox() {
  // under the real home: OrcaSlicer's flatpak can't read anywhere else
  mkdirSync(join(REAL, '.cache'), { recursive: true });
  const home = mkdtempSync(join(REAL, '.cache', 'j3d-test-')), links = [];
  const link = path => {
    const from = join(REAL, path), to = join(home, path);
    if (!existsSync(from)) return;
    mkdirSync(join(to, '..'), { recursive: true });
    symlinkSync(from, to);
    links.push(to);
  };
  // read by OrcaSlicer (its flatpak, its profiles) or large things that are slow to rebuild; never your own Orca
  // settings, which hold printer addresses and keys
  ['.config/OrcaSlicer/system', '.config/Orca-Flashforge/system', '.var', '.local/share/flatpak', '.cache/j3d/vendor', '.cache/j3d/freecad/squashfs-root'].forEach(link);
  Object.assign(process.env, { HOME: home, J3D_DATA: join(home, 'data'), J3D_PROJECTS: join(home, 'projects'), PYTHONDONTWRITEBYTECODE: '1' });
  delete process.env.XDG_DATA_HOME;
  const cleanup = () => {
    // the links go first, so removing the folder can never reach what they point to
    for (const l of links) unlinkSync(l);
    rmSync(home, { recursive: true, force: true });
  };
  return { home, cleanup };
}

// a closed box, as the flat triangle list the slicer and the cut tool take
export function box([w, d, h] = [20, 20, 10], [x, y, z] = [0, 0, 0]) {
  const p = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(v => [x + v[0] * w, y + v[1] * d, z + v[2] * h]);
  return [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7].flatMap(i => p[i]);
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function waitFor(check, seconds = 30) {
  for (let i = 0; i < seconds * 4; i++) {
    const v = await check();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${check}`);
}
