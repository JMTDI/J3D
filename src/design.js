// FreeCAD-style parametric body: an ordered feature tree (primitives, holes, fillets, raw scripts).
// The tree compiles to a restricted Part script, headless FreeCAD builds the solid, and the STL
// replaces the single "cad" mesh in the scene.
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { generateCad, runCad } from './cad.js';
import { toSTL } from './print.js';

let ctx;
const state = { features: [], sel: -1 };
let lastStep = null, seq = 0, timer = 0, cadSeq = 0;
const $ = id => document.getElementById(id);
const num = v => (Number.isFinite(+v) ? +v : 0);

const PRELUDE = `result = None
def combine(a, s, op):
    if a is None:
        return s
    if op == "cut":
        return a.cut(s)
    return a.fuse(s).removeSplitter()
def pick(s, mode):
    zmin = s.BoundBox.ZMin
    zmax = s.BoundBox.ZMax
    out = []
    for e in s.Edges:
        a = e.Vertexes[0].Point
        b = e.Vertexes[-1].Point
        if mode == "vertical":
            ok = abs(a.x - b.x) < 1e-6 and abs(a.y - b.y) < 1e-6 and abs(a.z - b.z) > 1e-6
        elif mode == "top":
            ok = abs(a.z - zmax) < 1e-6 and abs(b.z - zmax) < 1e-6
        elif mode == "bottom":
            ok = abs(a.z - zmin) < 1e-6 and abs(b.z - zmin) < 1e-6
        else:
            ok = True
        if ok:
            out.append(e)
    return out
`;

const PRELUDE2 = `def poly(pts, h, z=0):
    p = [Vector(a, b, z) for a, b in pts]
    p.append(p[0])
    return Part.Face(Part.makePolygon(p)).extrude(Vector(0, 0, h))
def ngon(n, r, h, x, y, z):
    pts = [(x + r * math.cos(2 * math.pi * i / n), y + r * math.sin(2 * math.pi * i / n)) for i in range(n)]
    return poly(pts, h, z)
def lathe(pts, x, y, z):
    p = [Vector(a, 0, b) for a, b in pts]
    p.append(p[0])
    s = Part.Face(Part.makePolygon(p)).revolve(Vector(0, 0, 0), Vector(0, 0, 1), 360)
    s.translate(Vector(x, y, z))
    return s
def ellipsoid(a, b, c, x, y, z):
    s = Part.makeSphere(1)
    m = FreeCAD.Matrix()
    m.scale(a, b, c)
    s = s.transformGeometry(m)
    s.translate(Vector(x, y, z))
    return s
def lin_array(s, n, dx, dy, dz):
    out = s
    for i in range(1, n):
        c = s.copy()
        c.translate(Vector(dx * i, dy * i, dz * i))
        out = out.fuse(c)
    return out.removeSplitter()
def polar_array(s, n, cx, cy, total):
    out = s
    for i in range(1, n):
        c = s.copy()
        c.rotate(Vector(cx, cy, 0), Vector(0, 0, 1), total * i / n)
        out = out.fuse(c)
    return out.removeSplitter()
def top_faces(s):
    zmax = s.BoundBox.ZMax
    return [f for f in s.Faces if abs(f.BoundBox.ZMin - zmax) < 1e-6 and abs(f.BoundBox.ZMax - zmax) < 1e-6]
`;
const PTS = t => String(t || '').split(/[;\n]/).map(p => p.split(',').map(num)).filter(p => p.length === 2).map(p => `(${p[0]}, ${p[1]})`);
const V = f => `Vector(${num(f.x)}, ${num(f.y)}, ${num(f.z)})`;
const OP = f => (f.op === 'cut' ? 'cut' : 'add');
const EDGES = ['all', 'vertical', 'top', 'bottom'];
const edgeMode = f => (EDGES.includes(f.edges) ? f.edges : 'all');

