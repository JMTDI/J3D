// The Cut tool: pick an axis and a height, see the plane, and split the part into two printable halves.
import * as THREE from 'three';
import Module from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { splitSolid } from './cut.js';
import { worldTris } from './geom.js';
import { crowded, orientMesh } from './orient.js';
import * as paint from './paint.js';
import * as theme from './theme.js';

const $ = id => document.getElementById(id);
const AXES = { x: { world: 0, sign: 1, halves: ['left', 'right'] }, y: { world: 2, sign: -1, halves: ['front', 'back'] }, z: { world: 1, sign: 1, halves: ['bottom', 'top'] } };
let ctx, target = null, axis = 'z', tris, pose = '', preview, loading, working = false, seq = 0;

const manifold = () => (loading ||= Module({ locateFile: () => wasmUrl }).then(w => { w.setup(); return w; }).catch(e => { loading = null; throw e; }));

// the part's extent along the cut axis, measured from the printer's low side (left, front or bottom)
function extent() {
  const b = new THREE.Box3().setFromObject(target, true), k = AXES[axis].world;
  const lo = b.min.getComponent(k), hi = b.max.getComponent(k);
  return { b, size: hi - lo, plane: at => (AXES[axis].sign > 0 ? lo + at : hi - at) };
}

function draw() {
  if (!target) return;
  const { b, size, plane } = extent(), at = Math.min(size, Math.max(0, +$('cut-at').value || 0)), k = AXES[axis].world, w = plane(at);
  $('cut-of').textContent = `${{ x: 'from the left', y: 'from the front', z: 'from the bottom' }[axis]}, of ${size.toFixed(1)} mm`;
  const [u, v] = [0, 1, 2].filter(i => i !== k), c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3()).addScalar(12);
  const corner = (i, j) => { const p = [0, 0, 0]; p[k] = w; p[u] = c.getComponent(u) + i * s.getComponent(u) / 2; p[v] = c.getComponent(v) + j * s.getComponent(v) / 2; return p; };
  const quad = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
  const [face, edge, section] = preview.children;
  face.geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 1, 2, 0, 2, 3].flatMap(i => quad[i]), 3));
  edge.geometry.setFromPoints(quad.map(p => new THREE.Vector3(...p)));
  // where the plane meets the surface
  const lines = [];
  for (let i = 0; i < tris.length; i += 9) {
    const d = [tris[i + k] - w, tris[i + 3 + k] - w, tris[i + 6 + k] - w];
    for (let e = 0; e < 3; e++) {
      const f = (e + 1) % 3;
      if ((d[e] < 0) === (d[f] < 0)) continue;
      const t = d[e] / (d[e] - d[f]);
      for (let a = 0; a < 3; a++) lines.push(tris[i + e * 3 + a] + (tris[i + f * 3 + a] - tris[i + e * 3 + a]) * t);
    }
  }
  section.geometry.dispose();
  section.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
  for (const o of preview.children) o.geometry.computeBoundingSphere();
}

function reset(keep) {
  const { size } = extent(), range = $('cut-range'), num = $('cut-at');
  range.min = num.min = 0; range.max = num.max = size.toFixed(2);
  const at = keep ? Math.min(size, +num.value) : size / 2;
  range.value = num.value = at.toFixed(1);
  draw();
}

function watch() {
  if (!target) return;
  // the panel belongs to one part on the model view
  if (ctx.selected() !== target || !ctx.meshes.includes(target) || !target.visible || document.body.dataset.ws !== 'prepare' || document.body.classList.contains('painting')) return close();
  const now = target.matrixWorld.elements.join();
  if (now !== pose) { pose = now; tris = worldTris(target); reset(true); }
  requestAnimationFrame(watch);
}

export function open() {
  if (document.body.classList.contains('painting')) return ctx.toast('Finish painting first');
  let m = ctx.selected();
  if (!m && ctx.solids().length === 1) ctx.select(m = ctx.solids()[0]);
  if (!m || m.userData.role) return ctx.toast('Select the part to cut first');
  $('vp-model').click();
  target = m;
  ctx.gizmo.detach();
  m.updateWorldMatrix(true, false);
  tris = worldTris(m);
  pose = m.matrixWorld.elements.join();
  $('cut-name').textContent = m.userData.name;
  $('cut-panel').hidden = false;
  preview.visible = true;
  reset(false);
  requestAnimationFrame(watch);
  // fetched now so that pressing Cut doesn't wait for it
  manifold().catch(() => {});
}

