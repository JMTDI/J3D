// Several build plates, each with its own objects and layer events. The plate on screen is what is in ctx.meshes
// and events.js; the others keep their meshes out of the scene. Undo, scene files and 3MF cover all of them.
import * as THREE from 'three';
import * as events from './events.js';
import { askText } from './ask.js';
import { addMenu, longPress } from './ctxmenu.js';
import { assignHelpers, boxOf, units } from './parts.js';

const $ = id => document.getElementById(id);
const plate = (id, name = '') => ({ id, name, meshes: [], events: [] });
let list = [plate(1)], cur = 0, lastId = 1, ctx, partOf, busy = () => false;
const revs = new Map(), listeners = new Set();

export const count = () => list.length;
export const currentId = () => list[cur].id;
export const indexOf = id => list.findIndex(p => p.id === id);
export const label = id => list[indexOf(id)]?.name || `Plate ${indexOf(id) + 1}`;
const meshesOf = p => (p === list[cur] ? ctx.meshes : p.meshes);
const eventsOf = p => (p === list[cur] ? events.get() : p.events);
export const all = () => list.map(p => ({ id: p.id, name: p.name, label: label(p.id), meshes: meshesOf(p), events: eventsOf(p) }));
export const allSolids = () => list.flatMap(p => meshesOf(p).filter(m => !m.userData.role));
// runs after another plate has come on screen, with the id of the one that left
export const onSwitch = f => listeners.add(f);

// Counts the edits made on each plate, so a change on one doesn't outdate another's slice.
export const bump = () => revs.set(currentId(), rev() + 1);
export const rev = () => revs.get(currentId()) || 0;
// what is on the current plate, for telling whether it changed since it was sliced
export const key = () => JSON.stringify([ctx.meshes.map(partOf), events.get()], (k, v) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v));

// The whole project for undo and saving. A lone, unnamed plate keeps the plain one-plate form.
export function state() {
  if (list.length === 1 && list[0].id === 1 && !list[0].name) return { events: events.get(), parts: ctx.meshes.map(partOf) };
  return { plates: list.map(p => ({ id: p.id, name: p.name, events: eventsOf(p), parts: meshesOf(p).map(partOf) })) };
}

function dispose(m) {
  if (m.userData.type !== 'cad' && m.userData.type !== 'mesh') m.geometry.dispose();
}
function detach(m) {
  ctx.scene.remove(m);
  ctx.meshes.splice(ctx.meshes.indexOf(m), 1);
}

// Replaces every plate with those in `data` (from state() or an old scene file). The caller has emptied the plate on
// screen. `targets` are the ids of the plate to show, best first; `build` adds one saved part to the plate on screen.
export function load(data, targets, build) {
  const from = currentId();
  const incoming = data.plates?.length ? data.plates : [{ id: 1, name: '', events: data.events, parts: Array.isArray(data) ? data : data.parts }];
  list.forEach(p => p.meshes.forEach(dispose));
  const used = new Set();
  list = incoming.map(p => {
    let id = Number.isInteger(p.id) && p.id > 0 ? p.id : 1;
    while (used.has(id)) id++;
    used.add(id);
    lastId = Math.max(lastId, id);
    return plate(id, String(p.name || '').slice(0, 40));
  });
  cur = Math.max(0, [...targets, from].map(indexOf).find(i => i >= 0) ?? 0);
  list.forEach((p, i) => {
    if (i === cur) return;
    for (const o of incoming[i].parts || []) { const m = build(o); detach(m); p.meshes.push(m); }
    p.events = (Array.isArray(incoming[i].events) ? incoming[i].events : []).filter(e => e && Number(e.z) > 0);
  });
  events.set(incoming[cur].events);
  for (const o of incoming[cur].parts || []) build(o);
  if (from !== currentId()) listeners.forEach(f => f(from));
  render();
}

export function show(id) {
  const i = indexOf(id);
  if (i < 0 || i === cur) return;
  if (busy()) return ctx.toast('Wait for the slice to finish first');
  const from = list[cur];
  ctx.select(null);
  from.events = events.get();
  from.meshes = [...ctx.meshes];
  from.meshes.forEach(detach);
  cur = i;
  for (const m of list[cur].meshes) { ctx.meshes.push(m); ctx.scene.add(m); }
  list[cur].meshes = [];
  events.set(list[cur].events);
  listeners.forEach(f => f(from.id));
  ctx.select(null);
  render();
}

function create() {
  list.push(plate(++lastId));
  return lastId;
}

export function add() {
  if (busy()) return ctx.toast('Wait for the slice to finish first');
  show(create());
  ctx.pushHistory();
}

// A new plate on screen, for an import; the caller records it.
export function open(name) {
  const id = create();
  list[indexOf(id)].name = String(name || '').slice(0, 40);
  show(id);
}
export const isBusy = () => busy();

export function remove(id) {
  const i = indexOf(id), p = list[i];
  if (!p || list.length < 2) return;
  if (busy()) return ctx.toast('Wait for the slice to finish first');
  const n = meshesOf(p).length;
  if (n && !confirm(`Delete ${label(id)} and the ${n} object${n === 1 ? '' : 's'} on it?`)) return;
  if (i === cur) show(list[i ? i - 1 : 1].id);
  const at = currentId();
  p.meshes.forEach(dispose);
  list.splice(indexOf(id), 1);
  cur = indexOf(at);
  ctx.pushHistory();
  render();
}

