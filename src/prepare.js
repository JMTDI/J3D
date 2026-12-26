// Orca-style Prepare workspace: slice with the local OrcaSlicer, preview layers, send to the printer.
import * as THREE from 'three';
import * as aiprofile from './aiprofile.js';
import * as slicefix from './slicefix.js';
import * as printlog from './printlog.js';
import { autoName, download, sendFlashforge, sendToPrinter, slicePlate, slicerInfo } from './print.js';
import * as orca from './orca.js';
import * as plates from './plates.js';
import * as layerevents from './layerevents.js';
import * as calibrate from './calibrate.js';
import * as photo from './photo.js';
import * as checks from './checks.js';
import * as cfg from './slicecfg.js';
import * as cfgedit from './cfgedit.js';
import { TYPE_COLORS, gcodeStats, parseGcode } from './gcode.js';
import { printerOf } from './printers.js';
import { pickFile } from './pick.js';
import { assignHelpers, boxOf, units } from './parts.js';

const $ = id => document.getElementById(id);
let sliceSlots = [1], ctx, gcode = null, name = 'j3d-model.gcode', preview = null, layerEnd = [], layerZ = [], used = new Set();
// which printer model the G-code was made for, and whose profile lists are on screen
let slicedFor = '', listed = null, loads = 0, sliceId = '', slicedSig = '', slicing = false;
// the 3MF of a plate that was left after slicing it, since the server only keeps the latest one
let pkg = null;
// the server only hands out the 3MF of exactly this slice (another device may have sliced since)
const fetch3mf = () => fetch('/api/slice/last3mf?' + new URLSearchParams({ id: sliceId }));
const last3mf = async () => {
  // both taken now: another plate may be on screen when the answer comes
  const spare = pkg, r = await fetch3mf(), kept = !r.ok && spare && await spare;
  return kept ? new Response(kept) : r;
};
export const listedFor = () => listed;

export const hasSlice = () => !!gcode;
export const isSlicing = () => slicing;

function setStale(stale) {
  $('vp-stale').textContent = gcode && stale ? 'Warning: model changed — re-slice' : '';
}
export const markStale = () => { plates.bump(); setStale(true); };
// profiles rewritten since the page loaded (imported again, re-calibrated): slices made with the old one are outdated
const revised = new Map();
function rewritten(names) {
  for (const n of names) revised.set(n, (revised.get(n) || 0) + 1);
  if (gcode) setStale(signature() !== slicedSig);
}
// what was sliced: the plate and what is on it, and every setting and profile that goes into a slice
const signature = () => {
  const p = params();
  return JSON.stringify([plates.currentId(), plates.rev(), plates.key(), p, [p.process, ...p.filaments.split('|')].map(n => revised.get(n) || 0)]);
};

// With OrcaSlicer's library a filament list holds hundreds, so it is grouped.
function fill(sel, items, saved, { library = [], yours = [] } = {}) {
  sel.innerHTML = '';
  const shared = new Set(library), mine = new Set(yours);
  const groups = !shared.size ? [['', () => true]] : [['Your profiles', n => mine.has(n)], ['This printer', n => !mine.has(n) && !shared.has(n)], ['OrcaSlicer filament library', n => !mine.has(n) && shared.has(n)]];
  for (const [label, belongs] of groups) {
    const names = items.filter(belongs);
    if (!names.length) continue;
    const box = label ? sel.appendChild(Object.assign(document.createElement('optgroup'), { label })) : sel;
    for (const n of names) box.appendChild(new Option(n, n));
  }
  if (saved && items.includes(saved)) sel.value = saved;
}
const filamentGroups = info => ({ library: info.libraryFilaments, yours: info.userFilaments });

