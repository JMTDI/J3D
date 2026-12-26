// OrcaSlicer-style per-object / per-region settings, support volumes, filament slots and 3MF projects.
import * as THREE from 'three';
import { autoName, download } from './print.js';
import { pickFile } from './pick.js';
import * as paint from './paint.js';
import * as plates from './plates.js';
import * as events from './events.js';
import * as layerevents from './layerevents.js';
import { plateOrigin } from './printers.js';
import { newId } from './meshgen.js';
import { assignHelpers, units } from './parts.js';
import { askGcode } from './ask.js';

const $ = id => document.getElementById(id);
const ROLES = { part: 'Part', modifier: 'Modifier region', blocker: 'Support blocker', enforcer: 'Support enforcer' };
const DEFAULT_COLORS = ['#f2754e', '#ffffff', '#4f9dff', '#3ddc84'];
let ctx, seq = 0;
export const slots = JSON.parse(localStorage.getItem('j3d-slots') || 'null') || DEFAULT_COLORS.map((color, i) => ({ color, filament: '' }));
export const saveSlots = () => localStorage.setItem('j3d-slots', JSON.stringify(slots));

export const slotOf = m => Math.min(4, Math.max(1, m.userData.orca?.slot || 1));
const settingsOf = m => m.userData.orca?.settings || {};
const orcaOf = m => (m.userData.orca ||= { slot: 1, settings: {} });

