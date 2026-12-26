# J3D's parametric features: screw holes and threads, printable bolts, text on faces, and the face helpers they share.
# The FeaturePython classes live in this module (not in the service script) so saved documents can restore them.
import glob
import math
import os
import re
import sys

import FreeCAD
import Part

V = FreeCAD.Vector

# ISO metric coarse threads. Diameters in mm, with FDM-friendly allowances (printed holes come out small).
#   clear: ISO 273 medium clearance hole     tap: hole a screw cuts its own thread into
#   cb/cbh: counterbore for a socket head    cs: 90° countersink diameter at the surface
#   hex/hexk: hex head across flats/height   dk/allen: socket head diameter / hex key
SIZES = {
    'M2': dict(d=2.0, p=0.4, clear=2.4, tap=1.7, cb=4.4, cbh=2.3, cs=4.4, hex=4.0, hexk=1.4, dk=3.8, allen=1.5),
    'M2.5': dict(d=2.5, p=0.45, clear=2.9, tap=2.15, cb=5.2, cbh=2.8, cs=5.4, hex=5.0, hexk=1.7, dk=4.5, allen=2.0),
    'M3': dict(d=3.0, p=0.5, clear=3.4, tap=2.7, cb=6.2, cbh=3.3, cs=6.5, hex=5.5, hexk=2.0, dk=5.5, allen=2.5),
    'M4': dict(d=4.0, p=0.7, clear=4.5, tap=3.5, cb=7.8, cbh=4.3, cs=8.6, hex=7.0, hexk=2.8, dk=7.0, allen=3.0),
    'M5': dict(d=5.0, p=0.8, clear=5.5, tap=4.4, cb=9.4, cbh=5.3, cs=10.6, hex=8.0, hexk=3.5, dk=8.5, allen=4.0),
    'M6': dict(d=6.0, p=1.0, clear=6.6, tap=5.3, cb=11.0, cbh=6.3, cs=12.6, hex=10.0, hexk=4.0, dk=10.0, allen=5.0),
    'M8': dict(d=8.0, p=1.25, clear=9.0, tap=7.1, cb=14.2, cbh=8.3, cs=16.6, hex=13.0, hexk=5.3, dk=13.0, allen=6.0),
}
HOLE_TYPES = ['clearance', 'tapping', 'counterbore', 'countersink', 'thread']
HOLE_NAMES = {'clearance': 'clearance hole', 'tapping': 'tapping hole', 'counterbore': 'counterbore hole',
              'countersink': 'countersink hole', 'thread': 'threaded hole'}
HEADS = ['hex', 'socket']
DIRS = {'top': V(0, 0, 1), 'bottom': V(0, 0, -1), 'front': V(0, -1, 0), 'back': V(0, 1, 0), 'left': V(-1, 0, 0), 'right': V(1, 0, 0)}


def size_name(s):
    s = str(s).strip().upper().replace(' ', '')
    if not s.startswith('M'):
        s = 'M' + s
    if s.endswith('.0'):
        s = s[:-2]
    if s not in SIZES:
        raise ValueError('screw size must be one of %s' % ', '.join(SIZES))
    return s


# ---------- faces ----------
def face_of(obj, sub):
    try:
        f = obj.Shape.getElement(sub)
    except Exception:
        raise ValueError('the face this was placed on no longer exists (%s of %s)' % (sub, obj.Label))
    if f.Surface.TypeId != 'Part::GeomPlane':
        raise ValueError('pick a flat face (%s is curved)' % sub)
    return f


def find_face(obj, spec):
    """'Face3', or a direction ('top', 'front', ...): the outermost flat face looking that way."""
    spec = str(spec or 'top')
    if spec.lower() not in DIRS:
        face_of(obj, spec)
        return spec
    d = DIRS[spec.lower()]
    found = []
    for i, f in enumerate(obj.Shape.Faces):
        if f.Surface.TypeId == 'Part::GeomPlane' and normal(f).dot(d) > 0.999:
            found.append((round(f.CenterOfMass.dot(d), 3), f.Area, 'Face%d' % (i + 1)))
    if not found:
        raise ValueError('%s has no flat %s face' % (obj.Label, spec))
    # little faces sticking out (the tops of raised letters, a lug) don't count as "the top"
    big = max(a for _, a, _ in found) * 0.1
    return max(x for x in found if x[1] >= big)[2]


