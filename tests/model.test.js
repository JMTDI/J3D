// The model side: 3MF projects, cutting and reading sliced files.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Module from 'manifold-3d';
import { splitSolid, toSolid } from '../src/cut.js';
import { gcodeStats } from '../src/gcode.js';
import { copyPaint } from '../src/paintcopy.js';
import { decode, encode, split } from '../src/painttree.js';
import { build3mf, read3mf } from '../server/threemf.js';
import { box } from './helpers.js';

const wasm = await Module();
wasm.setup();

test('3MF keeps plates, pauses and paint', () => {
  const bed = { printable_area: ['0x0', '220x0', '220x220', '0x220'], printable_height: '220' };
  const object = (name, paint) => ({ name, volumes: [{ name, tris: box(undefined, [100, 100, 0]), paint }] });
  const plates = [{ name: 'One', events: [{ z: 2, type: 'pause' }] }, { name: 'Two', events: [] }];
  const file = build3mf({ bed, plates, objects: [{ ...object('a', { color: { 2: encode(3) } }), plate: 0 }, { ...object('b'), plate: 1 }] });
  const back = read3mf(Buffer.from(file));
  assert.equal(back.plates.length, 2);
  assert.equal(back.plates[0].events[0].type, 'pause');
  assert.equal(JSON.stringify(back).includes(`"2":"${encode(3)}"`), true);
});

// a ZIP of these files, stored as they are
function zipOf(files) {
  const parts = [], central = [], end = Buffer.alloc(22);
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt32LE(d.length, 18); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(d.length, 20); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, n, d); central.push(c, n);
    off += 30 + n.length + d.length;
  }
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, ...central, end]);
}

test('a 3MF in other units comes in at its real size', () => {
  const model = (unit, resources, build = '') => `<model unit="${unit}"><resources>${resources}</resources><build>${build}</build></model>`;
  const mesh = id => `<object id="${id}"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`;
  const moved = (x, y) => `transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 0"`;
  const file = zipOf({
    '3D/3dmodel.model': model('inch', `${mesh(1)}<object id="2"><components><component objectid="3" p:path="/3D/a.model" ${moved(0, 1)}/></components></object>`,
      `<item objectid="1" ${moved(2, 0)}/><item objectid="2"/>`),
    '3D/a.model': model('centimeter', mesh(3)),
  });
  const [a, b] = read3mf(file).objects.map(o => o.volumes[0].tris.slice(3, 6).map(v => +v.toFixed(6)));
  assert.deepEqual(a, [76.2, 0, 0]);
  assert.deepEqual(b, [10, 25.4, 0]);
});

test('the print time comes from its own line, not from a name copied into a comment', () => {
  const name = 'part; estimated printing time (normal mode) = <img src=x>';
  assert.equal(gcodeStats(`; printing object ${name} id:0\nG1 X1\n; estimated printing time (normal mode) = 1h 2m 3s\n`).time, '1h 2m 3s');
});

test('a cut gives two watertight halves', () => {
  const volume = tris => { const s = toSolid(wasm, tris), v = s.volume(); s.delete(); return v; };
  const plain = splitSolid(wasm, box([40, 30, 20]), { axis: 'z', at: 8 });
  assert.ok(Math.abs(volume(plain.lower) + volume(plain.upper) - 40 * 30 * 20) < 0.1);
  const pegged = splitSolid(wasm, box([40, 30, 20]), { axis: 'z', at: 8, pegs: { diameter: 5, length: 5, clearance: 0 } });
  assert.ok(pegged.pegs > 0);
  // the pegs add to one half what the slightly deeper holes take from the other
  assert.ok(volume(pegged.lower) > volume(plain.lower) && volume(pegged.upper) < volume(plain.upper));
});

const corners = (t, i) => [0, 3, 6].map(o => Array.from(t.slice(i * 9 + o, i * 9 + o + 3)));
const area = v => {
  const a = v[1].map((x, k) => x - v[0][k]), b = v[2].map((x, k) => x - v[0][k]);
  return Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]) / 2;
};
function painted(tris, map = {}) {
  const out = {};
  const walk = (v, t) => {
    if (typeof t !== 'number') return split(v, t.s, t.k).forEach((c, i) => walk(c, t.c[i]));
    if (t) out[t] = (out[t] || 0) + area(v);
  };
  for (const [t, str] of Object.entries(map)) walk(corners(tris, +t), decode(str));
  return out;
}

test('paint stays where it was on both halves of a cut', () => {
  const tris = box([40, 30, 20]);
  // the top in one colour; on the front, one triangle in another and a corner of its neighbour in a third
  const paint = { color: { 2: encode(2), 3: encode(2), 4: encode(3), 5: encode({ s: 3, k: 0, c: [4, 0, 0, 0] }) } };
  const before = painted(tris, paint.color);
  for (const [axis, at] of [['z', 7.3], ['x', 13]]) {
    const halves = splitSolid(wasm, tris, { axis, at });
    const after = {};
    for (const half of [halves.lower, halves.upper]) {
      for (const [state, a] of Object.entries(painted(half, copyPaint(tris, paint, half).color))) after[state] = (after[state] || 0) + a;
    }
    for (const state of Object.keys(before)) assert.ok(Math.abs(after[state] - before[state]) < 2, `${axis} cut, colour ${state}: ${after[state]} of ${before[state]}`);
  }
});
