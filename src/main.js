import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { generateCad, runCad } from './cad.js';
import { detectLocal, generate, listModels } from './ai.js';
import { bounds, download, flashforgeDetail, sendFlashforge, sendToPrinter, slicerAvailable, slicerInfo, sliceStl, toGLB, toOBJ, toSTL } from './print.js';

const $ = id => document.getElementById(id);
const OFFLINE = '__offline__';
const store = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
const cfg = () => ({
  aiUrl: $('model-pick').value === OFFLINE ? '' : $('ai-url').value.trim(), aiKey: $('ai-key').value.trim(), aiModel: $('ai-model').value.trim(),
  type: $('pr-type').value, serial: $('pr-serial').value.trim(), url: $('pr-url').value.trim(), key: $('pr-key').value.trim(),
  bed: [+$('bed-x').value || 220, +$('bed-y').value || 220, +$('bed-z').value || 250],
});
for (const [k, v] of Object.entries(store)) if ($(k)) $(k).value = v;
function saveSettings() {
  const ids = ['sl-process', 'sl-filament', 'ai-url', 'ai-key', 'ai-model', 'pr-type', 'pr-serial', 'pr-url', 'pr-key', 'bed-x', 'bed-y', 'bed-z'];
  localStorage.setItem('j3d-settings', JSON.stringify(Object.fromEntries(ids.map(i => [i, $(i).value]))));
  rebuildBed();
  updateInfo();
}

// ---- scene ----
const viewport = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
viewport.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x14161b);
const camera = new THREE.PerspectiveCamera(45, 1, 1, 5000);
camera.position.set(220, 200, 280);
scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 1.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(150, 300, 200);
scene.add(sun);

const orbit = new OrbitControls(camera, renderer.domElement);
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
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(bx, by), new THREE.MeshBasicMaterial({ color: 0x20242e, side: THREE.DoubleSide }));
  plate.rotation.x = -Math.PI / 2; plate.position.y = -0.2;
  const grid = new THREE.GridHelper(Math.max(bx, by), Math.round(Math.max(bx, by) / 10), 0x4a5164, 0x2c3140);
  grid.scale.set(bx / Math.max(bx, by), 1, by / Math.max(bx, by));
  const vol = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(bx, bz, by)), new THREE.LineBasicMaterial({ color: 0x3b4660 }));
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
(function loop() { requestAnimationFrame(loop); orbit.update(); renderer.render(scene, camera); })();

// ---- objects ----
const meshes = [];
let selected = null;

