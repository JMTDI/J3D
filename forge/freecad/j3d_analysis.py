# Analysis tools for J3D: picking topology, measuring, assembly mates, drawing sheets and FEM stress tests.
# j3d_service.py runs this file in its own namespace, so _doc, _obj, _datum and @mutating come from there;
# every m_* function here becomes an rpc method. Helpers are prefixed _an_ to stay out of the way.
import array
import base64
import math
import os
import shutil
import subprocess
import time
from xml.sax.saxutils import escape as _an_esc

import FreeCAD
import Part

_AN_V = FreeCAD.Vector


def _an_pt(v):
    return [v.x, v.y, v.z]


def _an_b64(code, values):
    return base64.b64encode(array.array(code, values).tobytes()).decode()


def _an_shape(name):
    o = _obj(name)
    if not hasattr(o, 'Shape') or o.Shape.isNull():
        raise ValueError('%s has no shape' % o.Label)
    return o, o.Shape


def _an_kind(geom):
    return type(geom).__name__


# ---------------------------------------------------------------- picking topology

def _an_face_info(f):
    s = f.Surface
    k = _an_kind(s)
    d = {'type': k.lower(), 'area': f.Area, 'c': _an_pt(f.CenterOfMass)}
    if k == 'Plane':
        u, v = s.parameter(f.CenterOfMass)
        d['n'] = _an_pt(f.normalAt(u, v))
    elif k == 'Cylinder':
        d.update(radius=s.Radius, axis=_an_pt(s.Axis), at=_an_pt(s.Center), hole=_an_concave(f))
    elif k == 'Sphere':
        d.update(radius=s.Radius, at=_an_pt(s.Center))
    return d


def _an_edge_info(e):
    d = {'type': 'curve', 'length': e.Length}
    try:
        c = e.Curve
    except Exception:  # edges built from surfaces can have no 3D curve
        return d
    k = _an_kind(c)
    if k in ('Line', 'LineSegment'):
        d['type'] = 'line'
    elif k == 'Circle':
        d.update(type='circle', radius=c.Radius, c=_an_pt(c.Center), axis=_an_pt(c.Axis), full=e.isClosed())
    return d


def m_topo(p):
    """Faces, edges and vertices of the shown bodies, so the browser can pick them and name them to FreeCAD."""
    out, skipped = [], []
    budget = 6000
    for name in p.get('objs') or []:
        o = _doc().getObject(name)
        if o is None or not hasattr(o, 'Shape') or o.Shape.isNull():
            continue
        sh = o.Shape
        # a part too big to send must not use up the budget of the ones after it
        if len(sh.Faces) > budget:
            skipped.append(o.Label)
            continue
        budget -= len(sh.Faces)
        faces, edges = [], []
        for i, f in enumerate(sh.Faces):
            verts, tris = f.tessellate(0.1)
            d = _an_face_info(f)
            d.update(id='Face%d' % (i + 1), v=_an_b64('f', [c for q in verts for c in _an_pt(q)]),
                     i=_an_b64('I', [n for t in tris for n in t]))
            faces.append(d)
        for i, e in enumerate(sh.Edges):
            if e.Degenerated:
                continue
            d = _an_edge_info(e)
            pts = [e.Vertexes[0].Point, e.Vertexes[-1].Point] if d['type'] == 'line' else e.discretize(Deflection=0.05)
            d.update(id='Edge%d' % (i + 1), pts=[round(c, 5) for q in pts for c in _an_pt(q)])
            edges.append(d)
        out.append({'name': name, 'faces': faces, 'edges': edges,
                    'vertices': [{'id': 'Vertex%d' % (i + 1), 'p': _an_pt(v.Point)} for i, v in enumerate(sh.Vertexes)]})
    return {'topo': out, 'skipped': skipped}


# ---------------------------------------------------------------- measuring

def _an_ref(ref):
    o, sh = _an_shape(ref['obj'])
    sub = str(ref['sub'])
    if sub.startswith('Centre'):
        e = sh.getElement('Edge' + sub[6:])
        return o, Part.Vertex(e.Curve.Center), 'Centre', e
    el = sh.getElement(sub)
    return o, el, el.ShapeType, None


def _an_geometry(el, kind):
    """What an element offers for measuring: a plane normal, a line direction, an axis and a centre."""
    g = {}
    if kind == 'Face':
        s = el.Surface
        k = _an_kind(s)
        if k == 'Plane':
            u, v = s.parameter(el.CenterOfMass)
            g.update(normal=el.normalAt(u, v), point=el.CenterOfMass)
        elif k in ('Cylinder', 'Cone', 'Toroid'):
            g['axis'] = (s.Center, s.Axis)
        elif k == 'Sphere':
            g['centre'] = s.Center
    elif kind == 'Edge':
        c = el.Curve
        k = _an_kind(c)
        if k in ('Line', 'LineSegment'):
            g.update(line=(el.Vertexes[-1].Point - el.Vertexes[0].Point).normalize(), point=el.Vertexes[0].Point)
        elif k == 'Circle':
            g.update(axis=(c.Center, c.Axis), centre=c.Center)
    else:
        g['centre'] = el.Point
    return g


def _an_info(o, el, kind, edge):
    d = {'obj': o.Name, 'label': o.Label, 'kind': kind}
    if kind == 'Face':
        d.update({k: v for k, v in _an_face_info(el).items() if k in ('type', 'area', 'radius', 'hole', 'n')})
    elif kind == 'Edge':
        d.update({k: v for k, v in _an_edge_info(el).items() if k in ('type', 'length', 'radius', 'c', 'full')})
    else:
        d['p'] = _an_pt(el.Point)
        if edge is not None:
            d['radius'] = edge.Curve.Radius
    return d


