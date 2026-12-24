// Painting filament colours, supports and seams onto models, like OrcaSlicer's paint tools.
// Paint lives in mesh.userData.orca.paint = { sig, color, supports, seam }, so undo, duplicate and scene save carry it.
// Each layer maps a triangle index to OrcaSlicer's own per-triangle string (the 3MF attributes paint_color,
// paint_supports and paint_seam): a tree of triangle splits whose leaves hold a state. 0 is unpainted; in the colour
// layer a state is a filament slot; for supports and seams 1 is "enforce" and 2 is "block".
import * as THREE from 'three';
import { slots } from './orca.js';
import * as slicecfg from './slicecfg.js';

const $ = id => document.getElementById(id);
const LAYERS = ['color', 'supports', 'seam'];
const ENFORCE = '#3ddc84', BLOCK = '#ff4d4d', UNPAINTED = '#9aa0a8';
const MAX_DEPTH = 12;

// ---- Orca's triangle strings ----
// A tree is a leaf state (number) or { s: number of split sides, k: special side, c: [children] }.
function decode(str) {
  let i = str.length;
  const nibble = () => (i > 0 ? parseInt(str[--i], 16) || 0 : 0);
  const node = depth => {
    const code = nibble(), s = code & 3;
    if (!s) return (code & 12) === 12 ? nibble() + 3 : code >> 2;
    if (depth > 24) return 0;
    const c = new Array(s + 1);
    for (let j = s; j >= 0; j--) c[j] = node(depth + 1);
    return { s, k: code >> 2, c };
  };
  return node(0);
}
function encode(tree) {
  let out = '';
  // the string is the nibble stream backwards
  const put = n => { out = n.toString(16).toUpperCase() + out; };
  const walk = t => {
    if (typeof t === 'number') {
      if (t >= 3) { put(12); put(t - 3); } else put(t << 2);
      return;
    }
    put(t.s | (t.k << 2));
    for (let j = t.s; j >= 0; j--) walk(t.c[j]);
  };
  walk(tree);
  return out;
}
const mapLeaves = (t, f) => (typeof t === 'number' ? f(t) : { ...t, c: t.c.map(x => mapLeaves(x, f)) });
const someLeaf = (t, f) => (typeof t === 'number' ? f(t) : t.c.some(x => someLeaf(x, f)));

// Points are plain arrays (position, optionally followed by a normal).
const mid = (a, b) => a.map((v, i) => (v + b[i]) / 2);
// The children of a split triangle, in the vertex order OrcaSlicer's TriangleSelector::perform_split uses.
function split(v, s, k) {
  const A = v[k % 3], B = v[(k + 1) % 3], C = v[(k + 2) % 3];
  if (s === 1) { const m = mid(C, B); return [[A, B, m], [m, C, A]]; }
  const ab = mid(B, A), ca = mid(A, C);
  if (s === 2) return [[A, ab, ca], [ab, B, ca], [B, C, ca]];
  const bc = mid(C, B);
  return [[A, ab, ca], [ab, B, bc], [bc, C, ca], [ab, bc, ca]];
}

// ---- stored paint ----
const triCount = g => (g.index || g.attributes.position).count / 3;
const corner = (g, i) => (g.index ? g.index.getX(i) : i);
const sigs = new WeakMap();
// Paint is per triangle, so it only fits the exact mesh it was painted on.
function signature(g) {
  let s = sigs.get(g);
  if (!s) {
    const p = g.attributes.position;
    let h = 0;
    for (let i = 0; i < p.count; i++) h = (Math.imul(h, 31) + Math.round(p.getX(i) * 100) * 3 + Math.round(p.getY(i) * 100) * 5 + Math.round(p.getZ(i) * 100) * 7) | 0;
    sigs.set(g, s = `${triCount(g)}:${h}`);
  }
  return s;
}
function paintData(m) {
  const p = m.userData.orca?.paint;
  return p && p.sig === signature(m.geometry) ? p : null;
}