// Re-reads the profile lists after an import or removal, keeping the current choices where they still exist.
async function refreshProfiles(select = {}) {
  const info = await slicerInfo(ctx.cfg().model);
  const sels = [['process', $('sl-process')], ['filament', $('sl-filament')], ...[2, 3, 4].map(i => ['filament', slotSel(i)])];
  for (const [kind, sel] of sels) {
    if (!sel) continue;
    const keep = select[kind] && sel.id === (kind === 'process' ? 'sl-process' : 'sl-filament') ? select[kind] : sel.value;
    const items = kind === 'process' ? info.processes : info.filaments;
    // a removed profile falls back to the printer's usual one, not to whatever is first in the list
    fill(sel, items, items.includes(keep) ? keep : printerOf(ctx.cfg().model)[kind], kind === 'process' ? {} : filamentGroups(info));
  }
  for (const [kind, sel] of [['process', $('sl-process')], ['filament', $('sl-filament')]]) {
    $('rm-' + kind).hidden = !(kind === 'process' ? info.userProcesses : info.userFilaments).includes(sel.value);
  }
  return info;
}

function importProfilesDialog() {
  pickFile('.json,.zip,.orca_filament,.orca_printer,.orca_process,.bbsflmt,.bbscfg', async files => {
    const added = [], skipped = [];
    for (const f of files) {
      const r = await fetch('/api/profiles/import', { method: 'POST', body: await f.arrayBuffer() }).then(r => r.json()).catch(e => ({ error: e.message }));
      if (r.error) skipped.push(`${f.name}: ${r.error}`); else { added.push(...r.added); skipped.push(...r.skipped); }
    }
    const pick = {};
    for (const a of added) pick[a.kind] = a.name;
    const info = await refreshProfiles(pick);
    $('slice-msg').textContent = added.length ? `Imported ${added.length} profile${added.length === 1 ? '' : 's'}: ${added.map(a => a.name).join(', ')}.` : 'Nothing imported.';
    const hidden = added.filter(a => !(a.kind === 'process' ? info.processes : info.filaments).includes(a.name));
    if (hidden.length) $('slice-msg').textContent += ` Not listed for the ${printerOf(ctx.cfg().model).label}, because they were made for another printer: ${hidden.map(a => a.name).join(', ')}. Change Settings → Printer model to use them.`;
    if (skipped.length) $('slice-msg').textContent += ' Skipped: ' + skipped.join('; ');
    rewritten(added.map(a => a.name));
    saveAfterPick();
    await reloadCfg();
  }, true);
}
const saveAfterPick = () => ctx.saveSettings?.();

// Selects freshly created profiles ({process: name, filament: name}). `wrote`: the settings written into each, when
// the profile may have had them edited.
async function useProfiles(saved, wrote = {}) {
  for (const [kind, name] of Object.entries(saved)) cfg.forget(kind, name, wrote[kind]);
  rewritten(Object.values(saved));
  await refreshProfiles(saved);
  for (const kind of Object.keys(saved)) await profileChanged(kind);
  saveAfterPick();
}

function showPreview(on) {
  $('vp-model').classList.toggle('active', !on);
  $('vp-preview').classList.toggle('active', on);
  if (preview) preview.visible = on;
  ctx.meshes.forEach(m => { m.visible = !on; });
  if (on) ctx.gizmo.detach(); else if (ctx.selected() && document.body.dataset.ws === 'prepare') ctx.gizmo.attach(ctx.selected());
  $('layer-ctl').style.display = on && preview ? 'flex' : 'none';
  layerevents.refresh();
}

function setLayer(n) {
  if (!preview) return;
  const i = Math.max(1, Math.min(n, layerEnd.length));
  preview.geometry.setDrawRange(0, layerEnd[i - 1]);
  $('layer-top').textContent = `${i} · ${(layerZ[i - 1] ?? 0).toFixed(2)}`;
  layerevents.layerChanged(i);
}

