import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { build3mf } from './threemf.js';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { builtinNames, importProfiles, listUser, userDir, userDirs } from './profiles.js';
import { LIBRARY, VENDORS, libraryFilaments, use } from './catalog.js';
import { configHome, orcaProgram } from './platform.js';
import { printerOf } from '../src/printers.js';

export const SCHEMA = JSON.parse(await readFile(new URL('./orca-schema.json', import.meta.url), 'utf8'));
const KIND_OF = {};
for (const [kind, pages] of Object.entries(SCHEMA.tabs)) for (const p of pages) for (const g of p.groups) for (const k of g.keys) KIND_OF[k] ??= kind;

// OrcaSlicer (flatpak or native). Printer profiles come from Orca-Flashforge (AD5X), a native OrcaSlicer, or
// the set J3D downloads (server/catalog.js). Override with J3D_ORCA ("cmd args") and J3D_ORCA_PROFILES
// (the .../system/Flashforge folder). The flatpak can only read under $HOME, so work files live in ~/.cache/j3d.
export function orcaConfig(model) {
  const printer = printerOf(model);
  const flashforge = printer.vendor === 'Flashforge'
    ? [process.env.J3D_ORCA_PROFILES, join(configHome(), 'Orca-Flashforge', 'system', 'Flashforge')]
    : [];
  const dirs = [...flashforge, printer.dir, join(configHome(), 'OrcaSlicer', 'system', printer.vendor), join(VENDORS, printer.vendor)];
  return { cmd: orcaProgram(), profiles: dirs.filter(Boolean).find(d => existsSync(join(d, 'machine', printer.machine + '.json'))) };
}

export const LAST_3MF = join(homedir(), '.cache', 'j3d', 'last.gcode.3mf');
let last3mf = '';
export const last3mfId = () => last3mf;
export const listProfiles = async (dir, kind, model) => {
  const printer = await use(model) || printerOf(model);
  let sys = printer.system?.[kind], library = (kind === 'filament' && printer.system?.library) || [];
  if (!sys) {
    sys = (await readdir(join(dir, kind)).catch(() => [])).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(n => printer.profiles.test(n)).sort();
    if (kind === 'filament') sys.push(...(library = await libraryFilaments(printer, sys)));
  }
  // presets built for another printer carry its speeds and temperatures, so they aren't offered
  const user = (await listUser(printer.foreign))[kind] || [];
  return { system: sys, user, library };
};

// Imported profiles first, then the printer's set, then any other installed vendor so inherited parents resolve.
async function chainDirs(profiles, kind) {
  const roots = [join(profiles, '..')];
  for (const base of [join(configHome(), 'OrcaSlicer', 'system'), join(configHome(), 'Orca-Flashforge', 'system')]) {
    for (const v of await readdir(base).catch(() => [])) roots.push(join(base, v));
  }
  const dirs = roots.map(r => join(r, kind)), library = join(VENDORS, LIBRARY, kind);
  // downloaded vendors share parent names, so their filament library must be searched before other vendors
  dirs[profiles.startsWith(VENDORS) ? 'unshift' : 'push'](library);
  // the same vendor's downloaded presets: Orca-Flashforge's folder lacks filaments for many of its printers
  return [...await userDirs(kind), join(profiles, kind), join(VENDORS, basename(profiles), kind), ...dirs];
}

const safeName = n => String(n).replace(/[\\/]/g, '');

// Orca accepts a single process file, so flatten the inherits chain and apply our overrides on top.
// Also answers whether the preset (or what it inherits) is one of the shared filament library's.
async function loadChain(dirs, name, depth = 0, optional = false) {
  if (depth > 8) throw new Error('profile inheritance too deep');
  let d, shared = false;
  for (const dir of dirs) {
    try {
      d = JSON.parse(await readFile(join(dir, safeName(name) + '.json'), 'utf8'));
      shared = dir.includes(LIBRARY) && !name.startsWith('fdm_');
      break;
    } catch { /* try the next folder */ }
  }
  if (!d) { if (optional) return {}; throw new Error(`profile "${name}" not found`); }
  // a library preset's parents are the library's, even if a maker has a parent of the same name
  const next = shared ? [...dirs.filter(x => x.includes(LIBRARY)), ...dirs] : dirs;
  // a parent that isn't installed only loses its defaults; Orca fills those in
  const base = d.inherits ? await loadChain(next, d.inherits, depth + 1, true) : {};
  // "include" pulls in blocks shared between presets (Bambu's start and end G-code, for one)
  const included = {};
  for (const inc of [d.include || []].flat()) {
    const { name, type, from, instantiation, ...settings } = await loadChain(next, inc, depth + 1, true);
    Object.assign(included, settings);
  }
  const out = { ...base, ...included, ...d };
  delete out.include;
  if (shared || isShared(base)) Object.defineProperty(out, SHARED, { value: true });
  return out;
}
const SHARED = Symbol('shared');
const isShared = preset => !!preset[SHARED];

