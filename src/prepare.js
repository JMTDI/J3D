// Orca-style Prepare workspace: slice with the local OrcaSlicer, preview layers, send to the printer.
import * as THREE from 'three';
import * as slicefix from './slicefix.js';
import { autoName, download, sendFlashforge, sendToPrinter, slicePlate, slicerInfo, sliceStl, toSTL } from './print.js';
import * as orca from './orca.js';
import * as checks from './checks.js';
import * as cfg from './slicecfg.js';
import * as cfgedit from './cfgedit.js';
import { TYPE_COLORS, gcodeStats, parseGcode } from './gcode.js';

const $ = id => document.getElementById(id);
let sliceSlots = [1], ctx, gcode = null, name = 'j3d-model.gcode', preview = null, layerEnd = [], layerZ = [], used = new Set();

export const hasSlice = () => !!gcode;

function setStale(stale) {
  $('vp-stale').textContent = gcode && stale ? 'Warning: model changed — re-slice' : '';
}
export const markStale = () => setStale(true);

function fill(sel, items, saved) {
  sel.innerHTML = '';
  for (const n of items) sel.add(new Option(n, n));
  if (saved && items.includes(saved)) sel.value = saved;
}

// Re-reads the profile lists after an import or removal, keeping the current choices where they still exist.
async function refreshProfiles(select = {}) {
  const info = await slicerInfo();
  const sels = [['process', $('sl-process')], ['filament', $('sl-filament')], ...[2, 3, 4].map(i => ['filament', slotSel(i)])];
  for (const [kind, sel] of sels) {
    if (!sel) continue;
    const keep = select[kind] && sel.id === (kind === 'process' ? 'sl-process' : 'sl-filament') ? select[kind] : sel.value;
    fill(sel, kind === 'process' ? info.processes : info.filaments, keep);
  }
  for (const [kind, sel] of [['process', $('sl-process')], ['filament', $('sl-filament')]]) {
    $('rm-' + kind).hidden = !(kind === 'process' ? info.userProcesses : info.userFilaments).includes(sel.value);
  }
  return info;
}

function importProfilesDialog() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = true; inp.accept = '.json,.zip,.orca_filament,.orca_printer,.orca_process,.bbsflmt,.bbscfg';
  inp.onchange = async () => {
    const added = [], skipped = [];
    for (const f of inp.files) {
      const r = await fetch('/api/profiles/import', { method: 'POST', body: await f.arrayBuffer() }).then(r => r.json()).catch(e => ({ error: e.message }));
      if (r.error) skipped.push(`${f.name}: ${r.error}`); else { added.push(...r.added); skipped.push(...r.skipped); }
    }
    const pick = {};
    for (const a of added) pick[a.kind] = a.name;
    await refreshProfiles(pick);
    $('slice-msg').textContent = added.length ? `Imported ${added.length} profile${added.length === 1 ? '' : 's'}: ${added.map(a => a.name).join(', ')}.` : 'Nothing imported.';
    if (skipped.length) $('slice-msg').textContent += ' Skipped: ' + skipped.join('; ');
    saveAfterPick();
    await reloadCfg();
  };
  inp.click();
}
const saveAfterPick = () => ctx.saveSettings?.();

function showPreview(on) {
  $('vp-model').classList.toggle('active', !on);
  $('vp-preview').classList.toggle('active', on);
  if (preview) preview.visible = on;
  ctx.meshes.forEach(m => { m.visible = !on; });
  $('layer-ctl').style.display = on && preview ? 'flex' : 'none';
}

function setLayer(n) {
  if (!preview) return;
  const i = Math.max(1, Math.min(n, layerEnd.length));
  preview.geometry.setDrawRange(0, layerEnd[i - 1]);
  $('layer-top').textContent = `${i} · ${(layerZ[i - 1] ?? 0).toFixed(2)}`;
}