export function close() {
  $('cut-panel').hidden = true;
  preview.visible = false;
  target = null;
  const sel = ctx.selected();
  if (sel && sel.visible && document.body.dataset.ws === 'prepare') ctx.gizmo.attach(sel);
}

// editor (Y up) ↔ printer (Z up)
const toPrinter = t => { const out = new Float64Array(t.length); for (let i = 0; i < t.length; i += 3) out.set([t[i], -t[i + 2], t[i + 1]], i); return out; };

function addHalf(source, printer, name) {
  const p = new Float32Array(printer.length);
  for (let i = 0; i < p.length; i += 3) { p[i] = printer[i]; p[i + 1] = printer[i + 2]; p[i + 2] = -printer[i + 1]; }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  g.computeBoundingBox();
  const c = g.boundingBox.getCenter(new THREE.Vector3());
  g.translate(-c.x, -c.y, -c.z);
  g.computeVertexNormals();
  const id = 'cut' + ++seq + '_' + Date.now();
  ctx.cadGeos.set(id, g);
  // paint is stored per triangle; cut() carries it over to the new ones
  const orca = structuredClone(source.userData.orca);
  delete orca?.paint;
  // each half is an object of its own
  delete orca?.group;
  return ctx.addPart({ type: 'mesh', cadId: id, name, position: c.toArray(), color: '#' + source.material.color.getHexString(), orca }, false);
}

const box = o => new THREE.Box3().setFromObject(o, true);
const middle = o => box(o).getCenter(new THREE.Vector3());
const shift = (objects, by) => { for (const o of objects) { o.position.add(by); o.updateMatrixWorld(true); } };

// Region boxes and blockers in the cut part go with the halves; one that crosses the cut becomes one for each.
// Called while the halves are still where the part was. Returns [lower's, upper's].
function shareRegions(regions, halves, plane) {
  const { world: k, sign } = AXES[axis], mine = [[], []];
  // the stretch of the cut axis each half is on; along Y the printer and the screen run opposite ways
  const sides = sign > 0 ? [[-Infinity, plane], [plane, Infinity]] : [[plane, Infinity], [-Infinity, plane]];
  for (const r of regions) {
    const b = box(r), reaches = sides.map(([from, to]) => Math.min(b.max.getComponent(k), to) - Math.max(b.min.getComponent(k), from) > 0.05);
    let kept = false;
    halves.forEach((half, i) => {
      if (!reaches[i]) return;
      const whole = box(half);
      if (!reaches[1 - i] && whole.containsPoint(middle(r))) { mine[i].push(r); kept = true; return; }
      // a region only counts when its middle is inside the part, so it is trimmed to this half
      const piece = b.clone().intersect(whole);
      piece.min.setComponent(k, Math.max(piece.min.getComponent(k), sides[i][0]));
      piece.max.setComponent(k, Math.min(piece.max.getComponent(k), sides[i][1]));
      const size = piece.getSize(new THREE.Vector3());
      if (piece.isEmpty() || Math.min(size.x, size.y, size.z) < 0.5) return;
      mine[i].push(ctx.addPart({ type: 'box', name: r.userData.name, role: r.userData.role, position: piece.getCenter(new THREE.Vector3()).toArray(), size: size.toArray(), color: '#ffffff', orca: structuredClone(r.userData.orca) }, false));
    });
    if (!kept) ctx.removeMesh(r);
  }
  return mine;
}

