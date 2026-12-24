// Watertight meshes built from numbers: unions of boxes (calibration pieces), heightfields (photo prints) and
// seven-segment digits. Everything is in slicer coordinates (mm, Z up, -Y is the front) as flat triangle arrays;
// addModel puts one on the plate.
import * as THREE from 'three';
import * as events from './events.js';

const uniq = list => [...new Set(list.map(v => Math.round(v * 1e4) / 1e4))].sort((a, b) => a - b);

// boxes: [x0, x1, y0, y1, z0, z1]. Only the outer surface of their union is produced.
export function boxUnion(boxes) {
  const axes = [0, 2, 4].map(k => uniq(boxes.flatMap(b => [b[k], b[k + 1]])));
  const [nx, ny, nz] = axes.map(a => a.length - 1), full = new Uint8Array(nx * ny * nz);
  const at = (axis, v) => axes[axis].indexOf(Math.round(v * 1e4) / 1e4);
  for (const b of boxes) {
    for (let k = at(2, b[4]); k < at(2, b[5]); k++) for (let j = at(1, b[2]); j < at(1, b[3]); j++) for (let i = at(0, b[0]); i < at(0, b[1]); i++) full[i + nx * (j + ny * k)] = 1;
  }
  const solid = (i, j, k) => i >= 0 && j >= 0 && k >= 0 && i < nx && j < ny && k < nz && full[i + nx * (j + ny * k)];
  const out = [];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (!solid(i, j, k)) continue;
    const c = [i, j, k];
    for (let d = 0; d < 3; d++) for (const side of [0, 1]) {
      const n = [...c]; n[d] += side ? 1 : -1;
      if (solid(...n)) continue;
      const u = (d + 1) % 3, v = (d + 2) % 3;
      const corner = (du, dv) => { const p = []; p[d] = axes[d][c[d] + side]; p[u] = axes[u][c[u] + du]; p[v] = axes[v][c[v] + dv]; return p; };
      const q = [corner(0, 0), corner(1, 0), corner(1, 1), corner(0, 1)];
      if (!side) q.reverse();
      out.push(...q[0], ...q[1], ...q[2], ...q[0], ...q[2], ...q[3]);
    }
  }
  return out;
}

// A slab over the grid xs × ys. keep(i, j) says which cells exist (an outline with holes), top(x, y) is the height at
// a vertex, snap(x, y) moves outline vertices onto the true outline, map bends or stands up the result (a rotation or
// a bend that keeps the surface the right way out).
export function heightSolid({ xs, ys, top, keep = () => true, snap, map = (x, y, z) => [x, y, z] }) {
  const nx = xs.length - 1, ny = ys.length - 1, cells = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) cells[i + nx * j] = keep(i, j) ? 1 : 0;
  const has = (i, j) => i >= 0 && j >= 0 && i < nx && j < ny && cells[i + nx * j] === 1;
  // two cells that only touch at a corner would share a single edge, which isn't a printable solid
  for (let again = true; again;) {
    again = false;
    for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
      const a = has(i, j), b = has(i + 1, j), c = has(i, j + 1), d = has(i + 1, j + 1);
      if (a && d && !b && !c) { cells[i + 1 + nx * j] = 1; again = true; }
      if (b && c && !a && !d) { cells[i + nx * j] = 1; again = true; }
    }
  }
  const tops = [], floor = [];
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) {
    let x = xs[i], y = ys[j];
    const around = [has(i - 1, j - 1), has(i, j - 1), has(i - 1, j), has(i, j)].filter(Boolean).length;
    if (!around) continue;
    if (snap && around < 4) [x, y] = snap(x, y);
    const n = i + (nx + 1) * j;
    tops[n] = map(x, y, top(x, y));
    floor[n] = map(x, y, 0);
  }
  const out = [];
  const tri = (a, b, c) => out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (!has(i, j)) continue;
    const a = i + (nx + 1) * j, b = a + 1, c = b + nx + 1, d = a + nx + 1;
    tri(tops[a], tops[b], tops[c]); tri(tops[a], tops[c], tops[d]);
    tri(floor[a], floor[c], floor[b]); tri(floor[a], floor[d], floor[c]);
    // walls where there is no neighbour; p → q runs anticlockwise round the cell
    for (const [open, p, q] of [[!has(i, j - 1), a, b], [!has(i + 1, j), b, c], [!has(i, j + 1), c, d], [!has(i - 1, j), d, a]]) {
      if (!open) continue;
      tri(floor[p], floor[q], tops[q]); tri(floor[p], tops[q], tops[p]);
    }
  }
  return out;
}

