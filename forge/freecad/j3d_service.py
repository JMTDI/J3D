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
import threading
import time
import traceback
import uuid

import FreeCAD
import Part
import Sketcher

# FreeCAD logs to fd 1; keep the real stdout for replies and send everything else to stderr.
_out = os.fdopen(os.dup(1), 'w', buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

# shape builders and FeaturePython classes; importable by name so saved documents restore them
sys.path.insert(0, os.environ.get('J3D_FORGE') or os.path.join(os.getcwd(), 'forge', 'freecad'))
import j3d_features as F
import j3d_safety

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
    if doc is not None:
        try:
            doc.Name
        except ReferenceError:  # a script closed it
            doc = None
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
    _end_group()
    _rev = 0
    doc = None
    _close_others()
    doc = FreeCAD.newDocument(p.get('name', 'J3D'))
    doc.UndoMode = 1
    return {'doc': doc.Name}


def m_open(p):
    global doc, _rev
    # J3D's own autosave and earlier versions are not checked: refusing one would set the live model aside
    if not p.get('trusted'):
        j3d_safety.check(p['path'])
    _end_group()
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


# Import.insert reads nothing from IGES when FreeCAD runs without a window
PART_READS = ('.brep', '.brp', '.iges', '.igs')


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
    elif ext in PART_READS:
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
    if _role(o):
        return _feature_props(o)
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
    # a sketch on one of its faces (or projecting its edges) only refers to it: it stays a body of its own
    return any(not _is_sketch(c) and not _datum(c) for c in o.InList)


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
            'visible': bool(getattr(o, 'Visibility', True)), 'consumed': _consumed(o), 'color': _color(o), 'role': _role(o),
        })
        if _is_sketch(o):
            objs[-1]['on'] = (_attach_info(o) or {}).get('obj')
    return objs


def m_tree(_):
    return {'objects': _tree_objs()}


def _set_one(o, prop, value):
    while prop.startswith(('Tool.', 'Src.')):
        head, prop = prop.split('.', 1)
        o = _tool_of(o) if head == 'Tool' else _source_of(o)
    if _role(o) and not prop.startswith('Placement.'):
        return _set_feature(o, prop, value)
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
    # switching raised/engraved text replaces the feature object; say which one took its place
    new = _set_one(_obj(p['obj']), p['prop'], p['value'])
    return {'created': [new.Name]} if new else {}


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
    if p['obj'] == 'all':  # the AI starting over
        for name in [o.Name for o in d.Objects]:
            if d.getObject(name):
                d.removeObject(name)
        return {}
    target = _obj(p['obj'])
    # taking one feature (a hole, a shell, a pattern...) out keeps everything built on top of it
    if _delete_feature(target):
        return {}
    # remove dependants first so the document stays valid
    doomed, todo = [], [target]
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
        if o is not None and not _consumed(o):
            # a hole cutter or a pattern of one is useless without its feature
            if _role(o) in ('hole', 'text', 'linear', 'polar', 'mirror', 'mirrorcopy') and _is_cutter(o):
                _remove_helpers(o)
            else:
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
    if p.get('axis') or p.get('center'):
        _aim(o, p)
    return {'created': [o.Name]}


def _aim(o, p):
    """Lies a cylinder, cone or torus along an axis, and/or puts its middle (not its corner or base) at pos."""
    axis = str(p.get('axis') or 'z').lower()
    if axis not in _AXES:
        raise ValueError('axis must be x, y or z')
    turn = o.Placement.Rotation
    if o.TypeId in ('Part::Cylinder', 'Part::Cone', 'Part::Torus'):
        turn = FreeCAD.Rotation(FreeCAD.Vector(0, 0, 1), _AXES[axis])
    at = FreeCAD.Vector(*[float(c) for c in p.get('pos') or (0, 0, 0)])
    o.Placement = FreeCAD.Placement(at, turn)
    if p.get('center'):
        o.recompute()
        o.Placement = FreeCAD.Placement(at * 2 - o.Shape.BoundBox.Center, turn)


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
        at = {'obj': o.Name, 'face': subs[0] if subs else ''}
        if s.MapMode != 'FlatFace':  # e.g. a sweep profile held square to the start of its path
            off = s.AttachmentOffset
            at.update(mode=s.MapMode, t=s.MapPathParameter, off={'pos': list(off.Base), 'q': list(off.Rotation.Q)})
        return at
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
        s.MapMode = at.get('mode', 'FlatFace')
        if at.get('off'):
            s.MapPathParameter = at['t']
            s.AttachmentOffset = FreeCAD.Placement(FreeCAD.Vector(*at['off']['pos']), FreeCAD.Rotation(*at['off']['q']))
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
            args, t = list(c['a']), c['t']
            # the sketcher reads a "via point" constraint back under its plain name, with the point as third reference
            if t in ('Tangent', 'Perpendicular', 'Angle') and len(c.get('r') or []) == 3:
                t += 'ViaPoint'
            if c['t'] in _DATUM:
                args.append(float(c.get('v', 0)))
            idx = s.addConstraint(C(t, *args))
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
        if o.TypeId == 'Sketcher::SketchObject' or not hasattr(o, 'Shape') or o.Shape.isNull() or _consumed(o) or not o.Shape.Faces:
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
            a = p['axis']
            if isinstance(a, str):
                if a.lower() not in _AXES:
                    raise ValueError('the revolve axis must be x, y or z')
                o.Axis, o.Base = _AXES[a.lower()], pl.Base
            else:
                o.Axis, o.Base = FreeCAD.Vector(*[float(c) for c in a]), FreeCAD.Vector(0, 0, 0)
        else:
            # the sketch's own vertical, so a profile drawn on XZ (or on a face) sweeps into a solid
            o.Axis = pl.Rotation.multVec(FreeCAD.Vector(0, 1, 0))
            o.Base = pl.Base
        if o.Axis.cross(pl.Rotation.multVec(FreeCAD.Vector(0, 0, 1))).Length < 1e-6 * o.Axis.Length:
            raise ValueError('that axis points straight out of the sketch, so nothing would be swept; pick one in the sketch plane')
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


