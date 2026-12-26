import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import * as orca from './orca.js';
import * as ui from './ui.js';
import * as nav from './nav.js';
import * as prepare from './prepare.js';
import * as fc from './fc.js';
import * as project from './project.js';
import * as checks from './checks.js';
import * as quality from './quality.js';
import * as paint from './paint.js';
import * as device from './device.js';
import * as printlog from './printlog.js';
import * as library from './library.js';
import { detectLocal, listModels } from './ai.js';
import { webSearch } from './websearch.js';
import { autoName, bounds, download, flashforgeDetail, sendFlashforge, toGLB, toOBJ, toSTL } from './print.js';
import { frameGate } from './redraw.js';
import * as password from './password.js';
import * as twostep from './twostep.js';
import * as publicAddress from './public.js';
import * as backups from './backups.js';
import { PRINTERS, fetchPrinter, printerOf } from './printers.js';
import * as transform from './transform.js';
import * as fleet from './fleet.js';
import * as plates from './plates.js';
import * as autosave from './autosave.js';
import * as theme from './theme.js';
import { showVersions } from './versions.js';
import { dropOrphans } from './meshgen.js';
import { dropMoves } from './parts.js';
import * as orient from './orient.js';
import * as cuttool from './cuttool.js';
import { download as fcDownload } from './fc/rpc.js';
import { pickFile } from './pick.js';
import { askGcode } from './ask.js';

const $ = id => document.getElementById(id);
const OFFLINE = '__offline__';
const store = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
// The selected printer's own settings win over the last saved form. An empty field counts too once there are several
// printers, so one never picks up another's address; with a single printer it can still be pre-filled from OrcaSlicer.
if (fleet.exists()) {
  for (const k of fleet.FIELDS) {
    const v = fleet.active()[k];
    if (v !== undefined && (v || fleet.list().length > 1)) store[k] = v;
  }
}
const cfg = () => {
  const bed = [+$('bed-x').value || 220, +$('bed-y').value || 220, +$('bed-z').value || 250], printer = printerOf($('pr-model').value);
  return {
    aiUrl: $('model-pick').value === OFFLINE ? '' : $('ai-url').value.trim(), aiKey: $('ai-key').value.trim(), aiModel: $('ai-model').value.trim(),
    model: $('pr-model').value, type: $('pr-type').value, format: $('pr-format').value, serial: $('pr-serial').value.trim(), url: $('pr-url').value.trim(), key: $('pr-key').value.trim(),
    name: fleet.active()?.name || printer.label, printerId: fleet.active()?.id ?? '',
    bed,
    // where the middle of the plate is in slicer coordinates: not half the size on delta printers, whose origin is in the middle
    center: [0, 1].map(i => bed[i] / 2 + (printer.center ? printer.center[i] - printer.bed[i] / 2 : 0)),
  };
};
// printers picked before need an option before the saved choice can be restored
for (const p of Object.values(PRINTERS)) if (![...$('pr-model').options].some(o => o.value === p.id)) $('pr-model').add(new Option(p.label, p.id));
for (const [k, v] of Object.entries(store)) if ($(k)) $(k).value = v;
// the printer already set up becomes the first of "my printers"
if (!fleet.exists()) {
  const values = Object.fromEntries(fleet.FIELDS.map(k => [k, store[k] ?? $(k)?.value ?? '']));
  fleet.add(printerOf(values['pr-model']).label, values);
}
// the printer whose settings are still on their way into the form; saving then would give it the previous one's
let filling = '';
function saveSettings() {
  if (filling) return;
  const ids = ['sl-process', 'sl-filament', 'ai-url', 'ai-key', 'ai-model', 'search-key', 'lib-token', 'lib-mwtoken', 'lib-mmfkey', 'lib-cultsuser', 'lib-cultskey', 'pr-model', 'pr-type', 'pr-format', 'pr-serial', 'pr-url', 'pr-key', 'bed-x', 'bed-y', 'bed-z'];
  localStorage.setItem('j3d-settings', JSON.stringify({ ...Object.fromEntries(ids.map(i => [i, $(i).value])) }));
  // profile picks belong to a printer only once its lists are the ones on screen
  if (fleet.exists()) fleet.update(formValues(prepare.listedFor() === fleet.active().id));
  rebuildBed();
  updateInfo();
}
const formValues = picks => Object.fromEntries(fleet.FIELDS.filter(k => picks || !k.startsWith('sl-')).map(k => [k, $(k).value]));

