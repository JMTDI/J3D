// Splits a solid with an axis plane into two watertight halves (capped faces), optionally with alignment pegs on one
// half and matching holes in the other. Geometry is done by Manifold, which only accepts and returns closed meshes.
// Coordinates here are the printer's: X, Y across the plate, Z up.

// The cut plane's normal becomes Manifold's Z; cyclic permutations keep the winding.
const PERM = { x: [1, 2, 0], y: [2, 0, 1], z: [0, 1, 2] };

// Triangle soup (9 numbers each) → indexed mesh with corners closer than `tol` joined and empty triangles dropped.
function weld(tris, tol) {
  const index = new Map(), verts = [], out = [];
  const vid = i => {
    const key = `${Math.round(tris[i] / tol)},${Math.round(tris[i + 1] / tol)},${Math.round(tris[i + 2] / tol)}`;
    let n = index.get(key);
    if (n === undefined) { n = index.size; index.set(key, n); verts.push(tris[i], tris[i + 1], tris[i + 2]); }
    return n;
  };
  for (let i = 0; i + 8 < tris.length; i += 9) {
    const a = vid(i), b = vid(i + 3), c = vid(i + 6);
    if (a !== b && b !== c && a !== c) out.push(a, b, c);
  }
  return { verts: new Float32Array(verts), tris: new Uint32Array(out) };
}

export function toSolid(wasm, tris) {
  for (const tol of [1e-5, 1e-3, 1e-2]) {
    const w = weld(tris, tol);
    // the second go turns an inside-out mesh (mirrored, or written that way) the right way round
    for (let flip = 0; flip < 2; flip++) {
      let solid;
      try {
        const mesh = new wasm.Mesh({ numProp: 3, vertProperties: w.verts, triVerts: w.tris });
        mesh.merge();
        solid = new wasm.Manifold(mesh);
      } catch { break; }
      if (solid.status() === 'NoError' && !solid.isEmpty() && solid.volume() > 0) return solid;
      solid.delete();
      for (let i = 0; i < w.tris.length; i += 3) [w.tris[i + 1], w.tris[i + 2]] = [w.tris[i + 2], w.tris[i + 1]];
    }
  }
  throw new Error('This mesh is not watertight (it has holes or broken edges), so it can’t be cut cleanly. Repair it first.');
}

function toTris(solid) {
  const m = solid.getMesh(), np = m.numProp, out = new Float64Array(m.triVerts.length * 3);
  for (let i = 0; i < m.triVerts.length; i++) {
    const v = m.triVerts[i] * np;
    out[i * 3] = m.vertProperties[v]; out[i * 3 + 1] = m.vertProperties[v + 1]; out[i * 3 + 2] = m.vertProperties[v + 2];
  }
  return out;
}

const permute = (tris, order) => {
  const out = new Float64Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) for (let k = 0; k < 3; k++) out[i + k] = tris[i + order[k]];
  return out;
};

const inside = (polys, x, y) => {
  let hit = false;
  for (const p of polys) for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[i], [bx, by] = p[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) hit = !hit;
  }
  return hit;
};

// Up to `max` points spread as far apart as possible within one region (outer outline plus its holes).
function spread(polys, gap, max) {
  const xs = polys.flat().map(p => p[0]), ys = polys.flat().map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const step = Math.max((x1 - x0) / 60, (y1 - y0) / 60, 0.25), pts = [];
  for (let x = x0 + step / 2; x < x1; x += step) for (let y = y0 + step / 2; y < y1; y += step) if (inside(polys, x, y)) pts.push([x, y]);
  // thin regions can fall between grid points, so their outline counts too
  for (const p of polys) for (const q of p) pts.push([q[0], q[1]]);
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length, cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const picked = [], dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  while (picked.length < max && pts.length) {
    let best = null, far = -1;
    for (const p of pts) {
      const d = picked.length ? Math.min(...picked.map(q => dist(p, q))) : dist(p, [cx, cy]);
      if (d > far) { far = d; best = p; }
    }
    if (picked.length && far < gap) break;
    picked.push(best);
  }
  return picked;
}

// Pegs grow from the lower half into holes in the upper one; each needs solid material all around it.
function addPegs(wasm, lower, upper, solid, at, { diameter, length, clearance }) {
  const { Manifold } = wasm, wall = 1;
  const cyl = (r, z0, z1, [x, y]) => {
    const a = Manifold.cylinder(z1 - z0, r, r, 48), b = a.translate([x, y, z0]);
    a.delete();
    return b;
  };
  const contains = (half, r, z0, z1, p) => {
    const probe = cyl(r, z0, z1, p), common = half.intersect(probe), ok = common.volume() > probe.volume() * 0.999;
    probe.delete(); common.delete();
    return ok;
  };
  const section = solid.slice(at);
  // try the asked size first, then smaller pegs for narrow cross-sections
  for (let d = diameter, len = length; d >= 2 - 1e-9; d = d > 2 ? Math.max(2, d * 0.7) : 0, len = Math.max(3, len * 0.8)) {
    const r = d / 2, hole = r + clearance;
    const safe = section.offset(-(hole + wall), 'Round');
    const regions = safe.decompose();
    const points = [];
    for (const region of regions) {
      let best = [];
      // curved parts have no room near the rim of the cut, so look further in when the outermost places fail
      for (const inset of points.length < 8 ? [0, 2.5, 6, 12] : []) {
        const inner = region.offset(-inset, 'Round');
        const found = inner.isEmpty() ? [] : spread(inner.toPolygons(), 2 * hole + 3, 2).filter(p =>
          contains(upper, hole + wall * 0.8, at + 0.01, at + len + 0.5 + wall, p) && contains(lower, r + wall * 0.8, at - 2, at - 0.01, p));
        inner.delete();
        if (found.length > best.length) best = found;
        if (best.length > 1) break;
      }
      points.push(...best);
      region.delete();
    }
    safe.delete();
    if (!points.length) continue;
    section.delete();
    for (const p of points) {
      const peg = cyl(r, at - 1, at + len, p), pocket = cyl(hole, at - 0.5, at + len + 0.5, p);
      const l = lower.add(peg), u = upper.subtract(pocket);
      lower.delete(); upper.delete(); peg.delete(); pocket.delete();
      lower = l; upper = u;
    }
    return { lower, upper, pegs: points.length, diameter: d };
  }
  section.delete();
  return { lower, upper, pegs: 0 };
}

// tris: closed mesh in printer coordinates. at: distance of the plane from the part's low side along `axis`.
// Returns { lower, upper, pegs, diameter } with the halves as triangle lists in the same coordinates.
export function splitSolid(wasm, tris, { axis, at, pegs }) {
  const order = PERM[axis], back = [0, 1, 2].map(k => order.indexOf(k));
  const solid = toSolid(wasm, permute(tris, order));
  try {
    const { min, max } = solid.boundingBox(), z = min[2] + at;
    if (z <= min[2] + 0.2 || z >= max[2] - 0.2) throw new Error('The cut must go through the part');
    let [upper, lower] = solid.splitByPlane([0, 0, 1], z);
    if (upper.isEmpty() || lower.isEmpty()) { upper.delete(); lower.delete(); throw new Error('The cut must go through the part'); }
    let added = { pegs: 0 };
    if (pegs) {
      added = addPegs(wasm, lower, upper, solid, z, pegs);
      lower = added.lower; upper = added.upper;
    }
    const result = { lower: permute(toTris(lower), back), upper: permute(toTris(upper), back), pegs: added.pegs, diameter: added.diameter };
    lower.delete(); upper.delete();
    return result;
  } finally { solid.delete(); }
}
