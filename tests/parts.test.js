// Which meshes belong together on the plate, and how each comes down to the bed (src/parts.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { dropMoves, units } from '../src/parts.js';

// a box whose bottom is at y
function part(name, [w, h, d], [x, y, z], group) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d));
  m.position.set(x, y + h / 2, z);
  m.userData = { name, orca: { group } };
  m.updateMatrixWorld(true);
  return m;
}

test('separate parts come down on their own; what rests on another, or is one object, moves with it', () => {
  const onBed = part('on bed', [10, 10, 10], [0, 0, 0]), sunk = part('sunk', [10, 10, 10], [40, -5, 0]);
  const floating = part('floating', [10, 10, 10], [80, 20, 0]);
  // two stacked, both floating
  const low = part('low', [10, 10, 10], [120, 8, 0]), high = part('high', [10, 5, 10], [120, 18, 0]);
  // an imported object: a plate with raised text, the text standing just above it
  const base = part('base', [20, 2, 20], [-60, 0, 0], 'g'), text = part('text', [5, 3, 5], [-60, 2.5, 0], 'g');
  const all = [onBed, sunk, floating, low, high, base, text];
  const moved = Object.fromEntries(dropMoves(all).flatMap(m => m.objects.map(o => [o.userData.name, +m.by.toFixed(3)])));
  assert.deepEqual(moved, { sunk: -5, floating: 20, low: 8, high: 8 });
  assert.deepEqual(units(all).map(u => u.length), [1, 1, 1, 1, 1, 2]);
});