// Each plate has its own slice: the one on screen is in the variables above, the others are kept here.
const kept = new Map();
const OUTPUTS = ['prep-print', 'prep-send', 'prep-export', 'prep-export3mf'];
function swapSlice(from) {
  const previewing = $('vp-preview').classList.contains('active');
  if (gcode) {
    pkg ||= fetch3mf().then(r => (r.ok ? r.blob() : null)).catch(() => null);
    kept.set(from, { gcode, name, preview, layerEnd, layerZ, used, slicedFor, slicedSig, sliceSlots, sliceId, pkg, layer: $('layer-slider').value, stats: $('stats').innerHTML, legend: $('legend').innerHTML, msg: $('slice-msg').textContent });
  } else kept.delete(from);
  if (preview) ctx.scene.remove(preview);
  const s = kept.get(plates.currentId()) || {};
  kept.delete(plates.currentId());
  ({ gcode = null, name = 'j3d-model.gcode', preview = null, layerEnd = [], layerZ = [], used = new Set(), slicedFor = '', slicedSig = '', sliceSlots = [1], sliceId = '', pkg = null } = s);
  for (const id of OUTPUTS) $(id).disabled = !gcode;
  $('stats').innerHTML = s.stats ?? 'Not sliced yet';
  $('legend').innerHTML = s.legend ?? '';
  if (!slicing) $('slice-msg').textContent = s.msg ?? '';
  $('slice-err').hidden = true;
  if (preview) {
    ctx.scene.add(preview);
    $('layer-slider').max = layerEnd.length;
    $('layer-slider').value = s.layer;
    setLayer(+s.layer);
  }
  setStale(!!gcode && signature() !== slicedSig);
  showPreview(document.body.dataset.ws === 'prepare' && !!gcode && previewing);
}

function buildPreview(text) {
  if (preview) { ctx.scene.remove(preview); preview.geometry.dispose(); preview = null; }
  const p = parseGcode(text, ctx.cfg().center);
  if (!p.pos.length) return false;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(p.pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(p.col, 3));
  preview = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
  preview.frustumCulled = false;
  ctx.scene.add(preview);
  layerEnd = p.layerEnd; layerZ = p.layerZ;
  const s = $('layer-slider');
  s.max = layerEnd.length; s.value = layerEnd.length;
  used = new Set(text.match(/^;TYPE:.*$/gm)?.map(t => t.slice(6).trim()));
  $('legend').innerHTML = [...used].filter(t => Object.hasOwn(TYPE_COLORS, t) && t !== 'Custom').map(t => `<div><i style="background:${TYPE_COLORS[t]}"></i>${t}</div>`).join('');
  setLayer(layerEnd.length);
  return true;
}

const slotSel = i => (i === 1 ? $('sl-filament') : $('sl-filament' + i));
function filamentNames() {
  const top = Math.max(...orca.usedSlots(), ...layerevents.slots(), 1);
  return Array.from({ length: top }, (_, i) => slotSel(i + 1).value || $('sl-filament').value).join('|');
}

const params = () => ({
  model: ctx.cfg().model, process: $('sl-process').value, filament: $('sl-filament').value, filaments: filamentNames(),
  extra: cfg.text('process'), fextra: [cfg.text('filament'), calibrate.filamentExtra()].filter(Boolean).join('\n'), mextra: cfg.text('machine'),
});

// Profile values are the base of every settings control; reload them whenever a profile changes.
async function reloadCfg() {
  try { await cfg.load($('sl-process').value, $('sl-filament').value); cfgedit.renderQuick(); }
  catch (e) { $('quick').textContent = 'Could not read the profile: ' + e.message; }
}
function profileChanged(kind) {
  const n = cfg.select(kind, $('sl-' + kind).value);
  if (n) ctx.toast(`${n} edited ${kind} setting${n === 1 ? ' stays' : 's stay'} with the previous profile`, 4000);
  return reloadCfg();
}