def normal(f):
    u, v = f.Surface.parameter(f.CenterOfMass)
    n = f.normalAt(u, v)
    n.normalize()
    return n


def frame(f):
    """(origin, x, y, n) of a flat face: origin is the middle of its outline, y points up (or to the back on
    horizontal faces) and x to the right as you look at it."""
    n = normal(f)
    up = V(0, 1, 0) if abs(n.z) > 0.999 else V(0, 0, 1)
    y = up - n * up.dot(n)
    y.normalize()
    x = y.cross(n)
    pts = []
    for e in f.OuterWire.Edges:
        pts += e.discretize(Number=2 if e.Curve.TypeId == 'Part::GeomLine' else 33)
    p0 = f.Surface.Position
    us = [(p - p0).dot(x) for p in pts]
    vs = [(p - p0).dot(y) for p in pts]
    o = p0 + x * ((min(us) + max(us)) / 2) + y * ((min(vs) + max(vs)) / 2)
    o = o - n * (o - p0).dot(n)
    return o, x, y, n


def face_size(f):
    o, x, y, _ = frame(f)
    pts = []
    for e in f.OuterWire.Edges:
        pts += e.discretize(Number=2 if e.Curve.TypeId == 'Part::GeomLine' else 33)
    return (max((p - o).dot(x) for p in pts) - min((p - o).dot(x) for p in pts),
            max((p - o).dot(y) for p in pts) - min((p - o).dot(y) for p in pts))


def placement_on(f, X, Y):
    o, x, y, n = frame(f)
    return FreeCAD.Placement(o + x * float(X) + y * float(Y), FreeCAD.Rotation(x, y, n, 'ZXY'))


def depth_through(shape, origin, n):
    bb = shape.BoundBox
    corners = [V(a, b, c) for a in (bb.XMin, bb.XMax) for b in (bb.YMin, bb.YMax) for c in (bb.ZMin, bb.ZMax)]
    return max((origin - c).dot(n) for c in corners) + 1.0


# ---------- threads, holes, bolts ----------
def thread(r_maj, r_min, pitch, length):
    """A screw thread along +Z from 0 to length: the core plus a helical ridge (60° flanks)."""
    h = r_maj - r_min
    flank = h * math.tan(math.radians(30))
    crest = min(0.12 * pitch, pitch * 0.9 - 2 * flank)
    turns = math.ceil(length / pitch) + 2  # whole turns only, or the fuse below comes apart
    for dip in (0.05, 0.03, 0.08):
        base = r_min - dip
        pts = [V(base, 0, 0), V(r_maj, 0, flank), V(r_maj, 0, flank + crest), V(base, 0, 2 * flank + crest), V(base, 0, 0)]
        sweep = Part.BRepOffsetAPI.MakePipeShell(Part.Wire(Part.makeHelix(pitch, turns * pitch, base).Edges))
        sweep.setFrenetMode(True)
        sweep.add(Part.makePolygon(pts))
        sweep.build()
        sweep.makeSolid()
        core = Part.makeCylinder(r_min, (turns + 1) * pitch)
        sh = core.fuse(sweep.shape()).common(Part.makeCylinder(r_maj + 1, length, V(0, 0, pitch)))
        if len(sh.Solids) == 1 and sh.isValid() and sh.Volume > math.pi * r_min * r_min * length:
            solid = sh.Solids[0]
            solid.translate(V(0, 0, -pitch))
            return solid
    raise ValueError('OpenCascade could not build that thread; try another length')


