import { execFile, execFileSync } from 'node:child_process';
import { build3mf } from './threemf.js';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listUser, userDirs } from './profiles.js';

export const SCHEMA = JSON.parse(await readFile(new URL('./orca-schema.json', import.meta.url), 'utf8'));
const KIND_OF = {};
for (const [kind, pages] of Object.entries(SCHEMA.tabs)) for (const p of pages) for (const g of p.groups) for (const k of g.keys) KIND_OF[k] ??= kind;

// OrcaSlicer (flatpak or native) with the Flashforge AD5X profiles from Orca-Flashforge / OrcaSlicer.
// Override with J3D_ORCA ("cmd args") and J3D_ORCA_PROFILES (the .../system/Flashforge folder).
// The flatpak can only read under $HOME, so work files live in ~/.cache/j3d.
export function orcaConfig() {
  let cmd = process.env.J3D_ORCA;
  if (!cmd) {
    try { execFileSync('flatpak', ['info', 'com.orcaslicer.OrcaSlicer'], { stdio: 'ignore' }); cmd = 'flatpak run --command=orca-slicer com.orcaslicer.OrcaSlicer'; }
    catch { cmd = 'orca-slicer'; }
  }
  const dirs = [process.env.J3D_ORCA_PROFILES, join(homedir(), '.config/Orca-Flashforge/system/Flashforge'),
    join(homedir(), '.config/OrcaSlicer/system/Flashforge')].filter(Boolean);
  return { cmd: cmd.split(/\s+/), profiles: dirs.find(d => existsSync(join(d, 'machine'))) };
}

export const LAST_3MF = join(homedir(), '.cache', 'j3d', 'last.gcode.3mf');
const AD5X = /@FF AD5X\.json$/;
export const listProfiles = async (dir, kind) => {
  const sys = (await readdir(join(dir, kind)).catch(() => [])).filter(f => AD5X.test(f)).map(f => f.replace(/\.json$/, '')).sort();
  const user = (await listUser())[kind] || [];
  return { system: sys, user };
};

// Imported profiles first, then the AD5X set, then any other installed vendor so inherited parents resolve.
async function chainDirs(profiles, kind) {
  const roots = [join(profiles, '..')];
  for (const base of [join(homedir(), '.config/OrcaSlicer/system'), join(homedir(), '.config/Orca-Flashforge/system')]) {
    for (const v of await readdir(base).catch(() => [])) roots.push(join(base, v));
  }
  return [...await userDirs(kind), join(profiles, kind), ...roots.map(r => join(r, kind))];
}

const safeName = n => String(n).replace(/[\\/]/g, '');

// Orca accepts a single process file, so flatten the inherits chain and apply our overrides on top.
async function loadChain(dirs, name, depth = 0, optional = false) {
  if (depth > 8) throw new Error('profile inheritance too deep');
  let d;
  for (const dir of dirs) {
    try { d = JSON.parse(await readFile(join(dir, safeName(name) + '.json'), 'utf8')); break; } catch { /* try the next folder */ }
  }
  if (!d) { if (optional) return {}; throw new Error(`profile "${name}" not found`); }
  // a parent that isn't installed only loses its defaults; Orca fills those in
  const base = d.inherits ? await loadChain(dirs, d.inherits, depth + 1, true) : {};
  return { ...base, ...d };
}

const PATTERNS = ['gyroid', 'grid', 'cubic', 'honeycomb', 'lightning', 'rectilinear', 'triangles', 'zig-zag'];
const int = (v, lo, hi) => { if (v === null || v === undefined || v === '') return null; const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null; };

const ENUMS = {
  seam: ['seam_position', ['nearest', 'aligned', 'back', 'random']],
  ironing: ['ironing_type', ['no ironing', 'top', 'topmost', 'solid']],
  fuzzy: ['fuzzy_skin', ['none', 'external', 'all']],
  supporttype: ['support_type', ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)']],
};
const num = (v, lo, hi) => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null; };
const BLOCKED = /^(inherits|name|from|version|instantiation)$/;
// G-code and notes keep their line breaks as a literal \n in one "key = value" line
const unescape = (k, v) => (/gcode|notes$/.test(k) ? v.replace(/\\n/g, '\n') : v);