const PATTERNS = ['gyroid', 'grid', 'cubic', 'honeycomb', 'lightning', 'rectilinear', 'triangles', 'zig-zag'];
const PLATE_TEMP = { 'Cool Plate': 'cool_plate_temp', 'Engineering Plate': 'eng_plate_temp', 'High Temp Plate': 'hot_plate_temp', 'Textured PEI Plate': 'textured_plate_temp' };
const int = (v, lo, hi) => { if (v === null || v === undefined || v === '') return null; const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null; };

const ENUMS = {
  seam: ['seam_position', ['nearest', 'aligned', 'back', 'random']],
  ironing: ['ironing_type', ['no ironing', 'top', 'topmost', 'solid']],
  fuzzy: ['fuzzy_skin', ['none', 'external', 'all']],
  supporttype: ['support_type', ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)']],
};
const num = (v, lo, hi) => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null; };
// OrcaSlicer's Python plugins are not for J3D to switch on: imported presets and typed settings can't name them
const BLOCKED = /^(inherits|name|from|version|instantiation)$|plugin/;
// G-code and notes keep their line breaks as a literal \n in one "key = value" line
const unescape = (k, v) => (/gcode|notes$/.test(k) ? v.replace(/\\n/g, '\n') : v);

// "key = value" lines for any Orca setting; keys are restricted to plain setting names and G-code templates are refused.
// Values may be long (Bambu X1 start G-code is about 22,000 characters); one past MAX_VALUE is an error, not dropped.
const MAX_VALUE = 1e6;
function parseExtra(text) {
  const o = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*([a-z][a-z0-9_]*)\s*[=:]([\s\S]*)$/.exec(line);
    if (!m || BLOCKED.test(m[1])) continue;
    const value = m[2].trim();
    if (value.length > MAX_VALUE) throw new Error(`the setting ${m[1]} is too long (over ${MAX_VALUE} characters)`);
    o[m[1]] = unescape(m[1], value);
  }
  return o;
}

export function overridesFrom(q) {
  const o = {};
  const set = (k, v) => { if (v !== null && v !== undefined && v !== '') o[k] = v; };
  const infill = int(q.get('infill'), 0, 100); if (infill !== null) set('sparse_infill_density', infill + '%');
  set('wall_loops', int(q.get('walls'), 1, 10));
  set('top_shell_layers', int(q.get('top'), 0, 30));
  set('bottom_shell_layers', int(q.get('bottom'), 0, 30));
  if (PATTERNS.includes(q.get('pattern'))) set('sparse_infill_pattern', q.get('pattern'));
  if (q.has('support')) set('enable_support', q.get('support') === '1' ? '1' : '0');
  if (['no_brim', 'outer_only', 'auto_brim'].includes(q.get('brim'))) set('brim_type', q.get('brim'));
  set('layer_height', num(q.get('layer'), 0.04, 0.6));
  set('outer_wall_speed', num(q.get('speed'), 5, 600));
  set('raft_layers', int(q.get('raft'), 0, 10));
  if (q.has('spiral')) set('spiral_mode', q.get('spiral') === '1' ? '1' : '0');
  for (const [k, [key, vals]] of Object.entries(ENUMS)) if (vals.includes(q.get(k))) set(key, q.get(k));
  return { ...parseExtra(q.get('extra')), ...o };
}

export const machineOverridesFrom = q => parseExtra(q.get('mextra'));

export function filamentOverridesFrom(q) {
  const o = {};
  const arr = (k, v) => { if (v !== null) o[k] = [v]; };
  arr('nozzle_temperature', num(q.get('nozzle'), 150, 350));
  arr('nozzle_temperature_initial_layer', num(q.get('nozzle'), 150, 350));
  for (const k of ['hot_plate_temp', 'hot_plate_temp_initial_layer', 'textured_plate_temp', 'textured_plate_temp_initial_layer']) arr(k, num(q.get('bed'), 0, 120));
  Object.assign(o, parseExtra(q.get('fextra')));
  return o;
}

