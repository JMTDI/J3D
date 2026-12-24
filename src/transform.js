// Typed position and rotation for the selected object, in the printer's axes: X and Y across the plate from its
// front-left corner (to the object's centre), Z the gap under it. The 3D view itself is Y-up.
import * as THREE from 'three';

const { degToRad, radToDeg } = THREE.MathUtils;
// what was typed, so that e.g. 135° doesn't read back as a different but equal set of angles
const typed = new WeakMap();
let shown = null;

export function placement(m, bed) {
  const box = new THREE.Box3().setFromObject(m, true), c = box.getCenter(new THREE.Vector3());
  return [c.x + bed[0] / 2, bed[1] / 2 - c.z, box.min.y];
}

export function setPlacement(m, bed, values) {
  const now = placement(m, bed);
  m.position.x += values[0] - now[0];
  m.position.z -= values[1] - now[1];
  m.position.y += values[2] - now[2];
}

export function angles(m) {
  const t = typed.get(m);
  if (t && t.q.angleTo(m.quaternion) < 1e-3) return t.values;
  const e = new THREE.Euler().setFromQuaternion(m.quaternion, 'YZX');
  return [radToDeg(e.x), radToDeg(-e.z), radToDeg(e.y)];
}

// Turns the object where it stands: its centre and its height above the plate stay put.
export function setAngles(m, bed, values) {
  const before = placement(m, bed);
  m.quaternion.setFromEuler(new THREE.Euler(degToRad(values[0]), degToRad(values[2]), degToRad(-values[1]), 'YZX'));
  typed.set(m, { q: m.quaternion.clone(), values });
  setPlacement(m, bed, before);
}

const inputs = () => [...document.querySelectorAll('#ob-move input')];

export function show(m, bed) {
  document.getElementById('ob-move').hidden = !m;
  if (!m) { shown = null; return; }
  const values = { pos: placement(m, bed), rot: angles(m) };
  for (const el of inputs()) {
    // don't overwrite what is being typed, unless another object got selected
    if (m === shown && el === document.activeElement) continue;
    const [group, axis] = el.dataset.t.split('.');
    el.value = String(+values[group][+axis].toFixed(2) || 0);
  }
  shown = m;
}

export function init(selected, bed, done) {
  for (const el of inputs()) {
    el.onchange = () => {
      const m = selected(), v = el.valueAsNumber;
      if (!m) return;
      if (!Number.isFinite(v)) { shown = null; show(m, bed()); return; }
      const [group, axis] = el.dataset.t.split('.');
      const values = [...(group === 'pos' ? placement(m, bed()) : angles(m))];
      values[+axis] = v;
      (group === 'pos' ? setPlacement : setAngles)(m, bed(), values);
      done();
    };
  }
}
