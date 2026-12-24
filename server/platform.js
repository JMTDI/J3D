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

// something the desktop app carries inside it (scripts/fetch-tools.mjs), or null; J3D_TOOLS says where
export function bundled(...parts) {
  const path = process.env.J3D_TOOLS && join(process.env.J3D_TOOLS, ...parts);
  return path && existsSync(path) ? path : null;
}

const bundledOrca = () => bundled('orca', ...(WINDOWS ? ['orca-slicer.exe'] : MAC ? ['Contents', 'MacOS', 'OrcaSlicer'] : ['bin', 'orca-slicer']));

// the Linux one brings the libraries it needs in folders of its own
function bundledCommand(program) {
  if (WINDOWS || MAC) return [program];
  const libraries = ['orca-runtime', 'j3d'].map(d => join(process.env.J3D_TOOLS, 'orca', 'lib', d)).concat(join(process.env.J3D_TOOLS, 'orca', 'bin'));
  return ['/usr/bin/env', 'LC_ALL=C', `LD_LIBRARY_PATH=${libraries.join(':')}`, program];
}

// OrcaSlicer's command as [program, ...arguments]: the one inside the app first, then an installed one
export function orcaProgram() {
  if (process.env.J3D_ORCA) return process.env.J3D_ORCA.split(/\s+/);
  if (bundledOrca()) return bundledCommand(bundledOrca());
  if (WINDOWS) return [programFiles().map(d => join(d, 'OrcaSlicer', 'orca-slicer.exe')).find(existsSync) || 'orca-slicer.exe'];
  if (MAC) return [applications().map(d => join(d, 'OrcaSlicer.app', 'Contents', 'MacOS', 'OrcaSlicer')).find(existsSync) || 'orca-slicer'];
  try {
    execFileSync('flatpak', ['info', 'com.orcaslicer.OrcaSlicer'], { stdio: 'ignore' });
    return ['flatpak', 'run', '--command=orca-slicer', 'com.orcaslicer.OrcaSlicer'];
  } catch { return ['orca-slicer']; }
}

// FreeCAD's command-line program: the one inside the app, or an installed copy on Windows and macOS. Null on Linux
// without a bundled one, where fcsession.js uses the AppImage.
export function freecadProgram() {
  const own = WINDOWS ? bundled('freecad', 'bin', 'freecadcmd.exe') : MAC ? bundled('freecad', 'Contents', 'Resources', 'bin', 'freecadcmd') : null;
  if (own) return own;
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