# ---------- J3D features: shell, holes, bolts, patterns, mirror, text, loft, sweep ----------
# Every feature is a parametric FreeCAD object. Holes and text are a FeaturePython cutter (j3d_features.py) joined to the
# solid by a normal Part boolean, so patterns and mirrors act on the cutter. J3DRole marks what each object is.
FEATURE_METHODS = ('shell', 'case', 'hole', 'bolt', 'pattern', 'mirror', 'text', 'loft', 'sweep')
_HELPERS = ('hole', 'text', 'linear', 'polar', 'mirror', 'mirrorcopy')
_AXES = {'x': FreeCAD.Vector(1, 0, 0), 'y': FreeCAD.Vector(0, 1, 0), 'z': FreeCAD.Vector(0, 0, 1)}
_PLANE_NAMES = {'x': 'Left / right', 'y': 'Front / back', 'z': 'Up / down'}


def _role(o):
    return getattr(o, 'J3DRole', '') or ''


def _is_sketch(o):
    return o.TypeId == 'Sketcher::SketchObject'


def _tool_of(f):
    return f.Tool if f.TypeId == 'Part::Cut' else f.Shapes[1]


def _base_of(f):
    return f.Base if f.TypeId == 'Part::Cut' else f.Shapes[0]


def _source_of(o):
    if o.TypeId == 'Part::Mirroring':
        return o.Source
    if o.TypeId == 'Part::MultiFuse':
        return o.Shapes[0]
    return o.Base


def _why(o):
    msg = o.getStatusString()
    return msg if msg and msg not in ('Invalid', 'Error', 'Touched') else 'FreeCAD could not build %s' % o.Label


def _built(*objs):
    _doc().recompute()
    for o in objs:
        if 'Invalid' in o.State or o.Shape.isNull():
            raise ValueError(_why(o))


def _hide(*objs):
    for o in objs:
        o.Visibility = False


def _copy_color(src, dst):
    if _color(src):
        if not hasattr(dst, 'J3DColor'):
            dst.addProperty('App::PropertyFloatList', 'J3DColor', 'J3D', 'Display colour r,g,b 0..1')
        dst.J3DColor = _color(src)


def _used_by(o):
    """Objects that build a new body out of o (not ones that only sit on one of its faces)."""
    out = []
    for c in o.InList:
        if _datum(c) or _is_sketch(c) or _role(c) in ('hole', 'text', 'mirrorcopy'):
            continue
        t = c.TypeId
        if t in ('Part::Cut', 'Part::Fillet', 'Part::Chamfer'):
            uses = c.Base == o
        elif t in ('Part::MultiFuse', 'Part::MultiCommon'):
            uses = o in c.Shapes
        elif t == 'Part::Thickness':
            uses = c.Faces[0] == o
        elif t == 'Part::Mirroring':
            uses = c.Source == o
        else:
            uses = _role(c) in ('linear', 'polar') and c.Base == o
        if uses:
            out.append(c)
    return out


def _body_of(o):
    # a feature goes on the finished solid: naming an object that was already built upon means the result
    seen = set()
    while o.Name not in seen:
        seen.add(o.Name)
        nxt = _used_by(o)
        if not nxt:
            break
        o = nxt[0]
    return o


def _solid(name):
    o = _body_of(_obj(name))
    if not hasattr(o, 'Shape') or o.Shape.isNull() or not o.Shape.Solids:
        raise ValueError('%s is not a solid' % o.Label)
    return o


def _feature_using(tool):
    """The boolean a cutter (or a pattern of it) belongs to."""
    for c in tool.InList:
        if c.TypeId == 'Part::Cut' and c.Tool == tool or _role(c) == 'feature' and _tool_of(c) == tool:
            return c
        if _role(c) in ('linear', 'polar', 'mirror', 'mirrorcopy') and _source_of(c) == tool:
            f = _feature_using(c)
            if f:
                return f
    return None


def _combine(base, tool, raised, label):
    d = _doc()
    if raised:
        o = d.addObject('Part::MultiFuse', 'Raised')
        o.Shapes = [base, tool]
    else:
        o = d.addObject('Part::Cut', 'Feature')
        o.Base, o.Tool = base, tool
    F.set_role(o, 'feature')
    o.Label = label
    _copy_color(base, o)
    _hide(base, tool)
    return o


def _hole_label(size, kind):
    return '%s %s' % (size, F.HOLE_NAMES[kind])


def _text_label(text):
    return 'Text "%s"' % (text if len(text) < 20 else text[:18] + '…')


def _array_label(a):
    # nothing may end in a number: FreeCAD renumbers that on a clash ("Row 3" would become "Row 001")
    if _role(a) == 'polar':
        return '%d in a circle' % a.NumberPolar
    return '%d×%d grid' % (a.NumberX, a.NumberY) if a.NumberY > 1 else '%d in a row' % a.NumberX


def _check_shell(o, base):
    sh = o.Shape
    if 'Invalid' in o.State or sh.isNull() or len(sh.Solids) != 1 or not sh.isValid() or not 0 < sh.Volume < base.Shape.Volume * 0.999:
        return False
    a, b = sh.BoundBox, base.Shape.BoundBox
    return abs(a.XLength - b.XLength) < 0.1 and abs(a.YLength - b.YLength) < 0.1 and abs(a.ZLength - b.ZLength) < 0.1


def _rebuild_shell(o, base):
    d = _doc()
    for join in (2, 0):  # sharp corners first, rounded ones if OpenCascade can't
        o.Join = join
        d.recompute()
        if _check_shell(o, base):
            return
    raise ValueError('could not hollow %s with that wall. Try a thinner wall, or shell before adding fillets and small details.' % base.Label)


def _shell(base, faces, wall):
    d = _doc()
    names = []
    for spec in faces or ['top']:
        n = F.find_face(base, spec)
        if n not in names:
            names.append(n)
    if wall <= 0:
        raise ValueError('the wall thickness must be more than zero')
    o = d.addObject('Part::Thickness', 'Shell')
    F.set_role(o, 'shell')
    o.Faces = (base, names)
    o.Value = -wall
    o.Mode = 0
    _rebuild_shell(o, base)
    _copy_color(base, o)
    _hide(base)
    return o


@mutating
def m_shell(p):
    faces = p.get('faces')
    return {'created': [_shell(_solid(p['obj']), [faces] if isinstance(faces, str) else faces, float(p.get('thickness', 2))).Name]}


@mutating
def m_case(p):
    d = _doc()
    size = [float(v) for v in p.get('size') or (80, 60, 30)]
    box = d.addObject('Part::Box', 'Case')
    box.Length, box.Width, box.Height = size
    _place(box, p)
    d.recompute()
    o = _shell(box, ['top'], float(p.get('thickness', 2)))
    o.Label = 'Case'
    return {'created': [o.Name, box.Name]}