// paint objects are edited in place; the revision says when cached answers and overlays are out of date.
// Changes are also noted per block of triangles, so only those blocks of a dense mesh are redrawn.
const CHUNK = 4096;
const revs = new WeakMap(), changes = new WeakMap(), facts = new WeakMap();
const rev = p => revs.get(p) || 0;
const touch = p => revs.set(p, rev(p) + 1);
function factsOf(m) {
  const p = paintData(m);
  if (!p) return { slots: [], enforced: false };
  let f = facts.get(p);
  if (!f || f.rev !== rev(p)) {
    const used = new Set();
    for (const str of Object.values(p.color || {})) someLeaf(decode(str), s => { if (s) used.add(Math.min(4, s)); return false; });
    f = { rev: rev(p), slots: [...used], enforced: Object.values(p.supports || {}).some(str => someLeaf(decode(str), s => s === 1)) };
    facts.set(p, f);
  }
  return f;
}

// ---- what the slicer needs ----
export const slotsOf = m => factsOf(m).slots;
// painted colours and support enforcers need the object to keep its own settings and filaments
export const needsPlate = m => factsOf(m).slots.length > 0 || factsOf(m).enforced;
export function volumeData(m) {
  const p = paintData(m);
  return p ? Object.fromEntries(LAYERS.filter(l => p[l]).map(l => [l, p[l]])) : undefined;
}
// Orca ignores painted enforcers while supports are off, so turn them on (painted areas only) for that object.
export function objectSettings(m, settings) {
  if (!factsOf(m).enforced || settings.enable_support !== undefined || slicecfg.value('process', 'enable_support') === '1') return settings;
  const type = String(settings.support_type || slicecfg.value('process', 'support_type'));
  return { ...settings, enable_support: '1', support_type: type.startsWith('tree') ? 'tree(manual)' : 'normal(manual)' };
}

// Paint read from a 3MF. J3D has four filament slots; higher ones are folded into the fourth.
export function fromImport(data, geometry) {
  const paint = { sig: signature(geometry) };
  for (const layer of LAYERS) {
    const top = layer === 'color' ? 4 : 2, out = {};
    for (const [t, str] of Object.entries(data?.[layer] || {})) {
      if (!/^[0-9A-F]+$/i.test(str) || +t >= triCount(geometry)) continue;
      const tree = mapLeaves(decode(str), s => (s > top ? (layer === 'color' ? top : 0) : s));
      if (someLeaf(tree, s => s)) out[t] = encode(tree);
    }
    if (Object.keys(out).length) paint[layer] = out;
  }
  return Object.keys(paint).length > 1 ? paint : undefined;
}

// ---- mesh topology (for spreading the brush and filling faces) ----
const topos = new WeakMap();
function topology(g) {
  let t = topos.get(g);
  if (t) return t;
  const p = g.attributes.position, n = triCount(g), ids = new Map(), vid = new Int32Array(n * 3);
  for (let i = 0; i < n * 3; i++) {
    const v = corner(g, i), key = `${Math.round(p.getX(v) * 1e4)},${Math.round(p.getY(v) * 1e4)},${Math.round(p.getZ(v) * 1e4)}`;
    let id = ids.get(key);
    if (id === undefined) ids.set(key, id = ids.size);
    vid[i] = id;
  }
  const byVertex = Array.from({ length: ids.size }, () => []), byEdge = new Map();
  const edge = (a, b) => (a < b ? a * ids.size + b : b * ids.size + a);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    byVertex[vid[i * 3 + k]].push(i);
    const e = edge(vid[i * 3 + k], vid[i * 3 + (k + 1) % 3]);
    if (!byEdge.has(e)) byEdge.set(e, []);
    byEdge.get(e).push(i);
  }
  topos.set(g, t = { vid, byVertex, byEdge, edge });
  return t;
}

// ---- tools ----
let ctx, on = false, layer = 'color', tool = 'brush', radius = 4, angle = 30, stroke = null;
const picked = { color: 2, supports: 1, seam: 1 };
const tri = new THREE.Triangle(), P = new THREE.Vector3(), Q = new THREE.Vector3(), V = new THREE.Vector3();

