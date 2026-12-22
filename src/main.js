import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import './auth.js';
import * as design from './design.js';
import * as orca from './orca.js';
import * as ui from './ui.js';
import * as nav from './nav.js';
import * as prepare from './prepare.js';
import * as fc from './fc.js';
import * as project from './project.js';
import * as checks from './checks.js';
import * as quality from './quality.js';
import * as brief from './brief.js';
import * as device from './device.js';
import * as chat from './chat.js';
import * as library from './library.js';
import { detectLocal, generate, listModels } from './ai.js';
import { autoName, bounds, download, flashforgeDetail, sendFlashforge, toGLB, toOBJ, toSTL } from './print.js';

const $ = id => document.getElementById(id);
const OFFLINE = '__offline__';
const store = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
const cfg = () => ({
  aiUrl: $('model-pick').value === OFFLINE ? '' : $('ai-url').value.trim(), aiKey: $('ai-key').value.trim(), aiModel: $('ai-model').value.trim(),
  type: $('pr-type').value, format: $('pr-format').value, serial: $('pr-serial').value.trim(), url: $('pr-url').value.trim(), key: $('pr-key').value.trim(),
  bed: [+$('bed-x').value || 220, +$('bed-y').value || 220, +$('bed-z').value || 250],
});
for (const [k, v] of Object.entries(store)) if ($(k)) $(k).value = v;
function saveSettings() {
  const ids = ['sl-process', 'sl-filament', 'ai-url', 'ai-key', 'ai-model', 'search-key', 'lib-token', 'lib-mwtoken', 'pr-type', 'pr-format', 'pr-serial', 'pr-url', 'pr-key', 'bed-x', 'bed-y', 'bed-z'];
  localStorage.setItem('j3d-settings', JSON.stringify({ ...Object.fromEntries(ids.map(i => [i, $(i).value])) }));
  rebuildBed();
  updateInfo();
}

// ---- scene ----
const viewport = $('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
viewport.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x24262b);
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
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(bx, by), new THREE.MeshBasicMaterial({ color: 0x2b2e34, side: THREE.DoubleSide, ...(localStorage.getItem('j3d-bed') === 'solid' ? {} : { transparent: true, opacity: 0.32, depthWrite: false }) }));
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
  mesh.userData = { type, profile: p.profile, name: p.name || type, cadId: p.cadId, role: p.role, orca: p.orca };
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
  if (m) { gizmo.attach(m); $('color').value = '#' + m.material.color.getHexString(); } else gizmo.detach();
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
    li.onclick = () => select(m);
    ul.appendChild(li);
  });
}

function updateInfo() {
  if (!solids().length) { $('info').textContent = 'Scene is empty'; return; }
  const b = bounds(solids()), s = b.getSize(new THREE.Vector3()), [bx, by, bz] = cfg().bed;
  const fits = s.x <= bx && s.z <= by && s.y <= bz && b.min.y >= -0.01;
  $('info').textContent =
    `Size: ${s.x.toFixed(1)} × ${s.z.toFixed(1)} × ${s.y.toFixed(1)} mm\n` +
    `Objects: ${solids().length}\n` +
    (s.x > bx || s.z > by || s.y > bz ? 'Larger than build volume' : b.min.y < -0.01 ? 'Warning: Below the bed (use Drop to bed)' : b.min.y > 0.5 ? 'Warning: Floating above bed' : fits ? 'Fits build volume' : '');
}