@mutating
def m_hole(p):
    d = _doc()
    base = _solid(p['obj'])
    size = F.size_name(p.get('size', 'M3'))
    kind = str(p.get('type', 'clearance')).lower()
    if kind not in F.HOLE_TYPES:
        raise ValueError('hole type must be one of %s' % ', '.join(F.HOLE_TYPES))
    face = F.find_face(base, p.get('face'))
    through = bool(p.get('through', p.get('depth') is None))
    depth = float(p.get('depth') or 10)
    x, y = float(p.get('x') or 0), float(p.get('y') or 0)
    F.build_hole(base, face, size, kind, through, depth, x, y, simple=True)  # fails early with a plain message
    tool = d.addObject('Part::FeaturePython', 'HoleTool')
    F.HoleTool(tool, base, face, size, kind, through, depth, x, y)
    tool.Label = _hole_label(size, kind)
    o = _combine(base, tool, False, size + ' hole')
    _built(tool, o)
    if base.Shape.Volume - o.Shape.Volume < 1e-3:
        raise ValueError('there is no material to drill there')
    return {'created': [o.Name, tool.Name]}


@mutating
def m_bolt(p):
    d = _doc()
    size = F.size_name(p.get('size', 'M3'))
    head = str(p.get('head', 'hex')).lower()
    if head not in F.HEADS:
        raise ValueError('bolt head must be hex or socket')
    length = float(p.get('length', 10))
    pos = p.get('pos')
    if not pos:
        # beside the model, on the plate
        boxes = [o.Shape.BoundBox for o in _tops()]
        pos = [max(b.XMax for b in boxes) + 12, sum(b.Center.y for b in boxes) / len(boxes), 0] if boxes else [110, 110, 0]
    o = d.addObject('Part::FeaturePython', 'Bolt')
    F.Bolt(o, size, length, head)
    o.Label = '%s bolt' % size
    _place(o, {'pos': pos})
    _built(o)
    return {'created': [o.Name]}


def _repeat_target(p):
    """(solid or feature, what gets repeated, is it a feature cutter)"""
    o = _obj(p['obj'])
    if _role(o) in _HELPERS:
        o = _feature_using(o) or o
    # a hole that other features were built on is still repeated itself; they follow it
    cutter = _role(o) == 'feature' or o.TypeId == 'Part::Cut'
    if not cutter:
        o = _body_of(o)
        cutter = _role(o) == 'feature' or o.TypeId == 'Part::Cut'
    if p.get('what') == 'body' or not cutter:
        if p.get('what') == 'feature':
            raise ValueError('%s has no single feature to repeat; repeat the whole body instead' % o.Label)
        o = _body_of(o)
        if not hasattr(o, 'Shape') or not o.Shape.Solids:
            raise ValueError('%s is not a solid' % o.Label)
        return o, o, False
    return o, _tool_of(o), True


def _set_tool(feat, tool):
    F.set_role(feat, 'feature')
    if feat.TypeId == 'Part::Cut':
        feat.Tool = tool
    else:
        feat.Shapes = [feat.Shapes[0], tool]


def _tool_frame(o):
    """Face centre and normal under a hole or text cutter, or a pattern of one."""
    while _role(o) in ('linear', 'polar', 'mirror'):
        o = _source_of(o)
    if _role(o) not in ('hole', 'text'):
        return None
    base, subs = o.Support
    fr = F.frame(F.face_of(base, subs[0]))
    return fr[0], fr[3]


def _finish_repeat(target, src, new, cutter):
    """Put the pattern or mirror in place; say so if copies ended up doing nothing."""
    if not cutter:
        _copy_color(target, new)
        _hide(src)
        _built(new)
        return {'created': [new.Name]}
    _set_tool(target, new)
    _hide(src, new)
    _built(new, target)
    res = {'created': [target.Name, new.Name]}
    base = _base_of(target).Shape
    if target.TypeId == 'Part::Cut':
        each = base.common(src.Shape).Volume
        if each > 1e-6:
            copies = new.Shape.Volume / max(src.Shape.Volume, 1e-9)
            if base.Volume - target.Shape.Volume < each * copies * 0.97:
                res['warn'] = 'Some copies miss the part or overlap each other. Check the spacing.'
    elif len(target.Shape.Solids) > len(base.Solids):
        raise ValueError('some copies would float off the part; use a smaller spacing or count')
    return res


@mutating
def m_pattern(p):
    from draftmake.make_array import make_array  # Draft takes a few seconds to load
    kind = str(p.get('type', 'linear')).lower()
    if kind not in ('linear', 'polar'):
        raise ValueError('pattern type must be linear or polar')
    target, src, cutter = _repeat_target(p)
    box = src.Shape.BoundBox
    V = FreeCAD.Vector
    count = int(p.get('count', 3 if kind == 'linear' else 6))
    if kind == 'linear':
        count2 = int(p.get('count2', 1))
        if count < 1 or count2 < 1 or not 2 <= count * count2 <= 200:
            raise ValueError('a pattern needs 2 to 200 copies in all')
        k = str(p.get('dir', 'x')).lower()
        k2 = str(p.get('dir2', 'y' if k != 'y' else 'x')).lower()
        if k not in _AXES or k2 not in _AXES:
            raise ValueError('pattern direction must be x, y or z')
        extent = {'x': box.XLength, 'y': box.YLength, 'z': box.ZLength}
        step = float(p.get('spacing') or extent[k] + 5)
        step2 = float(p.get('spacing2') or extent[k2] + 5)
        a = make_array(src, _AXES[k] * step, _AXES[k2] * step2, V(0, 0, 0), count, count2, 1, use_link=False)
    else:
        if not 2 <= count <= 200:
            raise ValueError('a circle needs 2 to 200 copies')
        fr = _tool_frame(src) if cutter else None
        c = p.get('center')
        axis = p.get('axis')
        axis = _AXES[str(axis).lower()] if axis else (fr[1] if fr else V(0, 0, 1))
        angle = float(p.get('angle', 360))
        if not c and not cutter:
            # a whole part has no natural middle to turn about: lay the copies on a ring beside where it is
            side = V(1, 0, 0) if abs(axis.x) < 0.9 else V(0, 1, 0)
            side = (side - axis * side.dot(axis)).normalize()
            width = math.hypot(*[size for size, a in zip((box.XLength, box.YLength, box.ZLength), axis) if abs(a) < 0.5])
            step = math.radians(abs(angle) / (count if abs(angle) == 360 else count - 1))
            center = box.Center + side * ((width + 5) / (2 * max(math.sin(min(step, math.pi) / 2), 0.01)))
        else:
            center = V(*[float(v) for v in c]) if c else (fr[0] if fr else _base_of(target).Shape.BoundBox.Center if cutter else box.Center)
        r = box.Center - center
        if (r - axis * r.dot(axis)).Length < 0.01:
            raise ValueError('it sits on the centre of the circle, so every copy would land on itself. Move it off the middle (X / Y) or choose another centre.')
        a = make_array(src, center, angle, count, use_link=False)
        a.Axis = axis
    F.set_role(a, kind)
    a.Fuse = True
    a.Label = _array_label(a)
    return _finish_repeat(target, src, a, cutter)


