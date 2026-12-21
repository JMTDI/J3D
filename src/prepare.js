// Orca-style Prepare workspace: slice with the local OrcaSlicer, preview layers, send to the printer.
import * as THREE from 'three';
import { download, sendFlashforge, sendToPrinter, slicerInfo, sliceStl, toSTL } from './print.js';
import { TYPE_COLORS, gcodeStats, parseGcode } from './gcode.js';

const $ = id => document.getElementById(id);
let ctx, gcode = null, name = 'j3d-model.gcode', preview = null, layerEnd = [], layerZ = [], used = new Set();
const PP = ['pp-walls', 'pp-infill', 'pp-pattern', 'pp-top', 'pp-bottom', 'pp-brim'];

export const hasSlice = () => !!gcode;

function setStale(stale) {
  $('vp-stale').textContent = gcode && stale ? '⚠ model changed — re-slice' : '';
}
export const markStale = () => setStale(true);

function fill(sel, items, saved) {
  sel.innerHTML = '';
  for (const n of items) sel.add(new Option(n, n));
  if (saved && items.includes(saved)) sel.value = saved;
}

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

function params() {
  return {
    process: $('sl-process').value, filament: $('sl-filament').value,
    infill: $('pp-infill').value, walls: $('pp-walls').value, top: $('pp-top').value, bottom: $('pp-bottom').value,
    pattern: $('pp-pattern').value, support: $('pp-support').checked ? 1 : 0, brim: $('pp-brim').value,
  };
}

export async function slice() {
  const { meshes, cfg, toast } = ctx;
  if (!meshes.length) return toast('Nothing to slice');
  const c = cfg(), b = new THREE.Box3();
  meshes.forEach(m => b.expandByObject(m));
  const s = b.getSize(new THREE.Vector3());
  if (s.x > c.bed[0] || s.z > c.bed[1] || s.y > c.bed[2]) return toast('Model exceeds your build volume', 5000);
  if (Math.abs(b.min.y) > 0.5) ctx.dropToBed();
  const btn = $('slice');
  btn.disabled = true;
  const t0 = Date.now();
  const tick = setInterval(() => { $('slice-msg').textContent = `Slicing with OrcaSlicer… ${Math.round((Date.now() - t0) / 1000)} s`; }, 500);
  try {
    const wasPreview = $('vp-preview').classList.contains('active');
    if (wasPreview) showPreview(false);
    const blob = await sliceStl(new Blob([toSTL(meshes)], { type: 'model/stl' }), params());
    gcode = await blob.text();
    if (!buildPreview(gcode)) throw new Error('Slicer produced no printable paths');
    const st = gcodeStats(gcode);
    $('stats').innerHTML = [['Time', st.time], ['Filament', st.grams && `${(+st.grams).toFixed(1)} g · ${(st.mm / 1000).toFixed(2)} m`], ['Layers', st.layers || layerEnd.length]]
      .filter(r => r[1]).map(r => `<div class="stat"><span>${r[0]}</span><b>${r[1]}</b></div>`).join('');
    $('slice-msg').textContent = `Sliced in ${Math.round((Date.now() - t0) / 1000)} s`;
    for (const id of ['prep-print', 'prep-send', 'prep-export']) $(id).disabled = false;
    setStale(false);
    showPreview(true);
  } catch (e) {
    $('slice-msg').textContent = '';
    toast('Slice error: ' + e.message, 8000);
  } finally { clearInterval(tick); btn.disabled = false; }
}

async function deliver(start) {
  const c = ctx.cfg();
  if (!gcode) return;
  try {
    if (c.type === 'flashforge') {
      await sendFlashforge(new Blob([gcode]), name, c, { print: start });
      ctx.toast(start ? 'Print started ✓' : 'G-code sent to printer ✓');
    } else if (c.url && c.type !== 'download') {
      await sendToPrinter(new Blob([gcode]), name, c);
      ctx.toast('Sent to printer ✓');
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

export async function init(c) {
  ctx = c;
  $('layer-ctl').style.display = 'none';
  $('vp-model').onclick = () => showPreview(false);
  $('vp-preview').onclick = () => (gcode ? showPreview(true) : ctx.toast('Slice the plate first'));
  $('layer-slider').oninput = e => setLayer(+e.target.value);
  $('pp-infill').oninput = () => { $('pp-infill-v').textContent = $('pp-infill').value + '%'; };
  $('pp-infill-v').textContent = $('pp-infill').value + '%';
  $('slice').onclick = slice;
  $('prep-print').onclick = () => confirm('Start printing on your printer now?') && deliver(true);
  $('prep-send').onclick = () => deliver(false);
  $('prep-export').onclick = () => download(new Blob([gcode]), name, 'text/plain');
  try {
    const info = await slicerInfo();
    if (!info.available) { $('slice-msg').textContent = 'OrcaSlicer not found — install it to slice here.'; $('slice').disabled = true; return; }
    const saved = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
    fill($('sl-process'), info.processes, saved['sl-process'] || info.processes.find(n => n.startsWith('0.20mm Standard')));
    fill($('sl-filament'), info.filaments, saved['sl-filament'] || info.filaments.find(n => /PLA Basic/.test(n)));
    for (const id of PP) if (saved[id] !== undefined) $(id).value = saved[id];
    if (saved['pp-support']) $('pp-support').checked = saved['pp-support'] === 'true';
    $('pp-infill-v').textContent = $('pp-infill').value + '%';
  } catch { $('slice-msg').textContent = 'Slicer bridge unavailable'; }
}
