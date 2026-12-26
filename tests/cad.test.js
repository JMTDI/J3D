// Real FreeCAD: each tool has to give a solid of a sensible size.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { freecadRoot, hasFreecad, sandbox, sleep, waitFor } from './helpers.js';

const skip = !hasFreecad() && 'FreeCAD is not installed (start J3D once to unpack it)';
process.env.J3D_FREECAD_ROOT = freecadRoot();
const { home, cleanup } = sandbox();
const fc = await import('../server/fcsession.js');
const { unzip } = await import('../server/threemf.js');
after(() => { fc.stopFreecad(); cleanup(); });

describe('CAD tools', { skip, timeout: 600000 }, () => {
  const call = (method, params = {}) => fc.rpc(method, params);
  const volume = async name => (await call('mesh', { objs: [name] })).bodies[0].volume;
  const fresh = async (L = 60, W = 40, H = 10) => {
    await call('new');
    return (await call('add', { kind: 'box', params: { Length: L, Width: W, Height: H }, pos: [0, 0, 0] })).created[0];
  };
  const made = async (r, low, high) => {
    const v = await volume(r.created[0]);
    assert.ok(v > low && v < high, `volume ${v} is not between ${low} and ${high}`);
  };

  test('shell', async () => made(await call('shell', { obj: await fresh(), faces: ['top'], thickness: 2 }), 5000, 12000));
  test('screw hole', async () => made(await call('hole', { obj: await fresh(), face: 'Face6', size: 'M5', type: 'clearance', through: true, x: 0, y: 0 }), 23500, 23900));
  test('bolt', async () => { await call('new'); await made(await call('bolt', { size: 'M6', length: 16 }), 300, 1200); });
  test('text', async () => made(await call('text', { obj: await fresh(), face: 'Face6', text: 'J3D', size: 8, depth: 1, raised: true, x: 0, y: 0, angle: 0 }), 24010, 24200));
  test('pattern', async () => made(await call('pattern', { obj: await fresh(10, 10, 10), type: 'linear', what: 'body', count: 3, spacing: 20, dir: 'x' }), 2999, 3001));
  test('loft', async () => {
    await call('new');
    const sketches = [];
    for (const [r, offset] of [[20, 0], [10, 30]]) sketches.push((await call('sketch', { plane: 'XY', offset, entities: [{ t: 'circle', cx: 0, cy: 0, r }] })).created[0]);
    await made(await call('loft', { sketches }), 20000, 24000);
  });
  test('what a script built is kept when it is deleted, and restores on a fresh install', async () => {
    const labels = async () => (await call('tree')).objects.map(o => o.label);
    const box = await fresh();
    await call('delete', { obj: box });
    await call('exec', { code: "doc.addObject('Part::Sphere', 'Ball')" });
    await call('delete', { obj: 'Ball' });
    const [newest] = (await call('versions')).versions;
    assert.deepEqual(newest.names, ['Ball']);
    // nothing has made the cache folder yet on a computer where FreeCAD came with the app
    const cache = join(home, '.cache', 'j3d', 'freecad');
    renameSync(cache, cache + '.away');
    try {
      await call('restore', { id: newest.id });
      assert.deepEqual(await labels(), ['Ball']);
    } finally {
      rmSync(cache, { recursive: true, force: true });
      renameSync(cache + '.away', cache);
    }
  });

  test('IGES files come in', async () => {
    await fresh();
    const { result } = await call('exec', { code: "import os, tempfile\np = os.path.join(tempfile.mkdtemp(), 'a.igs')\ndoc.Objects[0].Shape.exportIges(p)\nresult = open(p).read()" });
    assert.ok((await fc.meshFile('part.igs', Buffer.from(result))).length > 100);
    assert.equal((await fc.importFile('part.igs', Buffer.from(result))).created.length, 1);
  });

  test('cylinders can lie along an axis, placed by their middle', async () => {
    await call('new');
    const [wheel] = (await call('add', { kind: 'cylinder', params: { Radius: 12, Height: 10 }, pos: [50, 40, 12], axis: 'y', center: true })).created;
    const box = (await call('mesh', { objs: [wheel] })).bodies[0].bbox.map(v => Math.round(v));
    assert.deepEqual(box, [38, 35, 0, 62, 45, 24]);
  });
  test('a grouped edit is one undo step, and a step that fails in it leaves nothing behind', async () => {
    const box = await fresh();
    const labels = async () => (await call('tree')).objects.map(o => o.name).sort();
    await call('begin');
    for (let i = 0; i < 25; i++) await call('add', { kind: 'box', pos: [i * 30, 100, 0], grouped: true });
    const before = await labels();
    await assert.rejects(call('fillet', { obj: box, radius: 50, grouped: true }));
    assert.deepEqual(await labels(), before);
    await call('end');
    assert.equal((await labels()).length, 26);
    await call('undo');
    assert.deepEqual(await labels(), [box]);
  });

  // the body tube came out half missing when FreeCAD merged the flat faces after this fuse
  test('combining parts never leaves a broken solid', async () => {
    await call('new');
    const add = async (kind, params, pos) => (await call('add', { kind, params, pos })).created[0];
    const parts = [await add('cylinder', { Radius: 15, Height: 80 }, [110, 110, 0]), await add('cone', { Radius1: 15, Radius2: 0, Height: 40 }, [110, 110, 80])];
    for (const [pos, size, x1, x2] of [[[125, 108.5, 0], [20, 3], 145, 125], [[95, 108.5, 0], [20, 3], 95, 115], [[108.5, 125, 0], [3, 20], 145, 125]]) {
      const fin = await add('box', { Length: size[0], Width: size[1], Height: 25 }, pos);
      const [, , cut] = (await call('sketch', { plane: 'XZ', offset: -110, entities: [{ t: 'poly', pts: [[x1, 0], [x1, 25], [x2, 25]] }],
        extrude: { mode: 'pocket', length: 5, symmetric: true, cut_from: fin } })).created;
      parts.push(cut);
    }
    const [rocket] = (await call('boolean', { op: 'fuse', objs: parts })).created;
    const { result } = await call('exec', { code: `s = doc.getObject('${rocket}').Shape\nresult = [s.isValid(), s.Volume]` });
    assert.equal(result[0], true);
    assert.ok(result[1] > 65000, `volume ${result[1]}`);
  });

  test('a change still running at shutdown is saved', async () => {
    await call('new');
    await fc.flushFreecad();
    const adding = call('add', { kind: 'cylinder' });
    await fc.flushFreecad();
    const autosave = join(home, 'data', 'cad', 'autosave.FCStd');
    assert.ok(existsSync(autosave));
    assert.match(unzip(readFileSync(autosave)).get('Document.xml')(), /Part::Cylinder/);
    await adding;
  });

  test('drawing sheet and measure', async () => {
    const obj = await fresh();
    assert.match((await call('drawing', { objs: [obj] })).svg, /^<svg[\s\S]*60/);
    const top = (await call('topo', { objs: [obj] })).topo[0].faces.find(f => f.n?.[2] > 0.99);
    assert.ok(Math.abs((await call('measure', { a: { obj, sub: top.id } })).a.area - 2400) < 0.1);
  });

  const face = async (obj, z) => (await call('faces')).faces.find(f => f.obj === obj && Math.abs(f.n[2] - z) < 1e-6).face;
  const object = async name => (await call('tree')).objects.find(o => o.name === name);

  test('New or Open during an AI edit leaves editing working, and that edit cannot go on', async () => {
    await call('new');
    const { group } = await call('begin');
    await call('add', { kind: 'box', grouped: true, group });
    await call('new');
    await assert.rejects(call('add', { kind: 'box', grouped: true, group }), /meanwhile/);
    assert.equal((await call('add', { kind: 'box' })).created.length, 1);
    assert.equal((await call('abort', { group })).state.objects.length, 1);
  });

  test('a failed step takes all its changes with it, and an AI edit is only taken back while it is the newest', async () => {
    const box = await fresh(20, 20, 20);
    const [shell] = (await call('shell', { obj: box, faces: ['top'], thickness: 2 })).created;
    const label = (await object(shell)).label, before = await volume(shell);
    const { group } = await call('begin');
    await call('label', { obj: shell, label: 'Mine', grouped: true, group });
    await assert.rejects(call('set', { obj: shell, prop: 'Wall', value: 30, grouped: true, group }));
    assert.ok(Math.abs(await volume(shell) - before) < 0.1, 'the shell is still hollow');
    await call('end', { group });
    await call('add', { kind: 'sphere' });
    assert.equal((await call('revert', { group })).reverted, false);
    await call('undo');
    assert.equal((await call('revert', { group })).reverted, true);
    assert.equal((await object(shell)).label, label);
  });

  test('a screen showing an earlier model cannot save it over a project', async () => {
    await fresh();
    const { docId } = await call('save', { name: 'bracket' });
    await call('new');
    await assert.rejects(call('save', { name: 'bracket', docId }), /nothing was saved/);
    await assert.rejects(call('save', { name: 'bracket' }), /already a project/);
    const { state } = await call('open', { name: 'bracket' });
    assert.deepEqual([state.project, state.objects.length], ['bracket', 1]);
    assert.equal((await call('save', { name: 'bracket', docId: state.docId })).name, 'bracket');
  });

  test('a solid with a sketch on its face is still printed', async () => {
    const box = await fresh(20, 20, 10);
    await call('sketch', { model: { attach: { obj: box, face: await face(box, 1) }, geometry: [] } });
    assert.equal((await object(box)).consumed, false);
    assert.ok((await call('faces')).faces.some(f => f.obj === box));
  });

  test('revolve takes an axis letter, and a whole part makes a ring', async () => {
    await call('new');
    const [, ...built] = (await call('sketch', { plane: 'XZ', entities: [{ t: 'rect', x: 5, y: 0, w: 5, h: 10 }], extrude: { mode: 'revolve', axis: 'z' } })).created;
    const tube = await volume(built.at(-1));
    assert.ok(Math.abs(tube - Math.PI * 75 * 10) < 5, `volume ${tube}`);
    await made(await call('pattern', { obj: await fresh(10, 10, 10), type: 'polar', what: 'body', count: 4 }), 3999, 4001);
  });

  test('a part with an off-centre hole can be mated', async () => {
    const plate = await fresh(20, 20, 5);
    const [holed] = (await call('hole', { obj: plate, face: await face(plate, 1), size: 'M3', through: true, x: 5, y: 0 })).created;
    const [base] = (await call('add', { kind: 'box', params: { Length: 30, Width: 30, Height: 5 }, pos: [50, 50, 0] })).created;
    const before = await volume(holed);
    await call('mate', { from: { obj: holed, sub: await face(holed, -1) }, to: { obj: base, sub: await face(base, 1) } });
    const body = (await call('mesh', { objs: [holed] })).bodies[0];
    assert.ok(Math.abs(body.volume - before) < 0.1);
    assert.ok(Math.abs(body.bbox[2] - 5) < 0.01, `bottom at ${body.bbox[2]}`);
  });

  test('a FreeCAD file that could run code is not opened; saved J3D projects still open', async () => {
    const xml = '<?xml version="1.0" encoding="utf-8"?><Document SchemaVersion="4"><Objects Count="1"><Object type="antigravity::Thing" name="X"/></Objects></Document>';
    await assert.rejects(fc.importFile('evil.FCStd', storedZip('Document.xml', xml)), /could run code/);
    const box = await fresh();
    await call('hole', { obj: box, face: await face(box, 1), size: 'M3', through: true, x: 0, y: 0 });
    await call('save', { name: 'with a hole', overwrite: true });
    await call('new');
    assert.ok((await call('open', { name: 'with a hole' })).state.objects.length > 1);
  });

  test('stopping FreeCAD stops it even while a script keeps it busy', async () => {
    await call('new');
    const { result: pid } = await call('exec', { code: 'import os\nresult = os.getpid()' });
    const busy = assert.rejects(call('exec', { code: 'while True:\n    pass' }));
    await sleep(1000);
    fc.stopFreecad();
    await busy;
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 10);
  });
});

// a zip holding one uncompressed file
function storedZip(name, content) {
  const n = Buffer.from(name), data = Buffer.from(content), local = Buffer.alloc(30), entry = Buffer.alloc(46), end = Buffer.alloc(22);
  const sum = crc32(data);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(sum, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
  entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt32LE(sum, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(n.length, 28);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + data.length, 16);
  return Buffer.concat([local, n, data, entry, n, end]);
}
