// Where the programs J3D drives, and their settings, live on each system.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const WINDOWS = process.platform === 'win32', MAC = process.platform === 'darwin';

// the folder OrcaSlicer and Orca-Flashforge keep their settings and profiles in
export const configHome = () => (WINDOWS ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  : MAC ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.config'));

const programFiles = () => [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean);
const applications = () => ['/Applications', join(homedir(), 'Applications')];

// OrcaSlicer's command as [program, ...arguments]
export function orcaProgram() {
  if (process.env.J3D_ORCA) return process.env.J3D_ORCA.split(/\s+/);
  if (WINDOWS) return [programFiles().map(d => join(d, 'OrcaSlicer', 'orca-slicer.exe')).find(existsSync) || 'orca-slicer.exe'];
  if (MAC) return [applications().map(d => join(d, 'OrcaSlicer.app', 'Contents', 'MacOS', 'OrcaSlicer')).find(existsSync) || 'orca-slicer'];
  try {
    execFileSync('flatpak', ['info', 'com.orcaslicer.OrcaSlicer'], { stdio: 'ignore' });
    return ['flatpak', 'run', '--command=orca-slicer', 'com.orcaslicer.OrcaSlicer'];
  } catch { return ['orca-slicer']; }
}

// An installed FreeCAD's command-line program on Windows and macOS; Linux uses the AppImage (fcsession.js).
export function freecadProgram() {
  if (WINDOWS) {
    for (const base of programFiles()) {
      let names = [];
      try { names = readdirSync(base).filter(n => /^FreeCAD/i.test(n)).sort().reverse(); } catch { /* no such folder */ }
      const found = names.map(n => join(base, n, 'bin', 'freecadcmd.exe')).find(existsSync);
      if (found) return found;
    }
  }
  if (MAC) {
    return applications().flatMap(d => ['Contents/Resources/bin/freecadcmd', 'Contents/MacOS/FreeCADCmd'].map(p => join(d, 'FreeCAD.app', p))).find(existsSync) || null;
  }
  return null;
}