// Imported CAD solids can't be rebuilt from parameters, so their geometry is kept by id.
const cadGeos = new Map();
let cadSeq = 0;
function makeGeometry(p) {
  switch (p.type) {
    case 'cad': return cadGeos.get(p.cadId) || new THREE.BoxGeometry(1, 1, 1);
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
  const type = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'lathe', 'cad'].includes(p.type) ? p.type : 'box';
  const part = { ...p, type };
  const mesh = new THREE.Mesh(makeGeometry(part), new THREE.MeshStandardMaterial({
    color: new THREE.Color(/^#[0-9a-f]{3,8}$/i.test(p.color) ? p.color : '#4f9dff'), roughness: 0.55, metalness: 0.05,
  }));
  const num = (v, d) => (Number.isFinite(+v) ? +v : d);
  const size = (p.size || [20, 20, 20]).map((v, i) => Math.max(0.5, num(v, 20)) / (unitSize[type]?.[i] ?? 1));
  mesh.scale.set(...(type === 'lathe' || type === 'cad' ? [1, 1, 1] : size));
  mesh.position.set(...(p.position || [0, 0, 0]).map(v => num(v, 0)));
  mesh.rotation.set(...(p.rotation || [0, 0, 0]).map(v => THREE.MathUtils.degToRad(num(v, 0))));
  mesh.userData = { type, profile: p.profile, name: p.name || type, cadId: p.cadId };
  scene.add(mesh);
  meshes.push(mesh);
  if (record) { select(mesh); pushHistory(); }
  return mesh;
}

function removeMesh(m) {
  if (selected === m) select(null);
  scene.remove(m);
  if (m.userData.type !== 'cad') m.geometry.dispose();
  meshes.splice(meshes.indexOf(m), 1);
}

function select(m) {
  selected = m;
  if (m) { gizmo.attach(m); $('color').value = '#' + m.material.color.getHexString(); } else gizmo.detach();
  renderList();
  updateInfo();
}

function renderList() {
  const ul = $('objects');
  ul.innerHTML = '';
  meshes.forEach((m, i) => {
    const li = document.createElement('li');
    li.className = m === selected ? 'sel' : '';
    li.textContent = `${m.userData.name} ${i + 1}`;
    li.onclick = () => select(m);
    ul.appendChild(li);
  });
}

function updateInfo() {
  if (!meshes.length) { $('info').textContent = 'Scene is empty'; return; }
  const b = bounds(meshes), s = b.getSize(new THREE.Vector3()), [bx, by, bz] = cfg().bed;
  const fits = s.x <= bx && s.z <= by && s.y <= bz && b.min.y >= -0.01;
  $('info').textContent =
    `Size: ${s.x.toFixed(1)} × ${s.z.toFixed(1)} × ${s.y.toFixed(1)} mm\n` +
    `Objects: ${meshes.length}\n` +
    (s.x > bx || s.z > by || s.y > bz ? '⚠ Larger than build volume' : b.min.y < -0.01 ? '⚠ Below the bed (use Drop to bed)' : b.min.y > 0.5 ? '⚠ Floating above bed' : fits ? '✓ Fits build volume' : '');
}

// ---- undo/redo ----
const ser = () => JSON.stringify(meshes.map(m => ({
  type: m.userData.type, profile: m.userData.profile, name: m.userData.name, cadId: m.userData.cadId,
  position: m.position.toArray(), rotation: [m.rotation.x, m.rotation.y, m.rotation.z].map(THREE.MathUtils.radToDeg),
  scale: m.scale.toArray(), color: '#' + m.material.color.getHexString(),
})));
let history = [], hi = -1;
function pushHistory() {
  history = history.slice(0, hi + 1);
  history.push(ser());
  hi = history.length - 1;
  renderList(); updateInfo();
}
function restore(json) {
  [...meshes].forEach(removeMesh);
  for (const o of JSON.parse(json)) {
    const m = addPart({ ...o }, false);
    m.scale.set(...o.scale);
  }
  select(null);
}
function undo() { if (hi > 0) restore(history[--hi]); }
function redo() { if (hi < history.length - 1) restore(history[++hi]); }

// ---- UI wiring ----
const shapeList = ['box', 'sphere', 'cylinder', 'cone', 'torus', 'capsule'];
for (const t of shapeList) {
  const b = document.createElement('button');
  b.textContent = t;
  b.onclick = () => addPart({ type: t, position: [0, 15, 0], size: [30, 30, 30], color: '#4f9dff' });
  $('shapes').appendChild(b);
}

document.querySelectorAll('.mode').forEach(b => b.onclick = () => {
  gizmo.setMode(b.dataset.mode);
  document.querySelectorAll('.mode').forEach(x => x.classList.toggle('active', x === b));
});
$('color').oninput = e => { if (selected) selected.material.color.set(e.target.value); };
$('color').onchange = pushHistory;
$('delete').onclick = () => { if (selected) { removeMesh(selected); pushHistory(); } };
$('duplicate').onclick = () => {
  if (!selected) return;
  const m = selected, c = addPart({ ...m.userData, color: '#' + m.material.color.getHexString() }, false);
  c.position.copy(m.position).add(new THREE.Vector3(10, 0, 10));
  c.rotation.copy(m.rotation); c.scale.copy(m.scale);
  select(c); pushHistory();
};
function dropToBed() {
  if (!meshes.length) return;
  const b = bounds(meshes);
  meshes.forEach(m => { m.position.y -= b.min.y; });
  pushHistory();
}
$('drop').onclick = dropToBed;
$('undo').onclick = undo;
$('redo').onclick = redo;
addEventListener('keydown', e => {
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'y') { e.preventDefault(); redo(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') $('delete').click();
});

// click-to-select (ignores drags)
const ray = new THREE.Raycaster();
let down = null;
renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4 || gizmo.dragging) return;
  const r = renderer.domElement.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = ray.intersectObjects(meshes, false)[0];
  if (hit) select(hit.object); else if (!gizmo.axis) select(null);
});

