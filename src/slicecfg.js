// Slicer settings model: the real OrcaSlicer option set (schema generated from its source) with
// the selected profiles' values as the base and the user's edits stored as overrides.
// Quick settings in the sidebar and the full editor are two views over the same store.
const KINDS = ['process', 'filament', 'machine'];
const LS = 'j3d-ov';
let schema = null, base = { process: {}, filament: {}, machine: {} };
let model, key, ov, loads = 0;

// Each printer keeps its own edits, so one printer's G-code or speeds are never applied to another.
export function setModel(id) {
  model = id || 'ad5x';
  key = model === 'ad5x' ? LS : `${LS}-${model}`;
  base = { process: {}, filament: {}, machine: {} };
  ov = { process: {}, filament: {}, machine: {} };
  try { ov = { ...ov, ...JSON.parse(localStorage.getItem(key) || '{}') }; } catch { /* start clean */ }
}
try { setModel(JSON.parse(localStorage.getItem('j3d-settings') || '{}')['pr-model']); } catch { setModel(); }

const listeners = new Set();
const emit = () => { localStorage.setItem(key, JSON.stringify(ov)); listeners.forEach(f => f()); };
export const onChange = f => { listeners.add(f); return () => listeners.delete(f); };

export const opt = key => schema?.opts[key];
export const tabs = kind => schema?.tabs[kind] || [];
export const has = (kind, key) => key in base[kind];
export const isText = key => /gcode|notes$/.test(key);
export const KIND_LABEL = { machine: 'Printer', filament: 'Filament', process: 'Process' };

export async function load(process, filament) {
  const turn = ++loads;
  schema ??= await (await fetch('/api/slicer/schema')).json();
  const forModel = model;
  const q = new URLSearchParams({ model, process, filament });
  const d = await (await fetch('/api/slicer/settings?' + q)).json();
  // the printer was switched, or other profiles were picked, while loading
  if (forModel !== model || turn !== loads) return;
  if (d.error) throw new Error(d.error);
  base = d;
  // edits made on top of one profile don't carry over to another
  const names = { process, filament };
  for (const kind of ['process', 'filament']) if (ov.names?.[kind] && ov.names[kind] !== names[kind]) ov[kind] = {};
  ov.names = names;
  emit();
}
export const ready = () => !!schema && Object.keys(base.process).length > 0;
const profileValues = kind => base[kind];
export { profileValues as base };

export const value = (kind, key) => (key in ov[kind] ? ov[kind][key] : base[kind][key]) ?? '';
export const isMod = (kind, key) => key in ov[kind];
export const modCount = kind => Object.keys(kind ? ov[kind] : { ...ov.process, ...ov.filament, ...ov.machine }).length;
export const modKeys = kind => Object.keys(ov[kind]);

export function reset(kind, keys) {
  for (const k of keys || Object.keys(ov[kind])) delete ov[kind][k];
  emit();
}
export const clearKind = kind => { const n = Object.keys(ov[kind]).length; if (n) reset(kind); return n; };

// "key = value" lines the slicer bridge understands (line breaks of G-code are written as \n)
export const text = kind => Object.entries(ov[kind]).map(([k, v]) => `${k} = ${String(v).replace(/\n/g, '\\n')}`).join('\n');

// Checks a user/AI value against the option definition. Returns the value in Orca's format or throws.
export function normalize(kind, key, raw) {
  const o = opt(key), s = String(raw ?? '').trim();
  if (!o || !has(kind, key)) throw new Error('unknown setting');
  const t = o.type;
  const each = f => s.split(',').map(x => f(x.trim())).join(',');
  const num = (x, int) => {
    if (!/^-?\d+(\.\d+)?$/.test(x) || (int && !/^-?\d+$/.test(x))) throw new Error(`"${x}" is not a ${int ? 'whole ' : ''}number`);
    const n = Number(x);
    if (o.min !== undefined && n < o.min) throw new Error(`minimum is ${o.min}`);
    if (o.max !== undefined && o.max > (o.min ?? 0) && n > o.max) throw new Error(`maximum is ${o.max}`);
    return x;
  };
  if (o.enum) {
    const vals = o.enum.map(e => e[0]);
    if (!vals.includes(s)) throw new Error(`choose one of: ${vals.join(', ')}`);
    return s;
  }
  switch (t) {
    case 'coBool': case 'coBools': return each(x => { if (!/^(0|1|true|false)$/i.test(x)) throw new Error('use 0 or 1'); return /^(1|true)$/i.test(x) ? '1' : '0'; });
    case 'coInt': case 'coInts': return each(x => num(x, true));
    case 'coFloat': case 'coFloats': return each(x => num(x, false));
    case 'coPercent': case 'coPercents': return each(x => { const m = /^(\d+(\.\d+)?)%?$/.exec(x); if (!m) throw new Error('use a percentage'); return m[1] + '%'; });
    case 'coFloatOrPercent': case 'coFloatsOrPercents': return each(x => { if (!/^-?\d+(\.\d+)?%?$/.test(x)) throw new Error('use a number or percentage'); return x; });
    default: return isText(key) ? s.replace(/\r/g, '').replace(/\\n/g, '\n') : s;
  }
}

