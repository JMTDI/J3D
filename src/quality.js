// Detail / Strength sliders: friendly presets written into each object's Orca overrides, plus a
// volumetric-flow warning and a rough print-time estimate.
import * as project from './project.js';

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
const LINE = 0.45; // extrusion width for a 0.4 mm nozzle
const KEYS = ['layer_height', 'wall_loops', 'sparse_infill_density', 'top_shell_layers', 'bottom_shell_layers'];
const store = { speed: 150, flow: 20 };
try { Object.assign(store, JSON.parse(localStorage.getItem('j3d-quality') || '{}')); } catch { /* defaults */ }

const settingsOf = m => ((m.userData.orca ||= { slot: 1, settings: {} }).settings ||= {});
const pick = () => ({ d: DETAIL[+$('q-detail').value], s: STRENGTH[+$('q-strength').value] });

export const flowFor = (layer, speed) => LINE * layer * speed;
export const safeSpeed = (layer, maxFlow) => maxFlow / (LINE * layer);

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
  const objs = ctx.solids();
  if (!objs.length) return ctx.toast('Nothing on the plate yet');
  const { d, s } = pick();
  for (const m of objs) Object.assign(settingsOf(m), {
    layer_height: String(d.layer), wall_loops: String(s.walls), sparse_infill_density: `${s.infill}%`,
    top_shell_layers: String(s.shell), bottom_shell_layers: String(s.shell),
  });
  project.setInfill(s.infill);
  ctx.pushHistory();
  ctx.onSelect?.();
  ctx.toast(`${d.name} detail and ${s.name.toLowerCase()} strength set on ${objs.length} object(s); they travel with "Send plate to Orca".`, 5000);
  update();
}

function reset() {
  for (const m of ctx.solids()) for (const k of KEYS) delete settingsOf(m)[k];
  ctx.pushHistory();
  ctx.onSelect?.();
  ctx.toast('Quality overrides removed; Orca\'s profile applies.');
}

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
