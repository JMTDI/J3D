// CAD "Check" tools: measure, section view, assembly mates, drawing sheets and the FEM stress test.
// The geometry work is done by the real FreeCAD (forge/freecad/j3d_analysis.py); this file is picking and display.
import * as THREE from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { b64, byName, call, onChange, project, state } from './rpc.js';
import { addMenu } from '../ctxmenu.js';
import { download as saveFile } from '../print.js';
import { setStrength } from '../checks.js';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const V = a => new THREE.Vector3(a[0], a[1], a[2]);
const n2 = v => (Math.abs(v) < 0.005 ? 0 : v).toFixed(2);
const mm = v => `${n2(v)} mm`;
const BLUE = 0x3b82f6, ORANGE = 0xf59e0b, WHITE = 0xffffff;
const TITLES = { measure: 'Measure', mate: 'Mate', stress: 'Stress test' };
// discrete bands, low (blue) to high (red)
const BANDS = ['#1d4ed8', '#2563eb', '#0ea5e9', '#14b8a6', '#22c55e', '#84cc16', '#eab308', '#f59e0b', '#ea580c', '#dc2626'];

let env, view, dock, secCard, card, mode = null, topo = null, topoKey = '', docKey = '';
const overlay = new THREE.Group(), labels = [], lineMats = new Set();
const ray = new THREE.Raycaster();

const solidNames = () => state.objects.filter(o => o.shape && !o.consumed && o.visible && o.type !== 'Sketcher::SketchObject').map(o => o.name);
const keyNow = () => solidNames().map(n => n + ':' + state.sigs[n]).join('|');
const labelOf = name => byName(name)?.label || name;

async function run(fn) {
  try { return await fn(); } catch (e) { env.toast(e.message, 7000); return null; }
}

// ---------- picking ----------
async function loadTopo() {
  const key = keyNow();
  if (topo && key === topoKey) return topo;
  const r = await run(() => call('topo', { objs: solidNames() }));
  if (!r) return null;
  if (r.skipped?.length) env.toast(`${r.skipped.join(', ')}: too detailed to pick or measure here (too many faces)`, 7000);
  topo = r.topo.map(o => {
    const faces = o.faces.map(f => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(b64(f.v)), 3));
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(b64(f.i)), 1));
      const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      const item = { obj: o.name, sub: f.id, kind: 'face', info: f, geo: g };
      mesh.userData.item = item;
      item.mesh = mesh;
      return item;
    });
    const edges = o.edges.map(e => ({ obj: o.name, sub: e.id, kind: 'edge', info: e, pts: Array.from({ length: e.pts.length / 3 }, (_, i) => V(e.pts.slice(3 * i, 3 * i + 3))) }));
    // where FreeCAD closes a circle on itself is not a corner anyone can see
    const seams = edges.filter(e => e.info.type === 'circle' && e.info.full).map(e => e.pts[0]);
    const points = o.vertices.map(v => ({ obj: o.name, sub: v.id, kind: 'point', p: V(v.p) })).filter(v => !seams.some(s => s.distanceTo(v.p) < 1e-4));
    for (const e of o.edges) {
      if (e.type !== 'circle') continue;
      const p = V(e.c);
      if (!points.some(q => q.p.distanceTo(p) < 1e-4)) points.push({ obj: o.name, sub: 'Centre' + e.id.slice(4), kind: 'point', p });
    }
    return { name: o.name, faces, edges, points };
  });
  topoKey = key;
  return topo;
}

const section = { on: false, axis: 0, t: 0.5, flip: false, plane: new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0), outline: null };
const clipped = p => section.on && section.plane.distanceToPoint(p) < -1e-4;