// "key = value" lines for any Orca setting; keys are restricted to plain setting names and G-code templates are refused.
function parseExtra(text) {
  const o = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*([a-z][a-z0-9_]*)\s*[=:]\s*(.{0,20000}?)\s*$/.exec(line);
    if (m && !BLOCKED.test(m[1])) o[m[1]] = unescape(m[1], m[2]);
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

export async function allSettings(q) {
  const proc = q.get('process') || '0.20mm Standard @FF AD5X', fil = q.get('filament') || 'Flashforge PLA Basic @FF AD5X';
  const key = proc + '|' + fil;
  if (!settingsCache.has(key)) {
    const g = (await slice(cubeStl(), new URLSearchParams({ process: proc, filament: fil }))).toString();
    const all = {};
    for (const l of g.slice(g.indexOf('; CONFIG_BLOCK_START')).split('\n')) {
      const m = /^; ([a-z][a-z0-9_]*) = (.*)$/.exec(l);
      if (m && !BLOCKED.test(m[1])) all[m[1]] = m[2];
    }
    const process = {}, filament = {}, machine = {};
    for (const [k, v] of Object.entries(all)) {
      const kind = KIND_OF[k] || (FILAMENT_KEY.test(k) ? 'filament' : MACHINE_KEY.test(k) ? 'machine' : 'process');
      ({ process, filament, machine })[kind][k] = v;
    }
    // unset per-filament overrides are left out of the G-code config block ("nil" = use the printer's value)
    for (const k of Object.keys(SCHEMA.opts)) if (!(k in all) && KIND_OF[k] === 'filament' && /^filament_/.test(k)) filament[k] = 'nil';
    settingsCache.set(key, { process, filament, machine });
  }
  return settingsCache.get(key);
}

// Slices either a plain STL (Buffer) or a plate ({objects}) written as a 3MF project.
// Plates carry per-object settings, modifier regions, support blockers/enforcers and filament slots.
export async function slice(input, q) {
  const { cmd, profiles } = orcaConfig();
  if (!profiles) throw new Error('OrcaSlicer AD5X profiles not found (set J3D_ORCA_PROFILES)');
  const root = join(homedir(), '.cache', 'j3d');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'job-'));
  try {
    const raw = Buffer.isBuffer(input);
    const zipped = raw && input.subarray(0, 2).toString() === 'PK';
    const modelFile = join(dir, raw && !zipped ? 'model.stl' : 'plate.3mf');
    await writeFile(modelFile, raw ? input : build3mf(input));
    const proc = await loadChain(await chainDirs(profiles, 'process'), q.get('process') || '0.20mm Standard @FF AD5X');
    Object.assign(proc, typed(proc, overridesFrom(q)), { inherits: '', name: 'j3d process', from: 'User' });
    delete proc.instantiation;
    await writeFile(join(dir, 'process.json'), JSON.stringify(proc));
    const names = (q.get('filaments') || q.get('filament') || 'Flashforge PLA Basic @FF AD5X').split('|').filter(Boolean).slice(0, 4);
    const filFiles = [];
    for (const [i, nm] of names.entries()) {
      const fil = await loadChain(await chainDirs(profiles, 'filament'), nm);
      Object.assign(fil, Object.fromEntries(Object.entries(filamentOverridesFrom(q)).map(([k, v]) => [k, Array.isArray(v) ? v : String(v).split(',').map(x => x.trim())])), { inherits: '', from: 'User', name: `j3d filament ${i + 1}` });
      delete fil.instantiation;
      const f = join(dir, `filament${i}.json`);
      await writeFile(f, JSON.stringify(fil));
      filFiles.push(f);
    }
    const mach = await loadChain(await chainDirs(profiles, 'machine'), 'Flashforge AD5X 0.4 nozzle');
    Object.assign(mach, typed(mach, machineOverridesFrom(q)), { inherits: '', name: 'j3d machine', from: 'User' });
    delete mach.instantiation;
    await writeFile(join(dir, 'machine.json'), JSON.stringify(mach));
    const args = [...cmd, '--slice', '0', '--outputdir', dir, '--export-3mf', 'plate.gcode.3mf',
      '--load-settings', [join(dir, 'machine.json'), join(dir, 'process.json')].join(';'),
      '--load-filaments', filFiles.join(';'), modelFile];
    await new Promise((ok, no) => execFile(args[0], args.slice(1), { timeout: 600000 }, (e, so, se) => (e ? no(new Error((se || so || e.message).slice(-400))) : ok())));
    // the same package Orca-Flashforge sends to the printer (G-code + thumbnails + metadata)
    await copyFile(join(dir, 'plate.gcode.3mf'), LAST_3MF).catch(() => rm(LAST_3MF, { force: true }));
    return await readFile(join(dir, 'plate_1.gcode'));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// Exports the plate as an OrcaSlicer-compatible 3MF project file.
export const plateTo3mf = plate => build3mf(plate);
