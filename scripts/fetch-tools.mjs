// Gets what the desktop app carries inside it, so nobody has to install anything: OrcaSlicer, FreeCAD and the
// printer profiles. They go to vendor-tools/<system>-<chip>/, which electron-builder copies into the app.
// Run on the system being built for: node scripts/fetch-tools.mjs [x64] [arm64]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { download as downloadProfiles } from '../server/catalog.js';
import { trim } from './trim-tools.mjs';

const ROOT = fileURLToPath(new URL('../vendor-tools/', import.meta.url));
const CACHE = join(ROOT, 'downloads');
const TOOLS = JSON.parse(readFileSync(new URL('./tools.json', import.meta.url), 'utf8'));
const system = { linux: 'linux', win32: 'win', darwin: 'mac' }[process.platform];
const run = (program, args, options) => execFileSync(program, args, { stdio: ['ignore', 'ignore', 'inherit'], ...options });

async function sha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

// an official release file, checked against the checksum written down here
async function get(tool, target) {
  const [name, expected] = TOOLS[tool].files[target] || [];
  if (!name) throw new Error(`there is no ${TOOLS[tool].name} build for ${target}`);
  const path = join(CACHE, name);
  if (existsSync(path) && await sha256(path) === expected) return path;
  console.log(`Downloading ${name}…`);
  const res = await fetch(TOOLS[tool].base + name);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  await mkdir(CACHE, { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(path));
  const got = await sha256(path);
  if (got !== expected) { await rm(path); throw new Error(`${name} does not match its checksum (got ${got})`); }
  return path;
}

// the folder in an unpacked archive that holds `file`
function holding(dir, file) {
  const found = [dir, ...readdirSync(dir).map(n => join(dir, n))].find(d => existsSync(join(d, file)));
  if (!found) throw new Error(`${file} is not in the download`);
  return found;
}

// leaves the program's own folder at `to`; nothing is installed, so no menu entry or shortcut appears
async function unpack(archive, to, program) {
  const tmp = await mkdtemp(join(ROOT, 'unpack-'));
  try {
    if (system === 'linux') {
      await chmod(archive, 0o755);
      run(archive, ['--appimage-extract'], { cwd: tmp });
      await rename(join(tmp, 'squashfs-root'), to);
    } else if (system === 'win') {
      run('7z', ['x', '-y', `-o${tmp}`, archive]);
      await rename(holding(tmp, program), to);
    } else {
      const mount = join(tmp, 'mount');
      run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, archive]);
      try {
        // without ".app" in its name, macOS does not list it as an application of its own
        run('ditto', [join(mount, readdirSync(mount).find(n => n.endsWith('.app'))), to]);
      } finally { run('hdiutil', ['detach', '-force', mount]); }
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

// every Linux system has these, and its own must be used
const SYSTEM_LIBS = /^(ld-linux|lib(c|m|dl|pthread|rt|resolv|util|stdc\+\+|gcc_s)\.so)/;

// OrcaSlicer's Linux build expects the system to have GTK, WebKit and more; they are copied from this computer
function addLibraries(orca) {
  const binary = join(orca, 'bin', 'orca-slicer'), own = join(orca, 'lib', 'j3d');
  const needed = execFileSync('ldd', [binary], { encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: `${join(orca, 'lib', 'orca-runtime')}:${join(orca, 'bin')}` } });
  const missing = [...needed.matchAll(/^\s*(\S+) => not found/gm)].map(m => m[1]);
  if (missing.length) throw new Error(`this computer lacks libraries to copy into the app: ${missing.join(' ')}\nOn Ubuntu: sudo apt-get install libwebkit2gtk-4.1-0 libopengl0`);
  mkdirSync(own, { recursive: true });
  const licences = join(orca, 'lib', 'j3d-licences');
  mkdirSync(licences, { recursive: true });
  for (const [, name, path] of needed.matchAll(/^\s*(\S+) => (\/\S+)/gm)) {
    if (!path.startsWith(orca) && !SYSTEM_LIBS.test(name)) {
      copyFileSync(path, join(own, name));
      addLicence(path, licences);
    }
  }
  // the licences above name these texts instead of repeating them
  cpSync('/usr/share/common-licenses', join(licences, 'common-licenses'), { recursive: true, dereference: true });
}

// what the Ubuntu package a copied library came from says about its copyright and licence
function addLicence(library, to) {
  const real = realpathSync(library);
  for (const path of [real, real.replace(/^\/usr/, ''), library]) {
    try {
      const name = execFileSync('dpkg', ['-S', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(':')[0];
      return copyFileSync(`/usr/share/doc/${name}/copyright`, join(to, name));
    } catch { /* the package lists it under another of its names */ }
  }
  throw new Error(`no licence found for ${library}`);
}

const arches = process.argv.slice(2).length ? process.argv.slice(2) : [process.arch];
for (const arch of arches) {
  const target = `${system}-${arch}`, out = join(ROOT, target);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await unpack(await get('orca', target), join(out, 'orca'), 'orca-slicer.exe');
  if (system === 'linux') addLibraries(join(out, 'orca'));
  await unpack(await get('freecad', target), join(out, 'freecad'), join('bin', 'freecadcmd.exe'));
  console.log('Removing the parts J3D does not use…');
  await trim(out, system, arch);
  console.log(`Downloading printer profiles…`);
  await downloadProfiles(`v${TOOLS.orca.version}`, join(out, 'profiles'));

  let notices = 'J3D includes these programs and runs them as separate programs. Their code is not changed; the parts J3D\n'
    + 'does not use are left out (see scripts/trim-tools.mjs in J3D).\n';
  for (const t of Object.values(TOOLS)) {
    notices += `\n${t.name} ${t.version} — ${t.license}\nSource code: ${t.source}\nLicence: LICENSE-${t.name}.txt\n`;
    const licence = await fetch(t.licenseUrl);
    if (!licence.ok) throw new Error(`no licence text for ${t.name}: HTTP ${licence.status}`);
    await writeFile(join(out, `LICENSE-${t.name}.txt`), await licence.text());
  }
  await writeFile(join(out, 'NOTICES.txt'), notices);
  console.log(`Ready: ${dirname(join(out, 'orca'))}`);
}
