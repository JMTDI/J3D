// Every printer OrcaSlicer has profiles for. OrcaSlicer 2.5 ships them packed, so their JSON is downloaded once
// (the matching version from its repository) into ~/.cache/j3d/vendor.
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { PRINTERS } from '../src/printers.js';
import { bundled, configHome } from './platform.js';

const run = promisify(execFile);
const REPO = 'https://github.com/OrcaSlicer/OrcaSlicer.git', FALLBACK = 'v2.5.4';
const ROOT = join(homedir(), '.cache', 'j3d');
export const VENDORS = join(ROOT, 'vendor');
export const LIBRARY = 'OrcaFilamentLibrary';
const KINDS = ['machine', 'process', 'filament'];

export const installed = () => existsSync(join(VENDORS, 'version'));
export const status = { downloading: false, error: '' };

const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const jsonFiles = async dir => (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.json'));

function orcaVersion() {
  try {
    const v = /Version:\s*([\d.]+)/.exec(execFileSync('flatpak', ['info', 'com.orcaslicer.OrcaSlicer'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1];
    if (v) return 'v' + v;
  } catch { /* not the flatpak */ }
  return FALLBACK;
}

export async function download(version = orcaVersion(), into = VENDORS) {
  await mkdir(dirname(into), { recursive: true });
  const tmp = await mkdtemp(join(dirname(into), 'download-'));
  try {
    const repo = join(tmp, 'repo'), out = join(tmp, 'vendor');
    const git = (...args) => run('git', args, { timeout: 900000, maxBuffer: 1e7 });
    const clone = v => git('clone', '-q', '--depth', '1', '--branch', v, '--filter=blob:none', '--no-checkout', REPO, repo);
    try { await clone(version); } catch (e) {
      if (version === FALLBACK) throw e;
      await rm(repo, { recursive: true, force: true });
      await clone(version = FALLBACK);
    }
    await git('-C', repo, 'sparse-checkout', 'set', '--no-cone', '/resources/profiles/**/*.json');
    await git('-C', repo, 'checkout', '-q');
    // the index of each vendor says where a preset lives; store them flat, by name
    const profiles = join(repo, 'resources', 'profiles');
    let vendors = 0;
    for (const file of await jsonFiles(profiles)) {
      const vendor = file.slice(0, -5), index = await readJson(join(profiles, file)).catch(() => null);
      if (!index || !KINDS.some(k => index[k + '_list'])) continue;
      vendors++;
      for (const kind of KINDS) {
        await mkdir(join(out, vendor, kind), { recursive: true });
        await Promise.all((index[kind + '_list'] || []).map(async e => {
          const text = await readFile(join(profiles, vendor, e.sub_path), 'utf8').catch(() => null);
          if (text) await writeFile(join(out, vendor, kind, e.name.replace(/[\\/]/g, '') + '.json'), text.replace(/^\uFEFF/, ''));
        }));
      }
    }
    if (!vendors) throw new Error('the download held no printer profiles');
    await writeFile(join(out, 'version'), version);
    await rm(into, { recursive: true, force: true });
    await rename(out, into);
    index = null;
    return { vendors, version };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

// the desktop app carries the profiles, so nothing has to be downloaded on first use
export function seed() {
  const from = bundled('profiles');
  if (from && !installed()) cpSync(from, VENDORS, { recursive: true });
}

let failedAt = 0;
export function startDownload() {
  // the client asks every few seconds, so a failure has to rest (and stay on screen) before another try
  if (status.downloading || installed() || Date.now() - failedAt < 60000) return;
  status.downloading = true;
  status.error = '';
  download().catch(e => {
    failedAt = Date.now();
    status.error = e.code === 'ENOENT' ? 'git is not installed' : String(e.stderr || e.message).trim().slice(-200);
  }).finally(() => { status.downloading = false; });
}

// Orca's "compatible_printers_condition" language, e.g. printer_notes=~/.*MK4S.*/ and nozzle_diameter[0]==0.4.
// Parsed rather than run: the text comes from downloaded files.
export function matches(condition, machine) {
  const tokens = condition.match(/\/(?:\\.|[^/\\])*\/|"[^"]*"|=~|!~|==|!=|<=|>=|&&|\|\||[()<>!]|[\w.]+(?:\[\d+\])?/g) || [];
  let i = 0;
  const value = t => {
    if (t === undefined) throw new Error('unfinished condition');
    if (t.startsWith('"')) return t.slice(1, -1);
    if (/^-?[\d.]+$/.test(t)) return t;
    const [, key, at] = /^([\w.]+)(?:\[(\d+)\])?$/.exec(t) || [];
    const v = machine[key];
    return String((Array.isArray(v) ? v[at || 0] : v) ?? '');
  };
  const primary = () => {
    if (tokens[i] === '!' || tokens[i] === 'not') { i++; return !primary(); }
    if (tokens[i] === '(') { i++; const v = or(); i++; return v; }
    const left = value(tokens[i++]), op = tokens[i];
    if (!['=~', '!~', '==', '!=', '<', '>', '<=', '>='].includes(op)) return !!left && left !== '0' && left !== 'false';
    i++;
    const raw = tokens[i++];
    if (op === '=~' || op === '!~') return new RegExp(`^(?:${raw.slice(1, -1)})$`, 's').test(left) === (op === '=~');
    const right = value(raw), a = Number(left), b = Number(right), numbers = left !== '' && right !== '' && !Number.isNaN(a) && !Number.isNaN(b);
    if (op === '==') return numbers ? a === b : left === right;
    if (op === '!=') return numbers ? a !== b : left !== right;
    return { '<': a < b, '>': a > b, '<=': a <= b, '>=': a >= b }[op];
  };
  const and = () => { let v = primary(); while (tokens[i] === 'and' || tokens[i] === '&&') { i++; v = primary() && v; } return v; };
  const or = () => { let v = and(); while (tokens[i] === 'or' || tokens[i] === '||') { i++; v = and() || v; } return v; };
  try { return or(); } catch { return false; }
}

// ---------- the list ----------
const presetCache = new Map(); // folder → Map(name → preset)
async function presets(dir, kind) {
  const folder = join(dir, kind);
  if (!presetCache.has(folder)) {
    presetCache.set(folder, (async () => new Map(await Promise.all((await jsonFiles(folder)).map(async f => [f.slice(0, -5), await readJson(join(folder, f)).catch(() => ({}))]))))());
  }
  return presetCache.get(folder);
}

// a preset with everything it inherits, looked up in its vendor first and then in the filament library
function resolve(name, maps, depth = 0) {
  const own = maps.map(m => m.get(name)).find(Boolean);
  if (!own) return {};
  return { ...(own.inherits && depth < 9 ? resolve(own.inherits, maps, depth + 1) : {}), ...own };
}

const first = v => [v].flat()[0];
const PLATES = { 4: 'Textured PEI Plate', 'Cool Plate': 'Cool Plate', 'High Temp Plate': 'High Temp Plate', 'Engineering Plate': 'Engineering Plate' };
const aliasOf = name => name.split(' @')[0].trim();
const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });
// can this preset be used with that printer?
const fits = (c, machine, data) => {
  if (c.instantiation !== 'true') return false;
  const only = c.compatible_printers || [];
  return only.length ? only.includes(machine) : !c.compatible_printers_condition || matches(c.compatible_printers_condition, data);
};

export function bedOf(area, height) {
  const points = [area].flat().join(',').split(',').map(p => p.split('x').map(Number)).filter(p => p.length === 2 && p.every(Number.isFinite));
  if (!points.length) return null;
  const x = points.map(p => p[0]), y = points.map(p => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...x), Math.max(...x), Math.min(...y), Math.max(...y)];
  return { bed: [Math.round(x1 - x0), Math.round(y1 - y0), Math.round(Number(first(height))) || 200], center: [(x0 + x1) / 2, (y0 + y1) / 2] };
}

// presets made for another printer carry its speeds and temperatures, so they aren't offered
const suffixOf = s => { const n = s.replace(/\.json$/, ''), i = n.lastIndexOf(' @'); return i < 0 ? '' : n.slice(i + 2); };
const builtin = new Map(Object.entries(PRINTERS).map(([id, p]) => [p.machine, { id, foreign: p.foreign }]));

let index = null, vendorDirs = new Map(), named = null;
export function load() { return (index ??= build()); }

// Every filament any OrcaSlicer profile knows, once per name, with its brand and material.
export async function filaments() {
  await load();
  return (named ??= collect());
}

async function collect() {
  const library = await presets(join(VENDORS, LIBRARY), 'filament');
  const found = new Map(), brands = new Map();
  for (const [vendor, dir] of [[LIBRARY, join(VENDORS, LIBRARY)], ...vendorDirs]) {
    const own = await presets(dir, 'filament');
    for (const [name, raw] of own) {
      const alias = aliasOf(name), key = alias.toLowerCase();
      if (raw.instantiation !== 'true' || found.has(key)) continue;
      const p = resolve(name, [own, library]);
      let brand = String(first(p.filament_vendor) || '').trim();
      // makers often label their own filament "Generic"
      if (!brand || /^(generic|other)$/i.test(brand)) brand = /^generic\b/i.test(alias) ? 'Generic' : alias.startsWith(vendor.split(' ')[0]) ? vendor : 'Other';
      if (!brands.has(brand.toLowerCase())) brands.set(brand.toLowerCase(), brand);
      found.set(key, { name: alias, brand: brands.get(brand.toLowerCase()), type: String(first(p.filament_type) || '') });
    }
  }
  return [...found.values()].sort((a, b) => byName(a.name, b.name));
}

async function build() {
  presetCache.clear();
  named = null;
  const dirs = vendorDirs = new Map();
  for (const base of [VENDORS, join(configHome(), 'OrcaSlicer', 'system'), join(configHome(), 'Orca-Flashforge', 'system')]) {
    for (const v of await readdir(base).catch(() => [])) if (!v.includes('.') && !dirs.has(v)) dirs.set(v, join(base, v));
  }
  const list = [], shorts = new Set();
  for (const [vendor, dir] of dirs) {
    const machines = await presets(dir, 'machine');
    for (const [name, raw] of machines) {
      if (raw.instantiation !== 'true') continue;
      const m = resolve(name, [machines]), area = bedOf(m.printable_area || [], m.printable_height);
      if (!area) continue;
      const known = builtin.get(name), id = known?.id || `${vendor}/${name}`;
      const short = known ? PRINTERS[id].short : name.replace(/( 0\.4)? nozzle$/i, '').replace(/[\\/]/g, ' ');
      shorts.add(short);
      list.push({ id, vendor, label: known ? PRINTERS[id].label : name });
      if (known) continue;
      PRINTERS[id] = {
        id, vendor, label: name, machine: name, short, dir, data: m, ...area, nozzle: Number(first(m.nozzle_diameter)) || 0.4,
        process: m.default_print_profile || '', filament: first(m.default_filament_profile) || '',
        plate: PLATES[m.default_bed_type] || 'Textured PEI Plate',
      };
    }
  }
  for (const [machine, { id, foreign }] of builtin) {
    const p = PRINTERS[id];
    shorts.add(p.short);
    if (!list.some(x => x.id === id)) list.push({ id, vendor: p.vendor, label: p.label, machine });
    p.foreign = { test: s => foreign.test(s) || (suffixOf(s) !== p.short && shorts.has(suffixOf(s))) };
  }
  return list.map(({ id, vendor, label }) => ({ id, vendor, label })).sort((a, b) => a.vendor.localeCompare(b.vendor) || a.label.localeCompare(b.label, undefined, { numeric: true }));
}

// The shared library's presets a printer can use and doesn't already have its own version of.
async function shared(machine, data, ownNames) {
  const library = await presets(join(VENDORS, LIBRARY), 'filament');
  const have = new Set(ownNames.map(aliasOf));
  return [...library.keys()].filter(name => !have.has(aliasOf(name)) && fits(resolve(name, [library]), machine, data)).sort(byName);
}
export async function libraryFilaments(p, ownNames) {
  await load();
  return shared(p.machine, p.data || {}, ownNames);
}

// Finds the presets, limits and defaults of one printer.
async function details(p) {
  const library = await presets(join(VENDORS, LIBRARY), 'filament');
  const usable = map => [...map.keys()].map(name => ({ name, c: resolve(name, [map, library]) })).filter(x => fits(x.c, p.machine, p.data));
  const process = usable(await presets(p.dir, 'process'));
  const own = usable(await presets(p.dir, 'filament'));
  // the shared library's generics fill in whatever the maker has no preset of its own for
  const extra = p.vendor === LIBRARY ? [] : await shared(p.machine, p.data, own.map(x => x.name));

  const names = list => list.map(x => x.name).sort(byName);
  p.system = { process: names(process), filament: [...names(own), ...extra], library: extra };
  if (!p.system.process.includes(p.process)) p.process = p.system.process.find(n => n.startsWith('0.20mm')) || p.system.process[Math.floor(p.system.process.length / 2)] || '';
  if (!p.system.filament.includes(p.filament)) p.filament = p.system.filament.find(n => /generic pla\b/i.test(n)) || p.system.filament.find(n => /pla/i.test(n)) || p.system.filament[0] || '';

  // the maker's own presets show what the hardware takes; a PLA-only set doesn't prove a low limit, hence the floors
  const top = (keys, floor, cap, add, unknown) => {
    const found = own.flatMap(x => keys.map(k => Number(first(x.c[k])))).filter(n => n > 0);
    return found.length ? Math.max(floor, Math.min(cap, Math.max(...found) + add)) : unknown;
  };
  p.max = {
    nozzle: top(['nozzle_temperature'], 250, 350, 10, 280),
    bed: top(['hot_plate_temp', 'textured_plate_temp'], 80, 120, 5, 110),
    flow: top(['filament_max_volumetric_speed'], 12, 45, 0, 18),
  };
  const mine = new Set([...p.system.process, ...p.system.filament]);
  p.foreign = { test: s => !!suffixOf(s) && suffixOf(s) !== p.short && suffixOf(s) !== 'System' && !mine.has(s.replace(/\.json$/, '')) };
}

const pending = new Map();
// Call before using a printer on the server: makes printerOf(id) know it completely.
export async function use(id) {
  await load();
  const p = Object.hasOwn(PRINTERS, id) ? PRINTERS[id] : null;
  if (!p || p.profiles || p.system) return p;
  if (!pending.has(id)) pending.set(id, details(p).finally(() => pending.delete(id)));
  await pending.get(id);
  return p;
}

// what the browser needs to know about a printer
export async function describe(id) {
  const p = await use(id);
  if (!p) throw new Error('unknown printer');
  if (p.profiles) return { id };
  const { vendor, label, machine, short, bed, center, nozzle, process, filament, plate, max, system } = p;
  return { id, vendor, label, machine, short, bed, center, nozzle, process, filament, plate, max, system };
}