// An override for a list-valued setting must stay a list.
const typed = (base, extra) => Object.fromEntries(Object.entries(extra).map(([k, v]) =>
  [k, Array.isArray(base[k]) && !Array.isArray(v) ? String(v).split(',').map(x => x.trim()) : v]));

// Orca profile files only hold overrides; the complete option list (with defaults) is in the config block
// of a sliced G-code, so slice a tiny cube once per profile pair and read it back.
const cubeStl = () => {
  const v = [[0,0,0],[5,0,0],[5,5,0],[0,5,0],[0,0,5],[5,0,5],[5,5,5],[0,5,5]];
  const t = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const b = Buffer.alloc(84 + 50 * t.length);
  b.writeUInt32LE(t.length, 80);
  t.forEach((tri, i) => tri.forEach((vi, j) => v[vi].forEach((c, k) => b.writeFloatLE(c, 84 + 50 * i + 12 + 12 * j + 4 * k)))
  );
  return b;
};
const FILAMENT_KEY = /^(filament_|nozzle_temperature|.*_plate_temp|fan_|overhang_fan|slow_down|cooling|close_fan|full_fan|reduce_fan|enable_pressure|pressure_advance|temperature_vitrification|additional_cooling|chamber_temp|activate_air|required_nozzle|idle_temp|adaptive_pressure|dont_slow|support_material_interface_fan|default_filament|enable_overhang_bridge_fan|textured_cool)/;
const MACHINE_KEY = /^(printer_|machine_|nozzle_diameter|nozzle_type|nozzle_volume|bed_|retract|z_hop|wipe|deretract|extruder_|auxiliary|head_wrap|hotend|long_retraction|min_layer_height|max_layer_height|scan_first|single_extruder|support_air|support_chamber|thumbnails|time_cost|use_|silent_mode|template_custom|printable_|purge|parking|default_nozzle|default_print|default_bed|host_type|print_host|printhost|travel_slope|disable_m73|emit_machine|change_|cooling_tube|extra_loading|support_multi)/;
const settingsCache = new Map();
// a profile saved under an existing name must not show its old values
export const clearSettingsCache = () => settingsCache.clear();

// Saves a new user preset: the base preset plus the given settings, named for the printer it was made for.
export async function createProfile({ model, kind, base, name, settings, update }) {
  if (kind !== 'process' && kind !== 'filament') throw new Error('unknown kind');
  await use(model);
  const printer = printerOf(model), { profiles } = orcaConfig(model);
  if (!profiles) throw new Error(`${printer.label} profiles not found`);
  const dirs = await chainDirs(profiles, kind);
  const chain = await loadChain(dirs, base);
  // a user preset is copied, so deleting it later doesn't strip the new one; system presets are inherited
  let own;
  for (const dir of await userDirs(kind)) {
    try { own = JSON.parse(await readFile(join(dir, safeName(base) + '.json'), 'utf8')); break; } catch { /* not a user preset */ }
  }
  const clean = String(name).replace(/[^\p{L}\p{N} .+-]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^[. ]+/, '').slice(0, 60) || 'AI profile';
  const builtin = await builtinNames(kind);
  const taken = async n => { if (builtin.has(n.toLowerCase())) return true; for (const d of dirs) if (existsSync(join(d, n + '.json'))) return true; return false; };
  let full = `${clean} @${printer.short}`, data;
  if (update) {
    // one profile per filament: add to the one made before, if it came from the same place
    const old = await readFile(join(userDir(kind), safeName(full) + '.json'), 'utf8').then(JSON.parse, () => null);
    if (old && (base === full || old.inherits === (own ? own.inherits : base))) data = { ...old };
  }
  if (!data) {
    data = own ? { ...own } : { inherits: base };
    for (let i = 2; await taken(full); i++) full = `${clean} ${i} @${printer.short}`;
  }
  for (const [k, v] of Object.entries(settings || {})) {
    if (!/^[a-z][a-z0-9_]*$/.test(k) || BLOCKED.test(k)) continue;
    const list = kind === 'filament' || Array.isArray(chain[k]);
    data[k] = !list ? String(v) : /gcode|notes$/.test(k) ? [String(v)] : String(v).split(',').map(x => x.trim());
  }
  Object.assign(data, { type: kind, name: full });
  if (kind === 'filament') data.filament_settings_id = [full]; else data.print_settings_id = full;
  const { added, skipped } = await importProfiles(Buffer.from(JSON.stringify(data)));
  if (!added.length) throw new Error(skipped.join('; ') || 'could not save the profile');
  clearSettingsCache();
  return { name: full };
}