// Seven-segment text as rectangles [u0, u1, v0, v1], u to the right and v up, from (0, 0).
const SEGMENTS = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' };
export function textRects(text, h) {
  const w = h * 0.6, s = Math.max(0.6, h * 0.16), gap = s;
  const seg = {
    a: [0, w, h - s, h], b: [w - s, w, h / 2 - s / 2, h], c: [w - s, w, 0, h / 2 + s / 2], d: [0, w, 0, s],
    e: [0, s, 0, h / 2 + s / 2], f: [0, s, h / 2 - s / 2, h], g: [0, w, h / 2 - s / 2, h / 2 + s / 2],
  };
  const rects = [];
  let x = 0;
  for (const ch of String(text)) {
    let list = [], cw = w;
    if (ch === '.') { list = [[0, s, 0, s]]; cw = s; }
    else if (ch === '-') list = [seg.g];
    else if (ch === '+') list = [seg.g, [w / 2 - s / 2, w / 2 + s / 2, h / 2 - w / 2, h / 2 + w / 2]];
    else list = [...(SEGMENTS[ch] || '')].map(k => seg[k]);
    rects.push(...list.map(([u0, u1, v0, v1]) => [x + u0, x + u1, v0, v1]));
    x += cw + gap;
  }
  return { rects, width: Math.max(0, x - gap) };
}

// Top of the first layer the slicer cuts above height z (it cuts each layer through its middle), which is where an
// event has to go: one layer earlier would still be the flat surface underneath.
export function layerAbove(z, first, layer) {
  if (z < first / 2) return first;
  return +(first + Math.max(1, Math.floor((z - first + layer / 2) / layer + 1e-6) + 1) * layer).toFixed(3);
}

let seq = 0;
export const newId = prefix => `${prefix}${Date.now().toString(36)}-${++seq}`;

// Puts triangles on the plate, standing on the bed. at: [x, y] of the middle in bed millimetres from the plate's
// centre (y towards the back). The caller records it with ctx.pushHistory().
export function addModel(ctx, tris, { name, at = [0, 0], settings = {}, color, owner, extra = {} }) {
  const p = new Float32Array(tris.length);
  for (let i = 0; i < p.length; i += 3) { p[i] = tris[i]; p[i + 1] = tris[i + 2]; p[i + 2] = -tris[i + 1]; }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  g.computeBoundingBox();
  const c = g.boundingBox.getCenter(new THREE.Vector3()), size = g.boundingBox.getSize(new THREE.Vector3());
  g.translate(-c.x, -c.y, -c.z);
  g.computeVertexNormals();
  const id = newId('gen');
  ctx.cadGeos.set(id, g);
  return ctx.addPart({ type: 'mesh', cadId: id, name, position: [at[0], size.y / 2, -at[1]], color, orca: { slot: 1, settings, owner, ...extra } }, false);
}

// Heights at which something was set up for a model (temperature steps, a colour change) leave with the model.
export function dropOrphans(ctx) {
  const list = events.get();
  const kept = list.filter(e => !e.owner || ctx.meshes.some(m => m.userData.orca?.owner === e.owner));
  if (kept.length !== list.length) events.set(kept);
}