def _an_angle(a, b):
    return math.degrees(math.acos(max(-1.0, min(1.0, a.dot(b)))))


def m_measure(p):
    a = _an_ref(p['a'])
    out = {'a': _an_info(*a)}
    if not p.get('b'):
        return out
    b = _an_ref(p['b'])
    out['b'] = _an_info(*b)
    dist, pairs, _ = a[1].distToShape(b[1])
    q1, q2 = pairs[0]
    r = {'distance': dist, 'p1': _an_pt(q1), 'p2': _an_pt(q2), 'delta': [abs(c) for c in _an_pt(q2 - q1)]}
    ga, gb = _an_geometry(a[1], a[2]), _an_geometry(b[1], b[2])
    if 'normal' in ga and 'normal' in gb:
        n1, n2 = ga['normal'], gb['normal']
        if abs(n1.dot(n2)) > 0.999999:
            r['parallel'] = True
            r['gap'] = abs((gb['point'] - ga['point']).dot(n1))
        else:
            t = _an_angle(n1, n2)
            r['angle'] = 180 - t
            r['planeAngle'] = min(t, 180 - t)
    elif 'line' in ga and 'line' in gb:
        r['angle'] = _an_angle(ga['line'], gb['line'])
        r['angle'] = min(r['angle'], 180 - r['angle'])
        r['parallel'] = r['angle'] < 0.01
    elif ('line' in ga and 'normal' in gb) or ('line' in gb and 'normal' in ga):
        line, n = (ga['line'], gb['normal']) if 'line' in ga else (gb['line'], ga['normal'])
        r['angle'] = math.degrees(math.asin(min(1.0, abs(line.dot(n)))))
    centre = lambda g: g.get('centre') or (g['axis'][0] if 'axis' in g else None)
    if 'axis' in ga and 'axis' in gb and abs(ga['axis'][1].dot(gb['axis'][1])) > 0.999999:
        d = gb['axis'][0] - ga['axis'][0]
        ax = ga['axis'][1]
        r['axisDistance'] = (d - ax * d.dot(ax)).Length
    if centre(ga) is not None and centre(gb) is not None and ('centre' in ga or 'centre' in gb):
        span = (centre(gb) - centre(ga)).Length
        if abs(span - dist) > 1e-7:
            r['centreDistance'] = span
    out['between'] = r
    return out


# ---------------------------------------------------------------- assembly mates

def _an_deps(o):
    seen, todo = [], [o]
    while todo:
        x = todo.pop()
        if x not in seen and not _datum(x):
            seen.append(x)
            todo.extend(x.OutList)
    return seen


def _an_attached(o):
    return bool(getattr(o, 'AttachmentSupport', None)) and getattr(o, 'MapMode', 'Deactivated') != 'Deactivated'


def _an_points(sh):
    bb = sh.BoundBox
    return [_AN_V(bb.XMin, bb.YMin, bb.ZMin), _AN_V(bb.XMax, bb.YMax, bb.ZMax)] + [v.Point for v in sh.Vertexes]


def _an_move(o, T, target):
    """Move a part by the rigid transform T so that it stays there when the model is rebuilt: a feature built
    from other objects (a Cut, a Pad...) is moved by moving what it is built from."""
    d = _doc()
    deps = _an_deps(o)
    if target in deps or o in _an_deps(target):
        raise ValueError('%s and %s are built from each other, so one cannot move without the other' % (o.Label, target.Label))
    sketch = lambda x: x.TypeId == 'Sketcher::SketchObject'
    movers = [x for x in deps if hasattr(x, 'Placement') and not _an_attached(x)
              and (sketch(x) or not [c for c in x.OutList if not _datum(c)])]
    for x in movers:
        others = [y.Label for y in x.InList if y not in deps and not sketch(y) and not _datum(y)]
        if others:
            raise ValueError('%s is also used by %s; copy it first' % (x.Label, others[0]))
    old = o.Shape.copy()
    want = old.copy()
    want.Placement = T.multiply(want.Placement)
    fixed = _an_points(target.Shape)
    # holes and text sit at X/Y along their face's axes, which follow the world: remember where they are now
    spots = []
    for x in sorted((x for x in deps if _role(x) in ('hole', 'text')), key=lambda x: len(_an_deps(x))):
        base, subs = x.Support
        pl = F.placement_on(F.face_of(base, subs[0]), x.X.Value, x.Y.Value)
        turn = math.radians(x.Angle.Value if _role(x) == 'text' else x.Spin.Value if hasattr(x, 'Spin') else 0)
        spots.append((x, base, subs[0], pl.Base, pl.Rotation.multVec(_AN_V(math.cos(turn), math.sin(turn), 0))))
    for x in movers:
        x.Placement = T.multiply(x.Placement)
    for x in deps:
        # these keep their axis in world coordinates
        if x.TypeId == 'Part::Revolution':
            x.Base = T.multVec(x.Base)
            x.Axis = T.Rotation.multVec(x.Axis)
        elif x.TypeId == 'Part::Extrusion' and x.DirMode == 'Custom':
            x.Dir = T.Rotation.multVec(x.Dir)
        elif x.TypeId == 'Part::Mirroring':
            x.Base = T.multVec(x.Base)
            x.Normal = T.Rotation.multVec(x.Normal)
        elif hasattr(x, 'ArrayType'):  # a pattern
            for k in ('IntervalX', 'IntervalY', 'IntervalZ', 'Axis', 'IntervalAxis'):
                setattr(x, k, T.Rotation.multVec(getattr(x, k)))
            x.Center = T.multVec(x.Center)
    for x, base, face, at, along in spots:
        d.recompute([base])
        o0, x0, y0, _ = F.frame(F.face_of(base, face))
        v = T.multVec(at) - o0
        x.X, x.Y = round(v.dot(x0), 6), round(v.dot(y0), 6)
        a = T.Rotation.multVec(along)
        turn = math.degrees(math.atan2(a.dot(y0), a.dot(x0)))
        if _role(x) == 'text':
            x.Angle = turn
        elif abs(turn) > 1e-7 or hasattr(x, 'Spin'):
            # keeps a thread and the hole's seam where they were on the part
            if not hasattr(x, 'Spin'):
                x.addProperty('App::PropertyAngle', 'Spin', 'J3D')
                x.setEditorMode('Spin', 2)
            x.Spin = turn
    d.recompute()
    got, exp = _an_points(o.Shape), _an_points(want)
    # rounding of the bounding box grows with rotation, so allow a few microns
    if len(got) != len(exp) or any((a - b).Length > 1e-3 for a, b in zip(got[2:], exp[2:])) or abs(o.Shape.Volume - want.Volume) > 1e-3 * max(1.0, want.Volume):
        raise ValueError('%s cannot be moved as one piece (%s)' % (o.Label, o.TypeId))
    now = _an_points(target.Shape)
    if len(now) != len(fixed) or any((a - b).Length > 1e-4 for a, b in zip(now, fixed)):
        raise ValueError('moving %s would also move %s' % (o.Label, target.Label))