function worldTri(m, t) {
  const g = m.geometry, p = g.attributes.position;
  return [0, 1, 2].map(k => V.fromBufferAttribute(p, corner(g, t * 3 + k)).applyMatrix4(m.matrixWorld).toArray());
}
const setTri = v => { tri.a.fromArray(v[0]); tri.b.fromArray(v[1]); tri.c.fromArray(v[2]); return tri; };
const distTo = (v, c) => setTri(v).closestPointToPoint(c, Q).distanceToSquared(c);

// Paints the part of a triangle inside the sphere, splitting it until its edges are no longer than `limit`.
function dab(node, v, c, r2, limit2, state, depth) {
  if (node === state || distTo(v, c) > r2) return node;
  if (v.every(p => Q.fromArray(p).distanceToSquared(c) <= r2)) return state;
  if (typeof node === 'number') {
    const long = Math.max(...v.map((p, i) => P.fromArray(p).distanceToSquared(Q.fromArray(v[(i + 1) % 3]))));
    if (depth >= MAX_DEPTH || long <= limit2) return setTri(v).getMidpoint(Q).distanceToSquared(c) <= r2 ? state : node;
    node = { s: 3, k: 0, c: [node, node, node, node] };
  }
  node.c = split(v, node.s, node.k).map((child, i) => dab(node.c[i], child, c, r2, limit2, state, depth + 1));
  return node.c.every(x => typeof x === 'number' && x === node.c[0]) ? node.c[0] : node;
}

// The paint layer of a mesh, about to be changed; the first change in a stroke remembers how it was.
function editable(m) {
  if (stroke && !stroke.before.has(m)) stroke.before.set(m, JSON.stringify(m.userData.orca ?? null));
  const o = (m.userData.orca ||= { slot: 1, settings: {} }), sig = signature(m.geometry);
  if (o.paint?.sig !== sig) o.paint = { sig };
  return (o.paint[layer] ||= {});
}
function setTriangle(m, map, t, str) {
  if (map[t] === str) return;
  if (str) map[t] = str; else delete map[t];
  const p = m.userData.orca.paint;
  touch(p);
  if (!changes.has(p)) changes.set(p, new Map());
  changes.get(p).set(Math.floor(t / CHUNK), rev(p));
  if (stroke) stroke.changed = true;
}
function tidy(m) {
  const p = m.userData.orca?.paint;
  if (!p) return;
  for (const l of LAYERS) if (p[l] && !Object.keys(p[l]).length) delete p[l];
  if (!LAYERS.some(l => p[l])) delete m.userData.orca.paint;
}

const state = () => picked[layer];

function brushAt(hit) {
  const m = hit.object, g = m.geometry, { vid, byVertex } = topology(g), map = editable(m);
  const c = hit.point, r2 = radius * radius, limit = THREE.MathUtils.clamp(radius / 5, 0.3, 1.2);
  const normals = new THREE.Matrix3().getNormalMatrix(m.matrixWorld);
  const queue = [hit.faceIndex], seen = new Set(queue), n = new THREE.Vector3(), nv = new THREE.Vector3();
  while (queue.length) {
    const t = queue.pop(), v = worldTri(m, t);
    if (t !== hit.faceIndex) {
      if (distTo(v, c) > r2) continue;
      // only surfaces facing the camera, so a brush on a thin wall doesn't come out the other side
      const p = g.attributes.position, a = corner(g, t * 3);
      P.fromBufferAttribute(p, a); n.fromBufferAttribute(p, corner(g, t * 3 + 1)).sub(P);
      nv.fromBufferAttribute(p, corner(g, t * 3 + 2)).sub(P);
      n.cross(nv).applyMatrix3(normals);
      if (n.dot(Q.copy(ctx.camera.position).sub(P.fromArray(v[0]))) <= 0) continue;
    }
    const str = map[t], tree = dab(str ? decode(str) : 0, v, c, r2, limit * limit, state(), 0);
    setTriangle(m, map, t, tree === 0 ? undefined : encode(tree));
    for (let k = 0; k < 3; k++) for (const nb of byVertex[vid[t * 3 + k]]) if (!seen.has(nb)) { seen.add(nb); queue.push(nb); }
  }
}