// What is under the pointer: a corner or circle centre first, then an edge, then a face.
function pickAt(e, want) {
  const rect = view.el.getBoundingClientRect(), mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const coarse = e.pointerType === 'touch', reach = coarse ? 20 : 10;
  const meshes = topo.flatMap(o => o.faces.map(f => f.mesh));
  const cast = ndc => { ray.setFromCamera(ndc, view.camera); return ray.intersectObjects(meshes, false).find(h => !clipped(h.point)); };
  const screen = p => { const s = p.clone().project(view.camera); return s.z > 1 ? null : new THREE.Vector2((s.x + 1) / 2 * rect.width, (1 - s.y) / 2 * rect.height); };
  const seen = p => {
    if (clipped(p)) return false;
    const s = p.clone().project(view.camera);
    const hit = cast(new THREE.Vector2(s.x, s.y)), d = ray.ray.origin.distanceTo(p);
    return !hit || hit.distance > d - 0.05 - d * 0.003;
  };
  const m = new THREE.Vector2(mx, my);
  if (want.point) {
    const near = topo.flatMap(o => o.points).map(q => ({ q, s: screen(q.p) })).filter(c => c.s && c.s.distanceTo(m) <= reach).sort((a, b) => a.s.distanceTo(m) - b.s.distanceTo(m));
    const hit = near.find(c => seen(c.q.p));
    if (hit) return { ...hit.q, at: hit.q.p };
  }
  if (want.edge) {
    const near = [];
    for (const o of topo) for (const edge of o.edges) {
      if (want.edge === 'circle' && edge.info.type !== 'circle') continue;
      let best = null;
      for (let i = 0; i + 1 < edge.pts.length; i++) {
        const a = screen(edge.pts[i]), b = screen(edge.pts[i + 1]);
        if (!a || !b) continue;
        const ab = b.clone().sub(a), t = Math.max(0, Math.min(1, m.clone().sub(a).dot(ab) / (ab.lengthSq() || 1)));
        const d = a.addScaledVector(ab, t).distanceTo(m);
        if (d <= reach * 0.8 && (!best || d < best.d)) best = { d, at: edge.pts[i].clone().lerp(edge.pts[i + 1], t) };
      }
      if (best) near.push({ edge, ...best });
    }
    near.sort((a, b) => a.d - b.d);
    const hit = near.find(c => seen(c.at));
    if (hit) return { ...hit.edge, at: hit.at };
  }
  if (!want.face) return null;
  const hit = cast(view.ndc(e));
  // looking into a section cut: that surface is the inside of the far wall
  if (!hit || (section.on && hit.face.normal.dot(ray.ray.direction) > 0)) return null;
  return { ...hit.object.userData.item, at: hit.point };
}

// ---------- overlay ----------
function clearOverlay() {
  for (const o of [...overlay.children]) { overlay.remove(o); if (o.userData.own) o.geometry.dispose(); o.material.dispose(); lineMats.delete(o.material); }
  for (const l of labels.splice(0)) l.el.remove();
}

function thickLine(points, color, dashed) {
  const g = new LineGeometry();
  g.setPositions(points.flatMap(p => [p.x, p.y, p.z]));
  const mat = new LineMaterial({ color, linewidth: dashed ? 2 : 4, depthTest: false, transparent: true, dashed: !!dashed, dashSize: 2, gapSize: 1.2 });
  lineMats.add(mat);
  const line = new Line2(g, mat);
  if (dashed) line.computeLineDistances();
  line.renderOrder = 10;
  line.userData.own = true;
  overlay.add(line);
}