// settings
async function loadSlicerProfiles() {
  try {
    const info = await slicerInfo();
    for (const [id, list] of [['sl-process', info.processes], ['sl-filament', info.filaments]]) {
      const keep = store[id] || $(id).value;
      $(id).innerHTML = '';
      list.forEach(n => $(id).add(new Option(n, n)));
      if (list.includes(keep)) $(id).value = keep;
      else if (id === 'sl-process') $(id).value = list.find(n => n.startsWith('0.20mm Standard')) || list[0] || '';
      else $(id).value = list.find(n => n === 'Flashforge PLA Basic @FF AD5X') || list[0] || '';
    }
  } catch { /* no bridge (static build) */ }
}
loadSlicerProfiles();
$('pr-type').onchange = () => {
  if ($('pr-type').value === 'flashforge') { $('bed-x').value = $('bed-y').value = $('bed-z').value = 220; }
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
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.gcode,.gx';
  inp.onchange = async () => {
    const f = inp.files[0];
    if (!f) return;
    try {
      await sendFlashforge(f, f.name, c, { print: confirm(`Start printing ${f.name} now?`) });
      toast('G-code sent to printer ✓');
    } catch (e) { toast('Printer error: ' + e.message, 6000); }
  };
  inp.click();
};
$('settings').onclick = () => $('settings-dlg').showModal();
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
  pick.add(new Option('Built-in (offline)', OFFLINE));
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
    $('aistatus').textContent = 'Models refreshed';
  } catch (e) { renderPicker([]); $('aistatus').textContent = 'Could not load models: ' + e.message; }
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
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.style.display = 'none'), ms);
}

// AI generate
$('generate').onclick = async () => {
  const prompt = $('prompt').value.trim();
  if (!prompt) return toast('Describe what you want to make');
  const c = cfg();
  $('generate').disabled = true;
  $('aistatus').textContent = c.aiUrl ? `Asking ${c.aiModel || 'AI'}…` : 'Generating (offline mode)…';
  try {
    if ($('gen-mode').value === 'cad') { await cadGenerate(prompt, c); return; }
    const out = await generate(prompt, { url: c.aiUrl, key: c.aiKey, model: c.aiModel });
    if ($('replace').checked) [...meshes].forEach(removeMesh);
    out.parts.forEach(p => addPart({ ...p, name: out.name }, false));
    select(null); dropToBed();
    orbit.target.set(0, 50, 0);
    $('aistatus').textContent = `Created "${out.name}" (${out.parts.length} parts, ${out.source})`;
  } catch (e) {
    $('aistatus').textContent = '';
    toast('AI error: ' + e.message, 6000);
  } finally { $('generate').disabled = false; }
};