// ---- scene ----
const viewport = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(devicePixelRatio);
viewport.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 1, 5000);
camera.position.set(220, 200, 280);
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a93aa, 1.3));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(150, 300, 200);
scene.add(sun);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true; orbit.dampingFactor = 0.12; orbit.zoomToCursor = true;
orbit.target.set(0, 40, 0);
const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.addEventListener('dragging-changed', e => { orbit.enabled = !e.value; });
gizmo.addEventListener('objectChange', () => { if (snap.checked) applySnap(); updateInfo(); });
gizmo.addEventListener('mouseUp', () => pushHistory());
scene.add(gizmo.getHelper());

const snap = $('snap');
function applySnap() {
  const o = gizmo.object;
  if (o) o.position.set(Math.round(o.position.x / 5) * 5, Math.round(o.position.y / 5) * 5, Math.round(o.position.z / 5) * 5);
}

let bedGroup;
function rebuildBed() {
  if (bedGroup) { scene.remove(bedGroup); bedGroup.traverse(o => { o.geometry?.dispose(); }); }
  const [bx, by, bz] = cfg().bed;
  bedGroup = new THREE.Group();
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(bx, by), new THREE.MeshBasicMaterial({ color: localStorage.getItem('j3d-bed') === 'solid' ? theme.color('--bed') : theme.color(), side: THREE.DoubleSide, ...(localStorage.getItem('j3d-bed') === 'solid' ? {} : { transparent: true, opacity: 0.07, depthWrite: false }) }));
  plate.rotation.x = -Math.PI / 2; plate.position.y = -0.2;
  const grid = new THREE.GridHelper(Math.max(bx, by), Math.round(Math.max(bx, by) / 10), theme.color('--grid1'), theme.color('--grid2'));
  grid.scale.set(bx / Math.max(bx, by), 1, by / Math.max(bx, by));
  const vol = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(bx, bz, by)), new THREE.LineBasicMaterial({ color: theme.color(), transparent: true, opacity: 0.22 }));
  vol.position.y = bz / 2;
  bedGroup.add(plate, grid, vol);
  scene.add(bedGroup);
}