export async function slice() {
  const meshes = ctx.solids(), { cfg, toast } = ctx;
  if (!meshes.length) return toast('Nothing to slice');
  if (slicing) return toast('Already slicing');
  const c = cfg();
  // until they arrive, the lists still hold the previous printer's profiles
  if (listed !== c.printerId) return toast('The printer profiles are still loading — try again in a moment', 5000);
  const box = m => new THREE.Box3().setFromObject(m, true);
  // a part left floating prints in mid-air; one sunk a little on purpose is left alone
  ctx.dropToBed(0.05, 0.5);
  const [bx, by, bz] = c.bed, off = meshes.filter(m => {
    const b = box(m);
    return b.min.x < -bx / 2 - 0.1 || b.max.x > bx / 2 + 0.1 || b.min.z < -by / 2 - 0.1 || b.max.z > by / 2 + 0.1 || b.max.y > bz + 0.1;
  });
  if (off.length) return toast(`${off.length === 1 ? `"${off[0].userData.name}" is` : `${off.length} objects are`} outside the build volume. Move, scale or Auto-arrange first`, 6000);
  ctx.saveSettings();
  $('slice-err').hidden = true;
  const btn = $('slice');
  btn.disabled = true;
  slicing = true;
  const t0 = Date.now();
  const tick = setInterval(() => { $('slice-msg').textContent = `Slicing with OrcaSlicer… ${Math.round((Date.now() - t0) / 1000)} s`; }, 500);
  try {
    const wasPreview = $('vp-preview').classList.contains('active');
    if (wasPreview) showPreview(false);
    const { plate, orphans } = orca.buildPlate();
    if (orphans) toast(`${orphans} region box(es) are not inside any object and were ignored`, 5000);
    // without per-object settings it is all one object, so touching or stacked parts merge just as they are placed
    if (!orca.needsPlate()) plate.objects = [{ name: plate.objects[0].name, volumes: plate.objects.flatMap(o => o.volumes) }];
    plate.events = layerevents.forSlicer();
    // edits made while Orca works must count as changes, so note what is being sliced now
    const sig = signature(), on = plates.currentId(), slots = [...new Set([...(orca.needsPlate() ? orca.usedSlots() : [1]), ...layerevents.slots()])].sort();
    const blob = await slicePlate(plate, params());
    const now = cfg();
    if (now.model !== c.model || now.printerId !== c.printerId) {
      $('slice-msg').textContent = '';
      return toast('You switched printers while slicing — slice again', 5000);
    }
    const text = await blob.text();
    // undo can bring another plate on screen while Orca works
    if (plates.currentId() !== on) {
      $('slice-msg').textContent = '';
      return toast('You switched plates while slicing — slice again', 5000);
    }
    if (!buildPreview(text)) throw new Error('Slicer produced no printable paths');
    pkg = null;
    slicedFor = c.model;
    slicedSig = sig;
    sliceSlots = slots;
    sliceId = blob.sliceId;
    gcode = text;
    name = autoName(ctx.solids(), 'j3d-model') + (plates.count() > 1 ? `-plate${plates.indexOf(on) + 1}` : '') + '.gcode';
    const st = gcodeStats(gcode);
    // never as HTML: imported files can put text of their own into the G-code these values are read from
    $('stats').replaceChildren(...[['Time', st.time], ['Filament', st.grams && `${(+st.grams).toFixed(1)} g · ${(st.mm / 1000).toFixed(2)} m`], ['Layers', st.layers || layerEnd.length]]
      .filter(r => r[1]).map(([label, value]) => {
        const row = Object.assign(document.createElement('div'), { className: 'stat' });
        row.append(Object.assign(document.createElement('span'), { textContent: label }), Object.assign(document.createElement('b'), { textContent: value }));
        return row;
      }));
    const probs = checks.quickProblems();
    $('slice-msg').textContent = `Sliced in ${Math.round((Date.now() - t0) / 1000)} s`;
    if (probs.length) toast('Heads-up: ' + probs[0], 8000);
    for (const id of ['prep-print', 'prep-send', 'prep-export', 'prep-export3mf']) $(id).disabled = false;
    setStale(signature() !== slicedSig);
    showPreview(true);
  } catch (e) {
    $('slice-msg').textContent = '';
    toast('Slice error: ' + e.message, 8000);
    slicefix.show(e.message, { params, solids: ctx.solids, ctx, reslice: slice });
  } finally { clearInterval(tick); btn.disabled = false; slicing = false; }
}

