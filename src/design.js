// FreeCAD-style parametric body: an ordered feature tree (primitives, holes, fillets, raw scripts).
// The tree compiles to a restricted Part script, headless FreeCAD builds the solid, and the STL
// replaces the single "cad" mesh in the scene.
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { generateCad, generateCq, runCad } from './cad.js';
import { toSTL } from './print.js';
import * as analyze from './analyze.js';

let ctx;
const newBody = n => ({ name: 'Body ' + n, features: [], place: { x: 0, y: 0, z: 0, rx: 0, ry: 0, rz: 0 }, mate: { ref: -1, mode: 'none', gap: 0 } });
// An assembly is several bodies; `features` always refers to the active body.
const state = {
  bodies: [newBody(1)], active: 0, sel: -1,
  get features() { return this.bodies[this.active].features; },
  set features(v) { this.bodies[this.active].features = v; },
};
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
const PRELUDE3 = `def place(s, rx, ry, rz):
    s = s.copy()
    s.rotate(Vector(0, 0, 0), Vector(1, 0, 0), rx)
    s.rotate(Vector(0, 0, 0), Vector(0, 1, 0), ry)
    s.rotate(Vector(0, 0, 0), Vector(0, 0, 1), rz)
    return s
def mate(s, r, mode, gap):
    s = s.copy()
    a = s.BoundBox
    b = r.BoundBox
    if mode in ("stack", "center"):
        s.translate(Vector(b.Center.x - a.Center.x, b.Center.y - a.Center.y, 0))
    if mode in ("stack", "top"):
        s.translate(Vector(0, 0, b.ZMax + gap - a.ZMin))
    if mode == "side":
        s.translate(Vector(b.XMax + gap - a.XMin, b.Center.y - a.Center.y, 0))
    if mode == "front":
        s.translate(Vector(b.Center.x - a.Center.x, b.YMax + gap - a.YMin, 0))
    return s
def csketch(pts, cons, circles, h, z):
    doc = FreeCAD.newDocument("sk")
    sk = doc.addObject("Sketcher::SketchObject", "S")
    n = len(pts)
    for i in range(n):
        a = pts[i]
        b = pts[(i + 1) % n]
        sk.addGeometry(Part.LineSegment(Vector(a[0], a[1], 0), Vector(b[0], b[1], 0)), False)
    for i in range(n):
        sk.addConstraint(Sketcher.Constraint("Coincident", i, 2, (i + 1) % n, 1))
    for c in cons:
        t = c[0]
        if t == "H":
            sk.addConstraint(Sketcher.Constraint("Horizontal", c[1]))
        elif t == "V":
            sk.addConstraint(Sketcher.Constraint("Vertical", c[1]))
        elif t == "PAR":
            sk.addConstraint(Sketcher.Constraint("Parallel", c[1], c[2]))
        elif t == "PERP":
            sk.addConstraint(Sketcher.Constraint("Perpendicular", c[1], c[2]))
        elif t == "EQ":
            sk.addConstraint(Sketcher.Constraint("Equal", c[1], c[2]))
        elif t == "LEN":
            sk.addConstraint(Sketcher.Constraint("Distance", c[1], c[2]))
        elif t == "DX":
            sk.addConstraint(Sketcher.Constraint("DistanceX", c[1], 1, c[1], 2, c[2]))
        elif t == "DY":
            sk.addConstraint(Sketcher.Constraint("DistanceY", c[1], 1, c[1], 2, c[2]))
        elif t == "ANG":
            sk.addConstraint(Sketcher.Constraint("Angle", c[1], math.radians(c[2])))
        elif t == "FIX":
            sk.addConstraint(Sketcher.Constraint("DistanceX", -1, 1, c[1], 1, c[2]))
            sk.addConstraint(Sketcher.Constraint("DistanceY", -1, 1, c[1], 1, c[3]))
    doc.recompute()
    if sk.solve() != 0:
        raise ValueError("sketch constraints conflict or are redundant")
    f = Part.Face(sk.Shape.Wires[0])
    f.translate(Vector(0, 0, z))
    s = f.extrude(Vector(0, 0, h))
    for c in circles:
        s = s.cut(Part.makeCylinder(c[2], h + 2, Vector(c[0], c[1], z - 1)))
    return s
`;