function resize() {
  const { clientWidth: w, clientHeight: h } = viewport;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
const due = frameGate(camera, renderer.domElement);
(function loop() { requestAnimationFrame(loop); orbit.update(); if (due()) renderer.render(scene, camera); })();

// ---- objects ----
const meshes = [];
// Modifier / support blocker / enforcer volumes are slicer helpers, not part of the printed model.
const solids = () => meshes.filter(m => !m.userData.role);
let selected = null;

// Imported CAD solids can't be rebuilt from parameters, so their geometry is kept by id.
const cadGeos = new Map();
let cadSeq = 0;
function makeGeometry(p) {
  switch (p.type) {
    case 'cad': case 'mesh': return cadGeos.get(p.cadId) || new THREE.BoxGeometry(1, 1, 1);
    case 'sphere': return new THREE.SphereGeometry(0.5, 32, 20);
    case 'cylinder': return new THREE.CylinderGeometry(0.5, 0.5, 1, 40);
    case 'cone': return new THREE.ConeGeometry(0.5, 1, 40);
    case 'torus': return new THREE.TorusGeometry(0.35, 0.15, 16, 40).rotateX(Math.PI / 2);
    case 'capsule': return new THREE.CapsuleGeometry(0.25, 0.5, 8, 24);
    case 'lathe': {
      const pts = (p.profile || [[10, 0], [10, 20]]).map(([r, y]) => new THREE.Vector2(Math.max(0.05, +r), +y));
      return new THREE.LatheGeometry(pts, 48);
    }
    default: return new THREE.BoxGeometry(1, 1, 1);
  }
}
// Unit bounding sizes, so `size` maps directly to millimetres.
const unitSize = { torus: [1, 0.3, 1], capsule: [0.5, 1, 0.5], lathe: [1, 1, 1] };

function addPart(p, record = true) {
  const type = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'lathe', 'cad', 'mesh'].includes(p.type) ? p.type : 'box';
  const part = { ...p, type };
  const mesh = new THREE.Mesh(makeGeometry(part), new THREE.MeshStandardMaterial({
    color: new THREE.Color(/^#[0-9a-f]{3,8}$/i.test(p.color) ? p.color : '#4f9dff'), roughness: 0.55, metalness: 0.05,
  }));
  const num = (v, d) => (Number.isFinite(+v) ? +v : d);
  const size = (p.size || [20, 20, 20]).map((v, i) => Math.max(0.5, num(v, 20)) / (unitSize[type]?.[i] ?? 1));
  mesh.scale.set(...(type === 'lathe' || type === 'cad' || type === 'mesh' ? [1, 1, 1] : size));
  mesh.position.set(...(p.position || [0, 0, 0]).map(v => num(v, 0)));
  mesh.rotation.set(...(p.rotation || [0, 0, 0]).map(v => THREE.MathUtils.degToRad(num(v, 0))));
  mesh.userData = { type, profile: p.profile, name: p.name || type, cadId: p.cadId, role: p.role, orca: p.orca, fromCad: p.fromCad };
  orcaLook(mesh);
  scene.add(mesh);
  meshes.push(mesh);
  if (record) { select(mesh); pushHistory(); }
  return mesh;
}

const ROLE_COLOR = { modifier: '#ff9f1c', blocker: '#ff4d4d', enforcer: '#3ddc84' };
function orcaLook(m) {
  const c = ROLE_COLOR[m.userData.role];
  if (!c) return;
  m.material.color.set(c);
  Object.assign(m.material, { transparent: true, opacity: 0.35, depthWrite: false });
}

function removeMesh(m) {
  if (selected === m) select(null);
  scene.remove(m);
  if (m.userData.type !== 'cad' && m.userData.type !== 'mesh') m.geometry.dispose();
  meshes.splice(meshes.indexOf(m), 1);
}

function select(m) {
  selected = m;
  if (m) $('color').value = '#' + m.material.color.getHexString();
  // no handles over a slice preview
  if (m && !$('vp-preview').classList.contains('active')) gizmo.attach(m); else gizmo.detach();
  renderList();
  updateInfo();
  ctx.onSelect?.();
}

function renderList() {
  const ul = $('objects');
  ul.innerHTML = '';
  meshes.forEach((m, i) => {
    const li = document.createElement('li');
    li.className = m === selected ? 'sel' : '';
    const role = m.userData.role, slot = orca.slotOf(m);
    const sw = document.createElement('span'), nm = document.createElement('span');
    sw.className = 'sw'; sw.style.background = role ? '#' + m.material.color.getHexString() : orca.slots[slot - 1].color;
    nm.textContent = `${m.userData.name} ${i + 1}`;
    li.append(sw, nm);
    if (role || slot > 1) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = role || `F${slot}`; li.appendChild(t); }
    li.onclick = () => { commitField(); select(m); };
    ul.appendChild(li);
  });
}

function updateInfo() {
  transform.show(selected, cfg().bed);
  if (!solids().length) { $('info').textContent = 'Scene is empty'; return; }
  const b = bounds(solids()), s = b.getSize(new THREE.Vector3()), [bx, by, bz] = cfg().bed;
  const fits = s.x <= bx && s.z <= by && s.y <= bz && b.min.y >= -0.01;
  $('info').textContent =
    `Size: ${s.x.toFixed(1)} × ${s.z.toFixed(1)} × ${s.y.toFixed(1)} mm\n` +
    `Objects: ${solids().length}\n` +
    (s.x > bx || s.z > by || s.y > bz ? 'Larger than build volume' : b.min.y < -0.01 ? 'Warning: Below the bed (use Drop to bed)' : b.min.y > 0.5 ? 'Warning: Floating above bed' : fits ? 'Fits build volume' : '');
}

