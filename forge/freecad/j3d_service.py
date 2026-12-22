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


def m_new(p):
    global doc
    doc = FreeCAD.newDocument(p.get('name', 'J3D'))
    return {'doc': doc.Name}


def m_open(p):
    global doc
    doc = FreeCAD.openDocument(p['path'])
    return {'doc': doc.Name, 'objects': len(doc.Objects)}


def m_save(p):
    _doc().saveAs(p['path'])
    return {'path': p['path']}


def m_exec(p):
    # trusted: only the parent process (the app) can talk to this pipe
    env = {'FreeCAD': FreeCAD, 'App': FreeCAD, 'Part': Part, 'doc': _doc(), 'result': None}
    exec(p['code'], env)
    _doc().recompute()
    return {'result': env.get('result')}


def m_tree(_):
    objs = []
    for o in _doc().Objects:
        props = {}
        for n in o.PropertiesList:
            t = o.getTypeIdOfProperty(n)
            if t in EDITABLE and 'ReadOnly' not in o.getPropertyStatus(n) and 'Hidden' not in o.getPropertyStatus(n):
                v = getattr(o, n)
                props[n] = {'type': t, 'value': _val(v) if not isinstance(v, (str, bool)) else v}
        objs.append({
            'name': o.Name, 'label': o.Label, 'type': o.TypeId,
            'parents': [p.Name for p in o.InList], 'children': [c.Name for c in o.OutList],
            'shape': hasattr(o, 'Shape') and not o.Shape.isNull(), 'props': props,
        })
    return {'objects': objs}


def m_set(p):
    o = _obj(p['obj'])
    setattr(o, p['prop'], p['value'])
    return m_recompute({})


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


def m_mesh(p):
    tol = float(p.get('tol', 0.05))
    names = p.get('objs')
    items = [_obj(n) for n in names] if names else _tops()
    bodies = []
    for o in items:
        shape = o.Shape
        v, f = shape.tessellate(tol)
        if not f:
            continue
        verts = struct.pack('<%df' % (3 * len(v)), *[c for pt in v for c in (pt.x, pt.y, pt.z)])
        tris = struct.pack('<%dI' % (3 * len(f)), *[i for t in f for i in t])
        bodies.append({
            'name': o.Name, 'label': o.Label, 'volume': shape.Volume if shape.Solids else 0,
            'bbox': [shape.BoundBox.XMin, shape.BoundBox.YMin, shape.BoundBox.ZMin, shape.BoundBox.XMax, shape.BoundBox.YMax, shape.BoundBox.ZMax],
            'vertices': base64.b64encode(verts).decode(), 'triangles': base64.b64encode(tris).decode(),
        })
    return {'bodies': bodies, 'units': 'mm', 'up': 'Z'}


def m_export(p):
    items = [_obj(n) for n in p['objs']] if p.get('objs') else _tops()
    import Import
    import Mesh
    fmt = p.get('format', 'step').lower()
    if fmt in ('step', 'stp'):
        Import.export(items, p['path'])
    else:
        Mesh.export(items, p['path'])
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


def serve():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get('id')
            fn = METHODS.get(req.get('method'))
            if not fn:
                raise ValueError('unknown method %r' % req.get('method'))
            res = {'id': rid, 'ok': True, 'result': fn(req.get('params') or {})}
        except Exception as e:  # report to the caller; keep the service alive
            res = {'id': rid, 'ok': False, 'error': str(e), 'trace': traceback.format_exc(limit=3)}
        _out.write(json.dumps(res) + '\n')


serve()
