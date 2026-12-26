// Auto-orient: lay a part on a flat face so it needs the least support. Candidate "down" directions are the faces
// of the convex hull; each is scored by overhang area, support volume, contact area and height.
import * as THREE from 'three';
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js';
import { worldTris } from './geom.js';
import { boxOf, unitOf, units } from './parts.js';

const $ = id => document.getElementById(id);
const DOWN = new THREE.Vector3(0, -1, 0);
let ctx;

// Unit normal and area of every triangle, flipped if the mesh is inside out.
function faces(tris) {
  const n = tris.length / 9, nrm = new Float32Array(n * 3), area = new Float32Array(n);
  let vol = 0, total = 0;
  for (let t = 0, i = 0; t < n; t++, i += 9) {
    const ax = tris[i], ay = tris[i + 1], az = tris[i + 2], bx = tris[i + 3], by = tris[i + 4], bz = tris[i + 5], cx = tris[i + 6], cy = tris[i + 7], cz = tris[i + 8];
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z);
    if (l > 0) { nrm[t * 3] = x / l; nrm[t * 3 + 1] = y / l; nrm[t * 3 + 2] = z / l; }
    area[t] = l / 2;
    total += l / 2;
    vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  if (vol < 0) for (let k = 0; k < nrm.length; k++) nrm[k] = -nrm[k];
  return { nrm, area, total };
}

// Hull face normals, nearly equal ones merged, biggest first.
function hullDirections(tris) {
  const seen = new Set(), pts = [];
  for (let step = 0.05; ; step *= 2) {
    seen.clear(); pts.length = 0;
    for (let i = 0; i < tris.length; i += 3) {
      const key = `${Math.round(tris[i] / step)},${Math.round(tris[i + 1] / step)},${Math.round(tris[i + 2] / step)}`;
      if (!seen.has(key)) { seen.add(key); pts.push(new THREE.Vector3(tris[i], tris[i + 1], tris[i + 2])); }
    }
    // the hull of very dense meshes takes too long, and coarser points give the same big faces
    if (pts.length <= 20000) break;
  }
  if (pts.length < 4) return [];
  const bins = [];
  for (const f of new ConvexHull().setFromPoints(pts).faces) {
    const bin = bins.find(b => b.n.dot(f.normal) > 0.9995);
    if (bin) { bin.area += f.area; if (f.area > bin.biggest) { bin.biggest = f.area; bin.n.copy(f.normal); } }
    else if (bins.length < 3000) bins.push({ n: f.normal.clone(), area: f.area, biggest: f.area });
  }
  return bins.sort((a, b) => b.area - a.area).slice(0, 160).map(b => b.n);
}

// How badly the part prints with direction d facing the bed; lower is better.
export function score(tris, f, d, diag) {
  const h = new Float32Array(tris.length / 3);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0, k = 0; i < tris.length; i += 3, k++) {
    const v = h[k] = -(tris[i] * d.x + tris[i + 1] * d.y + tris[i + 2] * d.z);
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  let contact = 0, over = 0, support = 0;
  for (let t = 0; t < f.area.length; t++) {
    const c = f.nrm[t * 3] * d.x + f.nrm[t * 3 + 1] * d.y + f.nrm[t * 3 + 2] * d.z;
    if (c <= 0.7071) continue;
    const a = f.area[t], v = t * 3;
    if (c > 0.99 && Math.max(h[v], h[v + 1], h[v + 2]) < lo + 0.3) { contact += a; continue; }
    // surfaces up to 45° print without support; a little slack keeps exact 45° chamfers out
    if (c <= 0.72) continue;
    over += a * c;
    support += a * c * ((h[v] + h[v + 1] + h[v + 2]) / 3 - lo);
  }
  const A = f.total || 1, height = hi - lo;
  let s = over / A + 2 * support / (A * diag) - 0.6 * Math.min(contact / A, 0.35) + 0.08 * height / diag;
  // balancing on an edge or a point is not an option
  if (contact < Math.min(20, A * 0.01)) s += 0.5;
  return { score: s, contact, over, support, height };
}

