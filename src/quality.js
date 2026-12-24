// Detail / Strength sliders: friendly presets written into the slicer's process overrides, plus a
// volumetric-flow warning and a rough print-time estimate.
import * as project from './project.js';
import * as slicecfg from './slicecfg.js';
import * as cfgedit from './cfgedit.js';
import { printerOf } from './printers.js';

const $ = id => document.getElementById(id);
let ctx;

const DETAIL = [
  { name: 'Draft', layer: 0.28 }, { name: 'Standard', layer: 0.2 }, { name: 'Fine', layer: 0.16 },
  { name: 'Very fine', layer: 0.12 }, { name: 'Ultra', layer: 0.08 },
];
const STRENGTH = [
  { name: 'Light', walls: 2, infill: 10, shell: 3 }, { name: 'Normal', walls: 3, infill: 15, shell: 4 },
  { name: 'Strong', walls: 4, infill: 30, shell: 5 }, { name: 'Heavy', walls: 5, infill: 50, shell: 6 },
  { name: 'Solid', walls: 6, infill: 80, shell: 7 },
];
// layer heights below are for a 0.4 mm nozzle and scale with the printer's
const nozzle = () => printerOf($('pr-model')?.value).nozzle || 0.4;
const lineWidth = () => nozzle() * 1.125;
const layerOf = d => Math.round(d.layer * nozzle() / 0.4 * 100) / 100;
const KEYS = ['layer_height', 'wall_loops', 'sparse_infill_density', 'top_shell_layers', 'bottom_shell_layers'];
const store = { speed: 150, flow: 20 };
try { Object.assign(store, JSON.parse(localStorage.getItem('j3d-quality') || '{}')); } catch { /* defaults */ }

const pick = () => {
  const d = DETAIL[+$('q-detail').value];
  return { d: { ...d, layer: layerOf(d) }, s: STRENGTH[+$('q-strength').value] };
};

export const flowFor = (layer, speed) => lineWidth() * layer * speed;
export const safeSpeed = (layer, maxFlow) => maxFlow / (lineWidth() * layer);

const hm = min => (min >= 60 ? `${Math.floor(min / 60)} h ${Math.round(min % 60)} min` : `${Math.max(1, Math.round(min))} min`);

function update() {
  const { d, s } = pick();
  const speed = +$('q-speed').value || 150, maxFlow = +$('q-flow').value || 20;
  Object.assign(store, { speed, flow: maxFlow, detail: +$('q-detail').value, strength: +$('q-strength').value });
  localStorage.setItem('j3d-quality', JSON.stringify(store));
  $('q-detail-v').textContent = `${d.name} · ${d.layer} mm`;
  $('q-strength-v').textContent = `${s.name} · ${s.walls} walls, ${s.infill}%`;
  const need = flowFor(d.layer, speed), lines = [];
  if (need > maxFlow) lines.push(`<span class="warn">⚠ ${d.layer} mm layers at ${speed} mm/s need ${need.toFixed(1)} mm³/s but the hotend manages ${maxFlow}. The slicer will slow down, or the print under-extrudes. Stay at or below ${Math.floor(safeSpeed(d.layer, maxFlow))} mm/s, or use thinner layers.</span>`);
  else lines.push(`Flow ${need.toFixed(1)} of ${maxFlow} mm³/s: fine.`);
  if (ctx.solids().length) {
    const t = project.totals(), fill = Math.min(1, 0.25 + 0.75 * (s.infill / 100)), dens = 1.24;
    const vol = t.parts.reduce((a, p) => a + p.vol * p.qty, 0) * fill; // mm³ of plastic
    const min = vol / Math.min(need, maxFlow) / 60 * 1.3 + t.parts.reduce((a, p) => a + p.qty, 0) * 2;
    lines.push(`Rough estimate: ~${hm(min)}, ${(vol / 1000 * dens).toFixed(0)} g of PLA.`);
  }
  $('q-note').innerHTML = lines.join('<br>');
}

function apply() {
  const { d, s } = pick();
  if (!slicecfg.ready()) return ctx.toast('Profile values are still loading; try again in a moment');
  slicecfg.applyMany({ process: {
    layer_height: d.layer, wall_loops: s.walls, sparse_infill_density: `${s.infill}%`,
    top_shell_layers: s.shell, bottom_shell_layers: s.shell,
  } });
  project.setInfill(s.infill);
  cfgedit.renderQuick();
  ctx.toast(`${d.name} detail and ${s.name.toLowerCase()} strength applied to the process settings.`, 4000);
  update();
}

function reset() {
  slicecfg.reset('process', KEYS);
  cfgedit.renderQuick();
  ctx.toast('Quality settings reset to the profile values.');
}

export const refresh = () => ctx && update();

export function init(c) {
  ctx = c;
  $('q-detail').value = store.detail ?? 1; $('q-strength').value = store.strength ?? 1;
  $('q-speed').value = store.speed; $('q-flow').value = store.flow;
  for (const id of ['q-detail', 'q-strength', 'q-speed', 'q-flow']) $(id).oninput = update;
  $('q-apply').onclick = apply;
  $('q-reset').onclick = reset;
  document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => b.dataset.ws === 'prepare' && update()));
  update();
}
