// Pauses and colour changes at a height: the list in Prepare, the + button and marks on the preview's layer slider,
// and the outlines in the preview. The events themselves live in events.js; their z is a layer top of the last slice.
import * as THREE from 'three';
import * as events from './events.js';
import * as orca from './orca.js';
import { showMenu } from './ctxmenu.js';
import { printerOf } from './printers.js';

const $ = id => document.getElementById(id);
const PAUSE = '#ff9d2e', COLOUR = '#c084fc';
let ctx, view, marks, queued = false, shownType = '';

// whether the printer can change filament by itself; the others have to pause for a manual change
export function multi() {
  const { model } = ctx.cfg(), vendor = printerOf(model).vendor;
  return model === 'ad5x' || vendor === 'BBL' || (model !== 'ender3v3se' && !$('slots-more').hidden);
}
const multicolour = () => orca.usedSlots().length > 1;

// what goes into the slice: on a single-extruder printer a filament change can only be a pause
export const adapt = list => list.map(e => (e.type !== 'filament' ? e
  : multi() ? { ...e, color: orca.slots[(e.filament || 1) - 1].color } : { z: e.z, type: 'pause' }));
export const forSlicer = () => adapt(events.get());
// filament slots that are changed to, which the slicer needs profiles for
export const slots = () => (multi() ? events.slots() : []);

const layerOf = z => view.layers().findIndex(v => v >= z - 0.001) + 1;
const colourOf = e => (e.type === 'filament' ? orca.slots[(e.filament || 1) - 1].color : e.colorChange ? COLOUR : PAUSE);
const nameOf = e => (e.type === 'filament' ? `Change to filament ${e.filament || 1}${multi() ? '' : ' (manual: pause)'}`
  : e.type === 'gcode' ? 'Custom G-code' : e.colorChange ? 'Change colour (pause)' : 'Pause');

function choices() {
  const list = [['pause', 'Pause', { type: 'pause' }]];
  if (!multi()) list.push(['colour', 'Change colour (pause)', { type: 'pause', colorChange: true }]);
  // Orca ignores changes by height when the plate already prints in several filaments
  else if (!multicolour()) for (let i = 1; i <= 4; i++) list.push(['f' + i, `Change to filament ${i}`, { type: 'filament', filament: i }]);
  return list;
}

function record(list, message) {
  events.set(list);
  ctx.pushHistory();
  ctx.toast(message);
}

function add(n, what) {
  const z = view.layers()[n - 1];
  if (!z || n < 2) return ctx.toast(`Pick a layer from 2 to ${view.layers().length}`);
  const e = { ...what, z };
  if (e.type === 'filament') e.color = orca.slots[e.filament - 1].color;
  // one thing per layer
  record([...events.get().filter(o => layerOf(o.z) !== n), e].sort((a, b) => a.z - b.z), `${nameOf(e)} at layer ${n}. Slice again to apply it`);
}
const remove = e => record(events.get().filter(o => o.z !== e.z || o.type !== e.type), `${nameOf(e)} removed. Slice again to apply`);

function renderList() {
  const layers = view.layers(), ul = $('ev-list');
  ul.replaceChildren(...events.get().sort((a, b) => a.z - b.z).map(e => {
    const li = document.createElement('li'), n = layerOf(e.z);
    const sw = Object.assign(document.createElement('i'), { className: 'sw' });
    sw.style.background = colourOf(e);
    const text = document.createElement('span');
    text.textContent = `${n ? `Layer ${n} · ` : ''}${e.z.toFixed(2)} mm — ${nameOf(e)}`;
    const x = Object.assign(document.createElement('button'), { className: 'icon sm', textContent: '×', title: 'Remove' });
    x.onclick = ev => { ev.stopPropagation(); remove(e); };
    li.append(sw, text, x);
    if (n) { li.title = 'Show this layer'; li.onclick = () => view.goto(n); }
    return li;
  }));
  const list = choices(), type = list.map(c => c[0]).join();
  if (type !== shownType) {
    const was = $('ev-type').value;
    $('ev-type').replaceChildren(...list.map(c => new Option(c[1], c[0])));
    if (list.some(c => c[0] === was)) $('ev-type').value = was;
    shownType = type;
  }
  $('ev-add-row').hidden = !layers.length;
  $('ev-layer').max = layers.length;
  $('ev-hint').textContent = !layers.length ? 'Slice the plate first, then pick a layer here or with + on the preview’s layer slider.'
    : multi() && multicolour() ? 'This plate already uses several filaments, so only pauses can be added.' : '';
}