// ---- undo/redo ----
const ser = () => JSON.stringify({ features: design.snapshot(), parts: meshes.map(m => ({
  type: m.userData.type, profile: m.userData.profile, name: m.userData.name, cadId: m.userData.cadId, role: m.userData.role, orca: m.userData.orca,
  position: m.position.toArray(), rotation: [m.rotation.x, m.rotation.y, m.rotation.z].map(THREE.MathUtils.radToDeg),
  scale: m.scale.toArray(), color: '#' + m.material.color.getHexString(),
})) });
let history = [], hi = -1;
function pushHistory() {
  history = history.slice(0, hi + 1);
  history.push(ser());
  hi = history.length - 1;
  prepare.markStale();
  renderList(); updateInfo();
}
function restore(json) {
  [...meshes].forEach(removeMesh);
  const d = JSON.parse(json);
  design.load(Array.isArray(d) ? [] : d.features);
  for (const o of Array.isArray(d) ? d : d.parts) {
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
  if (!solids().length) return;
  const b = bounds(solids());
  solids().forEach(m => { m.position.y -= b.min.y; });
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
      toast('G-code sent to printer');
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
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.style.display = 'none'), ms);
}

// Web search through the local server (Serper / SearXNG / Brave / DuckDuckGo)
async function webSearch(q, n = 5) {
  const key = $('search-key').value.trim();
  let res;
  try { res = await fetch(`/api/search?q=${encodeURIComponent(q)}&n=${n}`, { headers: key ? { 'X-Serper-Key': key } : {} }); }
  catch (e) { throw new Error('could not reach the J3D server (' + e.message + ')'); }
  let out;
  try { out = await res.json(); } catch { throw new Error(`the J3D server has no search endpoint (HTTP ${res.status}); restart it with "npm run dev"`); }
  if (out.error) throw new Error(out.error);
  return out;
}
$('search-test').onclick = async () => {
  const msg = $('search-msg');
  msg.textContent = 'Testing…';
  try { const r = await webSearch('3d printing', 1); msg.textContent = `Working via ${r.provider}: ${r.results[0]?.title || 'no results'}`; }
  catch (e) { msg.textContent = 'Failed: ' + e.message; }
};

// AI chat: each message generates (or edits) a model; history lets follow-ups refine the last result
let convo = [], lastIds = [];
const turns = mode => convo.filter(t => t.mode === mode).slice(-3).flatMap(t => [{ role: 'user', content: t.prompt }, { role: 'assistant', content: t.raw }]);
chat.init(() => $('generate').click(), () => { convo = []; lastIds = []; });
$('ask-first').checked = localStorage.getItem('j3d-askfirst') !== '0';
$('ask-first').onchange = () => localStorage.setItem('j3d-askfirst', $('ask-first').checked ? '1' : '0');
$('generate').onclick = async () => {
  const prompt = $('prompt').value.trim();
  if (!prompt) return toast('Describe what you want to make');
  $('prompt').value = '';
  const c = cfg(), mode = $('gen-mode').value, refine = $('refine').checked && convo.some(t => t.mode === mode);
  chat.user(prompt);
  let ask = prompt, sources = 0;
  const bot = chat.reply(c.aiUrl ? `Asking ${c.aiModel || 'the model'}…` : 'Working on it (built-in generator)…');
  $('generate').disabled = true;
  try {
    if ($('ask-first').checked && !refine) {
      bot.set('Checking what I need to know first…');
      const a = await brief.ask(prompt, { url: c.aiUrl, key: c.aiKey, model: c.aiModel });
      if (!a) { $('prompt').value = prompt; return bot.fail('Cancelled.'); }
      ask = a.prompt;
      bot.set(c.aiUrl ? `Asking ${c.aiModel || 'the model'}…` : 'Working on it (built-in generator)…');
    }
    if ($('web-search').checked) {
      bot.set('Searching the web…');
      const r = await webSearch(prompt).catch(e => { throw new Error('Web search failed: ' + e.message); });
      sources = r.results.length;
      if (sources) ask = `${ask}\n\nWeb search results (use them for dimensions and details; do not copy text):\n` + r.results.map((x, i) => `${i + 1}. ${x.title} (${x.url}): ${x.snippet}`).join('\n');
      bot.set(c.aiUrl ? `Asking ${c.aiModel || 'the model'}…` : 'Working on it (built-in generator)…');
    }
    if (mode === 'cad' || mode === 'cq') {
      const cq = mode === 'cq';
      const out = await design.generate(ask, c, $('replace').checked, m => bot.set(m), refine ? turns(mode) : [], cq ? 'cadquery' : 'freecad');
      dropToBed();
      convo.push({ mode, prompt: ask, raw: out.raw });
      bot.done(cq
        ? `Wrote "${out.name}" in CadQuery (${out.source}). Edit the script or its parameters in the Model tree, or ask me to change it.${sources ? ` Used ${sources} web results.` : ''}`
        : `Sketched "${out.name}" in FreeCAD (${out.source}): ${out.features.length} features. Edit the sketches in the Model tree, or ask me to change them.${sources ? ` Used ${sources} web results.` : ''}`);
      return;
    }
    const out = await generate(ask, { url: c.aiUrl, key: c.aiKey, model: c.aiModel }, refine ? turns(mode) : []);
    if ($('replace').checked) [...meshes].forEach(removeMesh);
    else if (refine) lastIds.forEach(m => meshes.includes(m) && removeMesh(m));
    lastIds = out.parts.map(p => addPart({ ...p, name: out.name }, false));
    select(null); dropToBed();
    orbit.target.set(0, 50, 0);
    convo.push({ mode, prompt: ask, raw: out.raw || JSON.stringify({ name: out.name, parts: out.parts }) });
    bot.done(`${refine ? 'Updated' : 'Created'} "${out.name}" with ${out.parts.length} parts (${out.source}).${sources ? ` Used ${sources} web results.` : ''}`);
  } catch (e) {
    bot.fail('Error: ' + e.message);
  } finally { $('generate').disabled = false; }
};

