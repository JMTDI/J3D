# J3D service for FreeCAD: newline-delimited JSON requests on stdin, one JSON reply per line on stdout.
# Run inside the real FreeCAD (modded build or AppImage):
#   freecadcmd -c "exec(open('j3d_service.py').read())"
# The merged app keeps one of these alive and drives the live document through it.
import base64
import json
import math
import os
import struct
import sys
import traceback

import FreeCAD
import Part
import Sketcher

# FreeCAD logs to fd 1; keep the real stdout for replies and send everything else to stderr.
_out = os.fdopen(os.dup(1), 'w', buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

doc = None
# methods that run inside an undo transaction
MUTATING = set()
EDITABLE = ('App::PropertyLength', 'App::PropertyDistance', 'App::PropertyFloat', 'App::PropertyInteger',
            'App::PropertyAngle', 'App::PropertyBool', 'App::PropertyString', 'App::PropertyQuantity')


def mutating(fn):
    MUTATING.add(fn.__name__[2:])
    return fn


def _datum(o):
    # origin axes and planes (PartDesign bodies, STEP assemblies): infinite, with no points to measure or draw
    return o.TypeId in ('App::Origin', 'App::Line', 'App::Plane', 'App::Point')


def _doc():
    global doc
    if doc is None:
        doc = FreeCAD.newDocument('J3D')
        doc.UndoMode = 1
    return doc


def _obj(name):
    o = _doc().getObject(name)
    if o is None:
        raise ValueError('no object named %r' % name)
    return o


def _val(v):
    return v.Value if hasattr(v, 'Value') else v


def m_ping(_):
    return {'freecad': '.'.join(FreeCAD.Version()[:3]), 'doc': doc.Name if doc else None}


# Net number of committed edits. FreeCAD caps its undo stack at 20 steps, so callers that need to
# revert a whole AI edit count with this instead of UndoCount.
_rev = 0


def _close_others(keep=None):
    for name, other in list(FreeCAD.listDocuments().items()):
        if other is not keep:
            FreeCAD.closeDocument(name)


def m_new(p):
    global doc, _rev
    _rev = 0
    doc = None
    _close_others()
    doc = FreeCAD.newDocument(p.get('name', 'J3D'))
    doc.UndoMode = 1
    return {'doc': doc.Name}


def m_open(p):
    global doc, _rev
    _rev = 0
    # a document already open from this file would be handed back as it is, unsaved changes and all
    for name, other in list(FreeCAD.listDocuments().items()):
        if other.FileName == p['path']:
            FreeCAD.closeDocument(name)
            doc = None
    doc = FreeCAD.openDocument(p['path'])
    doc.UndoMode = 1
    _close_others(doc)
    return {'doc': doc.Name, 'objects': len(doc.Objects)}


@mutating
def m_import(p):
    # STEP/IGES/BREP/STL into the live document as new objects
    import Import
    d = _doc()
    before = {o.Name for o in d.Objects}
    ext = os.path.splitext(p['path'])[1].lower()
    name = os.path.splitext(os.path.basename(p['path']))[0]
    if ext in ('.stl', '.obj', '.3mf'):
        import Mesh
        m = Mesh.Mesh(p['path'])
        sh = Part.Shape()
        sh.makeShapeFromMesh(m.Topology, 0.05)
        o = d.addObject('Part::Feature', name)
        try:
            o.Shape = Part.makeSolid(sh)
        except Exception:  # an open mesh has no inside; keep its surface
            o.Shape = sh
    elif ext in ('.brep', '.brp'):
        d.addObject('Part::Feature', name).Shape = Part.read(p['path'])
    else:
        Import.insert(p['path'], d.Name)
    return {'created': [o.Name for o in d.Objects if o.Name not in before]}


def m_save(p):
    _doc().saveAs(p['path'])
    return {'path': p['path']}


HIDDEN_PROPS = {'AttacherType', 'MapPathParameter', 'MapReversed', 'AttachmentOffset', 'Placement', 'Label2', 'Visibility'}
PRIMS = {
    'box': ('Part::Box', {'Length': 20, 'Width': 20, 'Height': 20}),
    'cylinder': ('Part::Cylinder', {'Radius': 10, 'Height': 20}),
    'sphere': ('Part::Sphere', {'Radius': 10}),
    'cone': ('Part::Cone', {'Radius1': 10, 'Radius2': 0, 'Height': 20}),
    'torus': ('Part::Torus', {'Radius1': 15, 'Radius2': 4}),
}
BOOLS = {'fuse': 'Part::MultiFuse', 'cut': 'Part::Cut', 'common': 'Part::MultiCommon'}


def _is_prim(o):
    return not o.OutList and o.TypeId.startswith('Part::')


def _pseudo(o):
    # derived, user-editable values that FreeCAD keeps in compound properties
    out = {}
    if o.TypeId == 'Sketcher::SketchObject':
        for c in o.Constraints:
            if c.Name and c.Type in ('Distance', 'DistanceX', 'DistanceY', 'Radius', 'Diameter', 'Angle'):
                out['Constraints.' + c.Name] = {'type': 'sketch.datum', 'value': math.degrees(c.Value) if c.Type == 'Angle' else c.Value}
    if o.TypeId in ('Part::Fillet', 'Part::Chamfer') and o.Edges:
        out['Size'] = {'type': 'App::PropertyLength', 'value': o.Edges[0][1]}
    if _is_prim(o) or o.TypeId == 'Sketcher::SketchObject' or o.TypeId in ('Part::Extrusion', 'Part::Revolution'):
        pl = o.Placement
        for k, v in zip('xyz', (pl.Base.x, pl.Base.y, pl.Base.z)):
            out['Placement.' + k] = {'type': 'placement', 'value': round(v, 6)}
        for k, v in zip(('yaw', 'pitch', 'roll'), pl.Rotation.getYawPitchRoll()):
            out['Placement.' + k] = {'type': 'placement', 'value': round(v, 6)}
    return out


def _props(o):
    props = {}
    for n in o.PropertiesList:
        t = o.getTypeIdOfProperty(n)
        if n in HIDDEN_PROPS or t not in EDITABLE or t == 'App::PropertyString':
            continue
        st = o.getPropertyStatus(n)
        if 'ReadOnly' in st or 'Hidden' in st:
            continue
        v = getattr(o, n)
        props[n] = {'type': t, 'value': _val(v) if not isinstance(v, (str, bool)) else v}
    props.update(_pseudo(o))
    return props


def _consumed(o):
    return bool(o.InList)


def _color(o):
    return list(o.J3DColor) if hasattr(o, 'J3DColor') else None


def _tree_objs():
    objs = []
    for o in _doc().Objects:
        if _datum(o):
            continue
        objs.append({
            'name': o.Name, 'label': o.Label, 'type': o.TypeId,
            'parents': [p.Name for p in o.InList if not _datum(p)], 'children': [c.Name for c in o.OutList if not _datum(c)],
            'shape': hasattr(o, 'Shape') and not o.Shape.isNull(), 'props': _props(o),
            'visible': bool(getattr(o, 'Visibility', True)), 'consumed': _consumed(o), 'color': _color(o),
        })
    return objs


def m_tree(_):
    return {'objects': _tree_objs()}


def _set_one(o, prop, value):
    if prop.startswith('Constraints.'):
        o.setDatum(prop.split('.', 1)[1], FreeCAD.Units.Quantity(float(value), 'mm' if o.getDatum(prop.split('.', 1)[1]).Unit.Type != 'Angle' else 'deg'))
    elif prop == 'Size':
        o.Edges = [(e[0], float(value), float(value)) for e in o.Edges]
    elif prop.startswith('Placement.'):
        pl = o.Placement
        k = prop.split('.', 1)[1]
        if k in 'xyz':
            b = FreeCAD.Vector(pl.Base)
            setattr(b, k, float(value))
            o.Placement = FreeCAD.Placement(b, pl.Rotation)
        else:
            ypr = list(pl.Rotation.getYawPitchRoll())
            ypr[('yaw', 'pitch', 'roll').index(k)] = float(value)
            o.Placement = FreeCAD.Placement(pl.Base, FreeCAD.Rotation(*ypr))
    else:
        setattr(o, prop, value)


@mutating
def m_set(p):
    _set_one(_obj(p['obj']), p['prop'], p['value'])
    return {}


@mutating
def m_label(p):
    _obj(p['obj']).Label = str(p['label'])
    return {}


@mutating
def m_visible(p):
    _obj(p['obj']).Visibility = bool(p['visible'])
    return {}


@mutating
def m_color(p):
    o = _obj(p['obj'])
    if not hasattr(o, 'J3DColor'):
        o.addProperty('App::PropertyFloatList', 'J3DColor', 'J3D', 'Display colour r,g,b 0..1')
    o.J3DColor = [float(c) for c in p['color']]
    return {}


@mutating
def m_delete(p):
    d = _doc()
    # remove dependants first so the document stays valid
    doomed, todo = [], [_obj(p['obj'])]
    while todo:
        o = todo.pop()
        if o.Name not in doomed:
            doomed.append(o.Name)
            todo.extend(o.InList)
    freed = {c.Name for n in doomed for c in d.getObject(n).OutList} - set(doomed)
    for n in doomed:
        if d.getObject(n):
            d.removeObject(n)
    for n in freed:
        o = d.getObject(n)
        if o is not None and not o.InList:
            o.Visibility = True
    return {}


def _place(o, p):
    pos = p.get('pos')
    if pos:
        o.Placement = FreeCAD.Placement(FreeCAD.Vector(*[float(c) for c in pos]), o.Placement.Rotation)


@mutating
def m_add(p):
    kind = p['kind']
    if kind not in PRIMS:
        raise ValueError('unknown primitive %r (use %s)' % (kind, ', '.join(PRIMS)))
    tid, defaults = PRIMS[kind]
    o = _doc().addObject(tid, p.get('name') or kind.capitalize())
    for k, v in {**defaults, **(p.get('params') or {})}.items():
        setattr(o, k, float(v))
    if p.get('label'):
        o.Label = p['label']
    _place(o, p)
    return {'created': [o.Name]}


@mutating
def m_boolean(p):
    d = _doc()
    op = p['op']
    objs = [_obj(n) for n in p['objs']]
    if op not in BOOLS or len(objs) < 2:
        raise ValueError('boolean needs op in %s and at least two objects' % ', '.join(BOOLS))
    if op == 'cut':
        o = d.addObject('Part::Cut', p.get('name') or 'Cut')
        o.Base = objs[0]
        o.Tool = objs[1] if len(objs) == 2 else d.addObject('Part::MultiFuse', 'CutTools')
        if len(objs) > 2:
            o.Tool.Shapes = objs[1:]
            o.Tool.Visibility = False
    else:
        o = d.addObject(BOOLS[op], p.get('name') or op.capitalize())
        o.Shapes = objs
    for x in objs:
        x.Visibility = False
    return {'created': [o.Name]}


def _edge_pick(base, edges):
    n = len(base.Shape.Edges)
    return list(range(1, n + 1)) if not edges else [int(e) for e in edges]


@mutating
def m_fillet(p):
    d = _doc()
    base = _obj(p['obj'])
    r = float(p.get('radius', 1))
    chamfer = bool(p.get('chamfer'))
    o = d.addObject('Part::Chamfer' if chamfer else 'Part::Fillet', p.get('name') or ('Chamfer' if chamfer else 'Fillet'))
    o.Base = base
    o.Edges = [(i, r, r) for i in _edge_pick(base, p.get('edges'))]
    base.Visibility = False
    return {'created': [o.Name]}


_PLANES = {
    'XY': FreeCAD.Rotation(0, 0, 0, 1),
    'XZ': FreeCAD.Rotation(0.7071067811865476, 0, 0, 0.7071067811865476),
    'YZ': FreeCAD.Rotation(0.5, 0.5, 0.5, 0.5),
}


def _sketch_legacy(p):
    import Sketcher
    d = _doc()
    V = FreeCAD.Vector
    plane = p.get('plane', 'XY').upper()
    if plane not in _PLANES:
        raise ValueError('plane must be XY, XZ or YZ')
    s = d.addObject('Sketcher::SketchObject', p.get('name') or 'Sketch')
    rot = _PLANES[plane]
    s.Placement = FreeCAD.Placement(rot.multVec(V(0, 0, float(p.get('offset', 0)))), rot)
    C = Sketcher.Constraint

    def name_con(idx, base, n):
        s.renameConstraint(idx, base if n == 0 else '%s%d' % (base, n + 1))

    for n, e in enumerate(p.get('entities') or []):
        t = e['t']
        if t == 'rect':
            x, y, w, h = [float(e[k]) for k in ('x', 'y', 'w', 'h')]
            pts = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
            ids = [s.addGeometry(Part.LineSegment(V(*pts[i], 0), V(*pts[(i + 1) % 4], 0)), False) for i in range(4)]
            for i in range(4):
                s.addConstraint(C('Coincident', ids[i], 2, ids[(i + 1) % 4], 1))
            for i in (0, 2):
                s.addConstraint(C('Horizontal', ids[i]))
            for i in (1, 3):
                s.addConstraint(C('Vertical', ids[i]))
            name_con(s.addConstraint(C('DistanceX', ids[0], 1, ids[0], 2, w)), 'Width', n)
            name_con(s.addConstraint(C('DistanceY', ids[1], 1, ids[1], 2, h)), 'Height', n)
            name_con(s.addConstraint(C('DistanceX', -1, 1, ids[0], 1, x)), 'X', n)
            name_con(s.addConstraint(C('DistanceY', -1, 1, ids[0], 1, y)), 'Y', n)
        elif t == 'circle':
            cx, cy, r = float(e['cx']), float(e['cy']), float(e['r'])
            i = s.addGeometry(Part.Circle(V(cx, cy, 0), V(0, 0, 1), r), False)
            name_con(s.addConstraint(C('Radius', i, r)), 'Radius', n)
            name_con(s.addConstraint(C('DistanceX', -1, 1, i, 3, cx)), 'X', n)
            name_con(s.addConstraint(C('DistanceY', -1, 1, i, 3, cy)), 'Y', n)
        elif t == 'poly':
            pts = [(float(a), float(b)) for a, b in e['pts']]
            if len(pts) < 3:
                raise ValueError('polygon needs 3+ points')
            ids = [s.addGeometry(Part.LineSegment(V(*pts[i], 0), V(*pts[(i + 1) % len(pts)], 0)), False) for i in range(len(pts))]
            for i in range(len(pts)):
                s.addConstraint(C('Coincident', ids[i], 2, ids[(i + 1) % len(pts)], 1))
        else:
            raise ValueError('unknown sketch entity %r' % t)
    created = [s.Name]
    if p.get('extrude'):
        # sketch and pad/pocket/revolve in one step so they undo together
        created += m_extrude({**p['extrude'], 'sketch': s.Name})['created']
    return {'created': created}


# ---------- Sketcher ----------
# The web editor keeps a plain-JSON sketch model (geometry, constraints, external references). Every edit is solved by
# the real FreeCAD Sketcher solver in a scratch SketchObject, and the finished model is written back into the document.
_UNDEF = -2000
_DATUM = ('Distance', 'DistanceX', 'DistanceY', 'Angle', 'Radius', 'Diameter', 'Weight')
_SCRATCH = 'J3DScratch'
_Z = (0, 0, 1)


def _v(x, y):
    return FreeCAD.Vector(float(x), float(y), 0)


def _geo_to_fc(g):
    t = g['t']
    if t == 'point':
        return Part.Point(_v(g['x'], g['y']))
    if t == 'line':
        return Part.LineSegment(_v(g['x1'], g['y1']), _v(g['x2'], g['y2']))
    if t in ('circle', 'arc'):
        c = Part.Circle(_v(g['cx'], g['cy']), FreeCAD.Vector(*_Z), float(g['r']))
        return c if t == 'circle' else Part.ArcOfCircle(c, float(g['a0']), float(g['a1']))
    if t in ('ellipse', 'earc'):
        a, b = float(g['a']), float(g['b'])
        e = Part.Ellipse(_v(g['cx'], g['cy']), max(a, b), min(a, b) if abs(a - b) > 1e-6 else a * 0.999999)
        e.AngleXU = float(g.get('ang', 0)) + (math.pi / 2 if b > a else 0)
        return e if t == 'ellipse' else Part.ArcOfEllipse(e, float(g['a0']), float(g['a1']))
    if t == 'bspline':
        poles = [_v(*q) for q in g['poles']]
        bs = Part.BSplineCurve()
        bs.buildFromPolesMultsKnots(poles, [int(m) for m in g['mults']], [float(k) for k in g['knots']], bool(g.get('per')), int(g['deg']),
                                    [float(w) for w in (g.get('w') or [1.0] * len(poles))])
        return bs
    raise ValueError('unknown sketch geometry %r' % t)


def _geo_json(g):
    tid = g.TypeId
    if tid == 'Part::GeomPoint':
        return {'t': 'point', 'x': g.X, 'y': g.Y}
    if tid == 'Part::GeomLineSegment':
        return {'t': 'line', 'x1': g.StartPoint.x, 'y1': g.StartPoint.y, 'x2': g.EndPoint.x, 'y2': g.EndPoint.y}
    if tid == 'Part::GeomCircle':
        return {'t': 'circle', 'cx': g.Center.x, 'cy': g.Center.y, 'r': g.Radius}
    if tid == 'Part::GeomArcOfCircle':
        # parameters count from the circle's own X axis, which external arcs often have rotated
        start = g.value(g.LastParameter if g.Axis.z < 0 else g.FirstParameter)
        a0 = math.atan2(start.y - g.Center.y, start.x - g.Center.x) % (2 * math.pi)
        a1 = a0 + g.LastParameter - g.FirstParameter
        return {'t': 'arc', 'cx': g.Center.x, 'cy': g.Center.y, 'r': g.Radius, 'a0': a0, 'a1': a1}
    if tid in ('Part::GeomEllipse', 'Part::GeomArcOfEllipse'):
        d = {'t': 'ellipse' if tid == 'Part::GeomEllipse' else 'earc', 'cx': g.Center.x, 'cy': g.Center.y,
             'a': g.MajorRadius, 'b': g.MinorRadius, 'ang': g.AngleXU}
        if tid == 'Part::GeomArcOfEllipse':
            a0, a1 = g.FirstParameter, g.LastParameter
            d['a0'], d['a1'] = (-a1, -a0) if g.Axis.z < 0 else (a0, a1)
        return d
    if tid == 'Part::GeomBSplineCurve':
        pts = g.discretize(Number=max(24, 12 * len(g.getPoles())))
        return {'t': 'bspline', 'poles': [[q.x, q.y] for q in g.getPoles()], 'w': list(g.getWeights()), 'deg': g.Degree, 'per': bool(g.isPeriodic()),
                'knots': list(g.getKnots()), 'mults': list(g.getMultiplicities()), 'pts': [[q.x, q.y] for q in pts]}
    return {'t': 'other', 'type': tid}


def _flat(refs):
    out = []
    for g, p in refs:
        out.append(g)
        if p > 0:
            out.append(p)
    return out


def _read_constraints(s, geos, upto=None):
    cons = list(s.Constraints)[:upto]
    seen = {}
    out = []
    for c in cons:
        t = c.Type
        refs = [[g, p] for g, p in ((c.First, c.FirstPos), (c.Second, c.SecondPos), (c.Third, c.ThirdPos)) if g != _UNDEF]
        a = _flat(refs)
        if t == 'InternalAlignment':
            i, pos, owner = c.First, c.FirstPos, c.Second
            if not (0 <= owner < len(geos)):
                continue
            ot, ig = geos[owner]['t'], geos[i]
            geos[i]['int'] = owner
            if ot in ('ellipse', 'earc'):
                if pos == 0:
                    ln = math.hypot(ig['x2'] - ig['x1'], ig['y2'] - ig['y1'])
                    major = abs(ln - 2 * geos[owner]['a']) < 1e-6 * max(1, ln) and not seen.get((owner, 'maj'))
                    seen[(owner, 'maj' if major else 'min')] = True
                    t, a = 'InternalAlignment:Ellipse%sDiameter' % ('Major' if major else 'Minor'), [i, owner]
                else:
                    o = geos[owner]
                    dot = (ig['x'] - o['cx']) * math.cos(o['ang']) + (ig['y'] - o['cy']) * math.sin(o['ang'])
                    f1 = dot > 0
                    t, a = 'InternalAlignment:EllipseFocus%d' % (1 if f1 else 2), [i, 1, owner]
            elif ot == 'bspline':
                if pos == 3:
                    idx = min(range(len(geos[owner]['poles'])), key=lambda k: math.hypot(geos[owner]['poles'][k][0] - ig['cx'], geos[owner]['poles'][k][1] - ig['cy']))
                    t, a = 'InternalAlignment:BSplineControlPoint', [i, 3, owner, idx]
                else:
                    idx = seen.get((owner, 'knot'), 0)
                    seen[(owner, 'knot')] = idx + 1
                    t, a = 'InternalAlignment:BSplineKnotPoint', [i, 1, owner, idx]
            refs = [[i, pos], [owner, 0]]
        item = {'t': t, 'r': refs, 'a': a, 'n': c.Name, 'd': bool(c.Driving)}
        if t in _DATUM:
            item['v'] = c.Value
        out.append(item)
    return out


def _external_json(s):
    refs = []
    for o, subs in s.ExternalGeometry:
        refs += [(o.Name, e) for e in subs]
    out = []
    for k, g in enumerate(list(s.ExternalGeo)[2:]):
        j = _geo_json(g)
        j['obj'], j['edge'] = refs[k] if k < len(refs) else ('', '')
        out.append(j)
    return out


def _frame(s):
    pl = s.Placement
    r = pl.Rotation
    return {'o': list(pl.Base), 'x': list(r.multVec(FreeCAD.Vector(1, 0, 0))), 'y': list(r.multVec(FreeCAD.Vector(0, 1, 0))),
            'n': list(r.multVec(FreeCAD.Vector(0, 0, 1)))}


def _attach_info(s):
    sup = list(s.AttachmentSupport) if hasattr(s, 'AttachmentSupport') else []
    if sup and s.MapMode != 'Deactivated':
        o, subs = sup[0]
        return {'obj': o.Name, 'face': subs[0] if subs else ''}
    return None


def _read(s, upto=None):
    geos = []
    for i, g in enumerate(s.Geometry):
        j = _geo_json(g)
        j['c'] = bool(s.getConstruction(i))
        geos.append(j)
    cons = _read_constraints(s, geos, upto)
    return {'geometry': geos, 'constraints': cons, 'external': _external_json(s)}


def _place_sketch(s, model):
    at = model.get('attach')
    if at:
        s.AttachmentSupport = [(_obj(at['obj']), (at['face'],))]
        s.MapMode = 'FlatFace'
        s.positionBySupport()
    elif model.get('place'):
        pl = model['place']
        s.Placement = FreeCAD.Placement(FreeCAD.Vector(*pl['pos']), FreeCAD.Rotation(*pl['q']))


def _build(s, model):
    bad = []
    for e in model.get('external') or []:
        try:
            s.addExternal(e['obj'], e['edge'])
        except Exception:
            bad.append(('external', e.get('edge')))
    geos = model.get('geometry') or []
    for g in geos:
        s.addGeometry(_geo_to_fc(g), bool(g.get('c')))
    for k, g in enumerate(geos):
        if g.get('expose'):
            s.exposeInternalGeometry(k)
    C = Sketcher.Constraint
    for i, c in enumerate(model.get('constraints') or []):
        try:
            args = list(c['a'])
            if c['t'] in _DATUM:
                args.append(float(c.get('v', 0)))
            idx = s.addConstraint(C(c['t'], *args))
            if c.get('d') is False:
                s.setDriving(idx, False)
            if c.get('n'):
                try:
                    s.renameConstraint(idx, c['n'])
                except Exception:
                    pass
        except Exception as e:
            bad.append(('constraint', i, str(e)))
    return bad


def _conflicts(s):
    cons = list(s.Constraints)
    out = []
    if len(cons) > 120:
        return out
    for i in range(len(cons)):
        s.Constraints = cons[:i] + cons[i + 1:]
        if s.solve() == 0:
            out.append(i)
    s.Constraints = cons
    s.solve()
    return out


def _vec(p):
    return FreeCAD.Vector(float(p[0]), float(p[1]), 0)


def _join_corner(s, g, pos):
    """Fillet needs the two curves coincident with each other. Two ends that both sit on the origin (or any third point) are not,
    so re-route the second one to the first."""
    here = s.getPoint(g, pos)
    other = None
    for i, geo in enumerate(s.Geometry):
        if i == g:
            continue
        for q in (1, 2):
            try:
                if (s.getPoint(i, q) - here).Length < 1e-5:
                    other = (i, q)
            except Exception:
                pass
    if other is None:
        return
    cons = list(s.Constraints)
    for c in cons:
        if c.Type == 'Coincident' and {(c.First, c.FirstPos), (c.Second, c.SecondPos)} == {(g, pos), other}:
            return
    for idx in range(len(cons) - 1, -1, -1):
        c = cons[idx]
        if c.Type == 'Coincident' and other in ((c.First, c.FirstPos), (c.Second, c.SecondPos)):
            s.delConstraint(idx)
    s.addConstraint(Sketcher.Constraint('Coincident', g, pos, other[0], other[1]))


def _ops(s, op):
    k = op['op']
    C = Sketcher.Constraint
    if k == 'fillet':
        _join_corner(s, int(op['g']), int(op['pos']))
        s.fillet(int(op['g']), int(op['pos']), float(op['r']), True, False, bool(op.get('chamfer')))
    elif k == 'trim':
        s.trim(int(op['g']), _vec(op['at']))
    elif k == 'split':
        s.split(int(op['g']), _vec(op['at']))
    elif k == 'extend':
        s.extend(int(op['g']), float(op['inc']), int(op['end']))
    elif k == 'ext_add':
        o = _obj(op['obj'])
        edges = op.get('edges') or ['Edge%d' % (i + 1) for i in range(len(o.Shape.Edges))]
        if op.get('face'):
            f = o.Shape.getElement(op['face'])
            edges = ['Edge%d' % (i + 1) for i, e in enumerate(o.Shape.Edges) if any(e.isSame(fe) for fe in f.Edges)]
        # sketch edges already referenced (two faces share one) can't be added twice
        have = {(ob.Name, x) for ob, subs in s.ExternalGeometry for x in subs}
        for e in edges:
            if (o.Name, e) not in have:
                s.addExternal(o.Name, e)
    elif k == 'ext_del':
        s.delExternal(int(op['i']))
    elif k == 'carbon':
        s.carbonCopy(op['obj'], False)
    elif k == 'nurbs':
        s.convertToNURBS(int(op['g']))
    elif k == 'degree':
        (s.increaseBSplineDegree if op.get('by', 1) > 0 else s.decreaseBSplineDegree)(int(op['g']), 1)
    elif k == 'validate':
        s.detectMissingPointOnPointConstraints(float(op.get('tol', 0.1)))
        s.makeMissingPointOnPointCoincident(True)
        s.detectMissingVerticalHorizontalConstraints(float(op.get('angle', 0.5)))
        s.makeMissingVerticalHorizontal(True)
        s.detectMissingEqualityConstraints(float(op.get('tol', 0.1)))
        s.makeMissingEquality(True)
    elif k == 'redundants':
        s.autoRemoveRedundants()
    elif k == 'delete':
        ids = {int(i) for i in op['ids']}
        for c in s.Constraints:
            if c.Type == 'InternalAlignment' and c.Second in ids:
                ids.add(c.First)
        s.delGeometries(sorted(ids, reverse=True))
    elif k == 'toggle_construction':
        for i in op['ids']:
            s.toggleConstruction(int(i))
    else:
        raise ValueError('unknown sketch operation %r' % k)


def m_sketch_solve(p):
    d = _doc()
    model = p['model']
    s = d.addObject('Sketcher::SketchObject', _SCRATCH)
    try:
        _place_sketch(s, model)
        bad = _build(s, model)
        err = None
        if p.get('op'):
            try:
                _ops(s, p['op'])
            except Exception as e:
                err = str(e)
        # dragging pulls the points towards the pointer as far as the constraints allow
        if p.get('drag'):
            s.solve()  # moving needs the solver set up, which adding geometry alone doesn't do
        for pt in p.get('drag') or []:
            s.moveGeometry(int(pt['g']), int(pt['p']), _v(pt['x'], pt['y']), False)
        res = s.solve()
        out = {'status': 'ok' if res == 0 else 'redundant' if res == -2 else 'failed', 'dof': s.DoF, 'fully': bool(s.FullyConstrained), 'error': err, 'bad': bad}
        out['redundant'] = [i - 1 for i in s.RedundantConstraints]
        out['malformed'] = [i - 1 for i in s.MalformedConstraints]
        out['conflicting'] = _conflicts(s) if res not in (0, -2) and not p.get('drag') else []
        if p.get('drag'):
            geos = []
            for i, g in enumerate(s.Geometry):
                j = _geo_json(g)
                j['c'] = bool(s.getConstruction(i))
                geos.append(j)
            out['geometry'] = geos
        else:
            out.update(_read(s))
        out['frame'] = _frame(s)
        return out
    finally:
        d.removeObject(_SCRATCH)


def m_sketch_load(p):
    s = _obj(p['sketch'])
    if s.TypeId != 'Sketcher::SketchObject':
        raise ValueError('%s is not a sketch' % s.Name)
    out = _read(s)
    odd = sorted({g['type'] for g in out['geometry'] if g['t'] == 'other'})
    if odd:
        raise ValueError('this sketch uses geometry the web editor cannot edit yet (%s)' % ', '.join(odd))
    out['attach'] = _attach_info(s)
    pl = s.Placement
    out['place'] = {'pos': list(pl.Base), 'q': list(pl.Rotation.Q)}
    out['frame'] = _frame(s)
    out['name'] = s.Name
    return out


def m_faces(p):
    out = []
    for o in _doc().Objects:
        if o.TypeId == 'Sketcher::SketchObject' or not hasattr(o, 'Shape') or o.Shape.isNull() or o.InList or not o.Shape.Faces:
            continue
        for i, f in enumerate(o.Shape.Faces):
            if f.Surface.TypeId != 'Part::GeomPlane' or len(out) > 400:
                continue
            u, v = f.Surface.parameter(f.CenterOfMass)
            n = f.normalAt(u, v)
            out.append({'obj': o.Name, 'label': o.Label, 'face': 'Face%d' % (i + 1), 'n': [n.x, n.y, n.z], 'c': list(f.CenterOfMass), 'area': f.Area})
    return {'faces': out}


@mutating
def m_sketch(p):
    if 'model' not in p:
        return _sketch_legacy(p)
    model = p['model']
    if p.get('name') and _doc().getObject(p['name']):
        s = _obj(p['name'])
        s.deleteAllGeometry()
        s.deleteAllConstraints()
        while len(s.ExternalGeo) > 2:
            s.delExternal(0)
    else:
        s = _doc().addObject('Sketcher::SketchObject', p.get('name') or 'Sketch')
    _place_sketch(s, model)
    bad = _build(s, model)
    if bad:
        raise ValueError('could not apply: %s' % bad[0][-1] if len(bad[0]) > 2 else 'could not apply %s' % (bad[0],))
    s.solve()
    created = [s.Name]
    if p.get('extrude'):
        created += m_extrude({**p['extrude'], 'sketch': s.Name})['created']
    return {'created': created, 'sketch': s.Name}


@mutating
def m_extrude(p):
    d = _doc()
    s = _obj(p['sketch'])
    mode = p.get('mode', 'pad')
    if mode == 'revolve':
        o = d.addObject('Part::Revolution', p.get('name') or 'Revolve')
        o.Source = s
        pl = s.Placement
        if p.get('axis_local'):
            # axis in the sketch's own X/Y, so it follows whatever plane the sketch is on
            ax = FreeCAD.Vector(*[float(c) for c in p['axis_local']])
            o.Axis = pl.Rotation.multVec(ax)
            o.Base = pl.Base
        elif p.get('axis'):
            o.Axis = FreeCAD.Vector(*[float(c) for c in p['axis']])
            o.Base = FreeCAD.Vector(0, 0, 0)
        else:
            # the sketch's own vertical, so a profile drawn on XZ (or on a face) sweeps into a solid
            o.Axis = pl.Rotation.multVec(FreeCAD.Vector(0, 1, 0))
            o.Base = pl.Base
        o.Angle = float(p.get('angle', 360))
        o.Solid = True
    else:
        o = d.addObject('Part::Extrusion', p.get('name') or ('Pocket' if mode == 'pocket' else 'Pad'))
        o.Base = s
        o.DirMode = 'Normal'
        L = float(p.get('length', 10))
        if p.get('symmetric'):
            o.LengthFwd = o.LengthRev = L / 2
        else:
            o.LengthFwd = L
            o.LengthRev = float(p.get('reverse', 0))
        o.Reversed = bool(p.get('flip')) if mode != 'pocket' else False
        o.Solid = True
    s.Visibility = False
    created = [o.Name]
    if mode == 'pocket' or p.get('cut_from'):
        tgt = _obj(p['cut_from'])
        if mode == 'pocket' and not p.get('symmetric'):
            # a pocket goes into the material, which can be either side of the sketch plane
            d.recompute()
            def overlap():
                try:
                    return tgt.Shape.common(o.Shape).Volume
                except Exception:
                    return 0.0
            o.Reversed = False
            d.recompute()
            fwd = overlap()
            o.Reversed = True
            d.recompute()
            o.Reversed = (overlap() > fwd) != bool(p.get('flip'))
        c = d.addObject('Part::Cut', 'Cut')
        c.Base, c.Tool = tgt, o
        tgt.Visibility = o.Visibility = False
        created.append(c.Name)
    return {'created': created}


@mutating
def m_exec(p):
    # trusted: only the parent process (the app) can talk to this pipe
    d = _doc()
    before = {o.Name for o in d.Objects}
    env = {'FreeCAD': FreeCAD, 'App': FreeCAD, 'Part': Part, 'doc': d, 'result': None}
    import Sketcher
    env['Sketcher'] = Sketcher
    try:
        exec(p['code'], env)
    except SystemExit:
        raise ValueError('the script tried to exit')
    result = env.get('result')
    # the reply is JSON: anything else (a FreeCAD object, infinity) is sent as text
    try:
        result = json.loads(json.dumps(result, default=str, allow_nan=False))
    except (TypeError, ValueError):
        result = str(result)
    return {'result': result, 'created': [o.Name for o in d.Objects if o.Name not in before]}


# undo/redo must not open a transaction of their own (that would clear the redo stack)
def m_undo(p):
    d = _doc()
    if not d.UndoCount:
        raise ValueError('nothing to undo')
    d.undo()
    d.recompute()
    global _rev
    _rev -= 1
    return {'state': m_state({'have': p.get('have'), 'check': True})}


def m_redo(p):
    d = _doc()
    if not d.RedoCount:
        raise ValueError('nothing to redo')
    d.redo()
    d.recompute()
    global _rev
    _rev += 1
    return {'state': m_state({'have': p.get('have'), 'check': True})}


def m_recompute(_):
    d = _doc()
    d.recompute()
    bad = [{'name': o.Name, 'error': o.getStatusString()} for o in d.Objects if 'Invalid' in o.State or 'Error' in o.getStatusString()]
    return {'ok': not bad, 'errors': bad}


def m_tomesh(p):
    # Any CAD file -> STL for the print plate, in a throwaway document so the live one is untouched.
    import Import
    import MeshPart
    fcstd = p['path'].lower().endswith('.fcstd')
    d = FreeCAD.openDocument(p['path'], True) if fcstd else FreeCAD.newDocument('tomesh', hidden=True)
    try:
        if not fcstd:
            if p['path'].lower().endswith(('.brep', '.brp')):
                d.addObject('Part::Feature', 'Shape').Shape = Part.read(p['path'])
            else:
                Import.insert(p['path'], d.Name)
        d.recompute()
        roots = [o for o in d.RootObjects if not _datum(o)]
        roots = [o for o in roots if getattr(o, 'Visibility', True)] or roots
        shapes = [s for s in (Part.getShape(o) for o in roots) if not s.isNull() and s.Faces]
        if not shapes:
            raise ValueError('no solid or surface geometry in that file')
        MeshPart.meshFromShape(Shape=Part.makeCompound(shapes), LinearDeflection=0.02, AngularDeflection=0.3).write(p['out'])
    finally:
        FreeCAD.closeDocument(d.Name)
        if doc is not None:
            FreeCAD.setActiveDocument(doc.Name)
    return {'path': p['out']}


def _tops():
    # visible leaf bodies: objects with a shape that nothing else consumes
    d = _doc()
    out = [o for o in d.Objects if hasattr(o, 'Shape') and not _datum(o) and not o.Shape.isNull() and not o.InList
           and o.TypeId not in ('Sketcher::SketchObject',) and getattr(o, 'Visibility', True)]
    # everything hidden: fall back to the solids that nothing consumes, not their cutters and inputs too
    return out or [o for o in d.Objects if hasattr(o, 'Shape') and not _datum(o) and not o.InList and not o.Shape.isNull() and o.Shape.Solids]


def _body(o, tol):
    shape = o.Shape
    bb = shape.BoundBox
    sig = '%s|%s|%s' % (shape.hashCode(), tol, o.Placement)
    b = {'name': o.Name, 'label': o.Label, 'sig': sig, 'volume': shape.Volume if shape.Solids else 0,
         'bbox': [bb.XMin, bb.YMin, bb.ZMin, bb.XMax, bb.YMax, bb.ZMax], 'sketch': o.TypeId == 'Sketcher::SketchObject'}
    if shape.Faces:
        v, f = shape.tessellate(tol)
        if f:
            b['vertices'] = base64.b64encode(struct.pack('<%df' % (3 * len(v)), *[c for pt in v for c in (pt.x, pt.y, pt.z)])).decode()
            b['triangles'] = base64.b64encode(struct.pack('<%dI' % (3 * len(f)), *[i for t in f for i in t])).decode()
    elif shape.Edges:
        lines = []
        for e in shape.Edges:
            pts = e.discretize(Deflection=max(tol, 0.1)) if e.Curve.TypeId != 'Part::GeomLine' else [e.Vertexes[0].Point, e.Vertexes[-1].Point]
            lines.append([c for pt in pts for c in (pt.x, pt.y, pt.z)])
        b['edges'] = lines
    return b


def m_mesh(p):
    tol = float(p.get('tol', 0.05))
    names = p.get('objs')
    items = [_obj(n) for n in names] if names else _tops()
    bodies = [_body(o, tol) for o in items]
    return {'bodies': [b for b in bodies if 'vertices' in b], 'units': 'mm', 'up': 'Z'}


def m_state(p):
    # one-shot snapshot for the web UI; bodies the client already holds (same signature) are not resent
    d = _doc()
    have = p.get('have') or {}
    tol = float(p.get('tol', 0.1))
    objs = _tree_objs()
    bodies, sigs = [], {}
    for o in d.Objects:
        if not hasattr(o, 'Shape') or _datum(o) or o.Shape.isNull():
            continue
        sig = '%s|%s|%s' % (o.Shape.hashCode(), tol, o.Placement)
        sigs[o.Name] = sig
        if have.get(o.Name) != sig:
            bodies.append(_body(o, tol))
    rec = m_recompute({}) if p.get('check') else {'errors': []}
    return {'doc': d.Name, 'objects': objs, 'bodies': bodies, 'sigs': sigs,
            'undo': d.UndoCount, 'redo': d.RedoCount, 'rev': _rev, 'errors': rec['errors'], 'units': 'mm', 'up': 'Z'}


def m_export(p):
    items = [_obj(n) for n in p['objs']] if p.get('objs') else _tops()
    if not items:
        raise ValueError('nothing to export')
    fmt = p.get('format', 'step').lower()
    if fmt in ('step', 'stp'):
        import Import
        Import.export(items, p['path'])
    else:
        import MeshPart
        comp = Part.makeCompound([o.Shape for o in items])
        MeshPart.meshFromShape(Shape=comp, LinearDeflection=float(p.get('tol', 0.02)), AngularDeflection=0.3).write(p['path'])
    return {'path': p['path']}


def m_params(_):
    # spreadsheet aliases and Part primitive dimensions are what a user tunes in the merged app
    out = []
    for o in _doc().Objects:
        if o.TypeId == 'Spreadsheet::Sheet':
            for cell in o.getUsedCells() if hasattr(o, 'getUsedCells') else []:
                a = o.getAlias(cell)
                if a:
                    out.append({'obj': o.Name, 'alias': a, 'cell': cell, 'value': o.get(a)})
    return {'params': out}


METHODS = {k[2:]: v for k, v in globals().items() if k.startswith('m_')}


def _dispatch(name, p):
    fn = METHODS.get(name)
    if not fn:
        raise ValueError('unknown method %r' % name)
    if name not in MUTATING:
        return fn(p)
    global _rev
    d = _doc()
    d.openTransaction(name)
    try:
        res = fn(p)
        d.recompute()
        # a feature that failed to build would hide its inputs and show nothing (a sketch itself may be
        # saved with conflicting constraints, to be sorted out later)
        if name in ('fillet', 'boolean', 'extrude', 'sketch'):
            for n in res['created'][1:] if name == 'sketch' else res['created']:
                o = d.getObject(n)
                if 'Invalid' in o.State:
                    raise ValueError(o.getStatusString())
    except Exception:
        d.abortTransaction()
        d.recompute()
        raise
    # a call that changed nothing (a script that only reads) adds no undo step, so it isn't counted
    changed = d.HasPendingTransaction
    d.commitTransaction()
    if changed:
        _rev += 1
    if p.get('state', True):
        res['state'] = m_state({'have': p.get('have'), 'check': True})
        res['ok'] = not res['state']['errors']
    return res


def serve():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get('id')
            res = {'id': rid, 'ok': True, 'result': _dispatch(req.get('method'), req.get('params') or {})}
        except Exception as e:  # report to the caller; keep the service alive
            res = {'id': rid, 'ok': False, 'error': str(e), 'trace': traceback.format_exc(limit=3)}
        try:
            text = json.dumps(res)
        except (TypeError, ValueError) as e:
            text = json.dumps({'id': rid, 'ok': False, 'error': 'unreadable result: %s' % e})
        _out.write(text + '\n')


serve()