function buildPreview(text) {
  if (preview) { ctx.scene.remove(preview); preview.geometry.dispose(); preview = null; }
  const p = parseGcode(text, ctx.cfg().bed);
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
  $('legend').innerHTML = [...used].filter(t => TYPE_COLORS[t] && t !== 'Custom').map(t => `<div><i style="background:${TYPE_COLORS[t]}"></i>${t}</div>`).join('');
  setLayer(layerEnd.length);
  return true;
}

const slotSel = i => (i === 1 ? $('sl-filament') : $('sl-filament' + i));
function filamentNames() {
  const top = Math.max(...orca.usedSlots(), 1);
  return Array.from({ length: top }, (_, i) => slotSel(i + 1).value || $('sl-filament').value).join('|');
}

const params = () => ({
  process: $('sl-process').value, filament: $('sl-filament').value, filaments: filamentNames(),
  extra: cfg.text('process'), fextra: cfg.text('filament'), mextra: cfg.text('machine'),
});

// Profile values are the base of every settings control; reload them whenever a profile changes.
async function reloadCfg() {
  try { await cfg.load($('sl-process').value, $('sl-filament').value); cfgedit.renderQuick(); }
  catch (e) { $('quick').textContent = 'Could not read the profile: ' + e.message; }
}
function profileChanged(kind) {
  const n = cfg.clearKind(kind);
  if (n) ctx.toast(`Profile changed — ${n} edited ${kind} setting${n === 1 ? '' : 's'} reset`, 4000);
  return reloadCfg();
}

export async function slice() {
  const meshes = ctx.solids(), { cfg, toast } = ctx;
  if (!meshes.length) return toast('Nothing to slice');
  const c = cfg(), b = new THREE.Box3();
  meshes.forEach(m => b.expandByObject(m));
  const s = b.getSize(new THREE.Vector3());
  if (s.x > c.bed[0] || s.z > c.bed[1] || s.y > c.bed[2]) return toast('Model exceeds your build volume', 5000);
  if (Math.abs(b.min.y) > 0.5) ctx.dropToBed();
  ctx.saveSettings();
  $('slice-err').hidden = true;
  const btn = $('slice');
  btn.disabled = true;
  const t0 = Date.now();
  const tick = setInterval(() => { $('slice-msg').textContent = `Slicing with OrcaSlicer… ${Math.round((Date.now() - t0) / 1000)} s`; }, 500);
  try {
    const wasPreview = $('vp-preview').classList.contains('active');
    if (wasPreview) showPreview(false);
    let blob;
    if (orca.needsPlate()) {
      const { plate, orphans } = orca.buildPlate();
      if (orphans) toast(`${orphans} region box(es) are not inside any object and were ignored`, 5000);
      blob = await slicePlate(plate, params());
    } else blob = await sliceStl(new Blob([toSTL(meshes)], { type: 'model/stl' }), params());
    sliceSlots = orca.needsPlate() ? orca.usedSlots() : [1];
    gcode = await blob.text();
    name = autoName(ctx.solids(), 'j3d-model') + '.gcode';
    if (!buildPreview(gcode)) throw new Error('Slicer produced no printable paths');
    const st = gcodeStats(gcode);
    $('stats').innerHTML = [['Time', st.time], ['Filament', st.grams && `${(+st.grams).toFixed(1)} g · ${(st.mm / 1000).toFixed(2)} m`], ['Layers', st.layers || layerEnd.length]]
      .filter(r => r[1]).map(r => `<div class="stat"><span>${r[0]}</span><b>${r[1]}</b></div>`).join('');
    const probs = checks.quickProblems();
    $('slice-msg').textContent = `Sliced in ${Math.round((Date.now() - t0) / 1000)} s`;
    if (probs.length) toast('Heads-up: ' + probs[0], 8000);
    for (const id of ['prep-print', 'prep-send', 'prep-export', 'prep-export3mf']) $(id).disabled = false;
    setStale(false);
    showPreview(true);
  } catch (e) {
    $('slice-msg').textContent = '';
    toast('Slice error: ' + e.message, 8000);
    slicefix.show(e.message, { params, solids: ctx.solids, ctx, reslice: slice });
  } finally { clearInterval(tick); btn.disabled = false; }
}

