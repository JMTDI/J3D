// Full OrcaSlicer-style settings editor (Printer / Filament / Process tabs, pages, groups, search, modes)
// and the compact "Quick settings" list in the Prepare sidebar.
import * as cfg from './slicecfg.js';
import { printerOf } from './printers.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; };

let kind = 'process', page = null, mode = +(localStorage.getItem('j3d-oe-mode') ?? 1);
const HIDDEN_PAGES = new Set(['Dependencies']);

const visible = (k, key) => cfg.has(k, key) && (cfg.opt(key)?.mode ?? 1) <= mode;
const pagesOf = k => cfg.tabs(k).filter(p => !HIDDEN_PAGES.has(p.page));

function profileLabel() {
  const name = { process: $('sl-process')?.value, filament: $('sl-filament')?.value, machine: printerOf($('pr-model')?.value).machine }[kind];
  $('oe-profile').textContent = name || '';
}

function badge(k, pg) {
  return pg.groups.reduce((n, g) => n + g.keys.filter(x => cfg.isMod(k, x)).length, 0);
}

function renderNav() {
  const nav = $('oe-nav');
  nav.replaceChildren();
  for (const t of ['machine', 'filament', 'process']) {
    $('oe-t-' + t).classList.toggle('active', t === kind);
    const n = cfg.modCount(t);
    $('oe-t-' + t).dataset.n = n || '';
  }
  for (const pg of pagesOf(kind)) {
    const shown = pg.groups.some(g => g.keys.some(k => visible(kind, k)));
    if (!shown) continue;
    const b = el('button', 'oe-page' + (pg === page ? ' active' : ''), pg.page);
    const n = badge(kind, pg);
    if (n) b.append(el('i', 'oe-n', String(n)));
    b.onclick = () => { page = pg; $('oe-search').value = ''; render(); };
    nav.append(b);
  }
}

function group(title, keys, k, crumb) {
  const g = el('section', 'oe-group');
  if (title || crumb) {
    const h = el('h4', '', title || '');
    if (crumb) h.prepend(el('span', 'oe-crumb', crumb + ' › '));
    g.append(h);
  }
  for (const key of keys) g.append(cfg.row(k, key));
  return g;
}

function render() {
  const body = $('oe-body');
  const q = $('oe-search').value.trim().toLowerCase();
  const modOnly = $('oe-mod').checked;
  body.replaceChildren();
  profileLabel();
  if (!cfg.ready()) { body.append(el('div', 'muted pad', 'Loading settings from OrcaSlicer…')); return; }
  const pages = pagesOf(kind);
  if (!pages.includes(page)) page = pages.find(p => p.groups.some(g => g.keys.some(k => visible(kind, k)))) || pages[0];
  renderNav();
  $('oe-nav').classList.toggle('dim', !!q);
  if (q) {
    let n = 0;
    const matches = (k, key, grp) => {
      const o = cfg.opt(key) || {};
      return (visible(k, key)) && (!modOnly || cfg.isMod(k, key)) &&
        (`${o.label || ''} ${key} ${key.replace(/_/g, ' ')} ${grp} ${o.tooltip || ''}`.toLowerCase().includes(q) || String(cfg.value(k, key)).toLowerCase() === q);
    };
    for (const k of ['process', 'filament', 'machine']) {
      for (const pg of pagesOf(k)) for (const g of pg.groups) {
        const keys = g.keys.filter(x => matches(k, x, `${pg.page} ${g.name}`));
        if (!keys.length || n > 150) continue;
        n += keys.length;
        body.append(group(g.name, keys, k, `${cfg.KIND_LABEL[k]} › ${pg.page}`));
      }
    }
    if (!n) body.append(el('div', 'muted pad', `No setting matches “${q}”${mode < 2 ? ' — try Expert mode to include developer options' : ''}.`));
    return;
  }
  if (!page) return;
  body.append(el('h3', 'oe-title', `${cfg.KIND_LABEL[kind]} › ${page.page}`));
  for (const g of page.groups) {
    const keys = g.keys.filter(k => visible(kind, k) && (!modOnly || cfg.isMod(kind, k)));
    if (keys.length) body.append(group(g.name, keys, kind));
  }
  if (!body.querySelector('.cfg-row')) body.append(el('div', 'muted pad', modOnly ? 'Nothing modified on this page.' : 'No settings at this level — switch to Advanced or Expert.'));
  body.scrollTop = 0;
}