export async function allSettings(q) {
  const model = q.get('model') || '';
  await use(model);
  const printer = printerOf(model);
  const proc = q.get('process') || printer.process, fil = q.get('filament') || printer.filament;
  const key = model + '|' + proc + '|' + fil;
  if (!settingsCache.has(key)) {
    const g = (await slice(cubeStl(), new URLSearchParams({ model, process: proc, filament: fil }), { keep: false })).toString();
    const all = {};
    for (const l of g.slice(g.indexOf('; CONFIG_BLOCK_START')).split('\n')) {
      const m = /^; ([a-z][a-z0-9_]*) = (.*)$/.exec(l);
      if (m && !BLOCKED.test(m[1])) all[m[1]] = m[2];
    }
    const process = {}, filament = {}, machine = {};
    for (let [k, v] of Object.entries(all)) {
      const kind = KIND_OF[k] || (FILAMENT_KEY.test(k) ? 'filament' : MACHINE_KEY.test(k) ? 'machine' : 'process');
      // per-filament G-code and notes are lists, written quoted; the quotes aren't part of the value
      if (kind === 'filament' && /gcode|notes$/.test(k) && /^".*"$/.test(v)) v = v.slice(1, -1).replace(/\\"/g, '"');
      ({ process, filament, machine })[kind][k] = v;
    }
    // unset per-filament overrides are left out of the G-code config block ("nil" = use the printer's value)
    for (const k of Object.keys(SCHEMA.opts)) if (!(k in all) && KIND_OF[k] === 'filament' && /^filament_/.test(k)) filament[k] = 'nil';
    settingsCache.set(key, { process, filament, machine });
  }
  return settingsCache.get(key);
}

// Some makers' presets hold values that the Orca window tolerates but its command line rejects.
const tidy = (needed, preset) => (needed
  ? Object.fromEntries(Object.entries(preset)
    .filter(([k, v]) => !(Array.isArray(v) && !v.length) && !(/^(default_filament_colour|filament_notes)$/.test(k) && [v].flat().every(x => x === '')))
    // a percentage written on the 0-255 fan scale
    .map(([k, v]) => [k, /_exhaust_fan_speed$/.test(k) ? [v].flat().map(x => String(Math.min(100, Number(x) || 0))) : v]))
  : preset);

// Runs OrcaSlicer in a process group of its own, so that all of it can be stopped: killing only the launcher
// (flatpak, or an AppImage's script) leaves the slicer running.
function run([program, ...args], { cwd, timeout }) {
  return new Promise((ok, no) => {
    const windows = process.platform === 'win32';
    const proc = spawn(program, args, { cwd, detached: !windows });
    let out = '', err = '', late = false;
    // there are no pipes when the computer is out of file handles; "error" reports that
    proc.stdout?.on('data', d => { out = (out + d).slice(-400); });
    proc.stderr?.on('data', d => { err = (err + d).slice(-400); });
    const kill = () => {
      if (!proc.pid) return;
      if (windows) spawnSync('taskkill', ['/pid', String(proc.pid), '/t', '/f']);
      else try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    // its group no longer gets the terminal's Ctrl+C, so J3D takes it along when it is told to stop
    const stop = signal => { kill(); if (!process.listenerCount(signal)) process.kill(process.pid, signal); };
    process.prependOnceListener('SIGINT', stop).prependOnceListener('SIGTERM', stop).once('exit', kill);
    const timer = setTimeout(() => { late = true; kill(); proc.stdout?.destroy(); proc.stderr?.destroy(); }, timeout);
    const done = error => {
      clearTimeout(timer);
      process.removeListener('SIGINT', stop).removeListener('SIGTERM', stop).removeListener('exit', kill);
      if (error) no(error); else ok();
    };
    proc.on('error', done);
    proc.on('close', (code, signal) => done(late ? new Error(`OrcaSlicer took over ${Math.ceil(timeout / 60000)} minutes and was stopped`)
      : code === 0 ? null : new Error(err || out || `OrcaSlicer failed (${signal || code})`)));
  });
}

// Slices either a plain STL (Buffer) or a plate ({objects}) written as a 3MF project.
// Plates carry per-object settings, modifier regions, support blockers/enforcers and filament slots.
// keep: save the printer package of this slice (not for J3D's own test slices, which must never be printed).
export async function slice(input, q, { keep = true, timeout = 600000 } = {}) {
  const model = q.get('model');
  if (model && !await use(model)) throw new Error(`unknown printer "${model}" — pick it again in Settings`);
  const printer = printerOf(model);
  const { cmd, profiles } = orcaConfig(model);
  if (!profiles) throw new Error(`${printer.label} profiles not found (open Settings → Printer to download them)`);
  const root = join(homedir(), '.cache', 'j3d');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'job-'));
  try {
    const mach = await loadChain(await chainDirs(profiles, 'machine'), printer.machine);
    const raw = Buffer.isBuffer(input);
    const zipped = raw && input.subarray(0, 2).toString() === 'PK';
    const modelFile = join(dir, raw && !zipped ? 'model.stl' : 'plate.3mf');
    const { printable_area, printable_height, bed_exclude_area = [] } = mach;
    await writeFile(modelFile, raw ? input : build3mf({ ...input, bed: printable_area && { printable_area, printable_height, bed_exclude_area } }));
    const proc = await loadChain(await chainDirs(profiles, 'process'), q.get('process') || printer.process);
    Object.assign(proc, typed(proc, overridesFrom(q)), { inherits: '', name: 'j3d process', from: 'User' });
    delete proc.instantiation;
    const names = (q.get('filaments') || q.get('filament') || printer.filament).split('|').filter(Boolean).slice(0, 4);
    const filFiles = [];
    // edited filament settings belong to the first slot's profile, not to every material on the plate
    const edited = q.get('filament') || names[0];
    const edits = Object.fromEntries(Object.entries(filamentOverridesFrom(q)).map(([k, v]) =>
      // G-code and notes may contain commas; other values written "a,b" are lists
      [k, Array.isArray(v) ? v : /gcode|notes$/.test(k) ? [String(v)] : String(v).split(',').map(x => x.trim())]));
    if (printer.plate) proc.curr_bed_type = printer.plate;
    for (const [i, nm] of names.entries()) {
      const fil = await loadChain(await chainDirs(profiles, 'filament'), nm);
      const shared = isShared(fil);
      Object.assign(fil, nm === edited ? edits : {}, { inherits: '', from: 'User', name: `j3d filament ${i + 1}` });
      delete fil.instantiation;
      // library presets give their real bed temperature for the PEI plate (the AD5X's and Ender's), not the cool one
      if (shared && !printer.plate) proc.curr_bed_type = 'Textured PEI Plate';
      // 0 means this plate isn't used for the material (= bed off): Orca's default Cool Plate for PETG/ABS/ASA, say
      const plate = PLATE_TEMP[proc.curr_bed_type] || 'cool_plate_temp';
      if (Number([fil[plate]].flat()[0]) === 0) proc.curr_bed_type = plate === 'textured_plate_temp' ? 'High Temp Plate' : 'Textured PEI Plate';
      const f = join(dir, `filament${i}.json`);
      await writeFile(f, JSON.stringify(tidy(printer.dir || shared, fil)));
      filFiles.push(f);
    }
    await writeFile(join(dir, 'process.json'), JSON.stringify(tidy(printer.dir, proc)));
    Object.assign(mach, typed(mach, machineOverridesFrom(q)), { inherits: '', name: 'j3d machine', from: 'User' });
    delete mach.instantiation;
    if (printer.dir && [mach.use_firmware_retraction].flat()[0] === '1') mach.wipe = [mach.wipe ?? '0'].flat().map(() => '0');
    await writeFile(join(dir, 'machine.json'), JSON.stringify(tidy(printer.dir, mach)));
    const args = [...cmd, '--slice', '0', '--outputdir', dir, '--export-3mf', 'plate.gcode.3mf',
      '--load-settings', [join(dir, 'machine.json'), join(dir, 'process.json')].join(';'),
      '--load-filaments', filFiles.join(';'), modelFile];
    await run(args, { cwd: dir, timeout });
    const gcode = await readFile(join(dir, 'plate_1.gcode'));
    // the same package Orca-Flashforge sends to the printer (G-code + thumbnails + metadata). The id names it, so
    // only whoever made this slice can print it; renaming and naming happen together, for slices that overlap.
    if (keep) {
      const id = randomUUID(), tmp = `${LAST_3MF}.${id}`;
      const copied = await copyFile(join(dir, 'plate.gcode.3mf'), tmp).then(() => true, () => false);
      if (copied) renameSync(tmp, LAST_3MF);
      else rmSync(LAST_3MF, { force: true });
      gcode.sliceId = last3mf = id;
    }
    return gcode;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// Exports the plate as an OrcaSlicer-compatible 3MF project file.
export const plateTo3mf = plate => build3mf(plate);