// ---- undo/redo ----
const partOf = m => ({
  type: m.userData.type, profile: m.userData.profile, name: m.userData.name, cadId: m.userData.cadId, role: m.userData.role, orca: m.userData.orca, fromCad: m.userData.fromCad,
  position: m.position.toArray(), rotation: [m.rotation.x, m.rotation.y, m.rotation.z].map(THREE.MathUtils.radToDeg),
  scale: m.scale.toArray(), color: '#' + m.material.color.getHexString(),
});
const ser = () => JSON.stringify(plates.state());
// historyPlate: the plate each entry was made on, which undo and redo bring back on screen
let history = [], historyPlate = [], hi = -1;
function pushHistory() {
  // temperature steps and colour changes go when their model does
  dropOrphans(ctx);
  const now = ser();
  // a gizmo click without a drag changes nothing and must not throw away redo
  if (now !== history[hi]) {
    history = history.slice(0, hi + 1);
    history.push(now);
    historyPlate.length = hi + 1;
    historyPlate.push(plates.currentId());
    hi = history.length - 1;
  }
  prepare.markStale();
  renderList(); updateInfo();
  autosave.changed();
}
// `on` lists the ids of the plate to show, best first
function restore(json, on = []) {
  [...meshes].forEach(removeMesh);
  plates.load(JSON.parse(json), on, o => {
    const m = addPart({ ...o }, false);
    m.scale.set(...o.scale);
    return m;
  });
  select(null);
}
function undo() { if (hi > 0) { restore(history[--hi], [historyPlate[hi + 1], historyPlate[hi]]); prepare.markStale(); autosave.changed(); } }
function redo() { if (hi < history.length - 1) { restore(history[++hi], [historyPlate[hi]]); prepare.markStale(); autosave.changed(); } }

function geometryFrom(positions) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.computeVertexNormals();
  return g;
}

// brings back the plate from last time, then keeps saving it
async function resume() {
  try {
    const saved = await autosave.read();
    // not over anything added while the saved plate was being read
    if (saved && !meshes.length && history.length === 1) {
      for (const [id, positions] of saved.geometries) cadGeos.set(id, geometryFrom(positions));
      restore(saved.json, [saved.plate]);
      history = [ser()]; historyPlate = [plates.currentId()]; hi = 0;
      renderList(); updateInfo();
    }
  } catch (e) { console.warn('[autosave]', e); toast('Your last plate could not be brought back', 6000); }
  autosave.start(() => ({ json: ser(), plate: plates.currentId() }), id => cadGeos.get(id).attributes.position.array);
  plates.onSwitch(autosave.changed);
}

$('earlier').onclick = async () => {
  showVersions('Earlier plate versions', await autosave.versions(), async id => {
    if (plates.isBusy()) return toast('Wait for the slice to finish first');
    const v = await autosave.version(id);
    if (!v) return toast('That version is no longer kept');
    // the plates as they are now become a version too
    autosave.keepNow();
    for (const [key, positions] of v.geometries) if (!cadGeos.has(key)) cadGeos.set(key, geometryFrom(positions));
    restore(v.json, [v.plate]);
    pushHistory();
    toast('Brought back that version');
  });
};

$('clear-all').onclick = () => {
  if (!meshes.length && plates.count() === 1) return;
  if (!confirm('Remove everything from all plates? Undo or Earlier versions brings it back.')) return;
  restore(JSON.stringify({ parts: [], events: [] }), [1]);
  pushHistory();
};

// ---- UI wiring ----
document.querySelectorAll('.mode').forEach(b => b.onclick = () => {
  gizmo.setMode(b.dataset.mode);
  document.querySelectorAll('.mode').forEach(x => x.classList.toggle('active', x === b));
});
$('color').oninput = e => { if (selected) selected.material.color.set(e.target.value); };
$('color').onchange = pushHistory;
$('delete').onclick = () => { if (selected) { removeMesh(selected); pushHistory(); } };
$('duplicate').onclick = () => {
  if (!selected) return;
  // the copy gets its own slicer settings, not a reference to the original's, and stays when CAD sends again
  const m = selected, c = addPart({ ...m.userData, fromCad: undefined, orca: m.userData.orca && { ...structuredClone(m.userData.orca), group: undefined }, color: '#' + m.material.color.getHexString() }, false);
  c.position.copy(m.position).add(new THREE.Vector3(10, 0, 10));
  c.rotation.copy(m.rotation); c.scale.copy(m.scale);
  select(c); pushHistory();
};
// each part comes down on its own; see parts.js for what moves together
function dropToBed(least, sunk) {
  const moves = dropMoves(meshes, least, sunk);
  if (!moves.length) return;
  for (const { objects, by } of moves) for (const o of objects) { o.position.y -= by; o.updateMatrixWorld(true); }
  pushHistory();
}
$('drop').onclick = () => dropToBed();
transform.init(() => selected, () => cfg().bed, pushHistory);
$('undo').onclick = undo;
$('redo').onclick = redo;
addEventListener('keydown', e => {
  // these act on the plate, so only while it is on screen
  if (document.body.dataset.ws !== 'prepare' || document.querySelector('dialog[open]') || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  const key = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  if (mod && key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && key === 'y') { e.preventDefault(); redo(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') $('delete').click();
});

// click-to-select (ignores drags)
const ray = new THREE.Raycaster();
let down = null;
// On touch a field keeps focus while a tap selects something else, which overwrites what was typed into it.
// Blurring it first fires its change while its object is still the selected one.
function commitField() {
  const f = document.activeElement;
  if (f?.matches('#ob-move input, #ob-settings')) f.blur();
}
// capture: before a tap or a long-press on the plate can select
$('viewport').addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') commitField(); }, true);
renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4 || gizmo.dragging) return;
  const r = renderer.domElement.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = ray.intersectObjects(meshes, false)[0];
  if (hit) select(hit.object); else if (!gizmo.axis) select(null);
});

