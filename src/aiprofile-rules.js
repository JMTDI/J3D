// What the AI may change in a print profile, and how far. No G-code and no printer settings.
// base = the selected profile's values, anchor = the printer's official default profile (stops speeds creeping up).
const num = (min, max) => ({ min, max });
const whole = (min, max) => ({ min, max, int: true });
const choice = (...choices) => ({ choices });
const BOOL = { choices: ['0', '1'] };
const first = v => parseFloat(String(v).split(',')[0]);
const speed = (factor = 1.25) => ({ min: 10, max: ({ base, anchor }) => Math.round(factor * Math.min(base, anchor || base)) });
const accel = { min: 500, max: ({ base, anchor }) => Math.min(base, anchor || base), int: true };

// What each material can be printed at; the printer's own maximum still applies.
const MATERIALS = {
  PLA: { nozzle: [185, 235], bed: [30, 65] },
  PETG: { nozzle: [220, 260], bed: [60, 90] },
  TPU: { nozzle: [200, 250], bed: [25, 60] },
  ABS: { nozzle: [230, 270], bed: [80, 110] },
  ASA: { nozzle: [235, 280], bed: [80, 110] },
  PA: { nozzle: [240, 300], bed: [50, 110] },
  PC: { nozzle: [250, 300], bed: [90, 110] },
};

export function materialOf(name) {
  const s = String(name || '').toUpperCase();
  const found = [['PETG', /PETG|PCTG/], ['PLA', /PLA(?!SH|ST|TT)/], ['TPU', /TPU|TPE/], ['ASA', /\bASA\b/], ['ABS', /\bABS\b/], ['PA', /\bPA(\d+|HT)?(-[CG]F)?\b|NYLON/], ['PC', /\bPC\b/]]
    .find(([, re]) => re.test(s));
  return found?.[0] || '';
}