// Sketch DSL: "H L0", "LEN L1 30", "PAR L0 L2", "FIX P0 0 0" ... L = line index, P = point index.
const CONS = { H: 1, V: 1, PAR: 2, PERP: 2, EQ: 2, LEN: 2, DX: 2, DY: 2, ANG: 2, FIX: 3 };
export function parseCons(text, n) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const w = line.trim().split(/[\s,]+/).filter(Boolean);
    if (!w.length) continue;
    const t = w[0].toUpperCase();
    if (!(t in CONS) || w.length < 1 + CONS[t]) throw new Error(`bad constraint: ${line.trim()}`);
    const idx = x => { const i = parseInt(String(x).replace(/^[LPlp]/, ''), 10); if (!(i >= 0 && i < n)) throw new Error(`no line/point ${x} in: ${line.trim()}`); return i; };
    if (['PAR', 'PERP', 'EQ'].includes(t)) out.push(`("${t}", ${idx(w[1])}, ${idx(w[2])})`);
    else if (t === 'FIX') out.push(`("FIX", ${idx(w[1])}, ${num(w[2])}, ${num(w[3])})`);
    else if (['H', 'V'].includes(t)) out.push(`("${t}", ${idx(w[1])})`);
    else out.push(`("${t}", ${idx(w[1])}, ${num(w[2])})`);
  }
  return out;
}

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
  csketch: { label: 'Constrained sketch', icon: '📐', op: true, def: { z: 0, h: 10, pts: '0,0; 40,0; 40,20; 0,20', cons: 'H L0\nH L2\nV L1\nV L3\nLEN L0 50\nLEN L1 25\nFIX P0 0 0', circles: '25,12.5,5' },
    fields: [['z', 'Z'], ['h', 'Pad length'], ['pts', 'Outline points (x,y; …)', 'text'], ['cons', 'Constraints (L=line, P=point)', 'text'], ['circles', 'Holes (x,y,r; …)', 'text']],
    help: 'Lines run point→next point (closed). H/V = horizontal/vertical, PAR/PERP/EQ a b, LEN a mm, DX/DY a mm, ANG a deg, FIX P0 x y. FreeCAD\'s solver moves the outline to satisfy them.',
    code: f => { const pts = PTS(f.pts); if (pts.length < 3) throw new Error('A sketch needs at least 3 points');
      const circ = String(f.circles || '').split(/[;\n]/).map(c => c.split(',').map(num)).filter(c => c.length === 3 && c[2] > 0).map(c => `(${c.join(', ')})`);
      return `result = combine(result, csketch([${pts.join(', ')}], [${parseCons(f.cons, pts.length).join(', ')}], [${circ.join(', ')}], ${num(f.h)}, ${num(f.z)}), "${OP(f)}")`; } },
  cadquery: { label: 'CadQuery', icon: 'cq', op: false, def: { code: `# Parameters: plain numbers here show up as editable fields below.
width = 60
depth = 40
height = 25
wall = 2
hole = 5

result = (
    cq.Workplane("XY").box(width, depth, height, centered=(False, False, False))
    .faces(">Z").shell(-wall)
    .faces("<Z").workplane().center(width / 2, depth / 2).hole(hole)
)
` },
    help: 'A CadQuery (Python) script; assign the finished solid to `result`. Numbers defined at the top become editable parameters.',
    code: f => `result = cq_solid(${JSON.stringify(String(f.code || ''))})` },
  script: { label: 'Script', icon: '</>', op: false, def: { code: 'result = Part.makeBox(40, 30, 20)' }, code: f => String(f.code || '') },
};