// ---- FreeCAD ----
function importCadStl(base64, name) {
  const bin = atob(base64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const g = new STLLoader().parse(u.buffer);
  g.rotateX(-Math.PI / 2); // CAD is Z-up, the editor is Y-up
  g.computeBoundingBox();
  const bb = g.boundingBox;
  g.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  g.computeVertexNormals();
  const id = 'cad' + ++cadSeq + '_' + Date.now();
  cadGeos.set(id, g);
  return addPart({ type: 'cad', cadId: id, name, color: '#cfd8e3', position: [0, 0, 0] }, false);
}
let cadScript = '';
function setCadScript(t) { cadScript = t; $('cad-script').value = t; $('cad-edit').disabled = !t; }
async function cadGenerate(prompt, c) {
  try {
    const out = await generateCad(prompt, { url: c.aiUrl, key: c.aiKey, model: c.aiModel }, m => { $('aistatus').textContent = m; });
    if ($('replace').checked) [...meshes].forEach(removeMesh);
    const m = importCadStl(out.result.stl, out.name);
    setCadScript(out.script);
    select(m); dropToBed();
    const [x, y, z] = out.result.bbox.map(v => v.toFixed(1));
    $('aistatus').textContent = `Built "${out.name}" in FreeCAD — ${x} × ${y} × ${z} mm (${out.source})`;
  } catch (e) {
    if (e.cause?.script) { setCadScript(e.cause.script); $('cad-dlg').showModal(); }
    $('aistatus').textContent = '';
    toast('CAD error: ' + e.message, 8000);
  }
}
$('cad-edit').onclick = () => { $('cad-err').textContent = ''; $('cad-dlg').showModal(); };
$('cad-run').onclick = async () => {
  $('cad-err').textContent = 'Running FreeCAD…';
  try {
    const r = await runCad($('cad-script').value);
    if (!r.ok) { $('cad-err').textContent = r.error; return; }
    if (selected?.userData.type === 'cad') removeMesh(selected);
    const m = importCadStl(r.stl, 'cad');
    cadScript = $('cad-script').value; $('cad-edit').disabled = false;
    select(m); dropToBed();
    $('cad-err').textContent = `OK — ${r.bbox.map(v => v.toFixed(1)).join(' × ')} mm`;
  } catch (e) { $('cad-err').textContent = e.message; }
};
$('cad-open').onclick = async () => {
  try {
    const r = cadScript
      ? await fetch('/api/freecad/open?kind=script', { method: 'POST', body: cadScript })
      : meshes.length ? await fetch('/api/freecad/open?kind=stl', { method: 'POST', body: toSTL(meshes) }) : null;
    if (!r) return toast('Nothing to open');
    const j = await r.json();
    if (j.error) throw new Error(j.error);
    $('cad-status').textContent = 'Opening FreeCAD…';
  } catch (e) { toast('FreeCAD: ' + e.message, 6000); }
};
fetch('/api/freecad/status').then(r => r.json()).then(j => { if (!j.available) $('cad-section').style.display = 'none'; }).catch(() => { $('cad-section').style.display = 'none'; });

// save / load (CAD solids are embedded as base64 vertex data)
const b64 = f32 => { let s = ''; const u = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength); for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
const unb64 = t => { const s = atob(t), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new Float32Array(u.buffer); };
$('save').onclick = () => {
  const parts = JSON.parse(ser()), cad = {};
  for (const p of parts) if (p.cadId && !cad[p.cadId]) cad[p.cadId] = b64(cadGeos.get(p.cadId).attributes.position.array);
  download(JSON.stringify({ v: 2, parts, cad, cadScript: $('cad-script').value }), 'scene.j3d.json', 'application/json');
};
$('load').onclick = () => {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.json';
  inp.onchange = async () => {
    try {
      const d = JSON.parse(await inp.files[0].text());
      const parts = Array.isArray(d) ? d : d.parts;
      for (const [id, data] of Object.entries(d.cad || {})) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(unb64(data), 3));
        g.computeVertexNormals();
        cadGeos.set(id, g);
      }
      if (d.cadScript) { $('cad-script').value = d.cadScript; $('cad-edit').disabled = false; }
      restore(JSON.stringify(parts)); pushHistory();
    } catch { toast('Invalid file'); }
  };
  inp.click();
};

// export / print
const need = () => (meshes.length ? true : (toast('Nothing to export'), false));
$('exp-stl').onclick = () => need() && download(toSTL(meshes), 'model.stl');
$('exp-obj').onclick = () => need() && download(toOBJ(meshes), 'model.obj', 'text/plain');
$('exp-glb').onclick = async () => need() && download(await toGLB(meshes), 'model.glb');
$('print').onclick = async () => {
  if (!need()) return;
  const c = cfg(), b = bounds(meshes), s = b.getSize(new THREE.Vector3());
  if (s.x > c.bed[0] || s.z > c.bed[1] || s.y > c.bed[2]) return toast('Model exceeds your build volume — scale it down first', 5000);
  if (Math.abs(b.min.y) > 0.5 && !confirm('Model is not sitting on the bed. Drop it first?') ) return;
  if (b.min.y !== 0 && Math.abs(b.min.y) > 0.5) dropToBed();
  const blob = new Blob([toSTL(meshes)], { type: 'model/stl' });
  if (c.type === 'flashforge') {
    if (!(await slicerAvailable().catch(() => false))) {
      download(blob, 'model.stl');
      return toast('STL downloaded. Slice it (Orca-Flashforge/FlashPrint), then use "Send sliced G-code". Or install OrcaSlicer to slice here.', 9000);
    }
    try {
      toast('Slicing…', 60000);
      const gcode = await sliceStl(blob, { process: $('sl-process').value, filament: $('sl-filament').value });
      await sendFlashforge(gcode, 'j3d-model.gcode', c, { print: confirm('Uploaded. Start printing now?') });
      toast('Sent to Flashforge ✓');
    } catch (e) { toast('Print error: ' + e.message, 8000); }
    return;
  }
  if (c.type === 'download' || !c.url) { download(blob, 'model.stl'); return toast('STL downloaded — open it in your slicer to print'); }
  try { await sendToPrinter(blob, 'j3d-model.stl', c); toast('Sent to printer ✓'); }
  catch (e) { toast('Printer error: ' + e.message + ' (downloading STL instead)', 6000); download(blob, 'model.stl'); }
};

rebuildBed();
resize();
pushHistory();