async function rename(id) {
  const p = list[indexOf(id)], name = await askText('Plate name', label(id));
  // the plate may have been deleted while the dialog was open
  if (name === null || !list.includes(p)) return;
  p.name = name.trim().slice(0, 40);
  ctx.pushHistory();
  render();
}

// Meshes hidden on another plate that something else (a new export from CAD) replaces.
export function discard(m) {
  for (const p of list) {
    const i = p.meshes.indexOf(m);
    if (i >= 0) { p.meshes.splice(i, 1); dispose(m); }
  }
}

const box = m => new THREE.Box3().setFromObject(m, true);

// The nearest place on the other plate where the object doesn't sit on top of anything.
function freeShift(b, others) {
  const [bx, by] = ctx.cfg().bed, taken = others.filter(m => !m.userData.role).map(box);
  const fits = (dx, dz) => b.min.x + dx >= -bx / 2 - 0.1 && b.max.x + dx <= bx / 2 + 0.1 && b.min.z + dz >= -by / 2 - 0.1 && b.max.z + dz <= by / 2 + 0.1
    && !taken.some(t => b.min.x + dx < t.max.x + 3 && b.max.x + dx > t.min.x - 3 && b.min.z + dz < t.max.z + 3 && b.max.z + dz > t.min.z - 3);
  if (fits(0, 0)) return new THREE.Vector3();
  const c = b.getCenter(new THREE.Vector3()), w = b.max.x - b.min.x, d = b.max.z - b.min.z;
  let best = null;
  for (let x = -bx / 2 + w / 2; x <= bx / 2 - w / 2 + 0.1; x += 4) for (let z = -by / 2 + d / 2; z <= by / 2 - d / 2 + 0.1; z += 4) {
    const dx = x - c.x, dz = z - c.z;
    if ((!best || dx * dx + dz * dz < best.x * best.x + best.z * best.z) && fits(dx, dz)) best = new THREE.Vector3(dx, 0, dz);
  }
  return best;
}

export function move(m, id) {
  if (!ctx.meshes.includes(m)) return;
  if (busy()) return ctx.toast('Wait for the slice to finish first');
  if (id === 'new') id = create();
  const to = list[indexOf(id)];
  if (!to || to === list[cur]) return;
  // its other volumes and the region boxes and blockers inside it go with it
  const list = units(ctx.meshes), unit = list.find(u => u.includes(m)) || [m];
  const group = [...unit, ...(assignHelpers(ctx.meshes, list).get(unit) || [])];
  const shift = freeShift(boxOf(unit), to.meshes);
  ctx.select(null);
  for (const o of group) {
    if (shift) o.position.add(shift);
    detach(o);
    to.meshes.push(o);
  }
  // height changes that belong to a generated model (temperature tower, colour sign) travel with it
  const owners = new Set(group.map(o => o.userData.orca?.owner).filter(Boolean));
  if (owners.size) {
    to.events = [...to.events, ...events.get().filter(e => owners.has(e.owner))];
    events.set(events.get().filter(e => !owners.has(e.owner) || ctx.meshes.some(o => o.userData.orca?.owner === e.owner)));
  }
  ctx.pushHistory();
  render();
  ctx.toast(shift ? `Moved to ${label(id)}` : `Moved to ${label(id)}. There is no free space for it, so use Auto-arrange there`, shift ? 3000 : 6000);
}

export const menuItems = m => [
  ...list.filter((_, i) => i !== cur).map(p => [`Move to ${label(p.id)}`, () => move(m, p.id)]),
  ['Move to a new plate', () => move(m, 'new')], '-',
];

function render() {
  const bar = $('plate-tabs');
  bar.replaceChildren(...list.map((p, i) => {
    const tab = document.createElement('div');
    tab.className = 'plate-tab' + (i === cur ? ' active' : '');
    tab.dataset.id = p.id;
    const name = Object.assign(document.createElement('button'), { textContent: label(p.id), title: 'Right-click or double-click to rename' });
    name.onclick = () => show(p.id);
    name.ondblclick = () => rename(p.id);
    tab.append(name);
    if (i === cur && list.length > 1) {
      const x = Object.assign(document.createElement('button'), { textContent: '×', title: 'Delete this plate', className: 'plate-del' });
      x.onclick = () => remove(p.id);
      tab.append(x);
    }
    return tab;
  }), Object.assign(document.createElement('button'), { textContent: '+', title: 'Add a plate', id: 'plate-add', onclick: add }));
  bar.querySelector('.active').scrollIntoView({ block: 'nearest', inline: 'nearest' });
  $('plate-name').textContent = list.length > 1 ? label(currentId()) : '';
  const sel = $('ob-plate');
  sel.parentElement.hidden = list.length < 2;
  sel.replaceChildren(new Option('Choose…', ''), ...list.filter((_, i) => i !== cur).map(p => new Option(label(p.id), p.id)), new Option('New plate', 'new'));
}

export function init(c, part, isBusy) {
  ctx = c; partOf = part; busy = isBusy;
  $('ob-plate').onchange = () => {
    const v = $('ob-plate').value, m = ctx.selected();
    $('ob-plate').value = '';
    if (v && m) move(m, v === 'new' ? v : Number(v));
  };
  addMenu(e => {
    const tab = e.target.closest?.('.plate-tab');
    if (!tab) return null;
    const id = Number(tab.dataset.id);
    return [label(id), ['Rename…', () => rename(id)], ['Add a plate', add], '-', ['Delete plate', () => remove(id), '', list.length < 2 ? 'off danger' : 'danger']];
  });
  longPress($('plate-tabs'));
  render();
}
