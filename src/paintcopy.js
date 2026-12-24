// Carries paint onto a mesh made from a painted one (a cut half): the new triangles are different, so the paint is
// looked up by where it is on the surface. Triangles are flat lists of 9 numbers each, both in the same coordinates.
import { decode, encode, split } from './painttree.js';

const LAYERS = ['color', 'supports', 'seam'];
// how far off a face a point may be and still count as on it, and how finely paint edges are redrawn (mm)
const ON = 0.05, FINE = 0.4, PROBE = 2;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const corners = (tris, t) => [0, 3, 6].map(o => [tris[t * 9 + o], tris[t * 9 + o + 1], tris[t * 9 + o + 2]]);
const normal = v => { const n = cross(sub(v[1], v[0]), sub(v[2], v[0])), l = Math.hypot(...n) || 1; return n.map(x => x / l); };

// barycentric coordinates of p's projection onto the triangle
function bary(v, p) {
  const e1 = sub(v[1], v[0]), e2 = sub(v[2], v[0]), q = sub(p, v[0]);
  const a = dot(e1, e1), b = dot(e1, e2), c = dot(e2, e2), d = dot(q, e1), e = dot(q, e2), den = a * c - b * b || 1e-12;
  const s = (c * d - b * e) / den, t = (a * e - b * d) / den;
  return [1 - s - t, s, t];
}

// the painted state at a point of a painted triangle: walk down to the child the point is in
function stateIn(v, tree, p) {
  while (typeof tree !== 'number') {
    const kids = split(v, tree.s, tree.k);
    let best = 0, most = -Infinity;
    kids.forEach((k, i) => { const low = Math.min(...bary(k, p)); if (low > most) { most = low; best = i; } });
    v = kids[best]; tree = tree.c[best];
  }
  return tree;
}

// Painted triangles sorted into a grid, so a point only has to look at its neighbours.
function index(tris, map) {
  const list = Object.entries(map || {}).filter(([t]) => +t * 9 + 8 < tris.length).map(([t, str]) => ({ v: corners(tris, +t), tree: decode(str) }));
  if (!list.length) return null;
  const all = list.flatMap(f => f.v);
  const lo = [0, 1, 2].map(k => all.reduce((m, p) => Math.min(m, p[k]), Infinity)), hi = [0, 1, 2].map(k => all.reduce((m, p) => Math.max(m, p[k]), -Infinity));
  const size = Math.max(...hi.map((h, k) => h - lo[k]), 1) / 32;
  const cell = (x, k) => Math.floor((x - lo[k]) / size);
  const grid = new Map(), last = [0, 1, 2].map(k => cell(hi[k] + ON, k));
  const range = (min, max) => [0, 1, 2].map(k => [Math.max(-1, cell(min[k] - ON, k)), Math.min(last[k], cell(max[k] + ON, k))]);
  const box = v => [[0, 1, 2].map(k => Math.min(v[0][k], v[1][k], v[2][k])), [0, 1, 2].map(k => Math.max(v[0][k], v[1][k], v[2][k]))];
  const cells = (v, visit) => {
    const [x, y, z] = range(...box(v));
    for (let i = x[0]; i <= x[1]; i++) for (let j = y[0]; j <= y[1]; j++) for (let k = z[0]; k <= z[1]; k++) if (visit(`${i},${j},${k}`)) return true;
    return false;
  };
  for (const f of list) {
    f.n = normal(f.v);
    cells(f.v, key => { if (!grid.has(key)) grid.set(key, []); grid.get(key).push(f); });
  }
  const lies = (f, p, n) => Math.abs(dot(f.n, n)) > 0.98 && Math.abs(dot(f.n, sub(p, f.v[0]))) < ON;
  return {
    // whether any paint is on the plane of this triangle and near it
    near: (v, n) => cells(v, key => grid.get(key)?.some(f => v.some(p => lies(f, p, n)))),
    at(p, n) {
      for (const f of grid.get(`${cell(p[0], 0)},${cell(p[1], 1)},${cell(p[2], 2)}`) || []) {
        if (lies(f, p, n) && Math.min(...bary(f.v, p)) > -1e-4) return stateIn(f.v, f.tree, p);
      }
      return 0;
    },
  };
}

// a tree for one new triangle, split until each part is in one state
function redraw(v, n, paint, depth) {
  const c = [0, 1, 2].map(k => (v[0][k] + v[1][k] + v[2][k]) / 3);
  const long = Math.max(...v.map((p, i) => Math.hypot(...sub(p, v[(i + 1) % 3]))));
  if (depth >= 9 || long <= FINE) return paint.at(c, n);
  const inward = p => p.map((x, k) => x + (c[k] - x) * 0.04);
  const states = new Set([c, ...v.map(inward), ...v.map((p, i) => inward(p.map((x, k) => (x + v[(i + 1) % 3][k]) / 2)))].map(p => paint.at(p, n)));
  // a big triangle can hold paint that falls between the probes
  if (states.size === 1 && long <= PROBE) return [...states][0];
  const kids = split(v, 3, 0).map(k => redraw(k, n, paint, depth + 1));
  return kids.every(k => typeof k === 'number' && k === kids[0]) ? kids[0] : { s: 3, k: 0, c: kids };
}

// from: the painted mesh's triangles; paint: { color, supports, seam } of triangle index → string; to: the new mesh.
export function copyPaint(from, paint, to) {
  const out = {};
  for (const layer of LAYERS) {
    const source = index(from, paint[layer]);
    if (!source) continue;
    const map = {};
    for (let t = 0; t * 9 < to.length; t++) {
      const v = corners(to, t), n = normal(v);
      if (!source.near(v, n)) continue;
      const tree = redraw(v, n, source, 0);
      if (tree !== 0) map[t] = encode(tree);
    }
    if (Object.keys(map).length) out[layer] = map;
  }
  return out;
}