def _an_axis_of(el, kind):
    g = _an_geometry(el, kind)
    if 'axis' not in g:
        raise ValueError('for hole axes pick a round face or a circular edge on both parts')
    return g['axis'][0], _AN_V(g['axis'][1]).normalize()


def _an_plane_of(el, kind):
    g = _an_geometry(el, kind)
    if 'normal' not in g:
        raise ValueError('pick a flat face on both parts')
    return g['point'], g['normal']


@mutating
def m_mate(p):
    mode = p.get('mode', 'face')
    src, el, kind, _ = _an_ref(p['from'])
    dst, el2, kind2, _ = _an_ref(p['to'])
    if src.Name == dst.Name:
        raise ValueError('pick faces on two different parts')
    offset = float(p.get('offset') or 0)
    flip = bool(p.get('flip'))
    if mode == 'axis':
        ps, ds = _an_axis_of(el, kind)
        pt, dt = _an_axis_of(el2, kind2)
        want = dt if ds.dot(dt) >= -1e-9 else dt * -1
        if flip:
            want = want * -1
        rot = FreeCAD.Rotation(ds, want)
        gap = pt - ps
        shift = gap - dt * gap.dot(dt) + dt * offset
        pivot = ps
    elif mode in ('face', 'centre'):
        cs, ns = _an_plane_of(el, kind)
        ct, nt = _an_plane_of(el2, kind2)
        rot = FreeCAD.Rotation(ns, nt if flip else nt * -1)
        pivot = cs
        if mode == 'centre':
            shift = ct + nt * offset - cs
        else:
            shift = nt * ((ct - cs).dot(nt) + offset)
    else:
        raise ValueError('unknown mate %r' % mode)
    T = FreeCAD.Placement(pivot + shift - rot.multVec(pivot), rot)
    _an_move(src, T, dst)
    overlap = 0.0
    try:
        overlap = src.Shape.common(dst.Shape).Volume
    except Exception:
        pass
    return {'moved': src.Name, 'overlap': overlap}


# ---------------------------------------------------------------- drawing sheets

_AN_SCALES = (20, 10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005)
# direction towards the viewer, and which way is up on the sheet
_AN_VIEWS = {'front': ((0, -1, 0), (0, 0, 1)), 'top': ((0, 0, 1), (0, 1, 0)), 'right': ((1, 0, 0), (0, 0, 1)),
             'iso': ((1, -1, 1), (0, 0, 1))}


def _an_frame(name):
    t = _AN_V(*_AN_VIEWS[name][0]).normalize()
    up = _AN_V(*_AN_VIEWS[name][1])
    up = (up - t * up.dot(t)).normalize()
    return up.cross(t), up, t


def _an_project(shape, name):
    """Hidden line removal: returns (visible, smooth, hidden) polylines in view coordinates (x right, y up)."""
    import TechDraw
    r, u, t = _an_frame(name)
    s = shape.copy()
    s.transformShape(FreeCAD.Matrix(r.x, r.y, r.z, 0, u.x, u.y, u.z, 0, t.x, t.y, t.z, 0, 0, 0, 0, 1), True)
    res = TechDraw.projectEx(s, _AN_V(0, 0, 1))
    size = max(s.BoundBox.DiagonalLength, 1.0)

    def lines(*idx):
        out = []
        for i in idx:
            for e in res[i].Edges if res[i] else []:
                if e.Length < 1e-6:
                    continue
                try:
                    straight = _an_kind(e.Curve) in ('Line', 'LineSegment')
                    pts = [e.Vertexes[0].Point, e.Vertexes[-1].Point] if straight else e.discretize(Deflection=size / 3000)
                except Exception:
                    continue
                out.append([(q.x, q.y) for q in pts])
        return out
    # sharp edges and outlines; tangent edges; the same two for hidden ones
    return lines(0, 3), lines(1, 2), lines(5, 8)