// Old G-code must not reach the printer after the model, a setting or a profile has changed.
function outdated() {
  if (signature() === slicedSig) return false;
  setStale(true);
  ctx.toast('Something changed since slicing — slice again', 5000);
  return true;
}

// Orca-Flashforge sends a .3mf package (G-code, thumbnail, metadata). Try that first and fall back to plain G-code.
async function sendFlashforgeBest({ printer: c, gcode: code, name: base, start, tools }, threeMf) {
  if (threeMf) {
    try {
      const r = await threeMf;
      if (!r.ok) throw new Error('no 3MF');
      const blob = await r.blob(), file = base.replace(/\.gcode$/, '') + '.3mf';
      await sendFlashforge(blob, file, c, { print: start, tools });
      return { kind: '3MF', blob, file };
    } catch (e) { ctx.toast('Printer did not take the 3MF (' + e.message + '). Sending plain G-code instead.', 5000); }
  }
  const blob = new Blob([code]);
  await sendFlashforge(blob, base, c, { print: start, tools });
  return { kind: 'G-code', blob, file: base };
}

async function deliver(start) {
  const c = ctx.cfg();
  if (!gcode || outdated()) return;
  // Everything that goes out is taken at the press: the spool check can take a while, and by then another plate
  // (with its own G-code) may be on screen. The same goes for the job kept for the print history (src/printlog.js).
  const code = gcode, file = name, slots = sliceSlots;
  // the slot mapping is needed for several colours, and for a single one that isn't in slot 1
  const mapped = slots.length > 1 || slots[0] !== 1;
  const tools = c.type === 'flashforge' && mapped ? slots.map(n => ({ tool: n - 1, color: orca.slots[n - 1].color.toUpperCase(), material: (slotSel(n).value.match(/PLA|PETG|ABS|ASA|TPU|PA|PC/)?.[0] || 'PLA') })) : [];
  const threeMf = c.type === 'flashforge' && c.format !== 'gcode' ? last3mf().catch(() => new Response(null, { status: 503 })) : null;
  const job = { printer: c, file, gcode: code, slots, start, thumb: printlog.snapshot(ctx) };
  if (!await printlog.roomOnSpools(c.printerId, printlog.slotGrams(code, slots))) return;
  const now = ctx.cfg();
  if (now.printerId !== c.printerId || now.model !== c.model) return ctx.toast('You switched printers — nothing was sent', 5000);
  try {
    if (c.type === 'flashforge') {
      const { kind, blob, file: sent } = await sendFlashforgeBest({ printer: c, gcode: code, name: file, start, tools }, threeMf);
      ctx.toast(start ? `Print started (${kind})` : `Sent to printer (${kind})`);
      Object.assign(job, { blob, file: sent, tools });
    } else if (c.url && c.type !== 'download') {
      await sendToPrinter(new Blob([code]), file, c, { print: start });
      ctx.toast(start ? 'Print started' : 'Sent to printer');
    } else { download(new Blob([code]), file, 'text/plain'); ctx.toast('G-code downloaded'); job.printer = { ...c, type: 'download' }; }
  } catch (e) { return ctx.toast('Printer error: ' + e.message, 7000); }
  printlog.record(job, ctx.toast);
}

export function setWorkspace(ws) {
  document.body.dataset.ws = ws;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.ws === ws));
  if (ws === 'prepare' && ctx.selected() && !$('vp-preview').classList.contains('active')) ctx.gizmo.attach(ctx.selected());
  else ctx.gizmo.detach();
  showPreview(ws === 'prepare' && !!gcode && !$('vp-model').classList.contains('active'));
  ctx.onWorkspace?.(ws);
}

