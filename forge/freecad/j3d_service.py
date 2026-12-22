# J3D service for FreeCAD: newline-delimited JSON requests on stdin, one JSON reply per line on stdout.
# Run inside the real FreeCAD (modded build or AppImage):
#   freecadcmd -c "exec(open('j3d_service.py').read())"
# The merged app keeps one of these alive and drives the live document through it.
import base64
import json
import os
import struct
import sys
import traceback

import FreeCAD
import Part

# FreeCAD logs to fd 1; keep the real stdout for replies and send everything else to stderr.
_out = os.fdopen(os.dup(1), 'w', buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

doc = None
EDITABLE = ('App::PropertyLength', 'App::PropertyDistance', 'App::PropertyFloat', 'App::PropertyInteger',
            'App::PropertyAngle', 'App::PropertyBool', 'App::PropertyString', 'App::PropertyQuantity')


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


def m_new(p):
    global doc, _rev
    _rev = 0
    doc = FreeCAD.newDocument(p.get('name', 'J3D'))
    doc.UndoMode = 1
    return {'doc': doc.Name}


def m_open(p):
    global doc, _rev
    _rev = 0
    doc = FreeCAD.openDocument(p['path'])
    doc.UndoMode = 1
    return {'doc': doc.Name, 'objects': len(doc.Objects)}


def m_import(p):
    # STEP/IGES/BREP/STL into the live document as new objects
    import Import
    d = _doc()
    d.openTransaction('import')
    before = {o.Name for o in d.Objects}
    ext = os.path.splitext(p['path'])[1].lower()
    if ext in ('.stl', '.obj', '.3mf'):
        import Mesh
        m = Mesh.Mesh(p['path'])
        sh = Part.Shape()
        sh.makeShapeFromMesh(m.Topology, 0.05)
        o = d.addObject('Part::Feature', os.path.splitext(os.path.basename(p['path']))[0])
        o.Shape = Part.makeSolid(sh)
    else:
        Import.insert(p['path'], d.Name)
    d.recompute()
    d.commitTransaction()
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
MUTATING = set()


def mutating(fn):
    MUTATING.add(fn.__name__[2:])
    return fn


def _is_prim(o):
    return not o.OutList and o.TypeId.startswith('Part::')


def _pseudo(o):
    # derived, user-editable values that FreeCAD keeps in compound properties
    out = {}
    if o.TypeId == 'Sketcher::SketchObject':
        for c in o.Constraints:
            if c.Name and c.Type in ('Distance', 'DistanceX', 'DistanceY', 'Radius', 'Diameter', 'Angle'):
                out['Constraints.' + c.Name] = {'type': 'sketch.datum', 'value': c.Value}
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
        objs.append({
            'name': o.Name, 'label': o.Label, 'type': o.TypeId,
            'parents': [p.Name for p in o.InList], 'children': [c.Name for c in o.OutList],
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


@mutating
def m_sketch(p):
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


@mutating
def m_extrude(p):
    d = _doc()
    s = _obj(p['sketch'])
    mode = p.get('mode', 'pad')
    if mode == 'revolve':
        o = d.addObject('Part::Revolution', p.get('name') or 'Revolve')
        o.Source = s
        o.Axis = FreeCAD.Vector(*[float(c) for c in p.get('axis', (0, 1, 0))])
        o.Base = FreeCAD.Vector(0, 0, 0)
        o.Angle = float(p.get('angle', 360))
        o.Solid = True
    else:
        o = d.addObject('Part::Extrusion', p.get('name') or ('Pocket' if mode == 'pocket' else 'Pad'))
        o.Base = s
        o.DirMode = 'Normal'
        o.LengthFwd = float(p.get('length', 10))
        o.LengthRev = float(p.get('reverse', 0))
        o.Solid = True
    s.Visibility = False
    created = [o.Name]
    if mode == 'pocket' or p.get('cut_from'):
        tgt = _obj(p['cut_from'])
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
    exec(p['code'], env)
    return {'result': env.get('result'), 'created': [o.Name for o in d.Objects if o.Name not in before]}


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


def _tops():
    # visible leaf bodies: objects with a shape that nothing else consumes
    d = _doc()
    out = [o for o in d.Objects if hasattr(o, 'Shape') and not o.Shape.isNull() and not o.InList
           and o.TypeId not in ('Sketcher::SketchObject',) and getattr(o, 'Visibility', True)]
    return out or [o for o in d.Objects if hasattr(o, 'Shape') and not o.Shape.isNull() and o.Shape.Solids]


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
        if not hasattr(o, 'Shape') or o.Shape.isNull():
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
    d = _doc()
    d.openTransaction(name)
    try:
        res = fn(p)
        d.recompute()
    except Exception:
        d.abortTransaction()
        d.recompute()
        raise
    d.commitTransaction()
    global _rev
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
        _out.write(json.dumps(res) + '\n')


serve()
