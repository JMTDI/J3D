// Small geometry helpers shared by the parts list and the print checks (world units are mm, Y up).
import * as THREE from 'three';

// World-space triangle corners of a mesh as a flat Float32Array (9 numbers per triangle).
export function worldTris(m) {
  m.updateWorldMatrix(true, false);
  const g = m.geometry, pos = g.attributes.position, idx = g.index;
  const n = idx ? idx.count : pos.count, out = new Float32Array(n * 3), v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(m.matrixWorld);
    out.set([v.x, v.y, v.z], i * 3);
  }
  return out;
}

export function volume(tris) {
  let s = 0;
  for (let i = 0; i < tris.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = tris.subarray(i, i + 9);
    s += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return Math.abs(s / 6);
}

export function box(tris) {
  const b = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i < tris.length; i += 3) b.expandByPoint(v.set(tris[i], tris[i + 1], tris[i + 2]));
  return b;
}
