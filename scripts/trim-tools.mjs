// Takes out of the bundled FreeCAD and OrcaSlicer what J3D never uses, so the installers are much smaller: their
// windows, FreeCAD's building and CNC workbenches and science libraries, and then every library that nothing left
// refers to. fetch-tools.mjs runs it; scripts/check-tools.mjs shows that what J3D does still works.
//   node scripts/trim-tools.mjs vendor-tools/linux-x64 [linux|win|mac] [x64|arm64]
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Python packages FreeCAD brings for things J3D never asks of it (numpy stays: AI-written CAD scripts use it)
const PACKAGES = /^_?(OCC|ifcopenshell|vtkmodules|vtk|pandas|scipy|sympy|mpmath|matplotlib|mpl_toolkits|pivy|debugpy|fontTools|pip|setuptools|docutils|opencamlib)([-_.].*)?$/i;
// FreeCAD's scripted tools (Draft) load Qt even without a window, but only these parts of it
const PYSIDE = /^(__.*|_.*\.py|support|QtCore\..*|QtGui\..*|QtWidgets\..*|QtSvg\..*)$/;
const WORKBENCHES = ['AddonManager', 'BIM', 'CAM', 'Help', 'Idf', 'Inspection', 'OpenSCAD', 'ReverseEngineering', 'Robot', 'Start', 'Test', 'Tux', 'Web', 'Fem/femexamples'];
const FOLDERS = [
  'conda-meta', 'data/examples', 'include', 'plugins', 'qml', 'sbin', 'translations', 'x86_64-conda-linux-gnu',
  ...['PySide6', 'X11', 'aclocal', 'applications', 'bash-completion', 'cmake', 'cups', 'doc', 'examples', 'gir-1.0', 'gtk-3.0', 'icons', 'info', 'locale', 'man',
    'metainfo', 'mysql', 'proj', 'qt6', 'themes', 'xkeyboard-config-2'].map(n => `share/${n}`),
  ...['cmake', 'cups', 'dri', 'gbm', 'gdk-pixbuf-2.0', 'girepository-1.0', 'gnome-settings-daemon-3.0', 'graphviz', 'gtk-2.0', 'gtk-3.0', 'mpg123', 'objects-Release',
    'pgxs', 'pkgconfig', 'pulseaudio', 'qt6', 'tcl8', 'tcl8.6', 'tk8.6', 'vdpau', 'vtk-9.3'].map(n => `lib/${n}`),
];
// windows for a person to click in, and files only needed to build other programs
const UNUSED_FILES = /(Gui\.(so|pyd)|\.(pdb|lib|a))$/;
const PROGRAMS = /^(freecadcmd|gmsh|ccx|pythonw?(3(\.\d+)?)?)(\.exe)?$/i;
// what Windows itself and the compiler need is found by the system, not by name in a file
const KEEP_DLL = /^(python\d|vcruntime|msvcp|vccorlib|concrt|vcomp|ucrtbase|api-ms-)/i;
// Orca's printer errors, web pages, pictures, translations and plug-in manager are for its window only
const ORCA_UNUSED = ['hms', 'web', 'handy_models', 'images', 'i18n', 'tools'];

const list = dir => readdir(dir, { withFileTypes: true }).catch(() => []);
const remove = path => rm(path, { recursive: true, force: true });

async function* files(dir) {
  for (const e of await list(dir)) {
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* files(path);
    else yield { path, name: e.name, link: e.isSymbolicLink() };
  }
}

async function isProgram(path, name) {
  if (/\.(so(\.\d+)*|pyd|dll|exe|dylib|py)$/i.test(name)) return true;
  if (name.includes('.')) return false;
  const file = await open(path), magic = Buffer.alloc(4);
  try { await file.read(magic, 0, 4, 0); } finally { await file.close(); }
  return ['7f454c46', 'cffaedfe', 'cafebabe', '23212f75'].includes(magic.toString('hex'));
}

// the library file names written inside a program: what it links with, and what it loads by name
function* mentions(text) {
  for (const m of text.matchAll(/\.(?:so(?:\.\d+)*|dylib|dll)(?![\w-])/gi)) {
    let start = m.index;
    while (start > 0 && m.index - start < 120 && /[\w.+-]/.test(text[start - 1])) start--;
    const name = text.slice(start, m.index + m[0].length).toLowerCase();
    yield name;
    // linkers store one name as the tail of another
    for (let i = name.indexOf('lib', 1); i > 0; i = name.indexOf('lib', i + 1)) yield name.slice(i);
  }
}