// Whole triangles, spreading over edges that bend less than the chosen angle.
function fillAt(hit) {
  const m = hit.object, { vid, byEdge, edge } = topology(m.geometry), map = editable(m), str = state() ? encode(state()) : undefined;
  const normal = t => setTri(worldTri(m, t)).getNormal(new THREE.Vector3());
  const min = Math.cos(THREE.MathUtils.degToRad(angle + 0.5));
  const queue = [[hit.faceIndex, normal(hit.faceIndex)]], seen = new Set([hit.faceIndex]);
  while (queue.length) {
    const [t, n] = queue.pop();
    setTriangle(m, map, t, str);
    for (let k = 0; k < 3; k++) {
      for (const nb of byEdge.get(edge(vid[t * 3 + k], vid[t * 3 + (k + 1) % 3]))) {
        if (seen.has(nb)) continue;
        const nn = normal(nb), sliver = nn.lengthSq() === 0;
        if (!sliver && n.dot(nn) < min) continue;
        seen.add(nb);
        queue.push([nb, sliver ? n : nn]);
      }
    }
  }
}

// ---- pointer ----
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
function hitAt(x, y) {
  const r = ctx.renderer.domElement.getBoundingClientRect();
  ray.setFromCamera(ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), ctx.camera);
  const hit = ray.intersectObjects(ctx.solids().filter(m => m.visible), false)[0];
  if (hit) hit.object.updateWorldMatrix(true, false);
  return hit;
}

function paintTo(x, y) {
  const [x0, y0] = stroke.last;
  stroke.last = [x, y];
  if (tool === 'fill') return;
  // fill the gap since the last event so a quick swipe leaves a line, not dots
  const hit = hitAt(x, y);
  let px = 8;
  if (hit) px = radius * ctx.renderer.domElement.clientHeight / (2 * Math.tan(THREE.MathUtils.degToRad(ctx.camera.fov) / 2) * hit.distance);
  const steps = Math.min(60, Math.max(1, Math.ceil(Math.hypot(x - x0, y - y0) / Math.max(3, px / 2))));
  for (let i = 1; i <= steps; i++) {
    const h = i === steps ? hit : hitAt(x0 + (x - x0) * i / steps, y0 + (y - y0) * i / steps);
    if (h) brushAt(h);
  }
  showCursor(hit);
}

function endStroke(keep) {
  const s = stroke;
  if (!s) return;
  stroke = null;
  for (const [m, before] of s.before) {
    if (!keep) {
      m.userData.orca = JSON.parse(before) ?? undefined;
      if (m.userData.orca?.paint) touch(m.userData.orca.paint);
    } else tidy(m);
  }
  if (keep && s.changed) {
    ctx.pushHistory();
    // painted slots need a filament picked, so show the extra pickers
    if (layer === 'color' && state() > 1 && $('slots-more')?.hidden) $('slots-toggle').click();
  }
  if (s.touch) cursor.visible = false;
}