export function set(kind, key, raw, quiet) {
  const s = String(raw ?? '').trim();
  if (s === '') { delete ov[kind][key]; if (!quiet) emit(); return; }
  const v = normalize(kind, key, raw);
  if (v === String(base[kind][key]).replace(/\\n/g, isText(key) ? '\n' : '\\n')) delete ov[kind][key]; else ov[kind][key] = v;
  if (!quiet) emit();
}

// For the "Fix with AI" feature: applies {process:{k:v}, filament:{…}, machine:{…}}, skipping anything invalid.
export function applyMany(changes) {
  const done = [];
  for (const kind of KINDS) {
    for (const [k, v] of Object.entries(changes?.[kind] || {})) {
      if (/gcode/.test(k)) continue;
      try { const before = value(kind, k); set(kind, k, v === null ? '' : v, true); if (value(kind, k) !== before) done.push(`${k} → ${String(value(kind, k))}`); } catch { /* ignore bad values */ }
    }
  }
  emit();
  return done;
}

// ---------- row widgets (shared by the quick panel and the full editor) ----------
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; };
const show = (kind, key) => { const v = String(value(kind, key)); return isText(key) ? v.replace(/\\n/g, '\n') : (v === 'nil' ? '' : v); };

export function control(kind, key, { also = [], ui } = {}) {
  const o = opt(key) || {}, keys = [key, ...also.filter(k => has(kind, k))];
  const wrap = el('span', 'cfg-ctl');
  let input, getter, setter;
  const bool = o.type === 'coBool' || (o.type === 'coBools' && !String(value(kind, key)).includes(','));
  if (o.enum) {
    input = el('select');
    for (const [v, l] of o.enum) input.add(new Option(l, v));
  } else if (bool) {
    input = el('input'); input.type = 'checkbox';
  } else if (ui === 'range') {
    input = el('input'); input.type = 'range'; input.min = 0; input.max = 100; input.step = 5;
    const out = el('b', 'val');
    wrap.append(input, out);
    input.addEventListener('input', () => { out.textContent = input.value + '%'; });
    input._out = out;
  } else if (o.multiline || isText(key)) {
    input = el('textarea'); input.rows = 4; input.spellcheck = false; input.className = 'mono';
  } else {
    input = el('input'); input.type = 'text'; input.spellcheck = false;
    if (/Int|Float|Percent/.test(o.type || '')) input.inputMode = 'decimal';
  }
  if (ui === 'range') { getter = () => input.value + '%'; setter = v => { input.value = parseFloat(v) || 0; input._out.textContent = input.value + '%'; }; }
  else if (bool) { getter = () => (input.checked ? '1' : '0'); setter = v => { input.checked = /^(1|true)/i.test(String(v)); }; }
  else { getter = () => input.value; setter = v => { if (o.enum && ![...input.options].some(x => x.value === String(v))) input.add(new Option(String(v), String(v))); input.value = v; }; }
  if (!wrap.contains(input)) wrap.append(input);
  const unit = o.sidetext && !bool && !o.enum ? el('span', 'unit', o.sidetext) : null;
  if (unit) wrap.append(unit);
  if (o.min !== undefined && input.type === 'text') input.placeholder = String(o.min);

  const commit = () => {
    try {
      for (const k of keys) set(kind, k, getter(), true);
      emit();
      input.classList.remove('bad'); input.title = '';
    } catch (e) { input.classList.add('bad'); input.title = e.message; input.focus(); }
  };
  input.addEventListener('change', commit);
  const sync = () => { if (document.activeElement !== input || bool || o.enum) { setter(show(kind, key)); } input.classList.remove('bad'); };
  sync();
  return { el: wrap, input, sync, keys };
}

export function row(kind, key, opts = {}) {
  const o = opt(key) || {};
  const r = el('div', 'cfg-row' + (opts.compact ? ' compact' : ''));
  r.dataset.key = key;
  const name = el('div', 'cfg-name');
  const label = el('span', 'cfg-label', opts.label || o.label || key.replace(/_/g, ' '));
  name.append(label);
  if (!opts.compact && o.tooltip) name.append(el('small', 'cfg-tip', o.tooltip));
  if (!opts.compact) name.append(el('code', 'cfg-key', key));
  r.title = (o.tooltip ? o.tooltip + '\n\n' : '') + key;
  const ctl = control(kind, key, opts);
  const rs = el('button', 'icon sm cfg-reset', '↺');
  rs.title = 'Reset to profile value';
  rs.onclick = () => reset(kind, ctl.keys);
  r.append(name, ctl.el, rs);
  const sync = () => {
    ctl.sync();
    const m = ctl.keys.some(k => isMod(kind, k));
    r.classList.toggle('mod', m); rs.style.visibility = m ? 'visible' : 'hidden';
    if (opts.showIf) r.hidden = !opts.showIf();
  };
  r._sync = sync;
  sync();
  return r;
}

// Re-syncs every live row after any change (profile load, reset, edit elsewhere).
onChange(() => document.querySelectorAll('.cfg-row').forEach(r => r._sync?.()));