// removes the libraries in `dir` that no program in the tree leads to
async function removeOrphans(tree, dir, isLibrary) {
  const byName = new Map(), libraries = [];
  for (const e of await list(dir)) {
    if (e.isDirectory() || !isLibrary(e.name)) continue;
    const path = join(dir, e.name), real = await realpath(path).catch(() => null);
    if (!real) continue;
    libraries.push({ path, real });
    const name = e.name.toLowerCase();
    byName.set(name, (byName.get(name) || new Set()).add(real));
  }
  const candidates = new Set(libraries.map(l => l.real)), queue = [], kept = new Set();
  for await (const f of files(tree)) {
    if (!f.link && !candidates.has(await realpath(f.path)) && await isProgram(f.path, f.name)) queue.push(f.path);
  }
  while (queue.length) {
    for (const name of mentions(await readFile(queue.pop(), 'latin1'))) {
      for (const real of byName.get(name) || []) if (!kept.has(real)) { kept.add(real); queue.push(real); }
    }
  }
  for (const l of libraries) if (!kept.has(l.real)) await remove(l.path);
}

async function trimFreecad(root, system) {
  const base = join(root, ...{ linux: ['usr'], win: [], mac: ['Contents', 'Resources'] }[system]);
  const python = join(base, ...(system === 'win' ? ['bin', 'Lib'] : ['lib', 'python3.11']));
  const site = join(python, 'site-packages');
  if (!existsSync(site)) throw new Error(`FreeCAD is not laid out as expected: no ${site}`);
  for (const e of await list(site)) if (PACKAGES.test(e.name)) await remove(join(site, e.name));
  for (const e of await list(join(site, 'PySide6'))) if (!PYSIDE.test(e.name)) await remove(join(site, 'PySide6', e.name));
  for (const name of ['ensurepip', 'idlelib', 'test', 'tkinter', 'turtledemo']) await remove(join(python, name));
  for (const name of FOLDERS) await remove(join(base, name));
  for (const e of await list(join(base, 'lib'))) if (/^openvino-/.test(e.name)) await remove(join(base, 'lib', e.name));
  for (const name of WORKBENCHES) await remove(join(base, 'Mod', name));
  for await (const f of files(base)) {
    if (UNUSED_FILES.test(f.name) || /^(Path\w*|CAMSimulator|Robot\w*|Inspection|ReverseEngineering)\.(so|pyd)$/.test(f.name)) await remove(f.path);
  }
  const bin = join(base, 'bin');
  for (const e of await list(bin)) {
    const program = system === 'win' ? /\.exe$/i.test(e.name) : !e.isDirectory();
    if (program && !PROGRAMS.test(e.name)) await remove(join(bin, e.name));
  }
  if (system === 'mac') await remove(join(root, 'Contents', 'MacOS'));
  if (system === 'win') await removeOrphans(root, bin, name => /\.dll$/i.test(name) && !KEEP_DLL.test(name));
  else await removeOrphans(root, join(base, 'lib'), name => /^lib.*\.(so(\.\d+)*|dylib)$/.test(name));
}

async function trimOrca(root, system, arch) {
  const resources = join(root, ...(system === 'mac' ? ['Contents', 'Resources'] : ['resources']));
  if (!existsSync(join(resources, 'profiles'))) throw new Error(`OrcaSlicer is not laid out as expected: no ${resources}/profiles`);
  for (const name of ORCA_UNUSED) await remove(join(resources, name));
  // the Python its plug-ins run on; the Mac build still loads Python's own library from in there
  const python = { linux: join(root, 'lib', 'python'), win: join(root, 'python'), mac: join(resources, 'python') }[system];
  if (system !== 'mac') return remove(python);
  for (const e of await list(python)) if (e.name !== 'lib') await remove(join(python, e.name));
  for (const e of await list(join(python, 'lib'))) if (!/^libpython.*\.dylib$/.test(e.name)) await remove(join(python, 'lib', e.name));
  await remove(join(root, 'Contents', 'MacOS', 'tools'));
  // one download serves both Mac chips; each installer only needs its own half
  for await (const f of files(join(root, 'Contents'))) {
    if (f.link) continue;
    const file = await open(f.path), magic = Buffer.alloc(4);
    try { await file.read(magic, 0, 4, 0); } finally { await file.close(); }
    if (magic.toString('hex') !== 'cafebabe') continue;
    const wanted = arch === 'x64' ? 'x86_64' : arch;
    const has = execFileSync('lipo', ['-archs', f.path], { encoding: 'utf8' }).trim().split(/\s+/);
    if (has.length > 1 && has.includes(wanted)) execFileSync('lipo', [f.path, '-thin', wanted, '-output', f.path]);
  }
}

export async function trim(dir, system, arch) {
  await trimFreecad(join(dir, 'freecad'), system);
  await trimOrca(join(dir, 'orca'), system, arch);
  // shortcuts to what was removed would break signing and packing
  for await (const f of files(dir)) if (f.link && !existsSync(f.path)) await remove(f.path);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [dir, system = { linux: 'linux', win32: 'win', darwin: 'mac' }[process.platform], arch = process.arch] = process.argv.slice(2);
  await trim(resolve(dir), system, arch);
}