def hole_shape(size, kind, depth, simple=False):
    """Cutter in face coordinates: the face is z=0 and the material is below it."""
    s = SIZES[size]
    up = 0.5  # pokes out of the face so the cut is clean
    cyl = lambda r, z0, z1: Part.makeCylinder(r, z1 - z0, V(0, 0, z0))
    if kind == 'thread':
        p = s['p']
        r_maj, r_min = s['d'] / 2 + 0.15, (s['d'] - 1.0825 * p) / 2 + 0.15
        lead = r_maj + 0.3 - r_min
        if depth <= lead + p:
            raise ValueError('a threaded %s hole needs at least %.1f mm of depth' % (size, lead + p))
        if simple:
            body = cyl(r_maj, -depth, 0)
        else:
            body = thread(r_maj, r_min, p, depth)
            body.translate(V(0, 0, -depth))
        cone = Part.makeCone(r_min, r_maj + 0.3, lead, V(0, 0, -lead))
        return body.fuse([cone, cyl(r_maj + 0.3, -0.001, up)])
    r = (s['tap'] if kind == 'tapping' else s['clear']) / 2
    body = cyl(r, -depth, up)
    if kind == 'counterbore':
        if depth < s['cbh']:
            raise ValueError('an %s counterbore is %.1f mm deep; make the hole deeper' % (size, s['cbh']))
        return body.fuse(cyl(s['cb'] / 2, -s['cbh'], up)).removeSplitter()
    if kind == 'countersink':
        rc = s['cs'] / 2
        if depth < rc - r:
            raise ValueError('a %s countersink is %.1f mm deep; make the hole deeper' % (size, rc - r))
        return body.fuse([Part.makeCone(r, rc, rc - r, V(0, 0, -(rc - r))), cyl(rc, -0.001, up)]).removeSplitter()
    return body


def build_hole(base, face, size, kind, through, depth, X, Y, simple=False, spin=0.0):
    f = face_of(base, face)
    pl = placement_on(f, X, Y)
    if Part.Face(f.OuterWire).distToShape(Part.Vertex(pl.Base))[0] > 1e-3:
        w, h = face_size(f)
        raise ValueError('that position is off the face (it is %.1f × %.1f mm, X/Y are measured from its middle)' % (w, h))
    n = frame(f)[3]
    L = depth_through(base.Shape, pl.Base, n) if through else float(depth)
    if L <= 0:
        raise ValueError('the hole depth must be more than zero')
    if through and kind == 'thread':
        # whole pitches, so the thread starts at the same turn however the part is rotated
        L = math.ceil(L / SIZES[size]['p']) * SIZES[size]['p']
    sh = hole_shape(size, kind, L, simple)
    if spin:  # turned about the face normal (set when a mate moves the part)
        sh.Placement = FreeCAD.Placement(V(), FreeCAD.Rotation(V(0, 0, 1), spin)).multiply(sh.Placement)
    sh.Placement = pl.multiply(sh.Placement)
    # in a compound, so the position survives being assigned to an object (which resets the outer placement)
    return Part.makeCompound([sh])


def bolt_shape(size, length, head):
    s = SIZES[size]
    p, d = s['p'], s['d']
    r_maj, r_min = d / 2 - 0.1, (d - 1.2269 * p) / 2 - 0.1
    if length < 2 * p:
        raise ValueError('a %s bolt needs a length of at least %.1f mm' % (size, 2 * p))
    if head == 'hex':
        k, rc = s['hexk'], s['hex'] / math.sqrt(3)
        pts = [V(rc * math.cos(i * math.pi / 3), rc * math.sin(i * math.pi / 3), 0) for i in range(7)]
        top = Part.Face(Part.makePolygon(pts)).extrude(V(0, 0, k))
    else:
        k, rk = d, s['dk'] / 2
        top = Part.makeCylinder(rk, k)
        rc = s['allen'] / math.sqrt(3)
        pts = [V(rc * math.cos(i * math.pi / 3), rc * math.sin(i * math.pi / 3), 0) for i in range(7)]
        top = top.cut(Part.Face(Part.makePolygon(pts)).extrude(V(0, 0, min(k * 0.6, k - 0.8))))
    t = thread(r_maj, r_min, p, length + 0.01)
    # chamfered tip so it starts easily
    c = r_maj - r_min
    tip = Part.makeCylinder(r_maj + 0.5, length + 0.01 - c).fuse(Part.makeCone(r_maj, r_min, c, V(0, 0, length + 0.01 - c)))
    t = t.common(tip)
    t.translate(V(0, 0, k - 0.01))
    return top.fuse(t).removeSplitter()