// Top-level `name = number` lines before the first `result` assignment are the script's parameters.
export function cqParams(code) {
  const out = [];
  for (const line of String(code).split('\n')) {
    if (/^\s*result\s*=/.test(line)) break;
    const m = line.match(/^([A-Za-z_]\w*)\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*(?:#.*)?$/);
    if (m && !out.some(o => o.name === m[1])) out.push({ name: m[1], value: +m[2] });
  }
  return out;
}

const MATES = { none: 'Free', stack: 'Stack on top, centred', top: 'On top (keep X/Y)', center: 'Centre on (keep Z)', side: 'Beside (+X)', front: 'Beside (+Y)' };

const bodyCode = features => features.filter(f => f.enabled !== false && KINDS[f.type]).map(f => KINDS[f.type].code(f)).join('\n');

export function compile(bodies = state.bodies) {
  if (Array.isArray(bodies) && bodies.length && !bodies[0].features) bodies = [{ ...newBody(1), features: bodies }];
  const live = bodies.filter(b => bodyCode(b.features));
  if (!live.length) return null;
  const head = PRELUDE + PRELUDE2 + PRELUDE3;
  if (bodies.length === 1) return head + bodyCode(bodies[0].features) + '\n';
  const out = [head, 'parts = []'];
  bodies.forEach((b, i) => {
    const code = bodyCode(b.features);
    if (!code) return out.push('parts.append(None)');
    const p = b.place || {}, m = b.mate || {};
    out.push(`def body_${i}():`, '    result = None', ...code.split('\n').map(l => '    ' + l), '    return result');
    out.push(`b = place(body_${i}(), ${num(p.rx)}, ${num(p.ry)}, ${num(p.rz)})`);
    const ref = Math.round(num(m.ref));
    if (m.mode && m.mode !== 'none' && ref >= 0 && ref < i && bodyCode(bodies[ref].features))
      out.push(`b = mate(b, parts[${ref}], ${JSON.stringify(Object.keys(MATES).includes(m.mode) ? m.mode : 'none')}, ${num(m.gap)})`);
    out.push(`b.translate(Vector(${num(p.x)}, ${num(p.y)}, ${num(p.z)}))`, 'parts.append(b)');
  });
  out.push('solids = [p for p in parts if p is not None]');
  out.push(state.fuse ? 'result = solids[0].multiFuse(solids[1:]).removeSplitter() if len(solids) > 1 else solids[0]' : 'result = Part.Compound(solids)');
  return out.join('\n') + '\n';
}

export const snapshot = () => JSON.parse(JSON.stringify({ bodies: state.bodies, active: state.active, fuse: !!state.fuse }));
export function load(doc) {
  const d = JSON.parse(JSON.stringify(doc || []));
  if (Array.isArray(d)) state.bodies = [{ ...newBody(1), features: d }];
  else if (d.bodies?.length) { state.bodies = d.bodies; state.fuse = !!d.fuse; }
  else state.bodies = [newBody(1)];
  state.active = Math.min(d.active || 0, state.bodies.length - 1);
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
  g.userData.xf = { cx: (bb.min.x + bb.max.x) / 2, miny: bb.min.y, cz: (bb.min.z + bb.max.z) / 2 };
  g.translate(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
  g.computeVertexNormals();
  const id = 'cad' + ++cadSeq + '_' + Date.now();
  ctx.cadGeos.set(id, g);
  const m = cadMesh();
  if (m) { analyze.clearStress(true); m.geometry = g; m.userData.cadId = id; return m; }
  return ctx.addPart({ type: 'cad', cadId: id, name, color: '#cfd8e3', position: [0, 0, 0] }, false);
}

function setState(text, err = '') {
  $('cad-state').textContent = text;
  $('cad-status').textContent = err;
}

async function rebuild() {
  let code;
  try { code = compile(); } catch (e) { return setState('error', e.message); }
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
    if (!r.ok) return setState('error', r.error);
    applyCad(r);
    lastStep = r.step || null;
    setState(`${r.bbox.map(v => v.toFixed(1)).join(' × ')} mm`);
    ctx.pushHistory();
  } catch (e) { if (mine === seq) setState('error', e.message); }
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
  root.className = 'root' + (state.sel === -1 ? ' sel' : '');
  root.textContent = state.bodies[state.active].name;
  root.onclick = () => { state.sel = -1; render(); };
  tree.appendChild(root);
  renderBodies();
  state.features.forEach((f, i) => {
    const k = KINDS[f.type];
    const li = document.createElement('li');
    li.className = (i === state.sel ? 'sel ' : '') + (f.enabled === false ? 'off' : '');
    const op = k.op ? `<span class="op-${f.op === 'cut' ? 'cut' : 'add'}">${f.op === 'cut' ? '⊖' : '⊕'}</span>` : '<span></span>';
    li.innerHTML = `<span>${k.label} ${i + 1}</span>${op}`;
    li.onclick = () => { state.sel = i; render(); };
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

function renderBodies() {
  const bar = $('body-bar');
  bar.innerHTML = '';
  state.bodies.forEach((b, i) => {
    const btn = document.createElement('button');
    btn.textContent = b.name;
    btn.className = i === state.active ? 'active' : '';
    btn.onclick = () => { state.active = i; state.sel = -1; render(); };
    bar.appendChild(btn);
  });
  const add = document.createElement('button');
  add.textContent = '+ Body'; add.title = 'Add another body (assembly)';
  add.onclick = () => { state.bodies.push(newBody(state.bodies.length + 1)); state.active = state.bodies.length - 1; state.sel = -1; render(); };
  bar.appendChild(add);
}

function bodyProps(box) {
  const b = state.bodies[state.active], i = state.active;
  const head = document.createElement('div');
  head.className = 'pgrid-head';
  head.textContent = state.bodies.length > 1 ? 'Properties — Body placement' : 'Properties — Body';
  box.appendChild(head);
  const grid = document.createElement('div');
  grid.className = 'pgrid';
  const add = (label, el) => field(label, el).forEach(n => grid.appendChild(n));
  const name = document.createElement('input');
  name.value = b.name; name.onchange = () => { b.name = name.value || b.name; render(); };
  add('Name', name);
  if (state.bodies.length > 1) {
    for (const [k, l] of [['rx', 'Rotate X°'], ['ry', 'Rotate Y°'], ['rz', 'Rotate Z°'], ['x', 'Offset X'], ['y', 'Offset Y'], ['z', 'Offset Z']]) {
      const inp = document.createElement('input');
      inp.type = 'number'; inp.step = 'any'; inp.value = b.place[k];
      inp.oninput = () => { b.place[k] = +inp.value || 0; schedule(); };
      add(l, inp);
    }
    if (i > 0) {
      const mode = document.createElement('select');
      for (const [k, l] of Object.entries(MATES)) mode.add(new Option(l, k));
      mode.value = b.mate.mode;
      mode.onchange = () => { b.mate.mode = mode.value; if (b.mate.ref < 0) b.mate.ref = 0; render(); schedule(); };
      add('Mate', mode);
      const ref = document.createElement('select');
      state.bodies.slice(0, i).forEach((o, k) => ref.add(new Option(o.name, k)));
      ref.value = Math.max(0, b.mate.ref);
      ref.onchange = () => { b.mate.ref = +ref.value; schedule(); };
      add('Relative to', ref);
      const gap = document.createElement('input');
      gap.type = 'number'; gap.step = 'any'; gap.value = b.mate.gap;
      gap.oninput = () => { b.mate.gap = +gap.value || 0; schedule(); };
      add('Gap', gap);
    }
    const fuse = document.createElement('input');
    fuse.type = 'checkbox'; fuse.checked = !!state.fuse;
    fuse.onchange = () => { state.fuse = fuse.checked; schedule(); };
    add('Fuse into one solid', fuse);
  }
  box.appendChild(grid);
  if (state.bodies.length > 1) {
    const del = document.createElement('button');
    del.textContent = 'Delete this body'; del.className = 'danger wide';
    del.onclick = () => { state.bodies.splice(i, 1); state.bodies.forEach(o => { if (o.mate.ref >= i) o.mate.ref = -1; }); state.active = Math.max(0, i - 1); state.sel = -1; render(); schedule(); };
    box.appendChild(del);
  }
}

function renderProps() {
  const box = $('props');
  box.innerHTML = '';
  const f = state.features[state.sel];
  if (!f) return bodyProps(box);
  const k = KINDS[f.type];
  const head = document.createElement('div');
  head.className = 'pgrid-head';
  head.textContent = `Properties — ${k.label}`;
  box.appendChild(head);

  if (f.type === 'script' || f.type === 'cadquery') {
    if (k.help) { const h = document.createElement('div'); h.className = 'muted'; h.textContent = k.help; box.appendChild(h); }
    const ta = document.createElement('textarea');
    ta.rows = 12; ta.spellcheck = false; ta.value = f.code;
    ta.oninput = () => { f.code = ta.value; };
    const run = document.createElement('button');
    run.textContent = 'Run script'; run.className = 'primary wide';
    run.onclick = () => rebuild();
    box.appendChild(ta);
    const params = f.type === 'cadquery' ? cqParams(f.code) : [];
    if (params.length) {
      const grid = document.createElement('div');
      grid.className = 'pgrid';
      for (const p of params) {
        const inp = document.createElement('input');
        inp.type = 'number'; inp.step = 'any'; inp.value = p.value;
        inp.oninput = () => {
          if (inp.value === '' || !isFinite(+inp.value)) return;
          f.code = f.code.replace(new RegExp(`^(${p.name}\\s*=\\s*)[-+0-9.eE]+`, 'm'), `$1${+inp.value}`);
          ta.value = f.code;
          schedule();
        };
        field(p.name, inp).forEach(n => grid.appendChild(n));
      }
      box.appendChild(grid);
    }
    box.appendChild(run);
  } else {
    if (k.help) { const h = document.createElement('div'); h.className = 'muted'; h.textContent = k.help; box.appendChild(h); }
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

// AI: the model returns a feature tree of sketches; it replaces the active body and is fully editable.
const FIELD_TEXT = { pts: 'xy', circles: 'xyz', cons: 'lines' };
export function normalizeFeatures(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('the model returned no features');
  return list.slice(0, 40).map((raw, n) => {
    const k = KINDS[raw?.type];
    if (!k || raw.type === 'script' || raw.type === 'cadquery') throw new Error(`feature ${n + 1}: unknown type "${raw?.type}"`);
    const f = { type: raw.type, enabled: true, ...JSON.parse(JSON.stringify(k.def)) };
    if (k.op) f.op = raw.op === 'cut' ? 'cut' : 'add';
    for (const key of [...k.fields.map(x => x[0]), ...(k.edges ? ['edges'] : [])]) {
      let v = raw[key];
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v = FIELD_TEXT[key] === 'lines' ? v.join('\n') : v.map(p => (Array.isArray(p) ? p.join(',') : p)).join('; ');
      f[key] = typeof f[key] === 'number' ? num(v) : String(v);
    }
    return f;
  });
}

// Builds the proposed tree in FreeCAD; used by the AI repair loop.
async function buildFeatures(list) {
  const features = normalizeFeatures(list);
  const code = compile([{ ...newBody(1), features }]);
  if (!code) throw new Error('the feature tree produced no solid (the first feature must be an "add")');
  const result = await runCad(code);
  if (!result.ok) throw new Error(result.error);
  return { features, result };
}

// CadQuery mode: the model writes the script itself; it becomes one editable CadQuery feature.
async function buildCq(code) {
  const features = [{ type: 'cadquery', enabled: true, code }];
  const result = await runCad(compile([{ ...newBody(1), features }]));
  if (!result.ok) throw new Error(result.error);
  return { features, result };
}

export async function generate(prompt, c, replaceAll, onStatus, history = [], engine = 'freecad') {
  const ai = { url: c.aiUrl, key: c.aiKey, model: c.aiModel };
  const out = engine === 'cadquery' ? await generateCq(prompt, ai, onStatus, history, buildCq) : await generateCad(prompt, ai, onStatus, history, buildFeatures);
  if (replaceAll) [...ctx.meshes].forEach(ctx.removeMesh);
  state.features = out.features;
  state.sel = -1;
  const m = applyCad(out.result, out.name);
  lastStep = out.result.step || null;
  render();
  setState(`${out.result.bbox.map(v => v.toFixed(1)).join(' × ')} mm`);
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

// Shows an install prompt when the CadQuery engine is missing; polls while pip runs.
async function cqStatus() {
  const j = await fetch('/api/cadquery/status').then(r => r.json()).catch(() => null);
  if (!j) return;
  $('cq-row').hidden = j.state === 'ready';
  $('cq-install').hidden = j.state === 'installing';
  $('cq-text').textContent = j.state === 'installing' ? 'Installing CadQuery… ' + (j.progress?.[j.progress.length - 1] || '').slice(0, 60)
    : j.error ? 'CadQuery install failed: ' + j.error : "CadQuery isn't installed (needed for CadQuery scripts).";
  if (j.state === 'installing') setTimeout(cqStatus, 2500);
}

export function init(c) {
  ctx = c;
  const bar = $('feature-bar');
  for (const [type, k] of Object.entries(KINDS)) {
    const b = document.createElement('button');
    b.textContent = k.label;
    b.title = `Add ${k.label}`;
    b.onclick = () => addFeature(type);
    bar.appendChild(b);
  }
  $('cad-open').onclick = () => openInFreecad().catch(e => ctx.toast('FreeCAD: ' + e.message, 6000));
  fetch('/api/freecad/status').then(r => r.json()).then(j => { if (!j.available) $('cad-details').style.display = 'none'; })
    .catch(() => { $('cad-details').style.display = 'none'; });
  cqStatus();
  $('cq-install').onclick = async () => {
    await fetch('/api/cadquery/install', { method: 'POST' }).catch(() => {});
    cqStatus();
  };
  analyze.init(c, () => compile(), cadMesh);
  render();
}