function pointerDown(e) {
  if (!on || e.target !== ctx.renderer.domElement) return;
  const finger = e.pointerType === 'touch';
  // a second finger means zooming: take back what the first one painted and leave the gesture to the view
  if (stroke) { if (finger) endStroke(false); else e.stopPropagation(); return; }
  if (finger && !e.isPrimary) return;
  if (!finger && e.button !== 0) return;
  const hit = hitAt(e.clientX, e.clientY);
  if (finger) ctx.orbit.touches = { ONE: hit ? null : THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  if (!hit) return;
  // the view still has to see touches, to tell a pinch from a stroke
  if (!finger) { e.stopPropagation(); e.preventDefault(); ctx.renderer.domElement.setPointerCapture(e.pointerId); }
  stroke = { id: e.pointerId, touch: finger, last: [e.clientX, e.clientY], before: new Map(), changed: false };
  if (tool === 'fill') fillAt(hit);
  else { brushAt(hit); showCursor(hit); }
}
function pointerMove(e) {
  if (!on) return;
  if (stroke) { if (e.pointerId === stroke.id) paintTo(e.clientX, e.clientY); return; }
  if (e.pointerType !== 'touch') showCursor(e.target === ctx.renderer.domElement && !e.buttons ? hitAt(e.clientX, e.clientY) : null);
}
function pointerUp(e) {
  if (!stroke || e.pointerId !== stroke.id) return;
  if (!stroke.touch) e.stopPropagation();
  endStroke(true);
}

// ---- display ----
const cursor = new THREE.LineLoop(
  new THREE.BufferGeometry().setFromPoints(Array.from({ length: 48 }, (_, i) => new THREE.Vector3(Math.cos(i / 24 * Math.PI), Math.sin(i / 24 * Math.PI), 0))),
  new THREE.LineBasicMaterial({ color: 0x4cc2b0, depthTest: false, transparent: true }),
);
cursor.visible = false;
cursor.renderOrder = 10;
function showCursor(hit) {
  cursor.visible = !!hit && tool === 'brush';
  if (!cursor.visible) return;
  const n = hit.face.normal.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld)).normalize();
  cursor.position.copy(hit.point);
  cursor.lookAt(P.copy(hit.point).add(n));
  cursor.scale.setScalar(radius);
}

const surface = (offset, extra) => new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.05, polygonOffset: true, polygonOffsetFactor: offset, polygonOffsetUnits: offset, ...extra });
// painted pieces must clearly win the depth test against the surface they lie on, also when seen head-on
const paintMaterial = surface(-8, { vertexColors: true }), baseMaterial = surface(-2, { color: UNPAINTED });

// Overlays follow their mesh without being its children, which exports and bounds would pick up.
function follower(m, geometry, material) {
  const o = new THREE.Mesh(geometry, material);
  o.matrixAutoUpdate = false;
  o.updateMatrixWorld = () => {
    m.updateWorldMatrix(true, false);
    o.matrixWorld.copy(m.matrixWorld);
    o.visible = m.visible && !!m.parent;
  };
  ctx.scene.add(o);
  return o;
}

// The painted pieces of one block of triangles, or null when there are none.
function paintedGeometry(m, map, which, block) {
  const g = m.geometry, p = g.attributes.position, nor = g.attributes.normal;
  const colors = which === 'color' ? slots.map(s => new THREE.Color(s.color)) : [new THREE.Color(ENFORCE), new THREE.Color(BLOCK)];
  const pos = [], normal = [], col = [];
  const walk = (t, v) => {
    if (typeof t !== 'number') { split(v, t.s, t.k).forEach((child, i) => walk(t.c[i], child)); return; }
    if (!t) return;
    const c = colors[Math.min(t, colors.length) - 1];
    for (const q of v) { pos.push(q[0], q[1], q[2]); normal.push(q[3], q[4], q[5]); col.push(c.r, c.g, c.b); }
  };
  for (let t = block * CHUNK, end = Math.min(triCount(g), t + CHUNK); t < end; t++) {
    if (!map[t]) continue;
    walk(decode(map[t]), [0, 1, 2].map(k => {
      const i = corner(g, t * 3 + k);
      return [p.getX(i), p.getY(i), p.getZ(i), nor?.getX(i) ?? 0, nor?.getY(i) ?? 1, nor?.getZ(i) ?? 0];
    }));
  }
  if (!pos.length) return null;
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return out;
}