# ---------- fonts and text ----------
FONT_DIRS = ['/usr/share/fonts', '/usr/local/share/fonts', os.path.expanduser('~/.local/share/fonts'), os.path.expanduser('~/.fonts')]
if sys.platform == 'win32':
    FONT_DIRS = [os.path.join(os.environ.get('WINDIR', r'C:\Windows'), 'Fonts'), os.path.expanduser('~/AppData/Local/Microsoft/Windows/Fonts')]
elif sys.platform == 'darwin':
    FONT_DIRS = ['/System/Library/Fonts', '/Library/Fonts', os.path.expanduser('~/Library/Fonts')]
_fonts = None


def fonts():
    global _fonts
    if _fonts is None:
        found = []
        for root in FONT_DIRS:
            for ext in ('ttf', 'otf', 'TTF', 'OTF'):
                found += glob.glob(os.path.join(root, '**', '*.' + ext), recursive=True)
        _fonts = sorted(set(found), key=lambda p: os.path.basename(p).lower())
    return _fonts


def font_names():
    """The list to choose from: upright, sturdy faces that print well, not every script and weight on the system."""
    names = {os.path.splitext(os.path.basename(p))[0] for p in fonts()}
    good = [n for n in names if not re.search(r'italic|oblique|thin|light|hairline|[-_](B?I|It|Ita|BdIta|BoldIt)$|Ita$|^cm\w+\d+$', n, re.I)
            and not (n.startswith('Noto') and not re.match('Noto(Sans|Serif|SansMono)-', n))]
    return sorted(good or names, key=str.lower)


def default_font():
    names = {os.path.basename(p): p for p in fonts()}
    for n in ('DejaVuSans-Bold.ttf', 'LiberationSans-Bold.ttf', 'NotoSans-Bold.ttf', 'Ubuntu-B.ttf', 'FreeSansBold.ttf', 'Arial_Bold.ttf', 'arialbd.ttf', 'Arial Bold.ttf'):
        if n in names:
            return names[n]
    for n, p in sorted(names.items()):
        if 'bold' in n.lower() and n.lower().endswith('.ttf'):
            return p
    if fonts():
        return fonts()[0]
    raise ValueError('no TrueType font found on this computer (looked in %s). Install one, e.g. the fonts-dejavu-core package.' % ', '.join(FONT_DIRS))


def font_path(name):
    """A font by file path or file name; the default one if it is gone (a document made on another computer)."""
    if name and os.path.isfile(name):
        return name
    if name:
        key = os.path.splitext(os.path.basename(name))[0].lower()
        for p in fonts():
            if os.path.splitext(os.path.basename(p))[0].lower() == key:
                return p
    return default_font()


_caps = {}


def _wires(text, font, height):
    return Part.makeWireString(text, os.path.dirname(font) + '/', os.path.basename(font), height, 0)


def text_faces(text, size, font):
    """Flat text with capital letters `size` mm tall, centred on the origin."""
    if not text.strip():
        raise ValueError('type the text first')
    try:
        if font not in _caps:
            _caps[font] = max(w.BoundBox.YMax for c in _wires('H', font, 100) for w in c) / 100
        chars = _wires(text, font, size / _caps[font])
        faces = []
        for wires in chars:
            if wires:
                faces += Part.makeFace(wires, 'Part::FaceMakerBullseye').Faces
    except ValueError:
        raise ValueError('the font %s cannot draw that text; pick another font' % os.path.basename(font))
    if not faces:
        raise ValueError('the font %s has no letters for that text' % os.path.basename(font))
    comp = Part.makeCompound(faces)
    bb = comp.BoundBox
    comp.translate(V(-(bb.XMin + bb.XMax) / 2, -size / 2, 0))
    return comp