// settings
function changeModel(picks) {
  const printer = printerOf($('pr-model').value);
  [$('bed-x').value, $('bed-y').value, $('bed-z').value] = printer.bed;
  // the Flashforge connection only talks to Flashforge printers
  if (printer.vendor !== 'Flashforge' && $('pr-type').value === 'flashforge') $('pr-type').value = 'download';
  else if (printer.vendor === 'Flashforge' && $('pr-type').value === 'download' && $('pr-serial').value) $('pr-type').value = 'flashforge';
  fleet.autoName(printer.label);
  saveSettings();
  prepare.changePrinter(picks);
  quality.refresh();
  renderFleet();
}

// ---- my printers ----
function renderFleet() {
  for (const id of ['fleet-sel', 'pr-fleet']) {
    $(id).replaceChildren(...fleet.list().map(p => new Option(p.name, p.id)));
    $(id).value = fleet.active().id;
  }
  if (document.activeElement !== $('pr-name')) $('pr-name').value = fleet.active().name;
  $('pr-remove').disabled = fleet.list().length < 2;
}

// Fills the form with a saved printer and reloads everything that depends on it.
async function showPrinter(entry) {
  const id = entry['pr-model'];
  filling = entry.id;
  try { await fetchPrinter(id); } catch (e) { toast('Could not load that printer’s profiles: ' + e.message, 6000); }
  if (fleet.active().id !== entry.id) return;
  const known = catalog.find(p => p.id === id);
  if (known) fillPrinters(known.vendor, id);
  if (![...$('pr-model').options].some(o => o.value === id)) $('pr-model').add(new Option(printerOf(id).label, id));
  if (known) $('pr-vendor').value = known.vendor;
  for (const k of fleet.FIELDS) if (!k.startsWith('sl-')) $(k).value = entry[k] ?? '';
  shown = id;
  filling = '';
  $('pr-msg').textContent = '';
  saveSettings();
  renderFleet();
  await prepare.changePrinter(entry);
  quality.refresh();
}

function switchPrinter(id) {
  if (id === fleet.active().id) return;
  saveSettings();
  const entry = fleet.select(id);
  if (entry) showPrinter(entry);
}

function addPrinter() {
  saveSettings();
  const printer = printerOf($('pr-model').value);
  const entry = fleet.add(printer.label, { 'pr-model': $('pr-model').value, 'pr-type': 'download', 'pr-format': '3mf', 'pr-url': '', 'pr-key': '', 'pr-serial': '', 'bed-x': $('bed-x').value, 'bed-y': $('bed-y').value, 'bed-z': $('bed-z').value, 'sl-process': $('sl-process').value, 'sl-filament': $('sl-filament').value });
  showPrinter(entry);
  editPrinter();
}

function editPrinter() {
  if (!$('settings-dlg').open) $('settings-dlg').showModal();
  $('pr-head').scrollIntoView({ block: 'start' });
}