@mutating
def m_mirror(p):
    d = _doc()
    target, src, cutter = _repeat_target(p)
    plane = str(p.get('plane', 'yz')).lower()
    k = {'yz': 'x', 'xz': 'y', 'xy': 'z'}.get(plane, plane)
    if k not in _AXES:
        raise ValueError('mirror plane must be YZ (left/right), XZ (front/back) or XY (up/down)')
    n = _AXES[k]
    keep = bool(p.get('keep', True))
    ref = (_base_of(target) if cutter else src).Shape.BoundBox
    lo, hi = {'x': (ref.XMin, ref.XMax), 'y': (ref.YMin, ref.YMax), 'z': (ref.ZMin, ref.ZMax)}[k]
    at = p.get('at')
    if at is None or at == '':
        at = 'max' if keep and not cutter else 'center'
    at = {'center': (lo + hi) / 2, 'middle': (lo + hi) / 2, 'min': lo, 'max': hi}.get(at, at)
    at = float(at)
    if keep and cutter and abs(src.Shape.BoundBox.Center.dot(n) - at) < 0.01:
        raise ValueError('it sits on the mirror plane, so the copy would land on itself. Move it off the middle or pick another plane.')
    m = d.addObject('Part::Mirroring', 'MirrorCopy')
    m.Source = src
    m.Normal = n
    m.Base = n * at
    new = m
    if keep:
        F.set_role(m, 'mirrorcopy')
        m.Label = 'Mirrored copy'
        new = d.addObject('Part::MultiFuse', 'Mirror')
        new.Shapes = [src, m]
        _hide(m)
    F.set_role(new, 'mirror')
    new.Label = 'Mirror'
    return _finish_repeat(target, src, new, cutter)


@mutating
def m_text(p):
    d = _doc()
    base = _solid(p['obj'])
    face = F.find_face(base, p.get('face'))
    text = str(p.get('text') or '')
    size = float(p.get('size', 8))
    raised = bool(p.get('raised', False))
    depth = float(p.get('depth') or (0.8 if raised else 0.6))
    x, y, angle = float(p.get('x') or 0), float(p.get('y') or 0), float(p.get('angle') or 0)
    font = F.font_path(p.get('font'))
    F.build_text(base, face, text, size, depth, raised, x, y, angle, font)
    tool = d.addObject('Part::FeaturePython', 'TextTool')
    F.TextTool(tool, base, face, text, size, depth, raised, x, y, angle, font)
    tool.Label = _text_label(text)
    o = _combine(base, tool, raised, ('Raised ' if raised else 'Engraved ') + 'text')
    _built(tool, o)
    if raised and len(o.Shape.Solids) > len(base.Shape.Solids):
        raise ValueError('part of the text would float above a hole or gap; move it')
    if abs(o.Shape.Volume - base.Shape.Volume) < 1e-3:
        raise ValueError('there is no material under the text')
    return {'created': [o.Name, tool.Name]}


def _outline(s, closed=True):
    if not _is_sketch(s):
        raise ValueError('%s is not a sketch' % s.Label)
    wires = s.Shape.Wires
    if closed and (len(wires) != 1 or not wires[0].isClosed()):
        raise ValueError('%s must be one closed outline' % s.Label)
    return wires


def _check_solid(o, msg):
    _doc().recompute()
    if 'Invalid' in o.State or o.Shape.isNull() or not o.Shape.Solids or not o.Shape.isValid() or o.Shape.Volume < 1e-3:
        raise ValueError(msg)


@mutating
def m_loft(p):
    d = _doc()
    sketches = [_obj(n) for n in p.get('sketches') or []]
    if len(sketches) < 2 or len({s.Name for s in sketches}) < len(sketches):
        raise ValueError('a loft needs two or more different sketches')
    for s in sketches:
        _outline(s)
    o = d.addObject('Part::Loft', 'Loft')
    F.set_role(o, 'loft')
    o.Sections = sketches
    o.Solid = True
    o.Ruled = bool(p.get('ruled', False))
    _check_solid(o, 'could not loft these sketches. Draw them at different heights (set an offset when starting a sketch), bottom to top.')
    _hide(*sketches)
    return {'created': [o.Name]}


def _at_path_start(profile, path, edges):
    """Hold the profile square to the start of the path, unless it is there already."""
    d = _doc()
    ends = {}
    for i, e in enumerate(path.Shape.Edges):
        for t, v in ((0.0, e.Vertexes[0]), (1.0, e.Vertexes[-1])):
            key = tuple(round(c, 4) for c in v.Point)
            ends.setdefault(key, []).append((i, t, v.Point))
    free = [v[0] for v in ends.values() if len(v) == 1] or [ends[min(ends)][0]]
    centre = profile.Shape.BoundBox.Center
    i, t, start = min(free, key=lambda f: (f[2] - centre).Length)
    e = path.Shape.Edges[i]
    tangent = e.tangentAt(e.FirstParameter if t == 0 else e.LastParameter)
    nrm = profile.Placement.Rotation.multVec(FreeCAD.Vector(0, 0, 1))
    if (centre - start).Length < 0.01 and abs(nrm.dot(tangent)) > 0.99:
        return
    local = profile.Placement.inverse().multVec(centre)
    profile.AttachmentSupport = [(path, ('Edge%d' % (i + 1),))]
    profile.MapMode = 'NormalToEdge'
    profile.MapPathParameter = t
    profile.AttachmentOffset = FreeCAD.Placement(local * -1, FreeCAD.Rotation())
    d.recompute()