export async function open(k = 'process') {
  kind = k;
  $('oe-dlg').showModal();
  document.querySelectorAll('#oe-mode button').forEach(b => b.classList.toggle('active', +b.dataset.m === mode));
  render();
  if (!cfg.ready()) {
    try { await cfg.load($('sl-process').value, $('sl-filament').value); render(); }
    catch (e) { $('oe-body').textContent = 'Could not load settings: ' + e.message; }
  }
}

// ----- quick settings (sidebar) -----
const QUICK = [
  { kind: 'process', keys: ['layer_height'], label: 'Layer height' },
  { kind: 'process', keys: ['wall_loops'], label: 'Walls' },
  { kind: 'process', keys: ['top_shell_layers'], label: 'Top layers' },
  { kind: 'process', keys: ['bottom_shell_layers'], label: 'Bottom layers' },
  { kind: 'process', keys: ['sparse_infill_density'], label: 'Infill', ui: 'range' },
  { kind: 'process', keys: ['sparse_infill_pattern'], label: 'Infill pattern' },
  { kind: 'process', keys: ['enable_support'], label: 'Supports' },
  { kind: 'process', keys: ['support_type'], label: 'Support type', showIf: () => /^(1|true)$/.test(String(cfg.value('process', 'enable_support'))) },
  { kind: 'process', keys: ['brim_type'], label: 'Brim' },
  { kind: 'process', keys: ['outer_wall_speed'], label: 'Wall speed' },
  { kind: 'filament', keys: ['nozzle_temperature'], also: ['nozzle_temperature_initial_layer'], label: 'Nozzle temperature' },
  { kind: 'filament', keys: ['hot_plate_temp'], also: ['hot_plate_temp_initial_layer', 'textured_plate_temp', 'textured_plate_temp_initial_layer', 'cool_plate_temp', 'cool_plate_temp_initial_layer', 'eng_plate_temp', 'eng_plate_temp_initial_layer'], label: 'Bed temperature' },
];

export function renderQuick() {
  const box = $('quick');
  box.replaceChildren();
  if (!cfg.ready()) { box.append(el('div', 'muted', 'Loading profile values…')); return; }
  for (const q of QUICK) {
    if (!cfg.has(q.kind, q.keys[0])) continue;
    box.append(cfg.row(q.kind, q.keys[0], { compact: true, label: q.label, also: q.also, ui: q.ui, showIf: q.showIf }));
  }
  summary();
}

function summary() {
  const n = cfg.modCount();
  $('quick-mod').textContent = n ? `${n} edited setting${n === 1 ? '' : 's'}` : 'Using profile values';
  $('quick-reset').hidden = !n;
}

export function init() {
  cfg.onChange(() => {
    if ($('oe-dlg').open) renderNav();
    summary();
  });
  for (const t of ['machine', 'filament', 'process']) $('oe-t-' + t).onclick = () => { kind = t; page = null; $('oe-search').value = ''; render(); };
  $('oe-search').oninput = render;
  $('oe-mod').onchange = render;
  $('oe-close').onclick = () => $('oe-dlg').close();
  $('oe-mode').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    mode = +b.dataset.m; localStorage.setItem('j3d-oe-mode', mode);
    document.querySelectorAll('#oe-mode button').forEach(x => x.classList.toggle('active', x === b));
    render();
  };
  $('oe-reset').onclick = () => {
    const n = cfg.modCount(kind);
    if (n && confirm(`Reset ${n} edited ${cfg.KIND_LABEL[kind]} setting${n === 1 ? '' : 's'} to the profile values?`)) cfg.reset(kind);
    render();
  };
  $('quick-reset').onclick = () => { if (confirm('Reset all edited settings to the profile values?')) for (const k of ['process', 'filament', 'machine']) cfg.reset(k); };
  $('open-process-settings').onclick = $('open-all').onclick = () => open('process');
  $('open-fil-settings').onclick = () => open('filament');
  $('open-printer-settings').onclick = () => open('machine');
}