// The direction of the part (world coordinates) that should face the bed. `extra(d)` adds what the triangles don't say.
export function bestDown(tris, extra = () => 0) {
  const f = faces(tris), box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < tris.length; i += 3) box.expandByPoint(v.set(tris[i], tris[i + 1], tris[i + 2]));
  const diag = box.getSize(new THREE.Vector3()).length() || 1;
  const dirs = [DOWN.clone(), ...[[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(a => new THREE.Vector3(...a)), ...hullDirections(tris)];
  const rate = d => { const s = score(tris, f, d, diag); s.score += extra(d); return s; };
  const current = rate(DOWN);
  let best = { down: DOWN.clone(), turn: 0, ...current };
  for (const d of dirs.slice(1)) {
    const s = rate(d), turn = d.angleTo(DOWN);
    // among equally good ones, take the smallest turn
    if (s.score < best.score - 0.01 || (s.score < best.score + 0.01 && turn < best.turn - 0.01 && best.turn > 0)) best = { down: d, turn, ...s };
  }
  // not worth turning for next to nothing
  if (best.score > current.score - 0.02) best = { down: DOWN.clone(), turn: 0, ...current };
  return { ...best, current };
}

const centre = m => new THREE.Box3().setFromObject(m, true).getCenter(new THREE.Vector3());

// Turns a mesh, or the volumes of one object, (and the region boxes and blockers inside, or those given) so it rests
// on its best face. True if it moved.
export function orientMesh(m, extra, own) {
  const parts = [m].flat(), tris = parts.map(worldTris);
  const all = new Float32Array(tris.reduce((n, t) => n + t.length, 0));
  tris.reduce((at, t) => (all.set(t, at), at + t.length), 0);
  const { down, turn } = bestDown(all, extra);
  if (turn < 1e-3) return false;
  const q = new THREE.Quaternion().setFromUnitVectors(down, DOWN);
  const before = boxOf(parts), pivot = before.getCenter(new THREE.Vector3());
  const helpers = own ?? (parts[0].userData.role ? [] : ctx.meshes.filter(h => h.userData.role && before.containsPoint(centre(h))));
  const turnAbout = o => {
    o.position.sub(pivot).applyQuaternion(q).add(pivot);
    o.quaternion.premultiply(q);
    o.updateMatrixWorld(true);
  };
  [...parts, ...helpers].forEach(turnAbout);
  const after = boxOf(parts), c = after.getCenter(new THREE.Vector3());
  const move = new THREE.Vector3(pivot.x - c.x, -after.min.y, pivot.z - c.z);
  for (const o of [...parts, ...helpers]) { o.position.add(move); o.updateMatrixWorld(true); }
  return true;
}

// whether any object now overlaps another or hangs off the bed
export function crowded() {
  const [bx, by] = ctx.cfg().bed, boxes = units(ctx.meshes).map(u => boxOf(u));
  return boxes.some((a, i) => a.min.x < -bx / 2 - 0.1 || a.max.x > bx / 2 + 0.1 || a.min.z < -by / 2 - 0.1 || a.max.z > by / 2 + 0.1
    || boxes.some((b, j) => j > i && a.min.x < b.max.x - 0.1 && a.max.x > b.min.x + 0.1 && a.min.z < b.max.z - 0.1 && a.max.z > b.min.z + 0.1));
}

let busy = false;
export async function orient() {
  const sel = ctx.selected(), targets = sel && !sel.userData.role ? [unitOf(sel, ctx.meshes)] : units(ctx.meshes);
  if (!targets.length) return ctx.toast('Add a model first');
  if (busy) return;
  busy = true;
  ctx.toast('Finding the best orientation…', 20000);
  await new Promise(r => setTimeout(r, 30));
  try {
    let turned = 0;
    // the plate can change while the toast is painting
    for (const u of targets) {
      const left = u.filter(m => ctx.meshes.includes(m));
      if (left.length && orientMesh(left)) turned++;
    }
    if (!turned) return ctx.toast(targets.length === 1 ? 'Already in the best orientation' : 'All parts are already in the best orientation');
    ctx.toast(targets.length === 1 ? `"${targets[0][0].userData.name}" laid flat with the least support` : `Turned ${turned} of ${targets.length} parts`);
    // turned parts have a new footprint, which may now overlap a neighbour
    if (units(ctx.meshes).length > 1 && crowded()) $('arrange').click(); else ctx.pushHistory();
  } finally { busy = false; }
}

export function init(c) {
  ctx = c;
  $('orient').onclick = orient;
}