@mutating
def m_sweep(p):
    d = _doc()
    profile, path = _obj(p['profile']), _obj(p['path'])
    if profile.Name == path.Name:
        raise ValueError('pick two different sketches: the cross-section and the path')
    _outline(profile)
    _outline(path, closed=False)
    chains = Part.sortEdges(path.Shape.Edges)
    if len(chains) != 1:
        raise ValueError('the path sketch must be one connected line')
    edges = []
    for c in chains[0]:
        edges.append(next('Edge%d' % (i + 1) for i, e in enumerate(path.Shape.Edges) if e.isSame(c) or (e.CenterOfMass - c.CenterOfMass).Length < 1e-6))
    if p.get('move', True) and not _attach_info(profile):
        _at_path_start(profile, path, edges)
    o = d.addObject('Part::Sweep', 'Sweep')
    F.set_role(o, 'sweep')
    o.Sections = [profile]
    o.Spine = (path, edges)
    o.Solid = True
    o.Frenet = False
    o.Transition = 'Right corner'
    _check_solid(o, 'could not sweep this shape along that path. Make the cross-section smaller than the tightest bend.')
    _hide(profile, path)
    return {'created': [o.Name]}


def m_fonts(_):
    default = os.path.splitext(os.path.basename(F.default_font()))[0]
    return {'fonts': F.font_names(), 'default': default}


def _mesh_of(shape, tol=0.1):
    v, f = shape.tessellate(tol)
    return {'vertices': [c for pt in v for c in (round(pt.x, 4), round(pt.y, 4), round(pt.z, 4))], 'triangles': [i for t in f for i in t]}


def m_face_at(p):
    """The face under a point on a body: what the user tapped. `face` asks about a known face instead."""
    o = _obj(p['obj'])
    pt = FreeCAD.Vector(*[float(c) for c in p['point']]) if p.get('point') else None
    name = p.get('face') and F.find_face(o, p['face'])
    if not name:
        nrm = FreeCAD.Vector(*p['normal']) if p.get('normal') else None
        best = None
        vertex = Part.Vertex(pt)
        for i, f in enumerate(o.Shape.Faces):
            bb = f.BoundBox
            bb.enlarge(1)
            if not bb.isInside(pt):
                continue
            dist = f.distToShape(vertex)[0]
            if nrm is not None and dist < 1:
                u, v = f.Surface.parameter(pt)
                dist += max(0, 1 - f.normalAt(u, v).dot(nrm))
            if best is None or dist < best[0]:
                best = (dist, 'Face%d' % (i + 1))
        if not best:
            raise ValueError('no face there')
        name = best[1]
    f = o.Shape.getElement(name)
    out = {'obj': o.Name, 'label': o.Label, 'face': name, 'planar': f.Surface.TypeId == 'Part::GeomPlane', **_mesh_of(f)}
    if out['planar']:
        c, x, y, n = F.frame(f)
        w, h = F.face_size(f)
        out.update(c=list(c), x=list(x), y=list(y), n=list(n), w=w, h=h)
        if pt is not None:
            out.update(u=(pt - c).dot(x), v=(pt - c).dot(y))
    return out


def m_preview(p):
    """The hole or text a dialog is about to make, without touching the document."""
    o = _obj(p['obj'])
    face = F.find_face(o, p.get('face'))
    x, y = float(p.get('x') or 0), float(p.get('y') or 0)
    if p.get('kind') == 'text':
        raised = bool(p.get('raised'))
        sh = F.build_text(o, face, str(p.get('text') or ''), float(p.get('size', 8)), float(p.get('depth') or 0.6), raised, x, y, float(p.get('angle') or 0), p.get('font'))
    else:
        sh = F.build_hole(o, face, F.size_name(p.get('size', 'M3')), p.get('type', 'clearance'), bool(p.get('through', True)), float(p.get('depth') or 10), x, y, simple=True)
    return _mesh_of(sh)


# --- editing and removing features ---
def _pp(type_, value, label=None, choices=None, names=None):
    d = {'type': type_, 'value': value}
    if label:
        d['label'] = label
    if choices:
        d['choices'] = choices
    if names:
        d['names'] = names
    return d


def _axis_key(v):
    return max('xyz', key=lambda k: abs(getattr(v, k)))


def _feature_props(o):
    role = _role(o)
    L, D, B, I, A = 'App::PropertyLength', 'App::PropertyDistance', 'App::PropertyBool', 'App::PropertyInteger', 'App::PropertyAngle'
    out = {}
    if role == 'feature':
        tool = _tool_of(o)
        return {'Tool.' + k: v for k, v in _feature_props(tool).items()} if _role(tool) else {}
    if role == 'hole':
        out = {'Size': _pp('enum', o.Size, choices=list(F.SIZES)),
               'Type': _pp('enum', o.Type, 'Kind', F.HOLE_TYPES, ['Clearance', 'Tapping', 'Counterbore', 'Countersink', 'Printed thread']),
               'Through': _pp(B, o.Through, 'Through all'), 'Depth': _pp(L, o.Depth.Value),
               'X': _pp(D, o.X.Value, 'X from middle'), 'Y': _pp(D, o.Y.Value, 'Y from middle')}
    elif role == 'text':
        current = os.path.splitext(os.path.basename(o.Font))[0]
        fonts = F.font_names()
        fonts = fonts if current in fonts else [current] + fonts
        out = {'Text': _pp('string', o.Text), 'Size': _pp(L, o.Size.Value, 'Letter height'), 'Depth': _pp(L, o.Depth.Value),
               'Raised': _pp(B, o.Raised, 'Raised (off: engraved)'), 'X': _pp(D, o.X.Value, 'X from middle'), 'Y': _pp(D, o.Y.Value, 'Y from middle'),
               'Angle': _pp(A, o.Angle.Value), 'Font': _pp('enum', os.path.splitext(os.path.basename(o.Font))[0], choices=fonts)}
    elif role == 'bolt':
        out = {'Size': _pp('enum', o.Size, choices=list(F.SIZES)), 'Head': _pp('enum', o.Head, choices=F.HEADS, names=['Hex', 'Socket (Allen)']),
               'Length': _pp(L, o.Length.Value)}
        for k in 'xyz':
            out['Placement.' + k] = {'type': 'placement', 'value': round(getattr(o.Placement.Base, k), 6)}
    elif role == 'linear':
        for suffix, vec, num in (('', o.IntervalX, o.NumberX), ('2', o.IntervalY, o.NumberY)):
            out['Count' + suffix] = _pp(I, num, 'Count' + (' (2nd way)' if suffix else ''))
            if suffix and num < 2:
                continue
            k = _axis_key(vec)
            out['Spacing' + suffix] = _pp(D, getattr(vec, k), 'Spacing' + (' 2' if suffix else ''))
            out['Direction' + suffix] = _pp('enum', k, 'Direction' + (' 2' if suffix else ''), ['x', 'y', 'z'], ['X', 'Y', 'Z'])
    elif role == 'polar':
        out = {'Count': _pp(I, o.NumberPolar), 'Angle': _pp(A, o.Angle.Value, 'Over angle')}
        for k in 'xyz':
            if abs(getattr(o.Axis, k)) < 0.99:
                out['Centre' + k.upper()] = _pp(D, round(getattr(o.Center, k), 6), 'Centre ' + k.upper())
    elif role in ('mirror', 'mirrorcopy'):
        m = o if o.TypeId == 'Part::Mirroring' else o.Shapes[1]
        k = _axis_key(m.Normal)
        out = {'Plane': _pp('enum', k, 'Mirror', ['x', 'y', 'z'], [_PLANE_NAMES[c] for c in 'xyz']),
               'At': _pp(D, round(getattr(m.Base, k), 6), 'Mirror at ' + k.upper())}
    elif role == 'shell':
        out = {'Wall': _pp(L, -_val(o.Value), 'Wall thickness'), 'Faces': {'type': 'faces', 'value': list(o.Faces[1]), 'obj': o.Faces[0].Name}}
    elif role == 'loft':
        out = {'Ruled': _pp(B, o.Ruled, 'Straight sides')}
    elif role == 'sweep':
        out = {'Frenet': _pp(B, o.Frenet, 'Twist with the path')}
    for v in out.values():
        v.setdefault('group', o.Label)
    if role in ('linear', 'polar', 'mirror'):
        src = _source_of(o)
        if _role(src):
            out.update(('Src.' + k, v) for k, v in _feature_props(src).items())
    return out