$('fleet-sel').onchange = () => switchPrinter($('fleet-sel').value);
$('pr-fleet').onchange = () => switchPrinter($('pr-fleet').value);
$('fleet-add').onclick = $('pr-add').onclick = addPrinter;
$('fleet-edit').onclick = editPrinter;
$('pr-name').onchange = () => { fleet.rename($('pr-name').value); $('pr-name').value = fleet.active().name; renderFleet(); };
$('pr-remove').onclick = () => {
  if (!confirm(`Remove "${fleet.active().name}" from your printers?`)) return;
  const next = fleet.remove(fleet.active().id);
  if (next) showPrinter(next);
};

// ---- printer picker: any printer OrcaSlicer has a profile for ----
let catalog = [], shown = $('pr-model').value;
function fillPrinters(vendor, id) {
  const list = catalog.filter(p => p.vendor === vendor);
  $('pr-model').replaceChildren(...list.map(p => new Option(p.label, p.id)));
  const usual = list.find(p => p.id === id) || list.find(p => /0\.4 nozzle|\(0\.4|AD5X|V3 SE/i.test(p.label)) || list[0];
  if (usual) $('pr-model').value = usual.id;
}

async function pickPrinter() {
  const id = $('pr-model').value;
  $('pr-list-msg').textContent = 'Loading printer…';
  try {
    await fetchPrinter(id);
    if ($('pr-model').value !== id) return;
    shown = id;
    $('pr-list-msg').textContent = '';
    changeModel();
  } catch (e) {
    $('pr-list-msg').textContent = 'Could not load that printer: ' + e.message;
    const last = catalog.find(p => p.id === shown);
    if (last) { $('pr-vendor').value = last.vendor; fillPrinters(last.vendor, shown); }
  }
}

async function loadCatalog() {
  let data;
  try { data = await fetch('/api/printers').then(r => r.json()); } catch { return; }
  if (!data.printers) return;
  catalog = data.printers;
  const vendors = [...new Set(catalog.map(p => p.vendor))];
  const current = catalog.find(p => p.id === $('pr-model').value);
  $('pr-vendor').replaceChildren(...vendors.map(v => new Option(v === 'BBL' ? 'Bambu Lab' : v, v)));
  if (current) { $('pr-vendor').value = current.vendor; fillPrinters(current.vendor, current.id); }
  $('pr-list-msg').textContent = data.downloading ? 'Downloading OrcaSlicer’s printer profiles (about a minute)…'
    : data.error ? 'Could not download all printers: ' + data.error : `${catalog.length} printers`;
  if (data.downloading) setTimeout(loadCatalog, 5000);
}
$('pr-vendor').onchange = () => { fillPrinters($('pr-vendor').value); pickPrinter(); };
$('pr-model').onchange = pickPrinter;
renderFleet();
// a printer chosen on another device arrives with the synced settings, before this browser knows it
if (store['pr-model'] && !Object.hasOwn(PRINTERS, store['pr-model'])) {
  fetchPrinter(store['pr-model']).then(p => {
    $('pr-model').add(new Option(p.label, p.id));
    $('pr-model').value = shown = p.id;
    changeModel(fleet.active());
    return loadCatalog();
  }).catch(e => { $('pr-list-msg').textContent = e.message; loadCatalog(); });
} else loadCatalog();
$('pr-type').onchange = () => {
  if ($('pr-type').value !== 'flashforge') return;
  const printer = printerOf($('pr-model').value);
  if (printer.vendor !== 'Flashforge') {
    $('pr-model').replaceChildren(new Option(PRINTERS.ad5x.label, 'ad5x'));
    shown = 'ad5x';
    changeModel();
    loadCatalog();
  } else [$('bed-x').value, $('bed-y').value, $('bed-z').value] = printer.bed;
};
$('pr-test').onclick = async () => {
  const c = cfg();
  try {
    if (c.type !== 'flashforge') throw new Error('Test is available for Flashforge only');
    const d = await flashforgeDetail(c);
    $('pr-msg').textContent = `Connected: ${d.name || 'printer'} — ${d.status}, firmware ${d.firmwareVersion}`;
  } catch (e) { $('pr-msg').textContent = 'Failed: ' + e.message; }
};
$('send-gcode').onclick = () => {
  const c = cfg();
  if (c.type !== 'flashforge') return toast('Set the printer type to Flashforge in Settings first');
  pickFile('.gcode,.gx', async f => {
    try {
      const gcode = await f.text(), start = confirm(`Start printing ${f.name} on "${c.name}" now?`);
      if (!await printlog.roomOnSpools(c.printerId, printlog.slotGrams(gcode))) return;
      await sendFlashforge(f, f.name, c, { print: start });
      toast('G-code sent to printer');
      printlog.record({ printer: c, file: f.name, gcode, blob: f, start }, toast);
    } catch (e) { toast('Printer error: ' + e.message, 6000); }
  });
};
$('settings').onclick = () => { $('settings-dlg').showModal(); password.show(); twostep.show(); publicAddress.show(); backups.show(); };
password.init(toast, publicAddress.show);
twostep.init(toast, publicAddress.show);
publicAddress.init(toast);
backups.init(toast);
$('settings-dlg').addEventListener('close', () => {
  saveSettings();
  if ($('ai-url').value.trim() && localStorage.getItem('j3d-offline') !== '1') $('model-refresh').click();
  else renderPicker([]);
});

function renderPicker(models) {
  const cur = $('ai-model').value;
  const names = [...new Set([...(cur ? [cur] : []), ...models])];
  const pick = $('model-pick');
  pick.innerHTML = '';
  for (const m of names) pick.add(new Option(m, m));
  const hasUrl = !!$('ai-url').value.trim();
  if (!names.length && hasUrl) pick.add(new Option('(server default model)', ''));
  pick.add(new Option('No AI model', OFFLINE));
  pick.value = localStorage.getItem('j3d-offline') === '1' || (!names.length && !hasUrl) ? OFFLINE : cur || names[0] || '';
}
function fillModels(models) {
  $('ai-model-list').innerHTML = models.map(m => `<option value="${m.replace(/"/g, '&quot;')}">`).join('');
  if (models.length && !$('ai-model').value) $('ai-model').value = models[0];
  renderPicker(models);
}
$('model-pick').onchange = () => {
  const v = $('model-pick').value;
  localStorage.setItem('j3d-offline', v === OFFLINE ? '1' : '0');
  if (v !== OFFLINE) { $('ai-model').value = v; saveSettings(); }
};
$('model-refresh').onclick = async () => {
  localStorage.setItem('j3d-offline', '0');
  try {
    if ($('ai-url').value.trim()) fillModels(await listModels($('ai-url').value.trim(), $('ai-key').value.trim()));
    else { const f = await detectLocal(); if (!f) throw new Error('no local server found'); $('ai-url').value = f.url; fillModels(f.models); }
    saveSettings();
    toast('Models refreshed');
  } catch (e) { renderPicker([]); toast('Could not load models: ' + e.message); }
};
renderPicker([]);
if ($('ai-url').value.trim()) listModels($('ai-url').value.trim(), $('ai-key').value.trim()).then(fillModels).catch(() => {});
$('ai-detect').onclick = async () => {
  $('ai-msg').textContent = 'Scanning localhost…';
  const f = await detectLocal();
  if (!f) { $('ai-msg').textContent = 'No local server found on ports 11434, 8080, 1234, 8000 (or CORS is blocking it).'; return; }
  $('ai-url').value = f.url; fillModels(f.models);
  $('ai-msg').textContent = `Found ${f.name} with ${f.models.length} model(s).`;
};
$('ai-models').onclick = async () => {
  try { const m = await listModels($('ai-url').value.trim(), $('ai-key').value.trim()); fillModels(m); $('ai-msg').textContent = `${m.length} model(s) available.`; }
  catch (e) { $('ai-msg').textContent = 'Could not reach server: ' + e.message; }
};

// toast
function toast(msg, ms = 3500) {
  let t = $('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; }
  // a modal dialog is drawn above the page, so the message has to be inside it to be seen
  (document.querySelector('dialog[open]') || document.body).appendChild(t);
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.style.display = 'none'), ms);
}