const overlays = new Map();
function dropBlock(o, block) {
  const mesh = o.marks.get(block);
  if (!mesh) return;
  ctx.scene.remove(mesh);
  mesh.geometry.dispose();
  o.marks.delete(block);
}
function drawBlock(m, o, block) {
  dropBlock(o, block);
  const geometry = paintedGeometry(m, o.map, o.which, block);
  if (geometry) o.marks.set(block, follower(m, geometry, paintMaterial));
}
function dropOverlay(m, o) {
  for (const block of [...o.marks.keys()]) dropBlock(o, block);
  if (o.base) ctx.scene.remove(o.base);
  overlays.delete(m);
}
let shownColors = '';
// Run every frame: meshes come and go through undo, load and delete without telling anyone.
function sync() {
  const which = on ? layer : 'color', colors = slots.map(s => s.color).join(), live = new Set(ctx.meshes);
  for (const [m, o] of overlays) if (!live.has(m)) dropOverlay(m, o);
  for (const m of ctx.meshes) {
    const p = m.userData.role ? null : paintData(m), wantBase = which !== 'color' && !m.userData.role;
    let o = overlays.get(m);
    if (!p?.[which] && !wantBase) { if (o) dropOverlay(m, o); continue; }
    const r = p ? rev(p) : 0, map = p?.[which];
    if (o && o.p === p && o.map === map && o.which === which && o.colors === colors && o.geometry === m.geometry) {
      if (o.rev !== r) for (const [block, at] of changes.get(p) || []) if (map && at > o.rev) drawBlock(m, o, block);
      o.rev = r;
      continue;
    }
    if (o) dropOverlay(m, o);
    o = { p, map, rev: r, which, colors, geometry: m.geometry, marks: new Map() };
    if (wantBase) o.base = follower(m, m.geometry, baseMaterial);
    if (map) for (const block of new Set(Object.keys(map).map(t => Math.floor(t / CHUNK)))) drawBlock(m, o, block);
    overlays.set(m, o);
  }
  if (colors !== shownColors) { shownColors = colors; drawPanel(); }
}

// ---- panel ----
const HINTS = {
  color: 'Drag on the model to paint. Drag beside it to turn the view.',
  supports: 'Enforce: supports where painted. Block: no supports there.',
  seam: 'Enforce: put the seam here. Block: keep the seam away.',
};
function drawPanel() {
  const panel = $('paint-panel');
  if (!panel) return;
  for (const b of panel.querySelectorAll('[data-layer]')) b.classList.toggle('active', b.dataset.layer === layer);
  for (const b of panel.querySelectorAll('[data-tool]')) b.classList.toggle('active', b.dataset.tool === tool);
  const items = layer === 'color'
    ? [...slots.map((s, i) => [i + 1, String(i + 1), s.color, `Filament ${i + 1}`]), [0, 'Erase', '', 'Remove painted colour']]
    : [[1, 'Enforce', ENFORCE, ''], [2, 'Block', BLOCK, ''], [0, 'Erase', '', 'Remove paint']];
  $('paint-states').replaceChildren(...items.map(([value, label, color, title]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.state = value;
    b.title = title;
    b.className = picked[layer] === value ? 'active' : '';
    if (color) b.appendChild(document.createElement('i')).style.background = color;
    b.append(label);
    b.onclick = () => { picked[layer] = value; drawPanel(); };
    return b;
  }));
  $('paint-size-row').hidden = tool !== 'brush';
  $('paint-angle-row').hidden = tool !== 'fill';
  $('paint-size-v').textContent = `${radius} mm`;
  $('paint-angle-v').textContent = `${angle}°`;
  $('paint-hint').textContent = HINTS[layer];
}

function setPainting(next) {
  if (next === on) return;
  if (next) {
    if (!ctx.solids().length) return ctx.toast('Put a model on the plate first');
    if ($('vp-preview').classList.contains('active')) $('vp-model').click();
    ctx.select(null);
  } else {
    endStroke(true);
    cursor.visible = false;
    ctx.orbit.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  }
  on = next;
  $('paint-panel').hidden = !on;
  $('paint-btn').classList.toggle('active', on);
  document.body.classList.toggle('painting', on);
  if (on) drawPanel();
  else if (ctx.selected() && document.body.dataset.ws === 'prepare') ctx.gizmo.attach(ctx.selected());
}