def _an_concave(f):
    s = f.Surface
    u0, u1, v0, v1 = f.ParameterRange
    um, vm = (u0 + u1) / 2, (v0 + v1) / 2
    p = f.valueAt(um, vm)
    radial = p - s.Center
    radial = radial - s.Axis * radial.dot(s.Axis)
    return f.normalAt(um, vm).dot(radial) < 0


def _an_holes(shape):
    """Round holes: inward-facing cylindrical faces that together go all the way round an axis."""
    groups = {}
    for f in shape.Faces:
        s = f.Surface
        if _an_kind(s) != 'Cylinder' or not _an_concave(f):
            continue
        a = _AN_V(s.Axis).normalize()
        lead = max((a.z, 2), (a.y, 1), (a.x, 0), key=lambda c: (round(abs(c[0]), 6), c[1]))[0]
        if lead < 0:
            a = a * -1
        base = s.Center - a * s.Center.dot(a)
        u0, u1, v0, v1 = f.ParameterRange
        hs = [(f.valueAt(u, v) - base).dot(a) for u in (u0, (u0 + u1) / 2, u1) for v in (v0, v1)]
        key = (round(s.Radius, 3),) + tuple(round(c, 3) for c in (base.x, base.y, base.z, a.x, a.y, a.z))
        groups.setdefault(key, (base, a, s.Radius, []))[3].append((min(hs), max(hs), min(u1 - u0, 2 * math.pi)))
    holes = []
    for base, a, rad, segs in groups.values():
        merged = []
        for lo, hi, span in sorted(segs):
            if merged and lo <= merged[-1][1] + 1e-4:
                merged[-1][1] = max(merged[-1][1], hi)
                merged[-1][2] += span
            else:
                merged.append([lo, hi, span])
        side = a.cross(_AN_V(1, 0, 0) if abs(a.x) < 0.9 else _AN_V(0, 1, 0)).normalize()
        other = a.cross(side)
        for lo, hi, span in merged:
            if span < 2 * math.pi * 0.97:
                continue

            def closed(h):
                return any(shape.isInside(base + a * h + d * (rad * 0.9), 1e-6, False) for d in (side, side * -1, other, other * -1))
            shut_lo, shut_hi = closed(lo - 0.02), closed(hi + 0.02)
            holes.append({'d': 2 * rad, 'depth': hi - lo, 'thru': not shut_lo and not shut_hi, 'axis': a,
                          'mouth': base + a * (lo if shut_hi and not shut_lo else hi), 'from': 'low' if shut_hi and not shut_lo else 'high'})
    return holes


def _an_num(v):
    s = ('%.2f' % v).rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


def _an_scale_text(s):
    return '%s:1' % _an_num(s) if s >= 1 else '1:%s' % _an_num(1 / s)