// Orca-Flashforge sends a .3mf package (G-code, thumbnail, metadata). Try that first and fall back to plain G-code.
async function sendFlashforgeBest(c, start, tools) {
  if (c.format !== 'gcode') {
    try {
      const r = await fetch('/api/slice/last3mf');
      if (!r.ok) throw new Error('no 3MF');
      await sendFlashforge(await r.blob(), name.replace(/\.gcode$/, '') + '.3mf', c, { print: start, tools });
      return '3MF';
    } catch (e) { ctx.toast('Printer did not take the 3MF (' + e.message + '). Sending plain G-code instead.', 5000); }
  }
  await sendFlashforge(new Blob([gcode]), name, c, { print: start, tools });
  return 'G-code';
}

async function deliver(start) {
  const c = ctx.cfg();
  if (!gcode) return;
  try {
    if (c.type === 'flashforge') {
      const tools = sliceSlots.length > 1 ? sliceSlots.map(n => ({ tool: n - 1, color: orca.slots[n - 1].color.toUpperCase(), material: (slotSel(n).value.match(/PLA|PETG|ABS|ASA|TPU|PA|PC/)?.[0] || 'PLA') })) : [];
      const sent = await sendFlashforgeBest(c, start, tools);
      ctx.toast(start ? `Print started (${sent})` : `Sent to printer (${sent})`);
    } else if (c.url && c.type !== 'download') {
      await sendToPrinter(new Blob([gcode]), name, c);
      ctx.toast('Sent to printer');
    } else { download(new Blob([gcode]), name, 'text/plain'); ctx.toast('G-code downloaded'); }
  } catch (e) { ctx.toast('Printer error: ' + e.message, 7000); }
}