function highlight(item, color) {
  if (item.kind === 'face') {
    const mesh = new THREE.Mesh(item.geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    mesh.renderOrder = 5;
    overlay.add(mesh);
  } else if (item.kind === 'edge') thickLine(item.pts, color);
  else {
    const pts = new THREE.Points(new THREE.BufferGeometry().setFromPoints([item.p]), new THREE.PointsMaterial({ color, size: 11, sizeAttenuation: false, depthTest: false, transparent: true }));
    pts.renderOrder = 11;
    pts.userData.own = true;
    overlay.add(pts);
  }
}

function addLabel(pos, text) {
  const el = document.createElement('div');
  el.className = 'an-label';
  el.textContent = text;
  env.stage.append(el);
  labels.push({ pos: pos.clone(), el });
}

function placeLabels() {
  const w = view.el.clientWidth, h = view.el.clientHeight;
  for (const l of labels) {
    const s = l.pos.clone().project(view.camera);
    l.el.hidden = s.z > 1;
    l.el.style.left = `${(s.x + 1) / 2 * w}px`;
    l.el.style.top = `${(1 - s.y) / 2 * h}px`;
  }
}

// ---------- modes ----------
function setMode(next) {
  if (next === mode) next = null;
  if (next && !solidNames().length) return env.toast('Add a solid first');
  leaveStress();
  clearOverlay();
  mode = next;
  measure.picks = []; mate.picks = []; mate.note = '';
  stress.fixed.clear(); stress.load.clear(); stress.obj = null;
  card.hidden = !mode;
  if (!env.sk.active) view.setPicking(!mode);
  if (mode) { env.setSel([]); loadTopo(); render(); }
  marks();
}

function marks() {
  document.getElementById('t-check')?.classList.toggle('on', !!mode || section.on);
}

// the toolbar's Check menu; a tick marks what is on, and picking it again closes it
export const menu = () => [['measure', 'Measure', () => setMode('measure')], ['section', 'Section view', toggleSection], ['mate', 'Mate parts', () => setMode('mate')],
  ['drawing', 'Drawing sheet', drawingDialog], ['stress', 'Stress test', () => setMode('stress')]]
  .map(([k, label, run]) => [(k === mode || (k === 'section' && section.on) ? '✓ ' : '') + label, run]);

function render() {
  if (!mode) return;
  const body = { measure: measureHtml, mate: mateHtml, stress: stressHtml }[mode]();
  card.innerHTML = `<div class="an-head"><b>${TITLES[mode]}</b><button type="button" data-close title="Close">×</button></div>${body}`;
}

async function tap(e) {
  if (!mode || !(await loadTopo())) return;
  ({ measure: measureTap, mate: mateTap, stress: stressTap })[mode](e);
}

// ---------- measure ----------
const measure = { picks: [], result: null, seq: 0 };

async function measureTap(e) {
  const item = pickAt(e, { point: true, edge: true, face: true });
  if (!item) measure.picks = [];
  else if (measure.picks.length >= 2) measure.picks = [item];
  else if (!measure.picks.some(p => p.obj === item.obj && p.sub === item.sub)) measure.picks.push(item);
  const seq = ++measure.seq;
  measure.result = null;
  clearOverlay();
  measure.picks.forEach((p, i) => highlight(p, i ? ORANGE : BLUE));
  render();
  if (!measure.picks.length) return;
  const ref = p => p && { obj: p.obj, sub: p.sub };
  const r = await run(() => call('measure', { a: ref(measure.picks[0]), b: ref(measure.picks[1]) }));
  if (!r || seq !== measure.seq || mode !== 'measure') return;
  measure.result = r;
  render();
  const b = r.between;
  if (b) {
    if (b.distance > 1e-6) thickLine([V(b.p1), V(b.p2)], WHITE, true);
    const text = b.parallel && b.gap !== undefined ? mm(b.gap) : b.distance > 1e-6 ? mm(b.distance) : b.angle !== undefined ? `${n2(b.angle)}°` : 'touching';
    addLabel(V(b.p1).lerp(V(b.p2), 0.5), text);
  } else {
    const a = r.a, pick = measure.picks[0];
    const text = a.radius !== undefined && a.kind !== 'Centre' ? `⌀${n2(2 * a.radius)}` : a.length !== undefined ? mm(a.length) : a.area !== undefined ? `${n2(a.area)} mm²` : a.p.map(n2).join(', ');
    addLabel(pick.at, text);
  }
}

function describe(i) {
  if (i.kind === 'Face') return ({ plane: 'Flat face', cylinder: i.hole ? 'Hole' : 'Round face', sphere: 'Sphere face', cone: 'Cone face', toroid: 'Torus face' })[i.type] || 'Curved face';
  if (i.kind === 'Edge') return ({ line: 'Straight edge', circle: i.full ? 'Circle' : 'Arc' })[i.type] || 'Curved edge';
  return i.kind === 'Centre' ? 'Circle centre' : 'Corner';
}

const rows = list => list.map(([k, v]) => `<div class="an-row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');

function itemRows(i) {
  const out = [];
  if (i.length !== undefined) out.push(['Length', mm(i.length)]);
  if (i.radius !== undefined) out.push(['Radius', mm(i.radius)], ['Diameter', mm(2 * i.radius)]);
  if (i.area !== undefined) out.push(['Area', `${n2(i.area)} mm²`]);
  if (i.p) out.push(['Position', i.p.map(n2).join(', ')]);
  return rows(out);
}

function measureHtml() {
  const r = measure.result, hint = '<p class="an-hint">Tap a corner, edge, circle or face. Tap a second one to measure between them.</p>';
  if (!measure.picks.length) return hint;
  if (!r) return '<p class="an-hint">Measuring…</p>';
  const head = (i, n) => `<h5><i class="an-dot n${n}"></i>${esc(describe(i))} · ${esc(i.label)}</h5>`;
  let html = '';
  const b = r.between;
  if (b) {
    const out = [['Distance (closest)', mm(b.distance)]];
    if (b.parallel && b.gap !== undefined) out.push(['Gap between planes', mm(b.gap)]);
    if (b.centreDistance !== undefined) out.push(['Centre to centre', mm(b.centreDistance)]);
    if (b.axisDistance !== undefined) out.push(['Axis to axis', mm(b.axisDistance)]);
    if (b.distance > 1e-6) out.push(['ΔX ΔY ΔZ', b.delta.map(n2).join('  ')]);
    if (b.angle !== undefined) out.push(['Angle', `${n2(b.angle)}°`]);
    if (b.planeAngle !== undefined && Math.abs(b.planeAngle - b.angle) > 0.01) out.push(['Between planes', `${n2(b.planeAngle)}°`]);
    if (b.parallel) out.push(['Parallel', 'yes']);
    html += `<div class="an-main">${rows(out)}</div>`;
  }
  html += head(r.a, 1) + itemRows(r.a);
  if (r.b) html += head(r.b, 2) + itemRows(r.b);
  return html + (r.b ? '' : hint.replace('Tap a corner, edge, circle or face. ', ''));
}

// ---------- section view ----------
function sectionBox() {
  const b = view.boxOf(solidNames());
  // a stress result stands in for its (hidden) part
  if (stress.group.children.length) b.expandByObject(stress.group.children[0]);
  return b.isEmpty() ? new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(100, 100, 100)) : b;
}

function toggleSection() {
  section.on = !section.on;
  view.renderer.localClippingEnabled = true;
  secCard.hidden = !section.on;
  if (section.on) {
    secCard.innerHTML = `<div class="an-head"><b>Section</b><span class="an-val"></span><button type="button" data-close title="Close">×</button></div>
      <div class="an-line"><div class="an-seg">${['X', 'Y', 'Z'].map((a, i) => `<button type="button" data-axis="${i}" class="${i === section.axis ? 'on' : ''}">${a}</button>`).join('')}</div>
      <button type="button" data-flip class="${section.flip ? 'on' : ''}">Other side</button></div>
      <input type="range" min="0" max="1000" value="${Math.round(section.t * 1000)}" aria-label="Cut position">`;
  }
  marks();
}

// The cut face is not real geometry. Counting back against front faces in the stencil buffer finds where the plane
// is inside a solid; a flat hatched square at the plane is then drawn only there.
const caps = new THREE.Group();
let capKey = '';
function capMaterial(color) {
  const mat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
    stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp });
  mat.onBeforeCompile = sh => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\n gl_FragColor.rgb *= mod(gl_FragCoord.x + gl_FragCoord.y, 9.0) < 1.6 ? 0.6 : 1.0;');
  };
  return mat;
}

function countMaterial(side, op) {
  return new THREE.MeshBasicMaterial({ side, clippingPlanes: [section.plane], colorWrite: false, depthWrite: false, depthTest: false,
    stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op });
}

// one set of three draws per shown solid, so parts keep their own cut colour and may overlap
function syncCaps() {
  const sources = [];
  if (section.on) {
    for (const [name, g] of view.items) {
      const mesh = g.userData.mesh;
      if (mesh && g.visible && !g.userData.mat.transparent && state.bodies.get(name)?.volume > 0) sources.push([mesh.geometry, g.userData.mat.color]);
    }
    const result = stress.group.children[0];
    if (result) sources.push([result.geometry, new THREE.Color(0x777777)]);
  }
  const key = sources.map(([g, c]) => g.uuid + c.getHexString()).join();
  if (key === capKey) return;
  capKey = key;
  for (const o of [...caps.children]) { caps.remove(o); o.material.dispose(); if (o.userData.own) o.geometry.dispose(); }
  sources.forEach(([geometry, color], i) => {
    for (const [side, op] of [[THREE.BackSide, THREE.IncrementWrapStencilOp], [THREE.FrontSide, THREE.DecrementWrapStencilOp]]) {
      const m = new THREE.Mesh(geometry, countMaterial(side, op));
      m.renderOrder = 1 + i * 2;
      caps.add(m);
    }
    const cap = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), capMaterial(color.clone().multiplyScalar(0.55)));
    cap.renderOrder = 2 + i * 2;
    cap.userData = { own: true, cap: true };
    caps.add(cap);
  });
}

function applySection() {
  const b = sectionBox(), axis = section.axis;
  const lo = b.min.getComponent(axis) - 0.5, hi = b.max.getComponent(axis) + 0.5, at = lo + (hi - lo) * section.t;
  // by default the side facing the usual view is cut away: +X, -Y (the front), +Z
  const s = (section.axis === 1) !== section.flip ? 1 : -1;
  section.plane.normal.set(0, 0, 0).setComponent(axis, s);
  section.plane.constant = -s * at;
  const planes = section.on ? [section.plane] : null;
  const clip = root => root.traverse(n => {
    const mat = n.material;
    if (!mat || mat.isLineMaterial) return;
    if (!!mat.clippingPlanes !== section.on) { mat.clippingPlanes = planes; mat.needsUpdate = true; }
  });
  clip(view.world); clip(overlay); clip(stress.group);
  syncCaps();
  const centre = b.getCenter(new THREE.Vector3()).setComponent(axis, at), size = 2 * b.getSize(new THREE.Vector3()).length();
  for (const cap of caps.children) {
    if (!cap.userData.cap) continue;
    cap.position.copy(centre);
    cap.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), section.plane.normal);
    cap.scale.set(size, size, 1);
  }
  const val = secCard.querySelector('.an-val');
  if (val) val.textContent = `${'XYZ'[axis]} = ${mm(at)}`;
  if (section.outline) { view.scene.remove(section.outline); section.outline.geometry.dispose(); section.outline = null; }
  if (!section.on) return;
  const [i, j] = [0, 1, 2].filter(k => k !== axis);
  const corner = (p, q) => { const v = new THREE.Vector3(); v.setComponent(axis, at); v.setComponent(i, p ? b.max.getComponent(i) + 3 : b.min.getComponent(i) - 3); v.setComponent(j, q ? b.max.getComponent(j) + 3 : b.min.getComponent(j) - 3); return v; };
  section.outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)]), new THREE.LineBasicMaterial({ color: 0x4cc2b0 }));
  view.scene.add(section.outline);
}

// ---------- assembly mates ----------
const MATES = { face: 'Face to face', centre: 'Centre on face', axis: 'Line up holes' };
const mate = { type: 'face', picks: [], offset: '0', flip: false, busy: false, note: '' };

function mateTap(e) {
  const axis = mate.type === 'axis';
  const item = pickAt(e, axis ? { edge: 'circle', face: true } : { face: true });
  if (!item) return;
  const ok = axis ? item.kind === 'edge' || ['cylinder', 'cone', 'toroid'].includes(item.info.type) : item.info.type === 'plane';
  if (!ok) return env.toast(axis ? 'Tap a round face or a circular edge' : 'Tap a flat face');
  if (mate.picks.length >= 2) mate.picks = [];
  if (mate.picks.length && mate.picks[0].obj === item.obj) mate.picks = [item];
  else mate.picks.push(item);
  mate.note = '';
  drawMate();
}

function drawMate() {
  clearOverlay();
  mate.picks.forEach((p, i) => highlight(p, i ? ORANGE : BLUE));
  render();
}

function mateHtml() {
  const axis = mate.type === 'axis';
  const what = axis ? 'a hole or round face' : 'a flat face';
  const step = (i, title) => `<div class="an-step"><i class="an-dot n${i + 1}"></i><span>${title}</span><b>${mate.picks[i] ? esc(labelOf(mate.picks[i].obj)) : `tap ${what}`}</b></div>`;
  return `<div class="an-seg wrap">${Object.entries(MATES).map(([k, l]) => `<button type="button" data-mate="${k}" class="${k === mate.type ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${step(0, 'Move')}${step(1, 'Onto')}
    <label class="an-line"><span>${axis ? 'Slide along axis' : 'Gap'}</span><input data-f="offset" inputmode="decimal" value="${esc(mate.offset)}"><i>mm</i></label>
    <label class="an-check"><input type="checkbox" data-f="flip" ${mate.flip ? 'checked' : ''}>${axis ? 'Flip the part over' : 'Flush (faces point the same way)'}</label>
    <div class="an-line"><button type="button" data-do="mate" class="primary" ${mate.picks.length === 2 && !mate.busy ? '' : 'disabled'}>${mate.busy ? 'Moving…' : 'Move part'}</button>
    <button type="button" data-do="clear">Clear</button></div>
    ${mate.note ? `<p class="an-hint">${esc(mate.note)}</p>` : '<p class="an-hint">The first part moves. It is placed once: editing sizes later does not re-run the mate. Undo puts it back.</p>'}`;
}

async function applyMate() {
  const offset = Number(String(mate.offset).replace(',', '.') || 0);
  if (!Number.isFinite(offset)) return env.toast('Enter a number for the gap');
  const [from, to] = mate.picks.map(p => ({ obj: p.obj, sub: p.sub }));
  mate.busy = true; render();
  const r = await run(() => call('mate', { mode: mate.type, from, to, offset, flip: mate.flip }));
  mate.busy = false;
  if (r) {
    mate.picks = [];
    mate.note = `Moved ${labelOf(r.moved)}.` + (r.overlap > 0.01 ? ` The two parts now overlap by ${n2(r.overlap)} mm³.` : '');
    env.toast(mate.note);
  }
  if (mode === 'mate') { await loadTopo(); drawMate(); }
}

// ---------- stress test ----------
const stress = { pick: 'fixed', obj: null, fixed: new Map(), load: new Map(), force: '5', unit: 'kg', dir: 'into', material: 'PLA', detail: 'normal',
  busy: false, result: null, deform: true, group: new THREE.Group(), seq: 0 };
const DIRS = [['into', 'Push into the face'], ['away', 'Pull away from the face'], ['z-', 'Down (−Z)'], ['z+', 'Up (+Z)'], ['x+', '+X'], ['x-', '−X'], ['y+', '+Y'], ['y-', '−Y']];

function stressTap(e) {
  if (stress.result) return probe(e);
  const item = pickAt(e, { face: true });
  if (!item) return;
  if (stress.obj && stress.obj !== item.obj) { stress.fixed.clear(); stress.load.clear(); env.toast('One part at a time: switched to ' + labelOf(item.obj)); }
  stress.obj = item.obj;
  const mine = stress[stress.pick], other = stress[stress.pick === 'fixed' ? 'load' : 'fixed'];
  other.delete(item.sub);
  mine.has(item.sub) ? mine.delete(item.sub) : mine.set(item.sub, item);
  drawStressPicks();
}

function drawStressPicks() {
  clearOverlay();
  for (const f of stress.fixed.values()) highlight(f, BLUE);
  for (const f of stress.load.values()) highlight(f, ORANGE);
  render();
}

const fmtSf = sf => sf === null ? 'very high' : sf > 100 ? '> 100' : sf.toFixed(1);
const sfClass = sf => sf === null || sf >= 2 ? 'ok' : sf >= 1 ? 'warn' : 'bad';

function stressHtml() {
  const r = stress.result;
  if (r) {
    const worst = Math.min(r.sf ?? 1e9, r.sfZ ?? 1e9);
    const verdict = worst >= 2 ? 'Should hold' : worst >= 1 ? 'Marginal: add material or reduce the load' : 'Likely to break';
    const scale = deformScale(r);
    return `<div class="an-verdict ${sfClass(worst)}">${verdict}</div>
      ${rows([['Load', `${n2(r.force)} N (${n2(r.force / 9.81)} kg) · ${r.material}`], ['Max stress (von Mises)', `${n2(r.max)} MPa`], ['99 % of part below', `${n2(r.p99)} MPa`], ['Max displacement', `${r.disp.toFixed(3)} mm`]])}
      <div class="an-row"><span>Safety factor</span><b class="${sfClass(r.sf)}">${fmtSf(r.sf)}</b></div>
      <div class="an-row"><span>Across layers (Z up)</span><b class="${sfClass(r.sfZ)}">${fmtSf(r.sfZ)}</b></div>
      <div class="an-legend">${BANDS.map(c => `<i style="background:${c}"></i>`).join('')}</div>
      <div class="an-scale"><span>0</span><span>${n2(r.max / 2)}</span><span>${n2(r.max)} MPa</span></div>
      <label class="an-check"><input type="checkbox" data-f="deform" ${stress.deform ? 'checked' : ''}>Show bending (×${scale >= 10 ? Math.round(scale) : scale.toFixed(1)})</label>
      <p class="an-hint">Tap the part to read the stress there.</p>
      <p class="an-hint">Rough guide only. It assumes a solid (100 % infill) part with the same stiffness in every direction. Real prints are weaker between layers and with less infill: strength used is ${r.strength} MPa along layers and ${Math.round(r.acrossStrength)} MPa across them. Peaks at sharp inside corners and fixed edges grow with a finer mesh.</p>
      ${r.disp > 0.05 * r.size ? '<p class="an-hint bad">It bends a lot; this linear calculation is not accurate at that size of movement.</p>' : ''}
      <p class="an-hint">${r.elements} elements · ${r.seconds} s</p>
      <div class="an-line"><button type="button" data-do="back" class="primary">Change setup</button></div>`;
  }
  const opt = (list, cur) => list.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('');
  return `<div class="an-seg wrap"><button type="button" data-face="fixed" class="${stress.pick === 'fixed' ? 'on' : ''}"><i class="an-dot n1"></i>Held faces (${stress.fixed.size})</button>
    <button type="button" data-face="load" class="${stress.pick === 'load' ? 'on' : ''}"><i class="an-dot n2"></i>Loaded faces (${stress.load.size})</button></div>
    <p class="an-hint">${stress.pick === 'fixed' ? 'Tap the faces that are held still (screwed, glued or standing).' : 'Tap the faces the force pushes on.'}</p>
    <label class="an-line"><span>Force</span><input data-f="force" inputmode="decimal" value="${esc(stress.force)}"><select data-f="unit">${opt([['kg', 'kg'], ['N', 'N']], stress.unit)}</select></label>
    <label class="an-line"><span>Direction</span><select data-f="dir">${opt(DIRS, stress.dir)}</select></label>
    <label class="an-line"><span>Material</span><select data-f="material">${opt([['PLA', 'PLA'], ['PETG', 'PETG'], ['ABS', 'ABS']], stress.material)}</select></label>
    <label class="an-line"><span>Mesh</span><select data-f="detail">${opt([['coarse', 'Coarse (quick)'], ['normal', 'Normal'], ['fine', 'Fine (slow)']], stress.detail)}</select></label>
    <div class="an-line"><button type="button" data-do="solve" class="primary" ${stress.fixed.size && stress.load.size && !stress.busy ? '' : 'disabled'}>${stress.busy ? 'Solving…' : 'Run test'}</button>
    <button type="button" data-do="clear">Clear</button></div>`;
}

async function solve() {
  let force = Number(String(stress.force).replace(',', '.'));
  if (!(force > 0)) return env.toast('Enter a force above zero');
  if (stress.unit === 'kg') force *= 9.81;
  const obj = stress.obj, seq = ++stress.seq, key = keyNow();
  stress.busy = true; render();
  const r = await run(() => call('fem', { obj, fixed: [...stress.fixed.keys()], load: [...stress.load.keys()], force, dir: stress.dir, material: stress.material, detail: stress.detail }));
  stress.busy = false;
  if (seq !== stress.seq || mode !== 'stress' || key !== keyNow()) return render();
  if (r) {
    stress.result = { ...r, obj };
    setStrength({ label: labelOf(obj), force: r.force, material: r.material, max: r.max, sf: r.sf, sfZ: r.sfZ });
    clearOverlay();
    view.hide(obj, state);
    showResult();
    for (const f of stress.fixed.values()) thickOutline(f, BLUE);
  }
  render();
}

function thickOutline(face, color) {
  const edges = new THREE.EdgesGeometry(face.geo, 30);
  const line = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
  line.userData.own = true;
  line.renderOrder = 8;
  overlay.add(line);
}

const deformScale = r => r.disp > 0 ? Math.max(1, Math.min(10000, 0.06 * r.size / r.disp)) : 1;

function dropResultMesh() {
  for (const o of [...stress.group.children]) { stress.group.remove(o); o.geometry.dispose(); o.material.map?.dispose(); o.material.dispose(); }
}

function showResult() {
  dropResultMesh();
  const r = stress.result, scale = stress.deform ? deformScale(r) : 0;
  const v = new Float32Array(b64(r.mesh.v)), d = new Float32Array(b64(r.mesh.d)), s = new Float32Array(b64(r.mesh.s));
  const index = new THREE.BufferAttribute(new Uint32Array(b64(r.mesh.i)), 1);
  const pos = v.map((x, i) => x + d[i] * scale), uv = new Float32Array(s.length * 2);
  s.forEach((x, i) => { uv[2 * i] = Math.min(0.999, x / (r.max || 1)); uv[2 * i + 1] = 0.5; });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(index);
  const tex = new THREE.DataTexture(new Uint8Array(BANDS.flatMap(c => [...[1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)), 255])), BANDS.length, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
  mesh.userData.values = s;
  const outline = new THREE.LineSegments(new THREE.EdgesGeometry(g, 28), new THREE.LineBasicMaterial({ color: 0x0b0d10, transparent: true, opacity: 0.6 }));
  stress.group.add(mesh, outline);
  for (const l of labels.splice(0)) l.el.remove();
  // the peak, moved with the bent shape
  const at = V(r.maxAt);
  let best = 0, bd = Infinity;
  for (let i = 0; i < s.length; i++) { const q = Math.hypot(v[3 * i] - at.x, v[3 * i + 1] - at.y, v[3 * i + 2] - at.z); if (q < bd) { bd = q; best = i; } }
  if (bd < 1e-3) at.fromArray(pos, 3 * best);
  addLabel(at, `max ${n2(r.max)} MPa`);
}

function probe(e) {
  const mesh = stress.group.children[0];
  if (!mesh) return;
  ray.setFromCamera(view.ndc(e), view.camera);
  const hit = ray.intersectObject(mesh, false).find(h => !clipped(h.point));
  if (!hit) return;
  const s = mesh.userData.values, p = mesh.geometry.attributes.position, { a, b, c } = hit.face;
  const bary = THREE.Triangle.getBarycoord(hit.point, ...[a, b, c].map(i => new THREE.Vector3().fromBufferAttribute(p, i)), new THREE.Vector3());
  if (!bary) return;
  while (labels.length > 1) labels.pop().el.remove();
  addLabel(hit.point, `${n2(s[a] * bary.x + s[b] * bary.y + s[c] * bary.z)} MPa`);
}

function leaveStress() {
  stress.seq++;
  if (!stress.result) return;
  stress.result = null;
  dropResultMesh();
  // a sketch being edited hides its own object; leave that alone
  if (!env.sk.active) view.hide(null, state);
}

// ---------- drawing sheet ----------
function printSheet(url) {
  document.getElementById('an-print')?.remove();
  const box = document.createElement('div');
  box.id = 'an-print';
  box.innerHTML = '<style>@page { size: A4 landscape; margin: 0; }</style><img alt="">';
  const img = box.querySelector('img');
  const done = () => { document.body.classList.remove('an-printing'); box.remove(); removeEventListener('afterprint', done); removeEventListener('pointerdown', done, true); };
  img.onload = () => {
    document.body.classList.add('an-printing');
    addEventListener('afterprint', done);
    window.print();
    // iOS prints after print() returns and may not send afterprint
    setTimeout(() => addEventListener('pointerdown', done, true), 500);
  };
  img.src = url;
  document.body.append(box);
}

async function drawingDialog() {
  const picked = env.getSel().filter(n => solidNames().includes(n));
  const objs = picked.length ? picked : solidNames();
  if (!objs.length) return env.toast('Add a solid first');
  const d = document.createElement('dialog');
  d.className = 'fc-dlg an-sheet';
  d.innerHTML = `<h3>Drawing sheet <small>${esc(picked.length ? 'selected parts' : 'all visible parts')}</small></h3>
    <div class="an-paper"><p>Drawing…</p></div>
    <div class="an-actions"><label class="an-check"><input type="checkbox" data-hidden checked>Hidden lines</label><span></span>
    <button type="button" data-a="svg" disabled>Download SVG</button><button type="button" data-a="print" disabled>Print / PDF</button><button type="button" data-a="close">Close</button></div>`;
  document.body.append(d);
  d.showModal();
  let svg = '', url = '', title = '', seq = 0;
  const make = async () => {
    const mine = ++seq;
    d.querySelectorAll('[data-a=svg], [data-a=print]').forEach(b => { b.disabled = true; });
    const today = new Date().toLocaleDateString('en-CA');
    let r;
    try { r = await call('drawing', { objs, hidden: d.querySelector('[data-hidden]').checked, title: project.name || undefined, date: today }); } catch (e) { d.querySelector('.an-paper').innerHTML = `<p>${esc(e.message)}</p>`; return; }
    if (mine !== seq || !d.isConnected) return;
    svg = r.svg; title = project.name || r.title;
    URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    d.querySelector('.an-paper').innerHTML = `<img alt="Drawing sheet" src="${url}">`;
    d.querySelectorAll('button').forEach(b => { b.disabled = false; });
  };
  d.querySelector('[data-hidden]').onchange = make;
  d.onclick = e => {
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'close') d.close();
    else if (a === 'svg') saveFile(svg, `${title.replace(/[^\w\- ]+/g, '').trim() || 'drawing'}.svg`, 'image/svg+xml');
    else if (a === 'print') printSheet('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
  };
  d.addEventListener('close', () => { URL.revokeObjectURL(url); d.remove(); });
  make();
}

// ---------- wiring ----------
function changed() {
  const key = keyNow();
  if (key === docKey) return;
  docKey = key;
  setStrength(null);
  if (!mode) return;
  leaveStress();
  clearOverlay();
  topo = null;
  measure.picks = []; measure.result = null; measure.seq++;
  mate.picks = [];
  stress.fixed.clear(); stress.load.clear(); stress.obj = null;
  render();
  if (!env.sk.active && solidNames().length) loadTopo();
}

function panelEvents() {
  dock.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.closest('.an-sec')) {
      if ('close' in b.dataset) return toggleSection();
      if (b.dataset.axis) { section.axis = Number(b.dataset.axis); b.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); }
      else if ('flip' in b.dataset) { section.flip = !section.flip; b.classList.toggle('on', section.flip); }
      return;
    }
    const { mate: type, face, do: act } = b.dataset;
    if ('close' in b.dataset) setMode(null);
    else if (type) { mate.type = type; mate.picks = []; mate.note = ''; mate.flip = false; drawMate(); }
    else if (face) { stress.pick = face; render(); }
    else if (act === 'mate') applyMate();
    else if (act === 'solve') solve();
    else if (act === 'back') { leaveStress(); drawStressPicks(); }
    else if (act === 'clear') { mate.picks = []; stress.fixed.clear(); stress.load.clear(); stress.obj = null; mode === 'mate' ? drawMate() : drawStressPicks(); }
  });
  dock.addEventListener('input', e => {
    const t = e.target;
    if (t.type === 'range') { section.t = t.value / 1000; return; }
    const f = t.dataset.f;
    if (!f) return;
    const val = t.type === 'checkbox' ? t.checked : t.value;
    if (mode === 'mate') mate[f] = val;
    else if (mode === 'stress') {
      stress[f] = val;
      if (f === 'deform') { showResult(); render(); }
    }
  });
}