def _relabel(o, old, new):
    # FreeCAD appends 001, 002... to repeated labels
    if o is not None and (o.Label == old or o.Label[:-3] == old and o.Label[-3:].isdigit()):
        o.Label = new


def _set_feature(o, prop, value):
    d = _doc()
    role = _role(o)
    if role == 'feature':
        raise ValueError('%s has no %s' % (o.Label, prop))
    if role == 'hole' and prop in ('Size', 'Type', 'Through', 'Depth', 'X', 'Y'):
        old = _hole_label(o.Size, o.Type), o.Size + ' hole'
        if prop == 'Size':
            o.Size = F.size_name(value)
        elif prop == 'Type':
            o.Type = str(value).lower()
        elif prop == 'Through':
            o.Through = bool(value)
        else:
            setattr(o, prop, float(value))
            if prop == 'Depth':
                o.Through = False
        _relabel(o, old[0], _hole_label(o.Size, o.Type))
        _relabel(_feature_using(o), old[1], o.Size + ' hole')
    elif role == 'text' and prop == 'Raised':
        feat = _feature_using(o)
        if bool(value) == o.Raised:
            return
        if not feat or _tool_of(feat) != o and _role(_tool_of(feat)) not in _HELPERS:
            raise ValueError('cannot switch this text')
        o.Raised = bool(value)
        base, tool = _base_of(feat), _tool_of(feat)
        label = feat.Label
        new = _combine(base, tool, bool(value), label)
        _copy_color(feat, new)
        _relabel(new, ('Engraved' if value else 'Raised') + ' text', ('Raised' if value else 'Engraved') + ' text')
        new.Visibility = feat.Visibility
        d.recompute()
        _relink(feat, new)
        d.removeObject(feat.Name)
        return new
    elif role == 'text' and prop in ('Text', 'Size', 'Depth', 'X', 'Y', 'Angle', 'Font'):
        old = _text_label(o.Text)
        if prop == 'Text':
            o.Text = str(value)
        elif prop == 'Font':
            o.Font = F.font_path(str(value))
        else:
            setattr(o, prop, float(value))
        _relabel(o, old, _text_label(o.Text))
    elif role == 'bolt' and prop in ('Size', 'Head', 'Length'):
        old = '%s bolt' % o.Size
        setattr(o, prop, F.size_name(value) if prop == 'Size' else str(value).lower() if prop == 'Head' else float(value))
        _relabel(o, old, '%s bolt' % o.Size)
    elif role == 'linear' and prop.rstrip('2') in ('Count', 'Spacing', 'Direction'):
        old = _array_label(o)
        name, second = prop.rstrip('2'), prop.endswith('2')
        ivl = 'IntervalY' if second else 'IntervalX'
        vec = getattr(o, ivl)
        k = _axis_key(vec)
        if name == 'Count':
            n = int(value)
            total = n * (o.NumberX if second else o.NumberY)
            if n < 1 or not 2 <= total <= 200:
                raise ValueError('a pattern needs 2 to 200 copies in all')
            if second and vec.Length < 1e-6:
                box = o.Base.Shape.BoundBox
                o.IntervalY = _AXES['y'] * (box.YLength + 5)
            setattr(o, 'NumberY' if second else 'NumberX', n)
        elif name == 'Spacing':
            if not float(value):
                raise ValueError('the spacing cannot be zero')
            setattr(o, ivl, _AXES[k] * float(value))
        else:
            setattr(o, ivl, _AXES[str(value)] * getattr(vec, k))
        _relabel(o, old, _array_label(o))
    elif role == 'polar' and prop in ('Count', 'Angle', 'CentreX', 'CentreY', 'CentreZ'):
        old = _array_label(o)
        if prop == 'Count':
            if not 2 <= int(value) <= 200:
                raise ValueError('a circle needs 2 to 200 copies')
            o.NumberPolar = int(value)
        elif prop == 'Angle':
            o.Angle = float(value)
        else:
            c = FreeCAD.Vector(o.Center)
            setattr(c, prop[-1].lower(), float(value))
            o.Center = c
        _relabel(o, old, _array_label(o))
    elif role in ('mirror', 'mirrorcopy') and prop in ('At', 'Plane'):
        m = o if o.TypeId == 'Part::Mirroring' else o.Shapes[1]
        if prop == 'At':
            m.Base = _AXES[_axis_key(m.Normal)] * float(value)
        else:
            k = str(value)
            box = (_feature_using(o) or o).Shape.BoundBox
            m.Normal = _AXES[k]
            m.Base = _AXES[k] * getattr(box.Center, k)
    elif role == 'shell' and prop in ('Wall', 'Faces'):
        base = o.Faces[0]
        if prop == 'Wall':
            if float(value) <= 0:
                raise ValueError('the wall thickness must be more than zero')
            o.Value = -float(value)
        else:
            names = [F.find_face(base, f) for f in value]
            if not names:
                raise ValueError('pick at least one face to open')
            o.Faces = (base, names)
        _rebuild_shell(o, base)
    elif role in ('loft', 'sweep') and prop in ('Ruled', 'Frenet'):
        setattr(o, prop, bool(value))
    else:
        raise ValueError('%s has no %s' % (o.Label, prop))