$('search-test').onclick = async () => {
  const msg = $('search-msg');
  msg.textContent = 'Testing…';
  try { const r = await webSearch('3d printing', 1); msg.textContent = `Working via ${r.provider}: ${r.results[0]?.title || 'no results'}`; }
  catch (e) { msg.textContent = 'Failed: ' + e.message; }
};

// save / load (CAD solids are embedded as base64 vertex data)
const b64 = f32 => { let s = ''; const u = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength); for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
const unb64 = t => { const s = atob(t), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new Float32Array(u.buffer); };
$('save').onclick = () => {
  const d = JSON.parse(ser()), cad = {};
  for (const p of d.plates ? d.plates.flatMap(x => x.parts) : d.parts) if (p.cadId && !cad[p.cadId]) cad[p.cadId] = b64(cadGeos.get(p.cadId).attributes.position.array);
  download(JSON.stringify({ v: d.plates ? 5 : 4, ...d, cad, project: project.snapshot() }), 'scene.j3d.json', 'application/json');
};
$('load').onclick = () => pickFile('.json,' + library.ACCEPT, async file => {
  // a model picked here is imported; only scene files replace the plate
  if (!/\.json$/i.test(file.name)) return library.importFiles([file]);
  try {
    const d = JSON.parse(await file.text());
    const plated = Array.isArray(d.plates) && d.plates.length > 0;
    const parts = plated ? d.plates.flatMap(p => p.parts) : Array.isArray(d) ? d : d.parts;
    // checked first: restoring empties the plate
    if (!Array.isArray(parts) || !parts.every(o => o && Array.isArray(o.scale))) throw new Error('not a scene');
    const gcode = e => e?.type === 'gcode' && Number(e.z) > 0, list = v => (Array.isArray(v) ? v : []);
    const custom = (plated ? d.plates.flatMap(p => list(p.events)) : list(d.events)).filter(gcode);
    if (custom.length && !await askGcode(custom)) {
      if (plated) d.plates = d.plates.map(p => ({ ...p, events: list(p.events).filter(e => !gcode(e)) }));
      else d.events = list(d.events).filter(e => !gcode(e));
    }
    for (const [id, data] of Object.entries(d.cad || {})) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(unb64(data), 3));
      g.computeVertexNormals();
      cadGeos.set(id, g);
    }
    // the file replaces every plate, however many parts it has, so what is there is kept as a version
    autosave.keepNow();
    restore(JSON.stringify(plated ? { plates: d.plates } : { parts, events: d.events }), [plated ? d.plates[0].id : 1]); pushHistory();
    project.load(d.project);
  } catch (e) { toast('Invalid file'); }
});