export function init(e) {
  env = e;
  view = e.view;
  view.scene.add(overlay, stress.group, caps);
  dock = document.createElement('div');
  dock.className = 'an-dock';
  dock.innerHTML = '<div class="an-card an-sec" hidden></div><div class="an-card" hidden></div>';
  env.stage.append(dock);
  [secCard, card] = dock.children;
  panelEvents();

  let down = null;
  view.el.addEventListener('pointerdown', ev => { down = ev.isPrimary ? { x: ev.clientX, y: ev.clientY, t: performance.now(), id: ev.pointerId } : null; });
  view.el.addEventListener('pointerup', ev => {
    const d = down; down = null;
    if (!mode || !d || ev.button !== 0 || ev.pointerId !== d.id || Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > 6 || performance.now() - d.t > 500) return;
    tap(ev);
  });
  addMenu(ev => (mode && ev.target === view.el ? [[`Close ${TITLES[mode].toLowerCase()}`, () => setMode(null)]] : null));
  addEventListener('keydown', ev => {
    if (ev.key !== 'Escape' || !mode || env.sk.active || document.body.dataset.ws !== 'cad' || document.querySelector('dialog[open]')) return;
    ev.stopImmediatePropagation();
    setMode(null);
  }, true);
  let sectioned = false;
  view.onFrame(() => {
    // the sketcher needs the plain view
    if (env.sk.active) { if (mode) setMode(null); if (section.on) toggleSection(); }
    if (section.on || sectioned) applySection();
    sectioned = section.on;
    if (mode) {
      const size = view.renderer.getSize(new THREE.Vector2());
      for (const m of lineMats) m.resolution.copy(size);
    }
    placeLabels();
  });
  onChange(changed);
}