// MaxRects packing (best short side fit) of each object's footprint, centred on the bed.
// Objects are only turned 90 degrees when they do not fit the way they are.
function pack(rects, W, H) {
  let free = [{ x: 0, y: 0, w: W, h: H }];
  const placed = [], failed = [];
  const fit = (r, w, h) => {
    let best = null;
    for (const f of free) if (w <= f.w + 1e-6 && h <= f.h + 1e-6) {
      const s = Math.min(f.w - w, f.h - h), l = Math.max(f.w - w, f.h - h);
      if (!best || s < best.s || (s === best.s && l < best.l)) best = { f, s, l, x: f.x, y: f.y, w, h };
    }
    return best;
  };
  for (const r of rects) {
    let pick = fit(r, r.w, r.h), turned = false;
    if (!pick && !r.locked) { pick = fit(r, r.d, r.w); turned = !!pick; if (pick) pick.w = r.d, pick.h = r.w; }
    if (!pick) { failed.push(r); continue; }
    const used = { x: pick.x, y: pick.y, w: pick.w, h: pick.h };
    const next = [];
    for (const f of free) {
      if (used.x >= f.x + f.w || used.x + used.w <= f.x || used.y >= f.y + f.h || used.y + used.h <= f.y) { next.push(f); continue; }
      if (used.x > f.x) next.push({ x: f.x, y: f.y, w: used.x - f.x, h: f.h });
      if (used.x + used.w < f.x + f.w) next.push({ x: used.x + used.w, y: f.y, w: f.x + f.w - used.x - used.w, h: f.h });
      if (used.y > f.y) next.push({ x: f.x, y: f.y, w: f.w, h: used.y - f.y });
      if (used.y + used.h < f.y + f.h) next.push({ x: f.x, y: used.y + used.h, w: f.w, h: f.y + f.h - used.y - used.h });
    }
    free = next.filter((a, i) => a.w > 0.01 && a.h > 0.01 && !next.some((b, j) => j !== i && a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h && (i > j || a.w < b.w || a.h < b.h)));
    placed.push({ r, ...used, turned });
  }
  return { placed, failed };
}

function arrange() {
  const { cfg, toast, pushHistory } = ctx, list = units(ctx.meshes);
  if (!list.length) return;
  const [bx, by] = cfg().bed, gap = 6, margin = 4, up = new THREE.Vector3(0, 1, 0);
  const box = u => boxOf(u, false);
  const helpers = assignHelpers(ctx.meshes, list);
  const before = new Map(list.map(u => [u, u[0].position.clone()]));
  const rects = list.map(u => {
    const b = box(u);
    return { u, w: b.max.x - b.min.x + gap, d: b.max.z - b.min.z + gap, locked: helpers.get(u).length > 0 };
  }).sort((a, b) => Math.max(b.w, b.d) * Math.min(b.w, b.d) - Math.max(a.w, a.d) * Math.min(a.w, a.d) || b.w - a.w);
  const { placed, failed } = pack(rects, bx - 2 * margin + gap, by - 2 * margin + gap);
  // centre the whole layout on the bed
  const minX = Math.min(...placed.map(p => p.x)), maxX = Math.max(...placed.map(p => p.x + p.w - gap));
  const minY = Math.min(...placed.map(p => p.y)), maxY = Math.max(...placed.map(p => p.y + p.h - gap));
  const ox = -(maxX - minX) / 2 - minX, oz = -(maxY - minY) / 2 - minY;
  // the volumes of one object keep their places against each other
  const shift = (u, x, z) => { for (const m of u) { m.position.x += x; m.position.z += z; } };
  for (const p of placed) {
    const { u } = p.r;
    if (p.turned) {
      const c = box(u).getCenter(new THREE.Vector3());
      for (const m of u) { m.position.sub(c).applyAxisAngle(up, Math.PI / 2).add(c); m.rotateOnWorldAxis(up, Math.PI / 2); m.updateMatrixWorld(true); }
    }
    const b = box(u), cx = p.x + ox + (p.w - gap) / 2, cz = p.y + oz + (p.h - gap) / 2;
    shift(u, cx - (b.min.x + b.max.x) / 2, cz - (b.min.z + b.max.z) / 2);
  }
  // anything that cannot fit goes in a column beside the bed
  let z = -by / 2;
  for (const r of failed) {
    const b = box(r.u);
    shift(r.u, bx / 2 + gap - b.min.x, z - b.min.z);
    z += r.d;
  }
  if (failed.length) toast(`${failed.length} object${failed.length === 1 ? ' does' : 's do'} not fit on the plate and ${failed.length === 1 ? 'was' : 'were'} placed beside it`, 6000);
  for (const u of list) for (const h of helpers.get(u)) h.position.add(u[0].position.clone().sub(before.get(u)));
  pushHistory();
}

