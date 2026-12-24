// Where J3D keeps things. What can't be rebuilt (settings, keys, printers, profiles, spools, history, the CAD
// autosave) lives in the data folder; what can (unpacked FreeCAD, downloaded profiles, slicing jobs) in the cache.
import { chmodSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const CACHE = join(homedir(), '.cache', 'j3d');
export const DATA = process.env.J3D_DATA || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'j3d');

// Older versions kept everything in the cache folder. Nothing already in the data folder is ever replaced.
export function migrate(from, to) {
  const moves = ['prefs.json', 'profiles', 'history.json', 'history', 'spools.json', 'monitor.json', 'monitor-state.json']
    .map(n => [n, n]).concat([['freecad/autosave.FCStd', 'cad/autosave.FCStd']]);
  const moved = [];
  for (const [a, b] of moves) {
    const src = join(from, a), dst = join(to, b);
    if (!existsSync(src) || existsSync(dst)) continue;
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    try { renameSync(src, dst); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      cpSync(src, dst, { recursive: true });
      rmSync(src, { recursive: true, force: true });
    }
    moved.push(a);
  }
  return moved;
}

// Run when a server starts, never on import: a build or a test must not move anyone's files.
export function prepareData() {
  mkdirSync(DATA, { recursive: true, mode: 0o700 });
  chmodSync(DATA, 0o700);
  // a data folder chosen by hand starts from what it holds
  if (!process.env.J3D_DATA) migrate(CACHE, DATA);
}
