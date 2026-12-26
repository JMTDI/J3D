// An object of a 3MF can be made of several volumes. Each is its own mesh here (so it keeps its colour, settings and
// paint); they share userData.orca.group and are arranged, oriented, dropped and sliced as one object. Region boxes
// and blockers belong to the part they sit in.
import * as THREE from 'three';
import { worldTris } from './geom.js';

// meshes and region boxes closer than this (mm) are touching
const CONTACT = 0.1;

export const groupOf = m => m.userData.orca?.group;

// the solid meshes as objects: the volumes of one object together, everything else alone
export function units(meshes) {
  const out = [], groups = new Map();
  for (const m of meshes) {
    if (m.userData.role) continue;
    const id = groupOf(m);
    if (!id) out.push([m]);
    else if (groups.has(id)) groups.get(id).push(m);
    else { const u = [m]; groups.set(id, u); out.push(u); }
  }
  return out;
}

export const unitOf = (m, meshes) => units(meshes).find(u => u.includes(m)) || [m];

export function boxOf(list, precise = true) {
  const b = new THREE.Box3();
  for (const o of list) b.expandByObject(o, precise);
  return b;
}

// Each region box or blocker goes to the object with a volume containing its centre, else to the one whose whole box does.
export function assignHelpers(meshes, list = units(meshes)) {
  const out = new Map(list.map(u => [u, []]));
  const known = list.map(u => ({ u, each: u.map(m => boxOf([m], false)), all: boxOf(u, false) }));
  for (const h of meshes.filter(x => x.userData.role)) {
    const c = boxOf([h], false).getCenter(new THREE.Vector3());
    const hit = known.find(k => k.each.some(b => b.containsPoint(c))) || known.find(k => k.all.containsPoint(c));
    if (hit) out.get(hit.u).push(h);
  }
  return out;
}

// Where a vertical line through each cell of the grid runs inside the mesh: pairs of heights, lowest first.
function columns(tris, grid) {
  const { x0, z0, cell, nx, nz } = grid, hits = new Array(nx * nz);
  for (let i = 0; i + 8 < tris.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = tris.subarray(i, i + 9);
    const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(det) < 1e-9) continue;
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - x0) / cell)), i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) / cell));
    const k0 = Math.max(0, Math.ceil((Math.min(az, bz, cz) - z0) / cell)), k1 = Math.min(nz - 1, Math.floor((Math.max(az, bz, cz) - z0) / cell));
    for (let ix = i0; ix <= i1; ix++) for (let k = k0; k <= k1; k++) {
      const x = x0 + ix * cell, z = z0 + k * cell;
      const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det, v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
      if (u < 0 || v < 0 || u + v > 1) continue;
      (hits[k * nx + ix] ||= []).push(u * ay + v * by + (1 - u - v) * cy);
    }
  }
  for (const h of hits) {
    if (!h) continue;
    h.sort((a, b) => a - b);
    if (h.length % 2) h.push(h[h.length - 1]);
  }
  return hits;
}

// A grid over what two boxes share, seen from above; null when they share nothing.
function sharedGrid(a, b) {
  const x = Math.max(a.min.x, b.min.x), X = Math.min(a.max.x, b.max.x), z = Math.max(a.min.z, b.min.z), Z = Math.min(a.max.z, b.max.z);
  if (X - x < 0.1 || Z - z < 0.1) return null;
  const cell = Math.max(0.2, Math.max(X - x, Z - z) / 600);
  // a little off the edges, so a line rarely runs along one
  return { x0: x + cell * 0.4871, z0: z + cell * 0.5129, cell, nx: Math.max(1, Math.ceil((X - x) / cell)), nz: Math.max(1, Math.ceil((Z - z) / cell)) };
}

// Calls fn(a's heights, b's heights) for every column both have material in, until it returns true.
function overlapping(a, b, fn) {
  const grid = sharedGrid(a.box, b.box);
  if (!grid) return;
  const p = columns(a.tris, grid), q = columns(b.tris, grid);
  for (let i = 0; i < p.length; i++) if (p[i] && q[i] && fn(p[i], q[i])) return;
}

function touches(a, b) {
  if (a.box.min.y > b.box.max.y + CONTACT || b.box.min.y > a.box.max.y + CONTACT) return false;
  let touching = false;
  overlapping(a, b, (p, q) => {
    for (let i = 0; i < p.length; i += 2) for (let j = 0; j < q.length; j += 2) {
      if (p[i] <= q[j + 1] + CONTACT && q[j] <= p[i + 1] + CONTACT) return (touching = true);
    }
    return false;
  });
  return touching;
}

// how far a can come down before it lands on b, which has been moved down by `b.by`
function room(a, b) {
  let free = Infinity;
  overlapping(a, b, (p, q) => {
    for (let i = 0; i < p.length; i += 2) for (let j = 0; j < q.length; j += 2) {
      // only what is underneath carries it, not an arch above
      if (q[j] + q[j + 1] - 2 * b.by < p[i] + p[i + 1]) free = Math.min(free, p[i] - (q[j + 1] - b.by));
    }
    return false;
  });
  return free;
}

// volumes of one object stay together while they are over or right beside each other; one dragged away is on its own
const sameObject = (a, b) => !!groupOf(a.m) && groupOf(a.m) === groupOf(b.m)
  && a.box.min.x <= b.box.max.x + 1 && b.box.min.x <= a.box.max.x + 1 && a.box.min.z <= b.box.max.z + 1 && b.box.min.z <= a.box.max.z + 1;

// How far each part has to come down to stand on the bed, or on what is under it. The volumes of one object, and
// parts that touch or run into each other, move together. Returns [{ objects, by }], by in mm (negative lifts), for
// those floating more than `least` or sunk more than `sunk` mm.
export function dropMoves(meshes, least = 0.01, sunk = least) {
  const list = meshes.filter(m => !m.userData.role).map(m => [m]), helpers = assignHelpers(meshes, list);
  let clusters = [];
  for (const u of list) {
    const item = { u, m: u[0], box: boxOf(u), tris: worldTris(u[0]), by: 0 };
    const near = clusters.filter(c => c.some(o => sameObject(item, o) || touches(item, o)));
    clusters = [...clusters.filter(c => !near.includes(c)), [item, ...near.flat()]];
  }
  const bottom = c => Math.min(...c.map(o => o.box.min.y));
  clusters.sort((a, b) => bottom(a) - bottom(b));
  const placed = [], moves = [];
  for (const cluster of clusters) {
    let by = bottom(cluster);
    for (const a of cluster) for (const b of placed) by = Math.min(by, room(a, b));
    const move = by > least || by < -sunk;
    for (const a of cluster) { a.by = move ? by : 0; placed.push(a); }
    if (move) moves.push({ objects: cluster.flatMap(a => [a.m, ...helpers.get(a.u)]), by });
  }
  return moves;
}