export function parseLines(text) {
  const out = {};
  for (const l of text.split('\n')) {
    const m = /^\s*([a-z][a-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(l);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
const toLines = o => Object.entries(o || {}).map(([k, v]) => `${k} = ${v}`).join('\n');

function triangles(m, center) {
  m.updateWorldMatrix(true, false);
  const pos = m.geometry.attributes.position, idx = m.geometry.index;
  const n = idx ? idx.count : pos.count, out = new Array(n * 3), v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(m.matrixWorld);
    out[i * 3] = v.x + center[0]; out[i * 3 + 1] = -v.z + center[1]; out[i * 3 + 2] = v.y; // editor Y-up → slicer Z-up
  }
  return out;
}

// settings Orca only takes for a whole object; the others can differ between its volumes
const WHOLE_OBJECT = /^(enable_support$|support_|tree_support|raft_|brim_|enforce_support|layer_height$)/;
function splitSettings(u) {
  const each = u.map(m => paint.objectSettings(m, settingsOf(m))), settings = {};
  for (const s of each) for (const [k, v] of Object.entries(s)) if (!Object.hasOwn(settings, k) && (WHOLE_OBJECT.test(k) || each.every(o => o[k] === v))) settings[k] = v;
  const own = u.map((m, i) => ({
    ...Object.fromEntries(Object.entries(each[i]).filter(([k]) => !Object.hasOwn(settings, k))),
    ...(slotOf(m) !== slotOf(u[0]) ? { extruder: String(slotOf(m)) } : {}),
  }));
  return { settings, own };
}

// One object per thing to print (the volumes of an imported object stay one), with the modifier / blocker / enforcer
// volumes in the object they sit in.
export function buildPlate(meshes = ctx.meshes) {
  const bed = ctx.cfg().center, list = units(meshes), helpers = assignHelpers(meshes, list);
  const objects = list.map(u => {
    const { settings, own } = splitSettings(u);
    return { name: u[0].userData.name, extruder: slotOf(u[0]), settings, volumes: [
      ...u.map((m, i) => ({ role: 'part', name: u.length > 1 ? m.userData.name : undefined, settings: own[i], tris: triangles(m, bed), paint: paint.volumeData(m) })),
      ...helpers.get(u).map(h => ({ role: h.userData.role, name: h.userData.name, settings: settingsOf(h), tris: triangles(h, bed) })),
    ] };
  });
  const orphans = meshes.filter(m => m.userData.role).length - [...helpers.values()].reduce((n, h) => n + h.length, 0);
  return { plate: { objects }, orphans };
}

// The verified single-STL path stays the default; plates are used only when Orca-specific data exists.
export const needsPlate = () =>
  ctx.meshes.some(m => m.userData.role || slotOf(m) !== 1 || Object.keys(settingsOf(m)).length || paint.needsPlate(m));

// painted triangles print with their own filaments, so those need profiles too
export const usedSlots = () => [...new Set(ctx.solids().flatMap(m => [slotOf(m), ...paint.slotsOf(m)]))].sort();

function refresh() {
  const m = ctx.selected();
  const on = !!m;
  for (const id of ['ob-slot', 'ob-settings']) $(id).disabled = !on;
  $('ob-role').disabled = !on || m?.userData.type === 'cad';
  $('ob-name').textContent = m ? `${m.userData.name}` : 'Select an object';
  if (!m) { $('ob-settings').value = ''; return; }
  $('ob-role').value = m.userData.role || 'part';
  $('ob-slot').value = String(slotOf(m));
  $('ob-slot').parentElement.style.display = m.userData.role ? 'none' : '';
  $('ob-settings').value = toLines(settingsOf(m));
  $('ob-settings').placeholder = m.userData.role === 'modifier'
    ? 'Settings applied inside this region:\nsparse_infill_density = 60%\nwall_loops = 4'
    : m.userData.role ? 'Blockers/enforcers need no settings' : 'Settings for this object only:\nsparse_infill_density = 40%\nlayer_height = 0.12';
}

function paintSlot(m) {
  if (!m.userData.role) m.material.color.set(slots[slotOf(m) - 1].color);
}

function addVolume(role) {
  const t = ctx.selected();
  const b = t && !t.userData.role ? new THREE.Box3().setFromObject(t) : null;
  const size = b ? b.getSize(new THREE.Vector3()) : new THREE.Vector3(20, 20, 20);
  const c = b ? b.getCenter(new THREE.Vector3()) : new THREE.Vector3(0, 10, 0);
  const m = ctx.addPart({ type: 'box', name: ROLES[role], role, position: [c.x, c.y, c.z], size: [size.x * 0.6, size.y * 0.6, size.z * 0.6], color: '#ffffff' }, true);
  ctx.restoreLook(m);
}

async function save3mf() {
  const all = plates.all().filter(p => p.meshes.some(m => !m.userData.role));
  if (!(plates.count() > 1 ? all : ctx.solids()).length) return ctx.toast('Nothing to save');
  const [x, y, z] = ctx.cfg().bed, [cx, cy] = ctx.cfg().center;
  let plate, orphans = 0;
  if (plates.count() > 1) {
    // Orca keeps every plate of a project side by side, so each object moves to its plate's place
    plate = { objects: [], plates: [] };
    all.forEach((p, i) => {
      const built = buildPlate(p.meshes), [ox, oy] = plateOrigin(i, all.length, [x, y]);
      orphans += built.orphans;
      for (const o of built.plate.objects) {
        for (const v of o.volumes) for (let k = 0; k < v.tris.length; k += 3) { v.tris[k] += ox; v.tris[k + 1] += oy; }
        plate.objects.push({ ...o, plate: i });
      }
      plate.plates.push({ name: p.name, events: layerevents.adapt(p.events) });
    });
  } else {
    ({ plate, orphans } = buildPlate());
    plate.events = layerevents.forSlicer();
  }
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => `${cx + i * x / 2}x${cy + j * y / 2}`);
  plate.bed = { printable_area: corners, printable_height: String(z) };
  const r = await fetch('/api/plate3mf', { method: 'POST', body: JSON.stringify(plate) });
  if (!r.ok) throw new Error('3MF export failed');
  download(await r.blob(), `${autoName(plates.count() > 1 ? plates.allSolids() : ctx.solids(), 'plate')}.3mf`);
  const saved = plate.plates ? `Saved 3MF with ${plate.plates.length} plate${plate.plates.length === 1 ? '' : 's'}` : 'Saved 3MF';
  ctx.toast(orphans ? `${saved} — ${orphans} region box(es) outside any object were skipped` : `${saved} (open it in OrcaSlicer)`, 5000);
}

export async function import3mf(buf) {
  {
    {
      const r = await fetch('/api/read3mf', { method: 'POST', body: buf });
      const plate = await r.json();
      if (plate.error) throw new Error(plate.error);
      if (plate.plates.length > 1 && plates.isBusy()) throw new Error('wait for the slice to finish first');
      const [cx, cy] = ctx.cfg().center;
      let count = 0;
      // height changes belong to the file's layout, so they only come along onto an empty plate
      const blank = () => !ctx.meshes.length && !events.get().length;
      // custom G-code is only kept if the user says so
      const custom = plate.plates.flatMap((p, n) => (n ? plate.objects.some(o => o.plate === n) : blank()) ? p.events.filter(e => e.type === 'gcode') : []);
      const keepCode = custom.length && await askGcode(custom);
      // the file's first plate goes on the plate on screen, its other plates become new ones
      const home = plates.currentId();
      for (const [n, from] of plate.plates.entries()) {
        const here = plate.objects.filter(o => o.plate === n);
        if (n && !here.length) continue;
        if (n) plates.open(from.name);
        const empty = blank();
        // kept G-code goes when the models it came with do
        const owner = keepCode && here.length && from.events.some(e => e.type === 'gcode') ? newId('imp') : undefined;
        for (const o of here) {
          // several volumes of one object keep belonging together here
          const group = o.volumes.filter(v => v.role === 'part').length > 1 ? newId('grp') : undefined;
          for (const v of o.volumes) {
            const g = new THREE.BufferGeometry(), p = new Float32Array(v.tris.length);
            for (let i = 0; i < p.length; i += 3) { p[i] = v.tris[i] - cx; p[i + 1] = v.tris[i + 2]; p[i + 2] = -(v.tris[i + 1] - cy); }
            g.setAttribute('position', new THREE.BufferAttribute(p, 3));
            g.computeBoundingBox();
            const c = g.boundingBox.getCenter(new THREE.Vector3());
            g.translate(-c.x, -c.y, -c.z);
            g.computeVertexNormals();
            const id = 'imp' + ++seq + '_' + Date.now();
            ctx.cadGeos.set(id, g);
            const role = v.role === 'part' ? undefined : v.role, slot = Math.min(4, v.extruder || o.extruder || 1);
            // a solid's volume only has Orca's stock name, so the object's own name says more
            const m = ctx.addPart({ type: 'mesh', cadId: id, name: (/^normal part \d+$/.test(v.name) ? o.name : v.name) || o.name, role, position: c.toArray(), color: slots[slot - 1].color,
              orca: { slot, settings: role ? v.settings : { ...o.settings, ...v.settings }, paint: role ? undefined : paint.fromImport(v.paint, g), group: role ? undefined : group, owner: empty ? owner : undefined } }, false);
            ctx.restoreLook(m);
            count++;
          }
        }
        const kept = from.events.filter(e => keepCode || e.type !== 'gcode').map(e => (e.type === 'gcode' ? { ...e, owner } : e));
        if (empty && kept.length) events.set(kept);
      }
      plates.show(home);
      ctx.pushHistory();
      const holes = plate.skipped ? `. Left out ${plate.skipped} negative part${plate.skipped === 1 ? '' : 's'} (J3D can’t cut holes with them)` : '';
      ctx.toast(`Imported ${count} volume${count === 1 ? '' : 's'} from 3MF${holes}`, holes ? 8000 : 4000);
    }
  }
}
function open3mf() {
  pickFile('.3mf', async f => {
    try { await import3mf(await f.arrayBuffer()); } catch (e) { ctx.toast('3MF import: ' + e.message, 6000); }
  });
}

export function init(c) {
  ctx = c;
  for (const [k, l] of Object.entries(ROLES)) $('ob-role').add(new Option(l, k));
  for (let i = 1; i <= 4; i++) $('ob-slot').add(new Option(`Filament ${i}`, String(i)));
  $('ob-role').onchange = () => {
    const m = ctx.selected();
    if (!m) return;
    m.userData.role = $('ob-role').value === 'part' ? undefined : $('ob-role').value;
    if (m.userData.role) { m.material = m.material.clone(); ctx.restoreLook(m); } else Object.assign(m.material, { transparent: false, opacity: 1, depthWrite: true });
    paintSlot(m);
    ctx.pushHistory(); refresh();
  };
  $('ob-slot').onchange = () => { const m = ctx.selected(); if (!m) return; orcaOf(m).slot = +$('ob-slot').value; paintSlot(m); ctx.pushHistory(); };
  $('ob-settings').onchange = () => {
    const m = ctx.selected();
    if (!m) return;
    orcaOf(m).settings = parseLines($('ob-settings').value);
    ctx.pushHistory();
  };
  $('ob-add-modifier').onclick = () => addVolume('modifier');
  $('ob-add-blocker').onclick = () => addVolume('blocker');
  $('ob-add-enforcer').onclick = () => addVolume('enforcer');
  $('ob-save3mf').onclick = () => save3mf().catch(e => ctx.toast(e.message, 6000));
  $('ob-open3mf').onclick = open3mf;
  ctx.onSelect = refresh;
  refresh();
}