// params: [key, label]; op:true means the feature can add or cut.
export const KINDS = {
  box: { label: 'Box', icon: '▣', op: true, def: { x: 0, y: 0, z: 0, w: 40, d: 30, h: 20 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['w', 'Length'], ['d', 'Width'], ['h', 'Height']],
    code: f => `result = combine(result, Part.makeBox(${num(f.w)}, ${num(f.d)}, ${num(f.h)}, ${V(f)}), "${OP(f)}")` },
  cylinder: { label: 'Cylinder', icon: '⬤', op: true, def: { x: 20, y: 15, z: 0, r: 8, h: 30 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['r', 'Radius'], ['h', 'Height']],
    code: f => `result = combine(result, Part.makeCylinder(${num(f.r)}, ${num(f.h)}, ${V(f)}), "${OP(f)}")` },
  sphere: { label: 'Sphere', icon: '●', op: true, def: { x: 20, y: 15, z: 10, r: 12 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['r', 'Radius']],
    code: f => `result = combine(result, Part.makeSphere(${num(f.r)}, ${V(f)}), "${OP(f)}")` },
  cone: { label: 'Cone', icon: '▲', op: true, def: { x: 20, y: 15, z: 0, r1: 12, r2: 0, h: 25 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['r1', 'Radius 1'], ['r2', 'Radius 2'], ['h', 'Height']],
    code: f => `result = combine(result, Part.makeCone(${num(f.r1)}, ${num(f.r2)}, ${num(f.h)}, ${V(f)}), "${OP(f)}")` },
  hole: { label: 'Hole', icon: '◎', op: false, needsBody: true, def: { x: 20, y: 15, r: 4, depth: 0 },
    fields: [['x', 'X'], ['y', 'Y'], ['r', 'Radius'], ['depth', 'Depth (0 = through)']],
    code: f => (num(f.depth) > 0
      ? `result = result.cut(Part.makeCylinder(${num(f.r)}, ${num(f.depth) + 1}, Vector(${num(f.x)}, ${num(f.y)}, result.BoundBox.ZMax - ${num(f.depth)})))`
      : `result = result.cut(Part.makeCylinder(${num(f.r)}, result.BoundBox.ZLength + 2, Vector(${num(f.x)}, ${num(f.y)}, result.BoundBox.ZMin - 1)))`) },
  fillet: { label: 'Fillet', icon: '◜', op: false, needsBody: true, def: { r: 2, edges: 'vertical' },
    fields: [['r', 'Radius']], edges: true,
    code: f => `result = result.makeFillet(${num(f.r)}, pick(result, "${edgeMode(f)}"))` },
  chamfer: { label: 'Chamfer', icon: '◿', op: false, needsBody: true, def: { r: 1, edges: 'top' },
    fields: [['r', 'Size']], edges: true,
    code: f => `result = result.makeChamfer(${num(f.r)}, pick(result, "${edgeMode(f)}"))` },
  torus: { label: 'Torus', icon: '◍', op: true, def: { x: 20, y: 15, z: 5, r1: 15, r2: 4 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['r1', 'Major radius'], ['r2', 'Minor radius']],
    code: f => `result = combine(result, Part.makeTorus(${num(f.r1)}, ${num(f.r2)}, ${V(f)}), "${OP(f)}")` },
  ellipsoid: { label: 'Ellipsoid', icon: '⬭', op: true, def: { x: 20, y: 15, z: 10, a: 20, b: 12, c: 8 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['a', 'Radius X'], ['b', 'Radius Y'], ['c', 'Radius Z']],
    code: f => `result = combine(result, ellipsoid(${num(f.a)}, ${num(f.b)}, ${num(f.c)}, ${num(f.x)}, ${num(f.y)}, ${num(f.z)}), "${OP(f)}")` },
  prism: { label: 'Prism', icon: '⬢', op: true, def: { x: 20, y: 15, z: 0, n: 6, r: 12, h: 15 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['n', 'Sides'], ['r', 'Radius'], ['h', 'Height']],
    code: f => `result = combine(result, ngon(${Math.max(3, Math.min(64, Math.round(num(f.n))))}, ${num(f.r)}, ${num(f.h)}, ${num(f.x)}, ${num(f.y)}, ${num(f.z)}), "${OP(f)}")` },
  tube: { label: 'Tube', icon: '◯', op: true, def: { x: 20, y: 15, z: 0, r: 12, wall: 2, h: 25 },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['r', 'Outer radius'], ['wall', 'Wall'], ['h', 'Height']],
    code: f => `result = combine(result, Part.makeCylinder(${num(f.r)}, ${num(f.h)}, ${V(f)}).cut(Part.makeCylinder(${Math.max(0.1, num(f.r) - num(f.wall))}, ${num(f.h)}, ${V(f)})), "${OP(f)}")` },
  sketch: { label: 'Sketch pad', icon: '✎', op: true, def: { z: 0, h: 10, pts: '0,0; 40,0; 40,20; 20,30; 0,20' },
    fields: [['z', 'Z'], ['h', 'Pad length'], ['pts', 'Points (x,y; …)', 'text']],
    code: f => `result = combine(result, poly([${PTS(f.pts).join(', ')}], ${num(f.h)}, ${num(f.z)}), "${OP(f)}")` },
  revolve: { label: 'Revolve', icon: '↻', op: true, def: { x: 20, y: 15, z: 0, pts: '0,0; 12,0; 12,6; 5,20; 0,20' },
    fields: [['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['pts', 'Profile (radius,height; …)', 'text']],
    code: f => `result = combine(result, lathe([${PTS(f.pts).join(', ')}], ${num(f.x)}, ${num(f.y)}, ${num(f.z)}), "${OP(f)}")` },
  linear: { label: 'Linear array', icon: '⋯', op: false, needsBody: true, def: { n: 3, dx: 20, dy: 0, dz: 0 },
    fields: [['n', 'Count'], ['dx', 'Step X'], ['dy', 'Step Y'], ['dz', 'Step Z']],
    code: f => `result = lin_array(result, ${Math.max(1, Math.min(50, Math.round(num(f.n))))}, ${num(f.dx)}, ${num(f.dy)}, ${num(f.dz)})` },
  polar: { label: 'Polar array', icon: '✲', op: false, needsBody: true, def: { n: 6, cx: 0, cy: 0, total: 360 },
    fields: [['n', 'Count'], ['cx', 'Centre X'], ['cy', 'Centre Y'], ['total', 'Angle °']],
    code: f => `result = polar_array(result, ${Math.max(1, Math.min(50, Math.round(num(f.n))))}, ${num(f.cx)}, ${num(f.cy)}, ${num(f.total)})` },
  mirror: { label: 'Mirror', icon: '⇋', op: false, needsBody: true, def: { plane: 'YZ', at: 0 },
    fields: [['plane', 'Plane', ['YZ', 'XZ', 'XY']], ['at', 'Offset']],
    code: f => { const n = { YZ: '1, 0, 0', XZ: '0, 1, 0' }[f.plane] || '0, 0, 1'; const k = { YZ: 'x', XZ: 'y' }[f.plane] || 'z';
      const base = k === 'x' ? `${num(f.at)}, 0, 0` : k === 'y' ? `0, ${num(f.at)}, 0` : `0, 0, ${num(f.at)}`;
      return `result = result.fuse(result.mirror(Vector(${base}), Vector(${n}))).removeSplitter()`; } },
  shell: { label: 'Shell', icon: '▢', op: false, needsBody: true, def: { t: 2 },
    fields: [['t', 'Wall thickness']],
    code: f => `result = result.makeThickness(top_faces(result), -${num(f.t)}, 1e-3)` },
  move: { label: 'Placement', icon: '✥', op: false, needsBody: true, def: { x: 0, y: 0, z: 0, rx: 0, ry: 0, rz: 0 },
    fields: [['rx', 'Rotate X°'], ['ry', 'Rotate Y°'], ['rz', 'Rotate Z°'], ['x', 'Move X'], ['y', 'Move Y'], ['z', 'Move Z']],
    code: f => `result = result.copy()\nresult.rotate(Vector(0, 0, 0), Vector(1, 0, 0), ${num(f.rx)})\nresult.rotate(Vector(0, 0, 0), Vector(0, 1, 0), ${num(f.ry)})\nresult.rotate(Vector(0, 0, 0), Vector(0, 0, 1), ${num(f.rz)})\nresult.translate(${V(f)})` },
  script: { label: 'Script', icon: '</>', op: false, def: { code: 'result = Part.makeBox(40, 30, 20)' }, code: f => String(f.code || '') },
};

export function compile(features = state.features) {
  const on = features.filter(f => f.enabled !== false && KINDS[f.type]);
  if (!on.length) return null;
  return PRELUDE + PRELUDE2 + on.map(f => KINDS[f.type].code(f)).join('\n') + '\n';
}

export const snapshot = () => JSON.parse(JSON.stringify(state.features));
export function load(features) {
  state.features = Array.isArray(features) ? JSON.parse(JSON.stringify(features)) : [];
  state.sel = Math.min(state.sel, state.features.length - 1);
  render();
}

const cadMesh = () => ctx.meshes.find(m => m.userData.type === 'cad');

function applyCad(r, name = 'cad') {
  const bin = atob(r.stl), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const g = new STLLoader().parse(u.buffer);
  g.rotateX(-Math.PI / 2); // CAD is Z-up, the editor is Y-up
  g.computeBoundingBox();
  const bb = g.boundingBox;
  g.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  g.computeVertexNormals();
  const id = 'cad' + ++cadSeq + '_' + Date.now();
  ctx.cadGeos.set(id, g);
  const m = cadMesh();
  if (m) { m.geometry = g; m.userData.cadId = id; return m; }
  return ctx.addPart({ type: 'cad', cadId: id, name, color: '#cfd8e3', position: [0, 0, 0] }, false);
}

function setState(text, err = '') {
  $('cad-state').textContent = text;
  $('cad-status').textContent = err;
}

async function rebuild() {
  const code = compile();
  const mine = ++seq;
  if (!code) {
    const m = cadMesh();
    if (m) { ctx.removeMesh(m); ctx.pushHistory(); }
    return setState('');
  }
  setState('building…');
  try {
    const r = await runCad(code);
    if (mine !== seq) return;
    if (!r.ok) return setState('✗ error', r.error);
    applyCad(r);
    lastStep = r.step || null;
    setState(`✓ ${r.bbox.map(v => v.toFixed(1)).join(' × ')} mm`);
    ctx.pushHistory();
  } catch (e) { if (mine === seq) setState('✗ error', e.message); }
}
const schedule = () => { clearTimeout(timer); timer = setTimeout(rebuild, 350); };

function addFeature(type) {
  const k = KINDS[type];
  const hasBody = state.features.some(f => f.enabled !== false);
  if (k.needsBody && !hasBody) return ctx.toast(`Add a solid first — ${k.label} modifies an existing body`);
  const f = { type, enabled: true, ...JSON.parse(JSON.stringify(k.def)) };
  if (k.op) f.op = 'add';
  const at = state.sel >= 0 ? state.sel + 1 : state.features.length;
  state.features.splice(at, 0, f);
  state.sel = at;
  render();
  schedule();
}

function render() {
  const tree = $('tree');
  tree.innerHTML = '';
  const root = document.createElement('li');
  root.className = 'root';
  root.textContent = '▾ Body';
  tree.appendChild(root);
  state.features.forEach((f, i) => {
    const k = KINDS[f.type];
    const li = document.createElement('li');
    li.className = (i === state.sel ? 'sel ' : '') + (f.enabled === false ? 'off' : '');
    const op = k.op ? `<span class="op-${f.op === 'cut' ? 'cut' : 'add'}">${f.op === 'cut' ? '⊖' : '⊕'}</span>` : '<span></span>';
    li.innerHTML = `<span>${k.icon}</span><span>${k.label} ${i + 1}</span>${op}`;
    li.onclick = () => { state.sel = state.sel === i ? -1 : i; render(); };
    tree.appendChild(li);
  });
  renderProps();
}

function field(label, input) {
  const a = document.createElement('div'), b = document.createElement('div');
  a.textContent = label;
  b.appendChild(input);
  return [a, b];
}

function renderProps() {
  const box = $('props');
  box.innerHTML = '';
  const f = state.features[state.sel];
  if (!f) return;
  const k = KINDS[f.type];
  const head = document.createElement('div');
  head.className = 'pgrid-head';
  head.textContent = `Properties — ${k.label}`;
  box.appendChild(head);

  if (f.type === 'script') {
    const ta = document.createElement('textarea');
    ta.rows = 10; ta.spellcheck = false; ta.value = f.code;
    ta.oninput = () => { f.code = ta.value; };
    const run = document.createElement('button');
    run.textContent = 'Run script'; run.className = 'primary wide';
    run.onclick = () => rebuild();
    box.append(ta, run);
  } else {
    const grid = document.createElement('div');
    grid.className = 'pgrid';
    const add = (label, el) => field(label, el).forEach(n => grid.appendChild(n));
    if (k.op) {
      const sel = document.createElement('select');
      sel.add(new Option('Add (fuse)', 'add')); sel.add(new Option('Cut (subtract)', 'cut'));
      sel.value = f.op === 'cut' ? 'cut' : 'add';
      sel.onchange = () => { f.op = sel.value; render(); schedule(); };
      add('Operation', sel);
    }
    for (const [key, label, kind] of k.fields) {
      let inp;
      if (Array.isArray(kind)) {
        inp = document.createElement('select');
        for (const o of kind) inp.add(new Option(o, o));
        inp.value = f[key];
        inp.onchange = () => { f[key] = inp.value; schedule(); };
      } else if (kind === 'text') {
        inp = document.createElement('textarea');
        inp.rows = 3; inp.value = f[key]; inp.spellcheck = false;
        inp.oninput = () => { f[key] = inp.value; schedule(); };
      } else {
        inp = document.createElement('input');
        inp.type = 'number'; inp.step = 'any'; inp.value = f[key];
        inp.oninput = () => { f[key] = inp.value === '' ? 0 : +inp.value; schedule(); };
      }
      add(label, inp);
    }
    if (k.edges) {
      const sel = document.createElement('select');
      for (const e of EDGES) sel.add(new Option(e, e));
      sel.value = edgeMode(f);
      sel.onchange = () => { f.edges = sel.value; schedule(); };
      add('Edges', sel);
    }
    box.appendChild(grid);
  }

  const bar = document.createElement('div');
  bar.className = 'toolbar';
  const btn = (text, fn, cls = '') => { const b = document.createElement('button'); b.textContent = text; b.className = cls; b.onclick = fn; bar.appendChild(b); };
  btn(f.enabled === false ? 'Enable' : 'Suppress', () => { f.enabled = f.enabled === false; render(); schedule(); });
  btn('↑', () => move(-1));
  btn('↓', () => move(1));
  btn('Delete', () => { state.features.splice(state.sel, 1); state.sel = Math.min(state.sel, state.features.length - 1); render(); schedule(); }, 'danger');
  box.appendChild(bar);
}

function move(d) {
  const i = state.sel, j = i + d;
  if (j < 0 || j >= state.features.length) return;
  [state.features[i], state.features[j]] = [state.features[j], state.features[i]];
  state.sel = j;
  render();
  schedule();
}

// AI: the model writes a script, which becomes the first feature of the tree.
export async function generate(prompt, c, replaceAll, onStatus) {
  let out;
  try {
    out = await generateCad(prompt, { url: c.aiUrl, key: c.aiKey, model: c.aiModel }, onStatus);
  } catch (e) {
    if (e.cause?.script) {
      state.features = [{ type: 'script', enabled: true, code: e.cause.script }];
      state.sel = 0; render();
    }
    throw e;
  }
  if (replaceAll) [...ctx.meshes].forEach(ctx.removeMesh);
  state.features = [{ type: 'script', enabled: true, code: out.script }];
  state.sel = -1;
  const m = applyCad(out.result, out.name);
  lastStep = out.result.step || null;
  render();
  setState(`✓ ${out.result.bbox.map(v => v.toFixed(1)).join(' × ')} mm`);
  ctx.select(m);
  ctx.pushHistory();
  return out;
}

export function stepBlob() {
  if (!lastStep) return null;
  const bin = atob(lastStep), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: 'application/step' });
}

export async function openInFreecad() {
  const code = compile();
  const r = code
    ? await fetch('/api/freecad/open?kind=script', { method: 'POST', body: code })
    : ctx.meshes.length ? await fetch('/api/freecad/open?kind=stl', { method: 'POST', body: toSTL(ctx.meshes) }) : null;
  if (!r) return ctx.toast('Nothing to open');
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  $('cad-status').textContent = 'Opening FreeCAD…';
}

export function init(c) {
  ctx = c;
  const bar = $('feature-bar');
  for (const [type, k] of Object.entries(KINDS)) {
    const b = document.createElement('button');
    b.textContent = `${k.icon} ${k.label}`;
    b.title = `Add ${k.label}`;
    b.onclick = () => addFeature(type);
    bar.appendChild(b);
  }
  $('cad-open').onclick = () => openInFreecad().catch(e => ctx.toast('FreeCAD: ' + e.message, 6000));
  fetch('/api/freecad/status').then(r => r.json()).then(j => { if (!j.available) $('cad-section').style.display = 'none'; })
    .catch(() => { $('cad-section').style.display = 'none'; });
  render();
}
