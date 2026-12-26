import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { unzip } from './threemf.js';
import { DATA } from './paths.js';
import { configHome } from './platform.js';
import { VENDORS } from './catalog.js';

// Profiles imported from OrcaSlicer (or Bambu Studio), made by the AI or by calibration.
const ROOT = join(DATA, 'profiles');
export const userDir = kind => join(ROOT, kind);
// Presets saved in the computer's real OrcaSlicer (~/.config/OrcaSlicer/user/<account>/<kind>) are used as they are.
const ORCA_USER = join(configHome(), 'OrcaSlicer', 'user');
export async function orcaUserDirs(kind) {
  return (await readdir(ORCA_USER).catch(() => [])).map(u => join(ORCA_USER, u, kind));
}
export async function userDirs(kind) { return [userDir(kind), ...await orcaUserDirs(kind)]; }
const KINDS = ['filament', 'process'];
const safe = n => String(n).replace(/[\\/\0]/g, '').replace(/^\.+/, '').slice(0, 120);

export async function listUser(skip) {
  const out = {};
  for (const k of KINDS) {
    const names = new Set();
    for (const d of await userDirs(k)) for (const f of await readdir(d).catch(() => [])) {
      if (!f.endsWith('.json')) continue;
      if (skip) {
        const parent = await readFile(join(d, f), 'utf8').then(t => JSON.parse(t).inherits).catch(() => '');
        if (skip.test(f) || skip.test(parent || '')) continue;
      }
      names.add(f.slice(0, -5));
    }
    out[k] = [...names].sort();
  }
  return out;
}

function kindOf(d) {
  if (d.type === 'filament' || d.type === 'process') return d.type;
  if (d.type) return null;
  if (d.filament_type || d.nozzle_temperature) return 'filament';
  if (d.layer_height || d.wall_loops || d.sparse_infill_density) return 'process';
  return null;
}

// The presets that came with a slicer, every maker's (one maker's preset can inherit from another folder's), named
// in lower case as Windows and macOS don't tell the cases apart.
export async function builtinNames(kind) {
  const names = new Set(), own = process.env.J3D_ORCA_PROFILES;
  const bases = [VENDORS, ...['OrcaSlicer', 'Orca-Flashforge'].map(app => join(configHome(), app, 'system')), ...(own ? [dirname(own)] : [])];
  for (const base of bases) {
    for (const vendor of await readdir(base).catch(() => [])) {
      for (const f of await readdir(join(base, vendor, kind), { recursive: true }).catch(() => [])) {
        if (f.endsWith('.json')) names.add(basename(f, '.json').toLowerCase());
      }
    }
  }
  return names;
}

// Accepts one profile .json, or a zip bundle (.orca_filament, .orca_printer, .bbsflmt, .bbscfg, .zip) with several.
export async function importProfiles(buf) {
  const texts = [];
  if (buf.subarray(0, 2).toString() === 'PK') {
    for (const [name, read] of unzip(buf)) if (/\.json$/i.test(name) && !/bundle_structure/.test(name)) texts.push([name, read()]);
  } else texts.push(['profile.json', buf.toString('utf8')]);
  const added = [], skipped = [], builtin = {};
  for (const [file, text] of texts) {
    let d;
    try { d = JSON.parse(text); } catch { skipped.push(`${file}: not valid JSON`); continue; }
    const kind = kindOf(d);
    const name = safe(d.name || file.replace(/^.*\//, '').replace(/\.json$/i, ''));
    if (!kind || !name || typeof d !== 'object') { skipped.push(`${file}: ${d?.type === 'machine' ? 'printer profiles are not imported (pick the printer model in Settings)' : 'not a filament or print profile'}`); continue; }
    // Under a built-in preset's name it would be used instead of that one, also by the presets inheriting from it.
    // One of yours that is there already can still be updated.
    builtin[kind] ||= await builtinNames(kind);
    if (builtin[kind].has(name.toLowerCase()) && !existsSync(join(userDir(kind), name + '.json'))) {
      skipped.push(`${file}: "${name}" is the name of a built-in preset — give yours another name`);
      continue;
    }
    // Imported presets must stay selectable whatever printer they were made for.
    d.name = name; d.from = 'User'; d.compatible_printers = []; d.compatible_printers_condition = '';
    // a downloaded preset could otherwise run an OrcaSlicer plugin installed on this computer
    for (const k of Object.keys(d)) if (/plugin/i.test(k)) delete d[k];
    await mkdir(userDir(kind), { recursive: true });
    await writeFile(join(userDir(kind), name + '.json'), JSON.stringify(d, null, 1));
    added.push({ kind, name });
  }
  return { added, skipped };
}

export async function removeUser(kind, name) {
  if (!KINDS.includes(kind)) throw new Error('unknown kind');
  await rm(join(userDir(kind), safe(name) + '.json')).catch(e => {
    throw e.code === 'ENOENT' ? new Error('that preset belongs to OrcaSlicer itself — remove it there') : e;
  });
}
