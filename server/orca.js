import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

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

const AD5X = /@FF AD5X\.json$/;
export const listProfiles = async (dir, kind) =>
  (await readdir(join(dir, kind)).catch(() => [])).filter(f => AD5X.test(f)).map(f => f.replace(/\.json$/, '')).sort();

const safeName = n => String(n).replace(/[\\/]/g, '');

// Orca accepts a single process file, so flatten the inherits chain and apply our overrides on top.
async function loadChain(dir, name, depth = 0) {
  if (depth > 8) throw new Error('profile inheritance too deep');
  const d = JSON.parse(await readFile(join(dir, safeName(name) + '.json'), 'utf8'));
  const base = d.inherits ? await loadChain(dir, d.inherits, depth + 1) : {};
  return { ...base, ...d };
}

const PATTERNS = ['gyroid', 'grid', 'cubic', 'honeycomb', 'lightning', 'rectilinear', 'triangles', 'zig-zag'];
const int = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null; };

const ENUMS = {
  seam: ['seam_position', ['nearest', 'aligned', 'back', 'random']],
  ironing: ['ironing_type', ['no ironing', 'top', 'topmost', 'solid']],
  fuzzy: ['fuzzy_skin', ['none', 'external', 'all']],
  supporttype: ['support_type', ['normal(auto)', 'tree(auto)', 'normal(manual)', 'tree(manual)']],
};
const num = (v, lo, hi) => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null; };
const BLOCKED = /^(inherits|name|from|version|instantiation)$|gcode/;

// "key = value" lines for any Orca setting; keys are restricted to plain setting names and G-code templates are refused.
function parseExtra(text) {
  const o = {};
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*([a-z][a-z0-9_]*)\s*[=:]\s*(.{0,200}?)\s*$/.exec(line);
    if (m && !BLOCKED.test(m[1])) o[m[1]] = m[2];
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

export function filamentOverridesFrom(q) {
  const o = {};
  const arr = (k, v) => { if (v !== null) o[k] = [v]; };
  arr('nozzle_temperature', num(q.get('nozzle'), 150, 350));
  arr('nozzle_temperature_initial_layer', num(q.get('nozzle'), 150, 350));
  for (const k of ['hot_plate_temp', 'hot_plate_temp_initial_layer', 'textured_plate_temp', 'textured_plate_temp_initial_layer']) arr(k, num(q.get('bed'), 0, 120));
  for (const [k, v] of Object.entries(parseExtra(q.get('fextra')))) o[k] = [v];
  return o;
}

export async function slice(stl, q) {
  const { cmd, profiles } = orcaConfig();
  if (!profiles) throw new Error('OrcaSlicer AD5X profiles not found (set J3D_ORCA_PROFILES)');
  const root = join(homedir(), '.cache', 'j3d');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'job-'));
  try {
    await writeFile(join(dir, 'model.stl'), stl);
    const proc = await loadChain(join(profiles, 'process'), q.get('process') || '0.20mm Standard @FF AD5X');
    Object.assign(proc, overridesFrom(q), { inherits: '', name: 'j3d process', from: 'User' });
    delete proc.instantiation;
    await writeFile(join(dir, 'process.json'), JSON.stringify(proc));
    const fil = await loadChain(join(profiles, 'filament'), q.get('filament') || 'Flashforge PLA Basic @FF AD5X');
    Object.assign(fil, filamentOverridesFrom(q), { inherits: '', from: 'User' });
    delete fil.instantiation;
    const filament = join(dir, 'filament.json');
    await writeFile(filament, JSON.stringify(fil));
    const args = [...cmd, '--slice', '0', '--outputdir', dir,
      '--load-settings', [join(profiles, 'machine', 'Flashforge AD5X 0.4 nozzle.json'), join(dir, 'process.json')].join(';'),
      '--load-filaments', filament, join(dir, 'model.stl')];
    await new Promise((ok, no) => execFile(args[0], args.slice(1), { timeout: 600000 }, (e, so, se) => (e ? no(new Error((se || so || e.message).slice(-400))) : ok())));
    return await readFile(join(dir, 'plate_1.gcode'));
  } finally { await rm(dir, { recursive: true, force: true }); }
}