def _rematch(old, new, name):
    """The face or edge of `new` that sits where `name` sits on `old`."""
    el = old.Shape.getElement(name)
    fail = ValueError('something else is built on a face that would disappear; delete that first')
    if name.startswith('Face'):
        best = None
        planar = el.Surface.TypeId == 'Part::GeomPlane'
        for i, f in enumerate(new.Shape.Faces):
            if f.Surface.TypeId != el.Surface.TypeId:
                continue
            if planar:
                n = F.normal(el)
                if F.normal(f).dot(n) < 0.999 or abs((f.CenterOfMass - el.CenterOfMass).dot(n)) > 1e-4:
                    continue
            dist = f.distToShape(Part.Vertex(el.CenterOfMass))[0] + (f.CenterOfMass - el.CenterOfMass).Length * 1e-4
            if best is None or dist < best[0]:
                best = (dist, 'Face%d' % (i + 1))
        if best and (planar or best[0] < 1):
            return best[1]
        raise fail
    mid = el.valueAt((el.FirstParameter + el.LastParameter) / 2)
    for i, e in enumerate(new.Shape.Edges):
        if e.distToShape(Part.Vertex(mid))[0] < 1e-4:
            return 'Edge%d' % (i + 1)
    raise fail


def _relink(old, new):
    for c in {c.Name: c for c in old.InList if not _datum(c)}.values():
        if c.TypeId in ('Part::Fillet', 'Part::Chamfer') and c.Base == old:
            edges = [(int(_rematch(old, new, 'Edge%d' % e[0])[4:]), e[1], e[2]) for e in c.Edges]
            c.Base = new
            c.Edges = edges
        for n in c.PropertiesList:
            t = c.getTypeIdOfProperty(n)
            if t not in ('App::PropertyLink', 'App::PropertyLinkList', 'App::PropertyLinkSub', 'App::PropertyLinkSubList'):
                continue
            v = getattr(c, n)
            if t == 'App::PropertyLink' and v == old:
                setattr(c, n, new)
            elif t == 'App::PropertyLinkList' and old in v:
                setattr(c, n, [new if x == old else x for x in v])
            elif t == 'App::PropertyLinkSub' and v and v[0] == old:
                setattr(c, n, (new, [_rematch(old, new, s) if s else s for s in v[1]]))
            elif t == 'App::PropertyLinkSubList' and any(x == old for x, _ in v):
                setattr(c, n, [(new, tuple(_rematch(old, new, s) if s else s for s in subs)) if x == old else (x, subs) for x, subs in v])
        if old in c.OutList:
            raise ValueError('%s is built on it; delete that first' % c.Label)


def _remove_helpers(o):
    """Delete an unused cutter or pattern, and what it was made from if that is one too."""
    if o.InList:
        return
    if _role(o) not in _HELPERS:
        o.Visibility = True
        return
    kids = [k.Name for k in o.OutList]
    d = _doc()
    d.removeObject(o.Name)
    for n in kids:
        k = d.getObject(n)
        if k is not None and _role(k) in _HELPERS:
            _remove_helpers(k)


def _unstack(o, base):
    d = _doc()
    helpers = [x.Name for x in o.OutList if x != base]
    _relink(o, base)
    d.removeObject(o.Name)
    for n in helpers:
        h = d.getObject(n)
        if h is not None:
            _remove_helpers(h)
    if not _consumed(base):
        base.Visibility = True


def _is_cutter(o):
    while _role(o) in ('linear', 'polar', 'mirror', 'mirrorcopy'):
        o = _source_of(o)
    return _role(o) in ('hole', 'text')


def _delete_feature(o):
    role = _role(o)
    if role in ('hole', 'text'):
        f = _feature_using(o)
        if not f:
            return False
        _unstack(f, _base_of(f))
    elif role == 'mirrorcopy':
        wraps = [c for c in o.InList if _role(c) == 'mirror']
        return bool(wraps) and _delete_feature(wraps[0])
    elif role == 'feature':
        _unstack(o, _base_of(o))
    elif role == 'shell':
        _unstack(o, o.Faces[0])
    elif role in ('linear', 'polar', 'mirror'):
        src = _source_of(o)
        _unstack(o, src)
    else:
        return False
    return True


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
    if fcstd:
        j3d_safety.check(p['path'])
    d = FreeCAD.openDocument(p['path'], True) if fcstd else FreeCAD.newDocument('tomesh', hidden=True)
    try:
        if not fcstd:
            if p['path'].lower().endswith(PART_READS):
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
    out = [o for o in d.Objects if hasattr(o, 'Shape') and not _datum(o) and not o.Shape.isNull() and not _consumed(o)
           and o.TypeId not in ('Sketcher::SketchObject',) and getattr(o, 'Visibility', True)]
    # everything hidden: fall back to the solids that nothing consumes, not their cutters and inputs too
    return out or [o for o in d.Objects if hasattr(o, 'Shape') and not _datum(o) and not _consumed(o) and not o.Shape.isNull() and o.Shape.Solids]


def _body(o, tol):
    shape = o.Shape
    # the quick bounding box is far too big around spline surfaces (threads, lofts)
    round_ = ('Part::GeomPlane', 'Part::GeomCylinder', 'Part::GeomCone', 'Part::GeomSphere', 'Part::GeomToroid')
    bb = shape.BoundBox if all(f.Surface.TypeId in round_ for f in shape.Faces) else shape.optimalBoundingBox()
    sig = '%s|%s|%s' % (shape.hashCode(), tol, o.Placement)
    b = {'name': o.Name, 'label': o.Label, 'sig': sig, 'volume': shape.Volume if shape.Solids else 0,
         'bbox': [bb.XMin, bb.YMin, bb.ZMin, bb.XMax, bb.YMax, bb.ZMax], 'sketch': o.TypeId == 'Sketcher::SketchObject', 'pieces': len(shape.Solids)}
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