export async function init(c) {
  ctx = c;
  $('layer-ctl').style.display = 'none';
  $('vp-model').onclick = () => showPreview(false);
  $('vp-preview').onclick = () => (gcode ? showPreview(true) : ctx.toast('Slice the plate first'));
  $('layer-slider').oninput = e => setLayer(+e.target.value);
  $('slice').onclick = slice;
  $('imp-profiles').onclick = importProfilesDialog;
  aiprofile.init(ctx, useProfiles);
  calibrate.init(ctx, useProfiles, listedFor);
  photo.init(ctx);
  layerevents.init(ctx, {
    layers: () => (gcode ? layerZ : []), layer: () => +$('layer-slider').value,
    shown: () => !!preview && preview.visible && document.body.dataset.ws === 'prepare',
    goto: n => { showPreview(true); $('layer-slider').value = n; setLayer(n); },
  });
  plates.onSwitch(swapSlice);
  for (const kind of ['process', 'filament']) {
    const sel = $(kind === 'process' ? 'sl-process' : 'sl-filament');
    // saved at once, or the next load brings back the old pick
    sel.addEventListener('change', () => { refreshProfiles().catch(() => {}); profileChanged(kind); saveAfterPick(); });
    $('rm-' + kind).onclick = async () => {
      if (!confirm(`Remove imported profile "${sel.value}"?`)) return;
      const r = await fetch(`/api/profiles/remove?kind=${kind}&name=${encodeURIComponent(sel.value)}`, { method: 'POST' });
      if (!r.ok) return ctx.toast('Could not remove it: ' + ((await r.json().catch(() => ({}))).error || r.status), 6000);
      await refreshProfiles();
      await profileChanged(kind);
      saveAfterPick();
    };
  }
  $('arrange').onclick = arrange;
  cfgedit.init();
  cfg.onChange(() => { if (gcode) setStale(signature() !== slicedSig); });
  $('prep-print').onclick = () => (ctx.cfg().type === 'download' || confirm(`Start printing on "${ctx.cfg().name}" now?`)) && deliver(true);
  $('prep-send').onclick = () => deliver(false);
  $('prep-export').onclick = () => outdated() || download(new Blob([gcode]), name, 'text/plain');
  $('prep-export3mf').onclick = async () => {
    if (outdated()) return;
    const file = name.replace(/\.gcode$/, '') + '.gcode.3mf', r = await last3mf();
    if (!r.ok) return ctx.toast('Slice the plate again first', 4000);
    download(await r.blob(), file, 'model/3mf');
  };
  for (let i = 1; i <= 4; i++) {
    const c = $('slot-c' + i) || (() => {
      const row = document.createElement('div');
      row.className = 'slot';
      row.innerHTML = `<input type="color" id="slot-c${i}" title="Colour of filament ${i}" /><select id="sl-filament${i}"></select>`;
      $('slots-more').appendChild(row);
      return $('slot-c' + i);
    })();
    c.value = orca.slots[i - 1].color;
    c.onchange = () => { orca.slots[i - 1].color = c.value; orca.saveSlots(); ctx.meshes.forEach(m => { if (!m.userData.role && orca.slotOf(m) === i) m.material.color.set(c.value); }); };
    if (i > 1) slotSel(i).onchange = () => { orca.slots[i - 1].filament = slotSel(i).value; orca.saveSlots(); };
  }
  const more = $('slots-more'), multi = orca.usedSlots().length > 1;
  more.hidden = !multi;
  $('slots-toggle').textContent = multi ? '− Fewer colours' : '+ More colours';
  $('slots-toggle').onclick = () => { more.hidden = !more.hidden; $('slots-toggle').textContent = more.hidden ? '+ More colours' : '− Fewer colours'; };
  const mine = ctx.printerPicks(), { printerId, model } = ctx.cfg();
  cfg.use(printerId, model);
  await loadPrinter({ ...JSON.parse(localStorage.getItem('j3d-settings') || '{}'), ...Object.fromEntries(['sl-process', 'sl-filament'].filter(k => mine[k]).map(k => [k, mine[k]])) });
}