// save / load (CAD solids are embedded as base64 vertex data)
const b64 = f32 => { let s = ''; const u = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength); for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
const unb64 = t => { const s = atob(t), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new Float32Array(u.buffer); };
$('save').onclick = () => {
  const { parts, features } = JSON.parse(ser()), cad = {};
  for (const p of parts) if (p.cadId && !cad[p.cadId]) cad[p.cadId] = b64(cadGeos.get(p.cadId).attributes.position.array);
  download(JSON.stringify({ v: 3, parts, features, cad, project: project.snapshot() }), 'scene.j3d.json', 'application/json');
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
      restore(JSON.stringify({ parts, features: d.features || [] })); pushHistory();
      project.load(d.project);
    } catch (e) { toast('Invalid file'); }
  };
  inp.click();
};

// export / print
const need = () => (solids().length ? true : (toast('Nothing to export'), false));
$('exp-stl').onclick = () => need() && download(toSTL(solids()), `${autoName(solids())}.stl`);
$('exp-obj').onclick = () => need() && download(toOBJ(solids()), `${autoName(solids())}.obj`, 'text/plain');
$('exp-step').onclick = () => { const b = design.stepBlob(); b ? download(b, `${autoName(solids())}.step`) : toast('Build a CAD solid in the Design tree first — STEP needs a FreeCAD body', 5000); };
$('exp-glb').onclick = async () => need() && download(await toGLB(solids()), `${autoName(solids())}.glb`);
$('print').onclick = () => { if (!need()) return; prepare.setWorkspace('prepare'); prepare.slice(); };

// ---- workspaces ----
const ctx = {
  THREE, scene, camera, renderer, orbit, rebuildBed, gizmo, meshes, solids, cadGeos, restoreLook: orcaLook, cfg, toast, addPart, removeMesh, select, pushHistory, dropToBed,
  selected: () => selected, saveSettings, onWorkspace: device.onWorkspace,
};
design.init(ctx);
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
document.querySelectorAll('#tabs button').forEach(b => { b.onclick = () => { prepare.setWorkspace(b.dataset.ws); requestAnimationFrame(resize); }; });

rebuildBed();
resize();
prepare.setWorkspace(document.body.dataset.ws);
pushHistory();