export function setWorkspace(ws) {
  document.body.dataset.ws = ws;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.ws === ws));
  if (ws === 'prepare') { ctx.gizmo.detach(); showPreview(!!gcode && !$('vp-model').classList.contains('active')); }
  else {
    showPreview(false);
    if (ws === 'design' && ctx.selected()) ctx.gizmo.attach(ctx.selected()); else if (ws === 'device') ctx.gizmo.detach();
  }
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
  const { cfg, toast, pushHistory } = ctx, meshes = ctx.solids();
  if (!meshes.length) return;
  const [bx, by] = cfg().bed, gap = 6, margin = 4;
  const box = m => new THREE.Box3().setFromObject(m);
  const boxes = meshes.map(box);
  const helpers = ctx.meshes.filter(h => h.userData.role).map(h => {
    const c = box(h).getCenter(new THREE.Vector3());
    return { h, owner: meshes[boxes.findIndex(b => b.containsPoint(c))] };
  }).filter(x => x.owner);
  const owners = new Set(helpers.map(x => x.owner));
  const before = new Map(meshes.map(m => [m, m.position.clone()]));
  const rects = meshes.map((m, i) => ({ m, b: boxes[i], w: boxes[i].max.x - boxes[i].min.x + gap, d: boxes[i].max.z - boxes[i].min.z + gap, locked: owners.has(m) }))
    .sort((a, b) => Math.max(b.w, b.d) * Math.min(b.w, b.d) - Math.max(a.w, a.d) * Math.min(a.w, a.d) || b.w - a.w);
  const { placed, failed } = pack(rects, bx - 2 * margin + gap, by - 2 * margin + gap);
  // centre the whole layout on the bed
  const minX = Math.min(...placed.map(p => p.x)), maxX = Math.max(...placed.map(p => p.x + p.w - gap));
  const minY = Math.min(...placed.map(p => p.y)), maxY = Math.max(...placed.map(p => p.y + p.h - gap));
  const ox = -(maxX - minX) / 2 - minX, oz = -(maxY - minY) / 2 - minY;
  for (const p of placed) {
    const m = p.r.m;
    if (p.turned) { m.rotateOnWorldAxis(new THREE.Vector3(0, 1, 0), Math.PI / 2); m.updateMatrixWorld(true); }
    const b = box(m), cx = p.x + ox + (p.w - gap) / 2, cz = p.y + oz + (p.h - gap) / 2;
    m.position.x += cx - (b.min.x + b.max.x) / 2;
    m.position.z += cz - (b.min.z + b.max.z) / 2;
  }
  // anything that cannot fit goes in a column beside the bed
  let z = -by / 2;
  for (const r of failed) {
    const b = box(r.m);
    r.m.position.x += bx / 2 + gap - b.min.x;
    r.m.position.z += z - b.min.z;
    z += r.d;
  }
  if (failed.length) toast(`${failed.length} object${failed.length === 1 ? ' does' : 's do'} not fit on the plate and ${failed.length === 1 ? 'was' : 'were'} placed beside it`, 6000);
  for (const { h, owner } of helpers) h.position.add(owner.position.clone().sub(before.get(owner)));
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
  for (const kind of ['process', 'filament']) {
    const sel = $(kind === 'process' ? 'sl-process' : 'sl-filament');
    sel.addEventListener('change', () => { refreshProfiles().catch(() => {}); profileChanged(kind); });
    $('rm-' + kind).onclick = async () => {
      if (!confirm(`Remove imported profile "${sel.value}"?`)) return;
      await fetch(`/api/profiles/remove?kind=${kind}&name=${encodeURIComponent(sel.value)}`, { method: 'POST' });
      await refreshProfiles();
      await profileChanged(kind);
    };
  }
  $('arrange').onclick = arrange;
  cfgedit.init();
  $('prep-print').onclick = () => confirm('Start printing on your printer now?') && deliver(true);
  $('prep-send').onclick = () => deliver(false);
  $('prep-export').onclick = () => download(new Blob([gcode]), name, 'text/plain');
  $('prep-export3mf').onclick = async () => {
    const r = await fetch('/api/slice/last3mf');
    if (!r.ok) return ctx.toast('Slice the plate first', 4000);
    download(await r.blob(), name.replace(/\.gcode$/, '') + '.gcode.3mf', 'model/3mf');
  };
  try {
    const info = await slicerInfo();
    if (!info.available) { $('slice-msg').textContent = 'OrcaSlicer not found — install it to slice here.'; $('slice').disabled = true; return; }
    const saved = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
    fill($('sl-process'), info.processes, saved['sl-process'] || info.processes.find(n => n.startsWith('0.20mm Standard')));
    fill($('sl-filament'), info.filaments, saved['sl-filament'] || info.filaments.find(n => /PLA Basic/.test(n)));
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
      if (i > 1) {
        fill(slotSel(i), info.filaments, orca.slots[i - 1].filament || info.filaments.find(n => /PLA Basic/.test(n)));
        slotSel(i).onchange = () => { orca.slots[i - 1].filament = slotSel(i).value; orca.saveSlots(); };
      }
    }
    $('rm-process').hidden = !info.userProcesses.includes($('sl-process').value);
    $('rm-filament').hidden = !info.userFilaments.includes($('sl-filament').value);
    const more = $('slots-more'), multi = orca.usedSlots().length > 1;
    more.hidden = !multi;
    $('slots-toggle').textContent = multi ? '− Hide extra filaments' : '+ More filaments (multi-colour)';
    $('slots-toggle').onclick = () => { more.hidden = !more.hidden; $('slots-toggle').textContent = more.hidden ? '+ More filaments (multi-colour)' : '− Hide extra filaments'; };
    await reloadCfg();
  } catch { $('slice-msg').textContent = 'Slicer bridge unavailable'; }
}
