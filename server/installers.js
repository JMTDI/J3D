// Desktop installers kept on this computer, so the desktop app on others can find a newer one here (the project is
// private, so there is nowhere public to look). J3D_INSTALLERS, or J3D-installers in the home folder.
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = () => process.env.J3D_INSTALLERS || join(homedir(), 'J3D-installers');
const NAME = /^J3D-(\d+\.\d+\.\d+)-(linux|mac|win)-(x64|x86_64|amd64|arm64)\.(AppImage|deb|dmg|exe)$/;

export async function list() {
  const names = (await readdir(DIR()).catch(() => [])).filter(n => NAME.test(n));
  return Promise.all(names.map(async name => {
    const [, version, os, arch] = NAME.exec(name);
    return { name, version, os, arch: arch === 'arm64' ? 'arm64' : 'x64', size: (await stat(join(DIR(), name))).size };
  }));
}

export async function find(name) {
  const file = (await list()).find(f => f.name === name);
  if (!file) throw new Error('no such installer');
  return { ...file, path: join(DIR(), file.name) };
}