function label(text, colour, row) {
  const c = document.createElement('canvas'), g = c.getContext('2d'), font = 'bold 30px system-ui, sans-serif';
  g.font = font;
  c.width = Math.ceil(g.measureText(text).width) + 24; c.height = 44;
  g.fillStyle = '#232323'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = colour; g.fillRect(0, 0, 6, c.height);
  g.font = font; g.fillStyle = '#e4e4e4'; g.textBaseline = 'middle'; g.fillText(text, 15, c.height / 2 + 1);
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthTest: false, sizeAttenuation: false }));
  // a fixed size on screen, whatever the zoom
  s.scale.set(c.width / c.height * 0.021, 0.021, 1);
  // labels of changes close together are stacked
  s.center.set(1.1, 0.5 - row * 1.15);
  s.renderOrder = 10;
  return s;
}

function renderMarkers() {
  for (const o of [...marks.children]) { marks.remove(o); o.material.map?.dispose(); o.material.dispose(); if (o.isLine) o.geometry.dispose(); }
  marks.visible = view.shown();
  const layers = view.layers(), slider = $('layer-slider');
  $('layer-ctl').querySelectorAll('.ev-mark').forEach(m => m.remove());
  $('ev-here').hidden = !layers.length;
  if (!layers.length) return;
  const b = new THREE.Box3();
  ctx.solids().forEach(m => b.expandByObject(m));
  if (b.isEmpty()) return;
  b.expandByScalar(4);
  let row = 0, below = -Infinity;
  for (const e of events.get().sort((a, b) => a.z - b.z)) {
    const colour = colourOf(e), y = e.z, n = layerOf(y);
    row = y - below < 10 ? row + 1 : 0;
    below = y;
    const pts = [[b.min.x, b.min.z], [b.max.x, b.min.z], [b.max.x, b.max.z], [b.min.x, b.max.z]].map(([x, z]) => new THREE.Vector3(x, y, z));
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: colour, depthTest: false }));
    line.renderOrder = 9;
    const tag = label(`${n ? `L${n} ` : ''}${e.type === 'filament' && multi() ? `Filament ${e.filament || 1}` : e.colorChange || e.type === 'filament' ? 'Colour change' : e.type === 'gcode' ? 'G-code' : 'Pause'}`, colour, row);
    tag.position.set(b.min.x, y, b.max.z);
    marks.add(line, tag);
    if (n && slider.offsetHeight) {
      const tick = document.createElement('i');
      tick.className = 'ev-mark';
      tick.style.background = colour;
      // the thumb keeps half its own height clear of both ends
      tick.style.top = slider.offsetTop + 8 + (1 - (n - 1) / Math.max(1, layers.length - 1)) * (slider.offsetHeight - 16) - 1 + 'px';
      $('layer-ctl').append(tick);
    }
  }
}

// Redraws once everything that changed in this turn (plate, objects, slice) has settled.
export function refresh() {
  if (queued || !view) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; renderList(); renderMarkers(); });
}
export function layerChanged(n) {
  if (document.activeElement !== $('ev-layer')) $('ev-layer').value = Math.max(2, n);
}

export function init(c, v) {
  ctx = c; view = v;
  marks = new THREE.Group();
  ctx.scene.add(marks);
  $('ev-add').onclick = () => {
    const what = choices().find(x => x[0] === $('ev-type').value);
    if (what) add(Math.round(+$('ev-layer').value), what[2]);
  };
  $('ev-here').onclick = ev => {
    const n = view.layer(), here = events.get().filter(e => layerOf(e.z) === n), r = ev.currentTarget.getBoundingClientRect();
    if (n < 2) return ctx.toast('Move the slider to layer 2 or higher');
    showMenu(r.left, r.bottom, [`Layer ${n} · ${view.layers()[n - 1].toFixed(2)} mm`,
      ...choices().map(([, text, what]) => [text, () => add(n, what)]),
      ...(here.length ? ['-', ['Remove change at this layer', () => remove(here[0]), '', 'danger']] : [])]);
  };
  events.onChange(refresh);
  // the object list is rebuilt after every edit, which covers moved parts and changed filament slots
  new MutationObserver(refresh).observe($('objects'), { childList: true });
  addEventListener('change', refresh);
  addEventListener('resize', refresh);
  refresh();
}