async function cut() {
  const m = target;
  if (!m || working) return;
  const at = +$('cut-at').value, halves = AXES[axis].halves;
  const pegs = $('cut-pegs').checked ? { diameter: Math.max(2, +$('cut-d').value || 5), length: Math.max(2, +$('cut-len').value || 6), clearance: Math.max(0, +$('cut-gap').value || 0) } : null;
  working = true;
  $('cut-go').disabled = true;
  ctx.toast('Cutting…', 30000);
  try {
    const wasm = await manifold();
    await new Promise(r => setTimeout(r, 30));
    if (target !== m) return;
    const result = splitSolid(wasm, toPrinter(worldTris(m)), { axis, at, pegs });
    const name = m.userData.name;
    // the ones the slicer would give to this part
    const solids = ctx.solids(), boxes = solids.map(box);
    const inside = ctx.meshes.filter(h => h.userData.role && solids[boxes.findIndex(b => b.containsPoint(middle(h)))] === m);
    const { world: k, sign } = AXES[axis], plane = sign > 0 ? box(m).min.getComponent(k) + at : box(m).max.getComponent(k) - at;
    const lower = addHalf(m, result.lower, `${name} ${halves[0]}`), upper = addHalf(m, result.upper, `${name} ${halves[1]}`);
    for (const half of [lower, upper]) paint.transfer(m, half);
    close();
    const regions = shareRegions(inside, [lower, upper], plane);
    ctx.removeMesh(m);
    const start = [lower, upper].map(h => h.position.clone());
    // pull the halves apart so both can be seen and printed
    if (axis === 'z') upper.position.x += box(upper).getSize(new THREE.Vector3()).x + 6;
    else {
      const apart = (result.pegs ? pegs.length : 0) / 2 + 4;
      lower.position.setComponent(k, lower.position.getComponent(k) - apart * sign);
      upper.position.setComponent(k, upper.position.getComponent(k) + apart * sign);
    }
    [lower, upper].forEach((half, i) => {
      half.updateMatrixWorld(true);
      half.position.y -= box(half).min.y;
      half.updateMatrixWorld(true);
      shift(regions[i], half.position.clone().sub(start[i]));
    });
    // from the lower half towards the upper one, which is where the pegs point
    const up = new THREE.Vector3().setComponent(k, sign);
    // pegs print best standing straight up, and can't print at all pointing into the bed
    const upright = d => (d.dot(up) < -0.99 ? 0 : d.dot(up) > 0.5 ? 1 : 0.2);
    if ($('cut-lay').checked) [lower, upper].forEach((half, i) => orientMesh(half, i === 0 && result.pegs ? upright : undefined, regions[i]));
    // laid flat they can reach into each other, which would mix up whose regions are whose
    const a = box(lower), b = box(upper);
    if (a.min.x < b.max.x && a.max.x > b.min.x && a.min.z < b.max.z && a.max.z > b.min.z) shift([upper, ...regions[1]], new THREE.Vector3(a.max.x + 6 - b.min.x, 0, 0));
    ctx.select(lower);
    if (crowded()) $('arrange').click(); else ctx.pushHistory();
    const notes = [
      pegs && !result.pegs ? 'There was no room for pegs, so it was cut without them' : pegs ? `${result.pegs} peg${result.pegs === 1 ? '' : 's'} (${+result.diameter.toFixed(1)} mm) on the ${halves[0]} half, holes in the ${halves[1]} half` : '',
    ].filter(Boolean);
    ctx.toast(['Cut into two parts', ...notes].join('. '), notes.length ? 7000 : 3500);
  } catch (e) {
    ctx.toast(e.message, 8000);
  } finally {
    working = false;
    $('cut-go').disabled = false;
  }
}

export function init(c) {
  ctx = c;
  preview = new THREE.Group();
  const line = () => theme.follow(new THREE.LineBasicMaterial({ depthTest: false, transparent: true }));
  preview.add(
    new THREE.Mesh(new THREE.BufferGeometry(), theme.follow(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false }))),
    new THREE.LineLoop(new THREE.BufferGeometry(), line()),
    new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true })),
  );
  preview.visible = false;
  for (const o of preview.children) { o.frustumCulled = false; o.renderOrder = 5; }
  ctx.scene.add(preview);
  $('cut-open').onclick = () => (target ? close() : open());
  $('cut-close').onclick = close;
  $('cut-go').onclick = cut;
  for (const b of $('cut-axis').children) b.onclick = () => {
    axis = b.dataset.a;
    for (const x of $('cut-axis').children) x.classList.toggle('active', x === b);
    if (target) reset(false);
  };
  $('cut-range').oninput = () => { $('cut-at').value = (+$('cut-range').value).toFixed(1); draw(); };
  $('cut-at').oninput = () => { $('cut-range').value = $('cut-at').value; draw(); };
  $('cut-pegs').onchange = () => { $('cut-peg-opts').hidden = !$('cut-pegs').checked; };
  addEventListener('keydown', e => { if (e.key === 'Escape' && target) close(); });
}
