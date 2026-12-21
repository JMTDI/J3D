import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runCadquery } from './cadquery.js';

const here = new URL('.', import.meta.url).pathname;
const root = join(homedir(), '.cache', 'j3d');

export function freecadPath() {
  const c = [process.env.J3D_FREECAD, join(homedir(), 'AppImages/freecad.appimage'), '/usr/bin/freecadcmd', '/usr/bin/freecad'].filter(Boolean);
  return c.find(existsSync);
}

// Build a restricted FreeCAD Part script; returns { dir, result } (caller removes dir unless keep).
export async function runScript(script, keep = false, mode = { mode: 'run' }) {
  const fc = freecadPath();
  if (!fc) throw new Error('FreeCAD not found (set J3D_FREECAD)');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'cad-'));
  try {
    // cq_solid("<CadQuery source>") calls are solved by the CadQuery engine first; FreeCAD then reads their STEP files.
    const calls = [...script.matchAll(/cq_solid\(("(?:[^"\\]|\\.)*")\)/g)];
    const sources = [];
    for (const m of calls) {
      const i = sources.length;
      sources.push(JSON.parse(m[1]));
      const r = await runCadquery(sources[i], dir, `cq_${i}.step`);
      if (!r.ok) return { dir, result: { ok: false, error: 'CadQuery: ' + r.error } };
    }
    let n = 0;
    script = script.replace(/cq_solid\(("(?:[^"\\]|\\.)*")\)/g, () => `cq_solid(${n++})`);
    await writeFile(join(dir, 'script.py'), script);
    await writeFile(join(dir, 'mode.json'), JSON.stringify(mode));
    const driver = (await readFile(join(here, 'freecad.py'), 'utf8')).replace('JOB_DIR', JSON.stringify(dir));
    await writeFile(join(dir, 'driver.py'), driver);
    await new Promise(ok => execFile(fc, ['-c', `exec(open(${JSON.stringify(join(dir, 'driver.py'))}).read())`],
      { timeout: 180000, env: { ...process.env, QT_QPA_PLATFORM: 'offscreen' }, maxBuffer: 1 << 26 }, () => ok()));
    const result = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8').catch(() => '{"ok":false,"error":"FreeCAD did not produce a result"}'));
    return { dir, result };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  } finally {
    if (!keep) { /* caller reads files first, then removes */ }
  }
}

export const removeDir = dir => rm(dir, { recursive: true, force: true });

// Open a script's STEP (or raw STL) in the FreeCAD GUI.
export async function openInFreecad({ script, stl }) {
  const fc = freecadPath();
  if (!fc) throw new Error('FreeCAD not found');
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new Error('the dev server has no display; start it from a desktop terminal');
  let file;
  if (script) {
    const { dir, result } = await runScript(script, true);
    if (!result.ok) { await removeDir(dir); throw new Error(result.error); }
    file = join(dir, 'out.step');
  } else {
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, 'open-'));
    file = join(dir, 'scene.stl');
    await writeFile(file, stl);
  }
  const env = { ...process.env };
  delete env.QT_QPA_PLATFORM;
  spawn(fc, [file], { detached: true, stdio: 'ignore', env }).unref();
  return file;
}