// export / print
const need = () => (solids().length ? true : (toast('Nothing to export'), false));
$('exp-stl').onclick = () => need() && download(toSTL(solids()), `${autoName(solids())}.stl`);
$('exp-obj').onclick = () => need() && download(toOBJ(solids()), `${autoName(solids())}.obj`, 'text/plain');
$('exp-glb').onclick = async () => need() && download(await toGLB(solids()), `${autoName(solids())}.glb`);
// STEP is the exact solid, so it comes from the FreeCAD document, not from the plate's triangles
$('exp-step').onclick = async () => {
  try { download(await fcDownload('step'), 'model.step', 'model/step'); } catch (e) { toast(e.message, 6000); }
};
$('print').onclick = () => { if (!need()) return; prepare.setWorkspace('prepare'); prepare.slice(); };

// ---- workspaces ----
const ctx = {
  THREE, scene, camera, renderer, orbit, rebuildBed, gizmo, meshes, solids, cadGeos, restoreLook: orcaLook, cfg, toast, addPart, removeMesh, select, pushHistory, dropToBed,
  selected: () => selected, saveSettings, onWorkspace: device.onWorkspace, printerPicks: () => fleet.active() ?? {}, switchPrinter,
  allSolids: () => plates.allSolids(),
};
plates.init(ctx, partOf, () => prepare.isSlicing());
orca.init(ctx);
ui.init(ctx);
nav.init(ctx);
device.init(ctx);
library.init(ctx);
prepare.init(ctx);
fc.init(ctx);
project.init(ctx);
checks.init(ctx);
quality.init(ctx);
paint.init(ctx);
orient.init(ctx);
cuttool.init(ctx);
document.querySelectorAll('#tabs button').forEach(b => { b.onclick = () => { prepare.setWorkspace(b.dataset.ws); requestAnimationFrame(resize); }; });

rebuildBed();
resize();
prepare.setWorkspace(document.body.dataset.ws);
theme.init($('theme-pick'));
addEventListener('j3d-theme', rebuildBed);
pushHistory();
resume();