# measure, mates, drawings and stress test live in their own file; it adds its m_* methods here
if os.environ.get('J3D_FORGE'):
    _path = os.path.join(os.environ['J3D_FORGE'], 'j3d_analysis.py')
    exec(compile(open(_path, encoding='utf-8').read(), _path, 'exec'))

METHODS = {k[2:]: v for k, v in globals().items() if k.startswith('m_')}


def _keep_sound(d):
    """FreeCAD's merging of flat faces ("Refine") can wreck a good solid: switched off wherever it has."""
    wrecked = [o for o in d.Objects if getattr(o, 'Refine', False) and not o.Shape.isNull() and not o.Shape.isValid()]
    for o in wrecked:
        o.Refine = False
    if wrecked:
        d.recompute()


def _apply(d, name, p, strict):
    """Runs one change and checks what came out."""
    broken = {o.Name for o in d.Objects if 'Invalid' in o.State} if strict else None
    res = METHODS[name](p)
    d.recompute()
    _keep_sound(d)
    if strict:
        for o in d.Objects:
            if 'Invalid' in o.State and o.Name not in broken:
                raise ValueError(_why(o))
    # a feature that failed to build would hide its inputs and show nothing (a sketch itself may be
    # saved with conflicting constraints, to be sorted out later)
    if name in ('fillet', 'boolean', 'extrude', 'sketch'):
        for n in res['created'][1:] if name == 'sketch' else res['created']:
            o = d.getObject(n)
            if 'Invalid' in o.State:
                raise ValueError(o.getStatusString())
    return res


def _dispatch(name, p):
    if name not in METHODS:
        raise ValueError('unknown method %r' % name)
    grouped = p.get('grouped')
    # a step of a group that has ended (another edit, undo, another document) must not go in on its own
    if grouped and p.get('group') and (_group is None or _group['id'] != p['group']):
        raise ValueError('the document was changed or replaced meanwhile')
    # anything from outside a group (the user clicking meanwhile, undo) finishes it first
    if not grouped and (name in MUTATING or name in ('undo', 'redo', 'begin')):
        _end_group()
    if name not in MUTATING:
        return METHODS[name](p)
    global _rev
    d = _doc()
    g = _group if _group is not None and _group['doc'] is d else None
    # a feature edit that stops another feature building is refused rather than left broken
    strict = p.get('strict') or name in FEATURE_METHODS or name == 'set' and d.getObject(str(p.get('obj'))) is not None and bool(_role(d.getObject(p['obj'])))
    if not g:
        d.openTransaction(name)
    try:
        res = _apply(d, name, p, strict)
    except Exception:
        if g:
            # the caller may carry on without this step, so all of it goes
            _redo_group(d, g)
        else:
            d.abortTransaction()
            d.recompute()
        raise
    if g:
        g['done'].append((name, p))
        # a script that committed the group's transaction must not leave the later steps outside it
        if not d.HasPendingTransaction:
            d.openTransaction(_group_name(g['id']))
    else:
        # a call that changed nothing (a script that only reads) adds no undo step, so it isn't counted
        changed = d.HasPendingTransaction
        d.commitTransaction()
        if changed:
            _rev += 1
    if p.get('state', True):
        res['state'] = m_state({'have': p.get('have'), 'check': True})
        res['ok'] = not res['state']['errors']
    return res


# A group makes many changes one undo step: FreeCAD keeps only 20 steps, too few to take back a long AI edit one by one.
# Only a caller that knows its id can add to it, end it or take it back.
_group = None


def _group_name(gid):
    return 'AI edit %s' % gid


def _end_group():
    """Commits the open group, if any; True if it changed something."""
    global _group, _rev
    g, _group = _group, None  # forgotten first, so a failure here can't leave every later call stuck on it
    if g is None:
        return False
    try:
        changed = g['doc'].HasPendingTransaction
        g['doc'].commitTransaction()
    except ReferenceError:  # a script closed the document
        return False
    if changed:
        _rev += 1
    return changed


def _take_back(d, g):
    """Undoes everything the open group has done."""
    d.abortTransaction()
    while _group_name(g['id']) in d.UndoNames:  # a script committed part of it
        d.undo()
    d.recompute()


def _redo_group(d, g):
    """A step of the group failed: take the whole group back and run the steps that had worked again, so
    nothing of the failed one (a changed value, a moved link) is left behind."""
    global _group
    _take_back(d, g)
    d.openTransaction(_group_name(g['id']))
    try:
        for name, p in g['done']:
            _apply(d, name, p, False)
    except Exception as e:
        _take_back(d, g)
        _group = None
        raise ValueError('the whole edit was taken back, because an earlier step would not run again: %s' % e)


def m_begin(p):
    global _group
    d = _doc()
    _group = {'doc': d, 'id': uuid.uuid4().hex[:8], 'done': []}
    d.openTransaction(_group_name(_group['id']))
    return {'group': _group['id']}


def m_end(p):
    ours = _group is not None and p.get('group') in (None, _group['id'])
    changed = ours and _end_group()
    return {'open': ours, 'changed': bool(changed), 'state': m_state({'have': p.get('have'), 'check': True})}


def m_abort(p):
    global _group
    if _group is not None and p.get('group') in (None, _group['id']):
        g, _group = _group, None
        _take_back(g['doc'], g)
    return {'state': m_state({'have': p.get('have'), 'check': True})}


def m_revert(p):
    """Takes one AI edit back, unless something else has happened to the document since."""
    global _group, _rev
    d, done = _doc(), False
    name = _group_name(p.get('group'))
    if _group is not None:
        if _group['id'] == p.get('group'):
            g, _group = _group, None
            _take_back(g['doc'], g)
            done = True
    elif d.UndoNames and d.UndoNames[0] == name:
        while name in d.UndoNames:
            d.undo()
        d.recompute()
        _rev -= 1
        done = True
    return {'reverted': done, 'state': m_state({'have': p.get('have'), 'check': True})}


METHODS.update(begin=m_begin, end=m_end, abort=m_abort, revert=m_revert)


def _watch_server():
    # the app kills FreeCAD's process group when it quits; if it is killed outright, a busy script must not run on
    pid = int(os.environ.get('J3D_SERVER_PID') or 0)
    if not pid or os.name == 'nt':
        return

    def watch():
        while True:
            time.sleep(2)
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                os._exit(1)
            except OSError:
                pass
    threading.Thread(target=watch, daemon=True).start()


def serve():
    _watch_server()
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
