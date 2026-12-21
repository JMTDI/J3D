# Runs a restricted CadQuery script and writes the solid it assigns to `result` as STEP.
# usage: python cq.py script.py out.step   (prints one JSON line)
import ast, json, math, sys, traceback

SAFE_IMPORTS = {"cadquery", "math"}
BANNED_NAMES = {"open", "exec", "eval", "compile", "__import__", "getattr", "setattr", "delattr", "globals", "locals",
                "vars", "input", "breakpoint", "memoryview", "exit", "quit", "help"}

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

def build(script, out):
    import builtins
    import cadquery as cq
    src = open(script).read()
    check(src)
    safe = {k: v for k, v in vars(builtins).items() if k not in BANNED_NAMES}
    mods = {"cadquery": cq, "math": math}
    safe["__import__"] = lambda name, *a, **k: mods[name]
    ns = {"__builtins__": safe, "cq": cq, "math": math}
    exec(compile(src, "script.py", "exec"), ns)
    res = ns.get("result")
    if res is None: raise ValueError("script must assign a CadQuery Workplane or Shape to `result`")
    if isinstance(res, cq.Assembly): res = res.toCompound()
    wp = res if isinstance(res, cq.Workplane) else cq.Workplane("XY").newObject([res])
    shapes = [o for o in wp.vals() if isinstance(o, cq.Shape)]
    if not shapes: raise ValueError("`result` holds no solid")
    comp = cq.Compound.makeCompound(shapes) if len(shapes) > 1 else shapes[0]
    if not comp.Solids(): raise ValueError("`result` holds no solid (got faces or wires only)")
    cq.exporters.export(cq.Workplane("XY").newObject([comp]), out, "STEP")
    bb = comp.BoundingBox()
    return {"ok": True, "volume": comp.Volume(), "bbox": [bb.xlen, bb.ylen, bb.zlen]}

try:
    res = build(sys.argv[1], sys.argv[2])
except Exception as e:
    res = {"ok": False, "error": "%s: %s" % (type(e).__name__, e), "trace": traceback.format_exc()[-500:]}
print(json.dumps(res))
