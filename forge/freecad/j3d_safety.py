# Opening a FreeCAD file can run Python: FreeCAD imports the module an object or property type names ("mod::Thing")
# and the module and class of every saved Python object. It can also write files anywhere, under names taken from
# the document. A file that could do either is refused before FreeCAD reads it.
import base64
import importlib.util
import os
import re
import struct
import sys
import zlib
from xml.parsers import expat

import FreeCAD
import Part

_MAX = 256 << 20


def _refuse(why):
    raise ValueError('this file was not opened, because opening it could run code or change other files (%s)' % why)


def _ours(path):
    """Is that file (or folder) part of FreeCAD or one of its add-ons?"""
    if not path:
        return False
    p = os.path.realpath(path)
    dirs = [os.path.join(d, s) for d in (FreeCAD.getHomePath(), FreeCAD.getResourceDir()) for s in ('Mod', 'Ext')]
    dirs.append(os.path.join(FreeCAD.getUserAppDataDir(), 'Mod'))
    if any(p.startswith(os.path.realpath(d) + os.sep) for d in dirs):
        return True
    # compiled modules (Part, Sketcher...) sit together; the folder may hold Python's own library too
    return p.endswith(('.so', '.pyd')) and os.path.dirname(p) == os.path.dirname(os.path.realpath(Part.__file__))


def _runs(module, cls=None):
    """Would FreeCAD importing `module` (and, for a Python object, making a `cls`) run code that isn't FreeCAD's?"""
    if module in ('App', 'Gui', 'Base', 'j3d_features'):
        return False
    loaded = sys.modules.get(module)
    if loaded is not None:
        # importing it again runs nothing; only making one of its classes would
        return cls is not None and isinstance(getattr(loaded, cls, None), type) and not _ours(getattr(loaded, '__file__', None))
    top = module.split('.')[0]
    try:
        # asking for a top-level name imports nothing
        spec = importlib.util.find_spec(module if top == 'freecad' else top)
    except (ImportError, ValueError):
        return True
    if spec is None:  # not installed, so the import only fails
        return False
    places = [spec.origin] if spec.origin and spec.origin != 'namespace' else list(spec.submodule_search_locations or [])
    return not places or not all(_ours(q) for q in places)


def _document_xml(path):
    # FreeCAD reads the first entry of the zip whatever its name is, so that is what gets checked
    with open(path, 'rb') as f:
        head = f.read(30)
        if len(head) == 30 and head[:4] == b'PK\x03\x04':
            flags, method = struct.unpack_from('<HH', head, 6)
            packed, size, name, extra = struct.unpack_from('<IIHH', head, 18)
            f.seek(30 + name + extra)
            if method == 8:
                z = zlib.decompressobj(-15)
                data = z.decompress(f.read(), _MAX)
                if z.eof:
                    return data
            elif method == 0 and not flags & 8 and packed == size <= _MAX:
                return f.read(size)
    _refuse('it is not a FreeCAD document')


def _links(path, seen):
    data = _document_xml(path)
    # one plain encoding and no entity tricks, so it reads the same here and in FreeCAD
    try:
        text = data.decode('utf-8-sig')
    except UnicodeDecodeError:
        text = '\0'
    encoding = re.match(r'<\?xml[^>]*?encoding\s*=\s*["\']([^"\']*)', text)
    if '\0' in text or '<!DOCTYPE' in text or '<!ENTITY' in text or encoding and encoding.group(1).lower() != 'utf-8':
        _refuse('its contents are not plain XML')
    links = []

    def element(tag, attrs):
        tag = tag.split(':')[-1]
        kind = attrs.get('type', '')
        # FreeCAD takes everything before the first ':' as the module to import
        if ':' in kind and _runs(kind.split(':')[0]):
            _refuse(kind)
        if tag == 'Python' and 'module' in attrs and 'class' in attrs:
            if _runs(attrs['module'], attrs['class']):
                _refuse('%s.%s' % (attrs['module'], attrs['class']))
        elif tag == 'Python' and 'value' in attrs:
            value = attrs['value']
            if attrs.get('encoded') == 'yes':
                value = re.match(r'[A-Za-z0-9+/]*', value).group()
                value = base64.b64decode(value[:len(value) - (len(value) % 4 == 1)] + '===').decode('utf-8', 'replace')
            # FreeCAD 1.0 also unpickles this old form, which imports and calls whatever it names
            for module, name in re.findall(r'(?m)^\(i([\w.]+)\n(\w+)\n', value.replace('\\n', '\n')):
                if _runs(module, name) or module in sys.modules and not _ours(getattr(sys.modules[module], '__file__', None)):
                    _refuse('%s.%s' % (module, name))
        # an included file is written to disk under this name, inside the document's temporary folder
        if tag == 'FileIncluded':
            for name in (attrs.get('file', ''), attrs.get('data', '')):
                if '/' in name or '\\' in name or name == '..':
                    _refuse('it puts a file outside its own folder')
        # FEM results stored as a zip are unpacked to disk under whatever names are inside
        if attrs.get('file', '').lower().endswith('.zip'):
            _refuse('it carries a packed archive')
        if tag.startswith('XLink') and attrs.get('file'):
            links.append(attrs['file'])

    parser = expat.ParserCreate('utf-8')
    parser.StartElementHandler = element
    try:
        parser.Parse(text.encode('utf-8'), True)
    except expat.ExpatError:
        _refuse('its contents cannot be read')
    # linked documents are opened along with this one
    for link in links:
        if link.startswith(('\\\\', '//')):
            _refuse('it links to a network folder')
        other = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(path)), link))
        if other not in seen and os.path.isfile(other):
            seen.add(other)
            _links(other, seen)


def check(path):
    """Raises ValueError for a FreeCAD file that could run code when opened."""
    _links(path, {os.path.realpath(path)})