// Fills the profile pickers for the selected printer (keeping saved choices it still has) and loads their settings.
async function loadPrinter(saved = {}) {
  const { model, printerId } = ctx.cfg(), printer = printerOf(model), turn = ++loads;
  listed = null;
  $('printer-name').textContent = printer.label;
  // the list above already says it, unless the printer was given its own name
  $('printer-name').hidden = $('fleet-sel').selectedOptions[0]?.text === printer.label;
  try {
    const info = await slicerInfo(model);
    if (turn !== loads || model !== ctx.cfg().model) return;
    const pick = (items, ...wanted) => wanted.find(n => items.includes(n));
    fill($('sl-process'), info.processes, pick(info.processes, saved['sl-process'], printer.process));
    fill($('sl-filament'), info.filaments, pick(info.filaments, saved['sl-filament'], printer.filament), filamentGroups(info));
    for (let i = 2; i <= 4; i++) fill(slotSel(i), info.filaments, pick(info.filaments, orca.slots[i - 1].filament, printer.filament), filamentGroups(info));
    listed = printerId;
    $('rm-process').hidden = !info.userProcesses?.includes($('sl-process').value);
    $('rm-filament').hidden = !info.userFilaments?.includes($('sl-filament').value);
    $('slice').disabled = !info.available;
    if (!info.available) {
      $('slice-msg').textContent = printer.vendor === 'Flashforge' ? 'OrcaSlicer not found — install it to slice here.' : `OrcaSlicer or the ${printer.label} profiles are missing — check Settings → Printer.`;
      return;
    }
    $('slice-msg').textContent = '';
    await reloadCfg();
  } catch { $('slice-msg').textContent = 'Slicer bridge unavailable'; }
}

// G-code sliced for one printer must not be sent to another; an identical setup (same model and profiles,
// say two of the same machine) can take it as it is.
export async function changePrinter(saved) {
  const { model, printerId } = ctx.cfg();
  const same = gcode && saved && slicedFor === model && saved['sl-process'] === $('sl-process').value && saved['sl-filament'] === $('sl-filament').value;
  cfg.use(printerId, model);
  if (same) {
    listed = printerId;
    ctx.saveSettings();
    // its own edited settings may differ, which makes the slice outdated
    return reloadCfg();
  }
  gcode = null;
  showPreview(false);
  if (preview) { ctx.scene.remove(preview); preview.geometry.dispose(); preview = null; }
  for (const s of kept.values()) s.preview?.geometry.dispose();
  kept.clear();
  for (const id of ['prep-print', 'prep-send', 'prep-export', 'prep-export3mf']) $(id).disabled = true;
  $('stats').textContent = 'Not sliced yet';
  $('legend').innerHTML = '';
  $('slice-err').hidden = true;
  setStale(false);
  await loadPrinter(saved);
  ctx.saveSettings();
}