def build_text(base, face, text, size, depth, raised, X, Y, angle, font):
    f = face_of(base, face)
    if size <= 0 or depth <= 0:
        raise ValueError('text size and depth must be more than zero')
    flat = text_faces(text, size, font_path(font))
    flat.rotate(V(0, 0, 0), V(0, 0, 1), angle)
    pl = placement_on(f, X, Y)
    placed = flat.copy()
    placed.Placement = pl.multiply(placed.Placement)
    area = sum(x.Area for x in placed.Faces)
    inside = sum(x.Area for x in placed.common(Part.Face(f.OuterWire)).Faces)
    if inside < area * 0.995:
        w, h = face_size(f)
        bb = flat.BoundBox
        raise ValueError('the text does not fit there: it is %.1f × %.1f mm and the face is %.1f × %.1f mm. Make it smaller or move it.' % (bb.XLength, bb.YLength, w, h))
    # overlaps the face a hair so the boolean is clean
    z0, z1 = (-0.05, depth) if raised else (-depth, 0.05)
    flat.translate(V(0, 0, z0))
    solids = [x.extrude(V(0, 0, z1 - z0)) for x in flat.Faces]
    sh = Part.makeCompound(solids)
    sh.Placement = pl.multiply(sh.Placement)
    return Part.makeCompound([sh])


# ---------- parametric objects ----------
def _prop(o, type_, name, value, choices=None):
    o.addProperty(type_, name, 'J3D')
    if choices:
        setattr(o, name, choices)
    setattr(o, name, value)


def set_role(o, role):
    if not hasattr(o, 'J3DRole'):
        o.addProperty('App::PropertyString', 'J3DRole', 'J3D')
        o.setEditorMode('J3DRole', 2)
    o.J3DRole = role


class _Proxy:
    def __init__(self, o, role):
        o.Proxy = self
        set_role(o, role)

    def dumps(self):
        return None

    def loads(self, _):
        return None


class HoleTool(_Proxy):
    def __init__(self, o, base, face, size, kind, through, depth, X, Y):
        super().__init__(o, 'hole')
        _prop(o, 'App::PropertyLinkSub', 'Support', (base, [face]))
        _prop(o, 'App::PropertyEnumeration', 'Size', size, list(SIZES))
        _prop(o, 'App::PropertyEnumeration', 'Type', kind, HOLE_TYPES)
        _prop(o, 'App::PropertyBool', 'Through', through)
        _prop(o, 'App::PropertyLength', 'Depth', depth)
        _prop(o, 'App::PropertyDistance', 'X', X)
        _prop(o, 'App::PropertyDistance', 'Y', Y)

    def execute(self, o):
        base, subs = o.Support
        o.Shape = build_hole(base, subs[0], o.Size, o.Type, o.Through, o.Depth.Value, o.X.Value, o.Y.Value,
                             spin=o.Spin.Value if hasattr(o, 'Spin') else 0.0)


class TextTool(_Proxy):
    def __init__(self, o, base, face, text, size, depth, raised, X, Y, angle, font):
        super().__init__(o, 'text')
        _prop(o, 'App::PropertyLinkSub', 'Support', (base, [face]))
        _prop(o, 'App::PropertyString', 'Text', text)
        _prop(o, 'App::PropertyLength', 'Size', size)
        _prop(o, 'App::PropertyLength', 'Depth', depth)
        _prop(o, 'App::PropertyBool', 'Raised', raised)
        _prop(o, 'App::PropertyDistance', 'X', X)
        _prop(o, 'App::PropertyDistance', 'Y', Y)
        _prop(o, 'App::PropertyAngle', 'Angle', angle)
        _prop(o, 'App::PropertyString', 'Font', font)

    def execute(self, o):
        base, subs = o.Support
        o.Shape = build_text(base, subs[0], o.Text, o.Size.Value, o.Depth.Value, o.Raised, o.X.Value, o.Y.Value, o.Angle.Value, o.Font)


class Bolt(_Proxy):
    def __init__(self, o, size, length, head):
        super().__init__(o, 'bolt')
        _prop(o, 'App::PropertyEnumeration', 'Size', size, list(SIZES))
        _prop(o, 'App::PropertyEnumeration', 'Head', head, HEADS)
        _prop(o, 'App::PropertyLength', 'Length', length)

    def execute(self, o):
        sh = bolt_shape(o.Size, o.Length.Value, o.Head)
        sh.Placement = o.Placement
        o.Shape = sh