function clearLayer() {
  let changed = false;
  for (const m of ctx.solids()) {
    if (!paintData(m)?.[layer]) continue;
    delete m.userData.orca.paint[layer];
    touch(m.userData.orca.paint);
    tidy(m);
    changed = true;
  }
  if (changed) ctx.pushHistory();
}

function setRadius(r) {
  radius = THREE.MathUtils.clamp(r, 0.5, 30);
  $('paint-size').value = radius;
  if (cursor.visible) cursor.scale.setScalar(radius);
  drawPanel();
}

function buildUi() {
  const group = document.createElement('div');
  group.className = 'tgroup';
  group.innerHTML = '<button id="paint-btn" title="Paint colours, supports and seams onto a model"><svg class="i" viewBox="0 0 24 24"><path d="M14 4l6 6-9 9H5v-6zM12 6l6 6"/></svg><span>Paint</span></button>';
  $('tool-bar').appendChild(group);
  const panel = document.createElement('div');
  panel.id = 'paint-panel';
  panel.className = 'ws-prepare float';
  panel.hidden = true;
  panel.innerHTML = `
    <div class="paint-row"><div class="seg" id="paint-layer"><button data-layer="color">Colour</button><button data-layer="supports">Supports</button><button data-layer="seam">Seam</button></div><button id="paint-done">Done</button></div>
    <div id="paint-states"></div>
    <div class="paint-row"><div class="seg" id="paint-tool"><button data-tool="brush">Brush</button><button data-tool="fill" title="Paint a whole face at once">Fill face</button></div><button id="paint-clear" title="Remove this kind of paint from every model">Clear all</button></div>
    <label id="paint-size-row">Brush radius <b id="paint-size-v"></b><input id="paint-size" type="range" min="0.5" max="30" step="0.5" value="4" /></label>
    <label id="paint-angle-row">Stop at edges sharper than <b id="paint-angle-v"></b><input id="paint-angle" type="range" min="0" max="90" step="1" value="30" /></label>
    <div class="muted" id="paint-hint"></div>`;
  $('viewport').appendChild(panel);
  $('paint-btn').onclick = () => setPainting(!on);
  $('paint-done').onclick = () => setPainting(false);
  $('paint-clear').onclick = clearLayer;
  $('paint-size').oninput = e => setRadius(+e.target.value);
  $('paint-angle').oninput = e => { angle = +e.target.value; drawPanel(); };
  for (const b of panel.querySelectorAll('[data-layer]')) b.onclick = () => { layer = b.dataset.layer; drawPanel(); };
  for (const b of panel.querySelectorAll('[data-tool]')) b.onclick = () => { tool = b.dataset.tool; cursor.visible = false; drawPanel(); };
  document.querySelectorAll('.mode').forEach(b => b.addEventListener('click', () => setPainting(false)));
}

export function init(c) {
  ctx = c;
  buildUi();
  ctx.scene.add(cursor);
  // on the parent in the capture phase, so a stroke can be kept from the view controls
  $('viewport').addEventListener('pointerdown', pointerDown, true);
  addEventListener('pointermove', pointerMove, true);
  addEventListener('pointerup', pointerUp, true);
  addEventListener('pointercancel', e => { if (stroke?.id === e.pointerId) endStroke(!stroke.touch); }, true);
  addEventListener('keydown', e => {
    if (!on || document.querySelector('dialog[open]') || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) && e.target.type !== 'range') return;
    if (e.key === 'Escape') setPainting(false);
    else if (e.key === '[') setRadius(radius - 0.5);
    else if (e.key === ']') setRadius(radius + 0.5);
  });
  (function loop() {
    requestAnimationFrame(loop);
    if (on && (document.body.dataset.ws !== 'prepare' || $('vp-preview').classList.contains('active'))) setPainting(false);
    if (on && ctx.gizmo.object) ctx.gizmo.detach();
    sync();
  })();
}
