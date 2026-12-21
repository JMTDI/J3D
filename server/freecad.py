# Runs inside FreeCAD (headless). Builds a solid from a restricted Part script and writes STL + STEP.
import ast, json, math, sys, traceback

job = JOB_DIR  # injected by the host
SAFE_IMPORTS = {"math", "Part", "FreeCAD", "Base"}
BANNED_NAMES = {"open", "exec", "eval", "compile", "__import__", "getattr", "setattr", "delattr",
                "globals", "locals", "vars", "input", "breakpoint", "memoryview", "exit", "quit", "help"}

def check(src):
    for n in ast.walk(ast.parse(src)):
        if isinstance(n, ast.Import):
            for a in n.names:
                if a.name not in SAFE_IMPORTS: raise ValueError("import not allowed: " + a.name)
        elif isinstance(n, ast.ImportFrom):
            if n.module not in SAFE_IMPORTS: raise ValueError("import not allowed: " + str(n.module))
        elif isinstance(n, ast.Name) and n.id in BANNED_NAMES:
            raise ValueError("not allowed: " + n.id)
        elif isinstance(n, ast.Attribute) and n.attr.startswith("_"):
            raise ValueError("not allowed: attribute " + n.attr)

def build():
    import FreeCAD, Part, MeshPart
    src = open(job + "/script.py").read()
    check(src)
    safe = {k: v for k, v in __builtins__.__dict__.items() if k not in BANNED_NAMES} if hasattr(__builtins__, "__dict__") else {k: v for k, v in __builtins__.items() if k not in BANNED_NAMES}
    mods = {"math": math, "Part": Part, "FreeCAD": FreeCAD, "Base": FreeCAD.Base}
    safe["__import__"] = lambda name, *a, **k: mods[name]
    ns = {"__builtins__": safe, "FreeCAD": FreeCAD, "Part": Part, "Base": FreeCAD.Base, "Vector": FreeCAD.Vector, "math": math}
    exec(compile(src, "script.py", "exec"), ns)
    shape = ns.get("result")
    if shape is None: raise ValueError("script must assign a Part shape to `result`")
    if hasattr(shape, "Shape"): shape = shape.Shape
    if shape.isNull() or not shape.Solids and not shape.Faces: raise ValueError("`result` has no geometry")
    mesh = MeshPart.meshFromShape(Shape=shape, LinearDeflection=0.05, AngularDeflection=0.2)
    mesh.write(job + "/out.stl")
    shape.exportStep(job + "/out.step")
    bb = shape.BoundBox
    return {"ok": True, "volume": shape.Volume, "bbox": [bb.XLength, bb.YLength, bb.ZLength]}

try:
    res = build()
except Exception as e:
    res = {"ok": False, "error": "%s: %s" % (type(e).__name__, e), "trace": traceback.format_exc()[-600:]}
open(job + "/result.json", "w").write(json.dumps(res))