const plain = s => s.replace(/\s*@.*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
// the same words in any order, with or without the material: "Sunlu Silk PLA" is "Sunlu PLA Silk"
const sameFilament = (a, b) => {
  const key = s => plain(s).split(' ').filter(w => w !== materialOf(s).toLowerCase()).sort().join(' ');
  return key(a) === key(b) && (!materialOf(a) || !materialOf(b) || materialOf(a) === materialOf(b));
};

export function splitFilament(name) {
  const words = name.replace(/\s*@.*$/, '').split(/\s+/).filter(Boolean);
  const material = materialOf(name), brand = words[0] && !materialOf(words[0]) ? words.shift() : '';
  return { brand, material, kind: words.filter(w => w.toUpperCase() !== material).join(' ') };
}

// "Sunlu" + "PLA" + "Silk" → "Sunlu Silk PLA"; a kind like "PLA+" or "PETG-CF" already names the material
export const joinFilament = (brand, material, kind) =>
  [brand, kind, materialOf(kind) ? '' : material].map(s => s.trim()).filter(Boolean).join(' ').slice(0, 60);

// The preset to build a named filament on: the same filament if there is one, else the printer's generic one of that material.
export function baseFilament(names, wanted, selected, stock, kind) {
  if (sameFilament(selected, wanted)) return selected;
  const same = names.find(n => sameFilament(n, wanted));
  if (same) return same;
  // kind: the material when the name doesn't say it, as in many OrcaSlicer filament names
  const material = materialOf(wanted) || kind;
  if (!material) return '';
  const variants = [/-CF\b|\bCF\b/i, /silk/i, /matte/i, /\b85A\b/i];
  const score = n => {
    let s = 0;
    for (const v of variants) s += v.test(n) === v.test(wanted) ? 0 : -10;
    // the maker's own presets are a safer start than whatever was imported
    if (stock?.(n)) s += 5;
    if (/^generic/i.test(n)) s += 3;
    if (/ basic\b/i.test(n)) s += 2;
    if (plain(n).endsWith(material.toLowerCase())) s += 1;
    return s;
  };
  return names.filter(n => materialOf(n) === material).sort((a, b) => score(b) - score(a))[0] || '';
}

const WARPS = /ABS|ASA|PA|PC/;
const fan = { min: 0, max: ({ base, material }) => (WARPS.test(material) ? Math.max(base, 40) : 100), int: true };
const nozzle = {
  min: ({ window, base }) => window?.nozzle[0] ?? base - 10,
  // foaming filaments need extra heat to expand
  max: ({ window, base, caps, foams }) => Math.min((window?.nozzle[1] ?? base + 10) + (foams ? 25 : 0), caps?.nozzle ?? 300), int: true,
};
const FOAMING = /\baero\b|\bLW\b|light ?weight/i;

export const RULES = {
  process: {
    layer_height: { min: ({ diameter }) => +(diameter * 0.2).toFixed(2), max: ({ diameter }) => +(diameter * 0.7).toFixed(2) },
    initial_layer_print_height: { min: ({ diameter }) => +(diameter * 0.4).toFixed(2), max: ({ diameter }) => +(diameter * 0.75).toFixed(2) },
    wall_loops: whole(1, 8), wall_generator: choice('classic', 'arachne'),
    top_shell_layers: whole(0, 12), bottom_shell_layers: whole(2, 10),
    sparse_infill_density: { min: 0, max: 100, int: true, percent: true },
    sparse_infill_pattern: choice('grid', 'gyroid', 'cubic', 'adaptivecubic', 'honeycomb', 'lightning', 'rectilinear', 'triangles', 'crosshatch', 'concentric'),
    seam_position: choice('nearest', 'aligned', 'back', 'random'),
    ironing_type: choice('no ironing', 'top', 'topmost', 'solid'),
    fuzzy_skin: choice('none', 'external', 'all'), fuzzy_skin_thickness: num(0.1, 0.5),
    spiral_mode: BOOL, enable_support: BOOL, support_type: choice('normal(auto)', 'tree(auto)'),
    brim_type: choice('auto_brim', 'outer_only', 'outer_and_inner', 'no_brim'), brim_width: num(0, 15),
    elefant_foot_compensation: num(0, 0.3), xy_hole_compensation: num(-0.1, 0.2),
    outer_wall_speed: speed(), inner_wall_speed: speed(), sparse_infill_speed: speed(), internal_solid_infill_speed: speed(),
    top_surface_speed: speed(), gap_infill_speed: speed(), bridge_speed: speed(), initial_layer_speed: speed(1),
    default_acceleration: accel, outer_wall_acceleration: accel,
  },
  filament: {
    nozzle_temperature: nozzle, nozzle_temperature_initial_layer: nozzle,
    // one value for whichever build plate is in use
    bed_temperature: {
      min: ({ window, base }) => window?.bed[0] ?? base - 10,
      max: ({ window, base, caps }) => Math.min(window?.bed[1] ?? base + 10, caps?.bed ?? 100), int: true,
    },
    fan_min_speed: fan, fan_max_speed: fan, overhang_fan_speed: fan,
    close_fan_the_first_x_layers: whole(1, 5),
    slow_down_layer_time: whole(2, 30),
    // foamed filament expands, so it is fed far less
    filament_flow_ratio: { min: ({ foams }) => (foams ? 0.4 : 0.9), max: 1.05 },
    // never far above what the preset was made for, nor above what the hotend can melt
    filament_max_volumetric_speed: { min: 1, max: ({ base, caps }) => Math.min(Math.round(base * 15) / 10, caps?.flow ?? base) },
    // bowden printers retract several millimetres, direct-drive ones very little
    filament_retraction_length: { min: ({ base }) => (base > 2.5 ? 1 : 0.2), max: ({ base }) => (base > 2.5 ? Math.min(8, base + 2) : 2) },
    filament_retraction_speed: whole(15, 60),
    pressure_advance: num(0, 0.1),
  },
};

// filament settings that are "nil" until set, and the printer setting used meanwhile
const FROM_PRINTER = { filament_retraction_length: 'retraction_length', filament_retraction_speed: 'retraction_speed' };

export const PLATE_KEYS = ['cool_plate_temp', 'textured_cool_plate_temp', 'eng_plate_temp', 'hot_plate_temp', 'textured_plate_temp', 'supertack_plate_temp']
  .flatMap(k => [k, k + '_initial_layer']);
// presets for hot materials leave the cool plate at 0 (not usable), so their PEI plate value counts
const PLATE_SOURCE = { 'Textured PEI Plate': 'textured_plate_temp', 'High Temp Plate': 'hot_plate_temp', 'Engineering Plate': 'eng_plate_temp' };
const sourceKey = (key, filament, plate) => {
  if (key !== 'bed_temperature') return key;
  const own = PLATE_SOURCE[plate] || 'cool_plate_temp';
  return first(filament[own]) ? own : 'textured_plate_temp';
};

// The allowed range of every setting the profile actually has: [{kind, key, current, min, max} | {…, choices}]
export function limits(base, anchor, { material, caps, name, nozzle = 0.4, plate } = {}) {
  const out = [];
  const type = material || materialOf(base.filament.filament_type);
  const facts = { material: type, window: MATERIALS[type], caps, foams: FOAMING.test(name || ''), diameter: nozzle };
  for (const [kind, rules] of Object.entries(RULES)) {
    for (const [key, r] of Object.entries(rules)) {
      if (key === 'pressure_advance' && String(base.filament.enable_pressure_advance).split(',')[0] !== '1') continue;
      const source = sourceKey(key, base.filament, plate);
      let raw = base[kind][source];
      if (raw === 'nil') raw = base.machine?.[FROM_PRINTER[key]];
      if (raw === undefined || raw === 'nil') continue;
      if (r.choices) { out.push({ kind, key, current: String(raw), choices: r.choices }); continue; }
      const current = first(raw), at = { ...facts, base: current, anchor: first(anchor?.[kind]?.[source]) };
      if (!Number.isFinite(current)) continue;
      const bound = b => (typeof b === 'function' ? b(at) : b);
      // never force a change on a value the profile itself already uses
      out.push({ kind, key, current, min: Math.min(bound(r.min), current), max: Math.max(bound(r.max), current), int: r.int, percent: r.percent });
    }
  }
  return out;
}

// Keeps only allowed settings, pulls numbers back into range and reports what it had to limit.
export function guard(proposal, allowed) {
  const out = { process: {}, filament: {} }, notes = [];
  for (const kind of Object.keys(out)) {
    for (const [key, raw] of Object.entries(proposal?.[kind] || {})) {
      const a = allowed.find(x => x.kind === kind && x.key === key);
      if (!a) { notes.push(`skipped ${key} (not adjustable)`); continue; }
      let v = String(raw).trim();
      if (a.choices) {
        if (a.choices === BOOL.choices) v = /^(1|true)$/i.test(v) ? '1' : '0';
        if (!a.choices.includes(v)) { notes.push(`skipped ${key} (unknown value "${v}")`); continue; }
        if (v !== a.current) out[kind][key] = v;
        continue;
      }
      let n = parseFloat(v);
      if (!Number.isFinite(n)) { notes.push(`skipped ${key} (not a number)`); continue; }
      const held = Math.min(a.max, Math.max(a.min, n));
      n = a.int ? Math.round(held) : Math.round(held * 1000) / 1000;
      if (held !== parseFloat(v)) notes.push(`${key} limited to ${n}`);
      if (n !== a.current) out[kind][key] = n + (a.percent ? '%' : '');
    }
  }
  const p = out.process, f = out.filament;
  const now = (kind, key) => out[kind][key] ?? allowed.find(x => x.kind === kind && x.key === key)?.current;
  // vase mode only slices with a single wall and nothing inside it, but it still needs a solid bottom
  if (now('process', 'spiral_mode') === '1') {
    Object.assign(p, { wall_loops: '1', top_shell_layers: '0', sparse_infill_density: '0%', enable_support: '0' });
    if (!(parseInt(now('process', 'bottom_shell_layers'), 10) >= 3)) p.bottom_shell_layers = '3';
  }
  if (parseFloat(now('filament', 'fan_min_speed')) > parseFloat(now('filament', 'fan_max_speed'))) f.fan_min_speed = String(now('filament', 'fan_max_speed'));
  for (const kind of Object.keys(out)) {
    for (const [k, v] of Object.entries(out[kind])) {
      const was = allowed.find(a => a.kind === kind && a.key === k);
      if (was && String(v).replace('%', '') === String(was.current).replace('%', '')) delete out[kind][k];
      else out[kind][k] = String(v);
    }
  }
  if (f.bed_temperature !== undefined) {
    for (const k of PLATE_KEYS) f[k] = f.bed_temperature;
    delete f.bed_temperature;
  }
  return { ...out, notes };
}