def _an_letter(i):
    return (chr(65 + i // 26 - 1) if i >= 26 else '') + chr(65 + i % 26)


class _AnSheet:
    def __init__(self):
        self.out = []

    def line(self, x1, y1, x2, y2, cls='thin'):
        self.out.append('<line class="%s" x1="%.3f" y1="%.3f" x2="%.3f" y2="%.3f"/>' % (cls, x1, y1, x2, y2))

    def rect(self, x, y, w, h, cls='thin'):
        self.out.append('<rect class="%s" x="%.3f" y="%.3f" width="%.3f" height="%.3f"/>' % (cls, x, y, w, h))

    def text(self, x, y, s, size=3, anchor='start', rot=0, bold=False):
        t = ' transform="rotate(%s %.3f %.3f)"' % (rot, x, y) if rot else ''
        self.out.append('<text x="%.3f" y="%.3f" font-size="%s" text-anchor="%s"%s%s>%s</text>' % (
            x, y, size, anchor, ' font-weight="bold"' if bold else '', t, _an_esc(s)))

    def path(self, lines, place, cls):
        if not lines:
            return
        d = ''.join('M' + 'L'.join('%.3f %.3f' % place(*q) for q in pts) for pts in lines)
        self.out.append('<path class="%s" d="%s"/>' % (cls, d))

    def arrow(self, x, y, dx, dy):
        self.out.append('<path class="fill" d="M%.3f %.3fL%.3f %.3fL%.3f %.3fZ"/>' % (
            x, y, x + dx * 2.4 - dy * 0.55, y + dy * 2.4 + dx * 0.55, x + dx * 2.4 + dy * 0.55, y + dy * 2.4 - dx * 0.55))

    def dim_h(self, x1, x2, y_from, y, label):
        for x in (x1, x2):
            self.line(x, y_from + 1, x, y + 1.5)
        short = x2 - x1 < 9
        self.line(x1 - (5 if short else 0), y, x2 + (5 if short else 0), y)
        self.arrow(x1, y, -1 if short else 1, 0)
        self.arrow(x2, y, 1 if short else -1, 0)
        self.text((x1 + x2) / 2, y - 1, label, 3.2, 'middle')

    def dim_v(self, y1, y2, x_from, x, label):
        for y in (y1, y2):
            self.line(x_from - 1, y, x - 1.5, y)
        short = y2 - y1 < 9
        self.line(x, y1 - (5 if short else 0), x, y2 + (5 if short else 0))
        self.arrow(x, y1, 0, -1 if short else 1)
        self.arrow(x, y2, 0, 1 if short else -1)
        self.text(x - 1, (y1 + y2) / 2, label, 3.2, 'middle', -90)


def _an_bounds(sets):
    xs = [q[0] for lines in sets for pts in lines for q in pts]
    ys = [q[1] for lines in sets for pts in lines for q in pts]
    return (min(xs), min(ys), max(xs), max(ys)) if xs else (0, 0, 0, 0)


def m_drawing(p):
    names = p.get('objs') or []
    items = [_obj(n) for n in names] if names else _tops()
    items = [o for o in items if hasattr(o, 'Shape') and not o.Shape.isNull() and o.Shape.Faces]
    if not items:
        raise ValueError('there is no solid to draw')
    shape = items[0].Shape.copy() if len(items) == 1 else Part.makeCompound([o.Shape for o in items])
    try:
        bb = shape.optimalBoundingBox(False)
    except Exception:
        bb = shape.BoundBox
    size = (bb.XLength, bb.YLength, bb.ZLength)
    views = {n: _an_project(shape, n) for n in _AN_VIEWS}
    holes = [h for o in items for h in _an_holes(o.Shape)]
    holes.sort(key=lambda h: (-round(abs(h['axis'].z), 3), -round(abs(h['axis'].y), 3), round(h['d'], 3), round(h['mouth'].x, 3), round(h['mouth'].y, 3), h['mouth'].z))
    for i, h in enumerate(holes):
        h['id'] = _an_letter(i)

    W, H = 297.0, 210.0
    sh = _AnSheet()
    X, Y, Z = size
    # third angle: top above front, right side view to the right of front
    area_w, area_h = 184.0, 186.0
    s = next((k for k in _AN_SCALES if (X + Y) * k <= area_w - 36 and (Y + Z) * k <= area_h - 38), _AN_SCALES[-1])
    used_w, used_h = 16 + (X + Y) * s + 16, 10 + (Y + Z) * s + 16 + 16
    left = 10 + max(0, (area_w - used_w) / 2) + 16
    top = 10 + max(0, (area_h - used_h) / 2) + 10
    origins = {'front': (left, top + Y * s + 16, X, Z), 'top': (left, top, X, Y), 'right': (left + X * s + 16, top + Y * s + 16, Y, Z)}

    def placer(name, x0, y0, scale, height):
        bx = _an_bounds(views[name])
        return lambda u, v: (x0 + (u - bx[0]) * scale, y0 + (height - (v - bx[1])) * scale)

    for name, (x0, y0, w, h) in origins.items():
        vis, smooth, hidden = views[name]
        place = placer(name, x0, y0, s, h)
        if p.get('hidden', True):
            sh.path(hidden, place, 'hidden')
        sh.path(smooth, place, 'smooth')
        sh.path(vis, place, 'visible')
        r, u, t = _an_frame(name)
        bx = _an_bounds(views[name])
        for hole in holes:
            along = abs(hole['axis'].dot(t))
            m = hole['mouth']
            cx, cy = place(m.dot(r), m.dot(u))
            rad = hole['d'] / 2 * s
            if along > 0.999:
                sh.line(cx - rad - 2, cy, cx + rad + 2, cy, 'centre')
                sh.line(cx, cy - rad - 2, cx, cy + rad + 2, 'centre')
                k = 0.7071
                ex, ey = cx + rad * k + 3, cy - rad * k - 3
                sh.line(cx + rad * k, cy - rad * k, ex, ey)
                sh.text(ex + 0.5, ey - 0.3, hole['id'] + (' ⌀%s' % _an_num(hole['d']) if len(holes) <= 8 else ''), 2.8)
            elif along < 0.001:
                a = hole['axis'] * (-1 if hole['from'] == 'high' else 1)
                e = m + a * hole['depth']
                ex, ey = place(e.dot(r), e.dot(u))
                dx, dy = ex - cx, ey - cy
                n = math.hypot(dx, dy) or 1
                sh.line(cx - dx / n * 2, cy - dy / n * 2, ex + dx / n * 2, ey + dy / n * 2, 'centre')
        sh.text(x0 + w * s / 2, y0 + h * s + (15 if name != 'top' else 5), name.upper(), 3, 'middle', bold=True)

    fx, fy = origins['front'][:2]
    sh.dim_h(fx, fx + X * s, fy + Z * s, fy + Z * s + 8, _an_num(X))
    sh.dim_v(fy, fy + Z * s, fx, fx - 8, _an_num(Z))
    sh.dim_v(top, top + Y * s, left, left - 8, _an_num(Y))

    # isometric, top right
    bx = _an_bounds(views['iso'])
    iw, ih = bx[2] - bx[0], bx[3] - bx[1]
    box_h = 68.0 if holes else 130.0
    si = next((k for k in _AN_SCALES if k <= s and iw * k <= 84 and ih * k <= box_h), min(84 / (iw or 1), box_h / (ih or 1)))
    ix, iy = 243 - iw * si / 2, 12 + (box_h - ih * si) / 2
    place = lambda u, v: (ix + (u - bx[0]) * si, iy + (ih - (v - bx[1])) * si)
    sh.path(views['iso'][1], place, 'smooth')
    sh.path(views['iso'][0], place, 'visible')
    sh.text(243, 12 + box_h + 4, 'ISOMETRIC ' + _an_scale_text(si), 3, 'middle', bold=True)

    if holes:
        tx, ty, rh = 198.0, 94.0, 4.4
        cols = (0, 8, 19, 40)
        rows = int((167 - ty) / rh) - 1
        sh.text(tx, ty - 1.5, 'HOLES (mm, position from the lowest corner)', 2.8, bold=True)
        shown = holes[:rows if len(holes) <= rows else rows - 1]
        total = len(shown) + 1 + (1 if len(shown) < len(holes) else 0)
        sh.rect(tx, ty, 91, total * rh)
        for c, head in zip(cols, ('Hole', '⌀', 'Depth', 'Position of opening')):
            sh.text(tx + c + 1.2, ty + 3.1, head, 2.6, bold=True)
        for c in cols[1:]:
            sh.line(tx + c, ty, tx + c, ty + (len(shown) + 1) * rh)
        low = _AN_V(bb.XMin, bb.YMin, bb.ZMin)
        for i, h in enumerate(shown):
            y = ty + (i + 1) * rh
            sh.line(tx, y, tx + 91, y)
            m = h['mouth'] - low
            a = h['axis']
            axis = 'Z' if abs(a.z) > 0.999 else 'Y' if abs(a.y) > 0.999 else 'X' if abs(a.x) > 0.999 else None
            pos = '  '.join('%s %s' % (k, _an_num(v)) for k, v in zip('XYZ', (m.x, m.y, m.z)) if k != axis)
            side = ''
            if not h['thru'] and axis:
                side = {'X': ('left', 'right'), 'Y': ('front', 'back'), 'Z': ('bottom', 'top')}[axis][h['from'] == 'high']
            depth = 'THRU' if h['thru'] else _an_num(h['depth'])
            where = pos + (', from ' + side if side else '') + ('' if axis else ' (angled)')
            for c, v in zip(cols, (h['id'], _an_num(h['d']), depth, where)):
                sh.text(tx + c + 1.2, y + 3.1, v, 2.6)
        if len(shown) < len(holes):
            sh.text(tx + 1.2, ty + (len(shown) + 1) * rh + 3.1, '+ %d more holes not listed' % (len(holes) - len(shown)), 2.6)

    # title block
    x, y, w = 189.0, 169.0, 101.0
    sh.rect(x, y, w, 34, 'visible')
    for dy in (10, 18, 26):
        sh.line(x, y + dy, x + w, y + dy)
    title = str(p.get('title') or ', '.join(o.Label for o in items))
    sh.text(x + 3, y + 6.8, title if len(title) <= 44 else title[:43] + '…', 4.6, bold=True)
    volume = sum(so.Volume for so in shape.Solids)
    sh.text(x + 3, y + 15, 'Overall %s × %s × %s mm  ·  Volume %.2f cm³' % (_an_num(X), _an_num(Y), _an_num(Z), volume / 1000), 2.9)
    sh.text(x + 3, y + 23, 'Scale %s  ·  A4 landscape  ·  Units mm' % _an_scale_text(s), 2.9)
    sh.text(x + 3, y + 31, 'J3D  ·  %s  ·  Third-angle projection' % (p.get('date') or time.strftime('%Y-%m-%d')), 2.9)
    # third-angle symbol
    sx, sy = x + w - 17, y + 30
    sh.out.append('<path class="thin" d="M%.1f %.1fL%.1f %.1fL%.1f %.1fL%.1f %.1fZ"/>' % (sx, sy - 1.2, sx + 6, sy - 2.8, sx + 6, sy + 2.8, sx, sy + 1.2))
    for rr in (1.2, 2.8):
        sh.out.append('<circle class="thin" cx="%.1f" cy="%.1f" r="%.1f"/>' % (sx + 11, sy, rr))

    k = 25.4 / 96  # keeps line widths sensible: the sheet itself is in millimetres
    style = ('text{font-family:Helvetica,Arial,sans-serif;fill:#000}'
             'path,line,rect,circle{fill:none;stroke:#000;stroke-linecap:round;stroke-linejoin:round}'
             '.visible{stroke-width:%.3f}.smooth{stroke-width:0.13;stroke:#555}.thin{stroke-width:0.18}'
             '.hidden{stroke-width:0.22;stroke:#444;stroke-dasharray:1.6 0.9}'
             '.centre{stroke-width:0.15;stroke-dasharray:4 0.8 0.8 0.8}.fill{fill:#000;stroke:none}') % (k * 1.6)
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="297mm" height="210mm" viewBox="0 0 %d %d">'
           '<style>%s</style><rect x="0" y="0" width="297" height="210" style="fill:#fff;stroke:none"/>'
           '<rect x="7" y="7" width="283" height="196" class="thin"/>%s</svg>') % (W, H, style, ''.join(sh.out))
    return {'svg': svg, 'scale': _an_scale_text(s), 'holes': len(holes), 'size': list(size), 'title': title}


# ---------------------------------------------------------------- stress test (gmsh + CalculiX)

# Typical FDM values: modulus and strength (MPa) along the layers, and how much of that strength is left across them.
_AN_MATERIALS = {
    'PLA': {'E': 3500.0, 'nu': 0.36, 'strength': 50.0, 'across': 0.5},
    'PETG': {'E': 2100.0, 'nu': 0.38, 'strength': 45.0, 'across': 0.6},
    'ABS': {'E': 2100.0, 'nu': 0.36, 'strength': 38.0, 'across': 0.5},
}


def _an_tool(name):
    exe = shutil.which(name) or os.path.join(FreeCAD.getHomePath(), 'bin', name)
    if not os.path.exists(exe):
        raise ValueError('%s is not installed with this FreeCAD' % name)
    return exe


def _an_run(cmd, cwd, timeout, what):
    env = dict(os.environ, OMP_NUM_THREADS=str(min(8, os.cpu_count() or 1)))
    try:
        r = subprocess.run(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace', timeout=timeout)
    except subprocess.TimeoutExpired:
        raise ValueError('%s took too long; choose a coarser mesh' % what)
    return r


def _an_mesh(shape, h, work):
    shape.exportBrep(os.path.join(work, 'part.brep'))
    geo = ['Merge "part.brep";', 'Mesh.MeshSizeMax = %g;' % h, 'Mesh.MeshSizeMin = %g;' % (h / 5),
           'Mesh.MeshSizeFromCurvature = 16;', 'Mesh.ElementOrder = 2;', 'Mesh.HighOrderOptimize = 2;', 'Mesh.MshFileVersion = 2.2;']
    geo += ['Physical Surface(%d) = {%d};' % (i, i) for i in range(1, len(shape.Faces) + 1)]
    geo += ['Physical Volume(1) = {1};']
    with open(os.path.join(work, 'part.geo'), 'w') as fh:
        fh.write('\n'.join(geo))
    r = _an_run([_an_tool('gmsh'), 'part.geo', '-3', '-o', 'part.msh', '-v', '2'], work, 240, 'Meshing')
    path = os.path.join(work, 'part.msh')
    if not os.path.exists(path):
        raise ValueError('gmsh could not mesh this shape: %s' % (r.stderr or r.stdout)[-300:])
    nodes, tets, tris = {}, [], {}
    with open(path) as fh:
        section = ''
        for line in fh:
            if line.startswith('$'):
                section = line.strip()
                continue
            a = line.split()
            if section == '$Nodes' and len(a) == 4:
                nodes[int(a[0])] = _AN_V(float(a[1]), float(a[2]), float(a[3]))
            elif section == '$Elements' and len(a) > 4:
                kind, ntags = int(a[1]), int(a[2])
                ids = [int(v) for v in a[3 + ntags:]]
                if kind == 11:  # 10-node tetrahedron; CalculiX orders the last two midside nodes the other way round
                    tets.append(ids[:8] + [ids[9], ids[8]])
                elif kind == 9:  # 6-node triangle, physical tag = face number
                    tris.setdefault(int(a[3]), []).append(ids)
    if not tets:
        raise ValueError('gmsh made no solid mesh; the shape may not be a clean solid')
    used = {n for t in tets for n in t}
    return {k: v for k, v in nodes.items() if k in used}, tets, tris


def _an_frd(path):
    blocks, cur = {}, None
    with open(path, errors='replace') as fh:
        for line in fh:
            if line.startswith(' -4'):
                cur = blocks.setdefault(line.split()[1], {})
            elif line.startswith(' -3'):
                cur = None
            elif cur is not None and line.startswith(' -1'):
                body = line.rstrip('\n')[13:]
                cur[int(line[3:13])] = [float(body[i:i + 12]) for i in range(0, len(body), 12)]
    return blocks


def m_fem(p):
    o, shape = _an_shape(p['obj'])
    if len(shape.Solids) != 1:
        raise ValueError('the stress test needs one solid piece; %s has %d (Union touching parts first)' % (o.Label, len(shape.Solids)))
    mat = _AN_MATERIALS.get(p.get('material', 'PLA'))
    if not mat:
        raise ValueError('material must be PLA, PETG or ABS')
    faces = shape.Faces
    fixed = sorted({int(s[4:]) for s in p.get('fixed') or []})
    loaded = sorted({int(s[4:]) for s in p.get('load') or []})
    if not fixed or not loaded:
        raise ValueError('pick at least one fixed face and one loaded face')
    if set(fixed) & set(loaded):
        raise ValueError('a face cannot be both fixed and loaded')
    if any(not 1 <= i <= len(faces) for i in fixed + loaded):
        raise ValueError('the model changed; pick the faces again')
    force = float(p.get('force') or 0)
    if not 0 < force < 1e7:
        raise ValueError('enter a force above zero')
    direction = p.get('dir', 'into')
    axes = {'x+': (1, 0, 0), 'x-': (-1, 0, 0), 'y+': (0, 1, 0), 'y-': (0, -1, 0), 'z+': (0, 0, 1), 'z-': (0, 0, -1)}
    if direction not in axes and direction not in ('into', 'away'):
        raise ValueError('unknown load direction')

    detail = p.get('detail', 'normal')
    divide, limit = {'coarse': (20, 15000), 'normal': (35, 40000), 'fine': (60, 90000)}.get(detail, (35, 40000))
    bb = shape.BoundBox
    diag = bb.DiagonalLength
    h = min(diag / divide, max(min(bb.XLength, bb.YLength, bb.ZLength), diag / 100))
    while max(8.5 * shape.Volume / h ** 3, 2.5 * shape.Area / h ** 2) > limit:
        h *= 1.1

    t0 = time.time()
    work = os.path.join(os.environ.get('J3D_WORK') or os.path.join(os.path.expanduser('~'), '.cache', 'j3d', 'work'), 'fem-%d' % os.getpid())
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    try:
        nodes, tets, tris = _an_mesh(shape, h, work)

        # total force shared over the loaded triangles by area; on 6-node triangles it goes to the midside nodes
        areas, total = [], 0.0
        for i in loaded:
            face = faces[i - 1]
            got = 0.0
            for t in tris.get(i, []):
                a, b, c = (nodes[n] for n in t[:3])
                area = (b - a).cross(c - a).Length / 2
                out = None
                if direction in ('into', 'away'):
                    u, v = face.Surface.parameter((a + b + c) * (1.0 / 3))
                    out = face.normalAt(u, v)
                areas.append((t, area, out))
                got += area
            if abs(got - face.Area) > 0.1 * face.Area + h * h:
                raise ValueError('the mesh does not match the picked face; try a finer mesh')
            total += got
        loads = {}
        for t, area, out in areas:
            vec = _AN_V(*axes[direction]) if direction in axes else out * (-1 if direction == 'into' else 1)
            f = vec * (force * area / total / 3)
            for n in t[3:6]:
                loads[n] = loads.get(n, _AN_V()) + f
        fix = sorted({n for i in fixed for t in tris.get(i, []) for n in t})
        if not fix:
            raise ValueError('the fixed face has no mesh nodes')

        with open(os.path.join(work, 'job.inp'), 'w') as fh:
            w = fh.write
            w('*NODE, NSET=Nall\n')
            for n, v in nodes.items():
                w('%d, %.9g, %.9g, %.9g\n' % (n, v.x, v.y, v.z))
            w('*ELEMENT, TYPE=C3D10, ELSET=Eall\n')
            for k, t in enumerate(tets):
                w('%d, %s\n' % (k + 1, ', '.join(map(str, t))))
            w('*NSET, NSET=Fix\n')
            for i in range(0, len(fix), 12):
                w(', '.join(map(str, fix[i:i + 12])) + '\n')
            w('*MATERIAL, NAME=M\n*ELASTIC\n%g, %g\n*SOLID SECTION, ELSET=Eall, MATERIAL=M\n' % (mat['E'], mat['nu']))
            w('*STEP\n*STATIC\n*BOUNDARY\nFix, 1, 3\n*CLOAD\n')
            for n, f in loads.items():
                for dof, v in enumerate(_an_pt(f)):
                    if v:
                        w('%d, %d, %.9g\n' % (n, dof + 1, v))
            w('*NODE FILE\nU\n*EL FILE\nS\n*END STEP\n')
        r = _an_run([_an_tool('ccx'), '-i', 'job'], work, 420, 'Solving')
        frd = os.path.join(work, 'job.frd')
        res = _an_frd(frd) if os.path.exists(frd) else {}
        disp, stress = res.get('DISP'), res.get('STRESS')
        if not disp or not stress or '*ERROR' in r.stdout:
            err = [l for l in r.stdout.splitlines() if 'ERROR' in l]
            raise ValueError('CalculiX could not solve this: %s' % (err[0] if err else (r.stdout + r.stderr)[-300:]))
    finally:
        shutil.rmtree(work, ignore_errors=True)

    mises, pull_z = {}, 0.0
    for n, s in stress.items():
        sx, sy, sz, sxy, syz, szx = s[:6]
        mises[n] = math.sqrt(0.5 * ((sx - sy) ** 2 + (sy - sz) ** 2 + (sz - sx) ** 2) + 3 * (sxy ** 2 + syz ** 2 + szx ** 2))
        pull_z = max(pull_z, sz)
    peak_node = max(mises, key=mises.get)
    peak = mises[peak_node]
    ordered = sorted(mises.values())
    move = max(math.sqrt(sum(c * c for c in d[:3])) for d in disp.values())
    if not math.isfinite(peak) or not math.isfinite(move):
        raise ValueError('the solver gave no usable result; check which faces are fixed')

    index, pos, dis, val, idx = {}, [], [], [], []

    def vert(n):
        if n not in index:
            index[n] = len(index)
            pos.extend(_an_pt(nodes[n]))
            dis.extend(disp.get(n, [0, 0, 0])[:3])
            val.append(mises.get(n, 0.0))
        return index[n]

    for i, face in enumerate(faces):
        group = tris.get(i + 1, [])
        if not group:
            continue
        a, b, c = (nodes[n] for n in group[0][:3])
        u, v = face.Surface.parameter((a + b + c) * (1.0 / 3))
        flip = (b - a).cross(c - a).dot(face.normalAt(u, v)) < 0  # outward winding, so a section view can tell inside from out
        for t in group:
            for tri in ((t[0], t[3], t[5]), (t[3], t[1], t[4]), (t[5], t[4], t[2]), (t[3], t[4], t[5])):
                q = [vert(n) for n in tri]
                idx.extend(q[::-1] if flip else q)
    across = mat['strength'] * mat['across']
    return {
        'mesh': {'v': _an_b64('f', pos), 'd': _an_b64('f', dis), 's': _an_b64('f', val), 'i': _an_b64('I', idx)},
        'max': peak, 'p99': ordered[int(0.99 * (len(ordered) - 1))], 'maxAt': _an_pt(nodes[peak_node]), 'disp': move,
        'strength': mat['strength'], 'sf': mat['strength'] / peak if peak > 0 else None,
        'pullZ': pull_z, 'acrossStrength': across, 'sfZ': across / pull_z if pull_z > 1e-9 else None,
        'material': p.get('material', 'PLA'), 'force': force, 'size': diag, 'h': h,
        'nodes': len(nodes), 'elements': len(tets), 'seconds': round(time.time() - t0, 1),
    }
