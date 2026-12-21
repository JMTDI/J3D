# Runs inside FreeCAD (headless). Builds a solid from a restricted Part script and writes STL + STEP.
import ast, json, math, os, sys, traceback

job = JOB_DIR  # injected by the host
SAFE_IMPORTS = {"math", "Part", "FreeCAD", "Base", "Sketcher"}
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

def com(shape):
    solids = shape.Solids or [shape]
    v = sum(x.Volume for x in solids) or 1
    return [sum(x.CenterOfMass[i] * x.Volume for x in solids) / v for i in range(3)]

def drawing(shape, params):
    """TechDraw: orthographic views (with dashed hidden lines) plus an isometric view, as SVG fragments."""
    import TechDraw
    hidden = {"stroke": "rgb(130,130,130)", "stroke-width": "0.6", "stroke-dasharray": "4,3"}
    vis = {"stroke": "rgb(0,0,0)", "stroke-width": "1.2"}
    views = {}
    O, X, Z = FreeCAD.Vector(0, 0, 0), FreeCAD.Vector(1, 0, 0), FreeCAD.Vector(0, 0, 1)
    def turned(*rots):
        c = shape.copy()
        for axis, deg in rots: c.rotate(O, axis, deg)
        return c
    # Every orthographic view is projected looking down +Z after turning the part, so X is right and up is up.
    for name, sh in [("front", turned((X, -90))), ("top", turned()), ("right", turned((Z, -90), (X, -90)))]:
        views[name] = TechDraw.projectToSVG(sh, Z, "ShowHiddenLines", 0.1, vis, vis, vis, hidden, hidden, hidden)
    views["iso"] = TechDraw.projectToSVG(shape, FreeCAD.Vector(1, -1, 1))
    bb = shape.BoundBox
    return {"ok": True, "views": views, "bbox": [bb.XLength, bb.YLength, bb.ZLength], "volume": shape.Volume,
            "area": shape.Area, "com": com(shape)}

REGIONS = {"bottom": ("Z", False), "top": ("Z", True), "left": ("X", False), "right": ("X", True), "front": ("Y", False), "back": ("Y", True)}
MATERIALS = {"steel": ("210000 MPa", "0.30", "7850 kg/m^3"), "aluminium": ("69000 MPa", "0.33", "2700 kg/m^3"),
             "pla": ("3500 MPa", "0.36", "1240 kg/m^3"), "petg": ("2100 MPa", "0.38", "1270 kg/m^3"), "abs": ("2200 MPa", "0.35", "1050 kg/m^3")}

def faces_at(shape, region):
    axis, hi = REGIONS[region]
    bb = shape.BoundBox
    tol = max(bb.XLength, bb.YLength, bb.ZLength) * 1e-4 + 1e-6
    out = []
    for i, f in enumerate(shape.Faces):
        fb = f.BoundBox
        lo_, hi_ = {"X": (fb.XMin, fb.XMax), "Y": (fb.YMin, fb.YMax), "Z": (fb.ZMin, fb.ZMax)}[axis]
        ref = {"X": (bb.XMin, bb.XMax), "Y": (bb.YMin, bb.YMax), "Z": (bb.ZMin, bb.ZMax)}[axis][1 if hi else 0]
        if abs(lo_ - ref) < tol and abs(hi_ - ref) < tol:
            out.append("Face%d" % (i + 1))
    if not out: raise ValueError("no flat face on the %s side of the part" % region)
    return out

def fem(shape, params):
    """Linear static analysis: gmsh mesh + CalculiX. Returns per-node von Mises stress and displacement."""
    import ObjectsFem
    from femtools import ccxtools
    from femmesh.gmshtools import GmshTools
    doc = FreeCAD.newDocument("fem")
    part = doc.addObject("Part::Feature", "Body")
    part.Shape = shape
    analysis = ObjectsFem.makeAnalysis(doc, "Analysis")
    solver = ObjectsFem.makeSolverCalculiXCcxTools(doc, "Solver")
    os.makedirs(job + "/fem", exist_ok=True)
    solver.WorkingDir = job + "/fem"
    analysis.addObject(solver)
    E, nu, rho = MATERIALS.get(params.get("material", "pla"), MATERIALS["pla"])
    mat = ObjectsFem.makeMaterialSolid(doc, "Material")
    m = mat.Material
    m["Name"] = params.get("material", "pla")
    m["YoungsModulus"] = E; m["PoissonRatio"] = nu; m["Density"] = rho
    mat.Material = m
    analysis.addObject(mat)
    fixed = ObjectsFem.makeConstraintFixed(doc, "Fixed")
    fixed.References = [(part, f) for f in faces_at(shape, params.get("fixed", "bottom"))]
    analysis.addObject(fixed)
    load = params.get("load", {})
    if float(load.get("value", 0)) != 0:
        pr = ObjectsFem.makeConstraintPressure(doc, "Pressure")
        pr.References = [(part, f) for f in faces_at(shape, load.get("region", "top"))]
        pr.Pressure = "%g MPa" % float(load.get("value", 1))
        pr.Reversed = bool(load.get("reversed", False))
        analysis.addObject(pr)
    if params.get("gravity", True):
        g = ObjectsFem.makeConstraintSelfWeight(doc, "Gravity")
        analysis.addObject(g)
    bb = shape.BoundBox
    mesh = ObjectsFem.makeMeshGmsh(doc, "Mesh")
    mesh.Shape = part
    mesh.CharacteristicLengthMax = "%g mm" % max(0.5, max(bb.XLength, bb.YLength, bb.ZLength) / float(params.get("resolution", 12)))
    mesh.ElementOrder = "1st"
    analysis.addObject(mesh)
    doc.recompute()
    err = GmshTools(mesh).create_mesh()
    if err: raise ValueError("meshing failed: " + str(err))
    doc.recompute()
    fea = ccxtools.FemToolsCcx(analysis, solver)
    fea.update_objects()
    fea.setup_working_dir()
    fea.setup_ccx()
    msg = fea.check_prerequisites()
    if msg: raise ValueError("FEM setup: " + str(msg).strip()[:300])
    fea.purge_results()
    fea.write_inp_file()
    fea.ccx_run()
    fea.load_results()
    res = [o for o in analysis.Group if o.isDerivedFrom("Fem::FemResultObject")]
    if not res: raise ValueError("the solver produced no results")
    r = res[0]
    nodes = mesh.FemMesh.Nodes
    ids = list(r.NodeNumbers)
    vm = list(r.vonMises) if len(r.vonMises) else [0] * len(ids)
    dl = list(r.DisplacementLengths)
    pts = [[round(nodes[i].x, 3), round(nodes[i].y, 3), round(nodes[i].z, 3), round(vm[k], 4), round(dl[k], 5)] for k, i in enumerate(ids)]
    return {"ok": True, "nodes": pts, "max_vm": max(vm), "max_disp": max(dl), "count": len(pts),
            "bbox": [bb.XLength, bb.YLength, bb.ZLength]}

def build():
    import FreeCAD, Part, MeshPart, Sketcher
    src = open(job + "/script.py").read()
    check(src)
    safe = {k: v for k, v in __builtins__.__dict__.items() if k not in BANNED_NAMES} if hasattr(__builtins__, "__dict__") else {k: v for k, v in __builtins__.items() if k not in BANNED_NAMES}
    mods = {"math": math, "Part": Part, "FreeCAD": FreeCAD, "Base": FreeCAD.Base, "Sketcher": Sketcher}
    safe["__import__"] = lambda name, *a, **k: mods[name]
    ns = {"__builtins__": safe, "FreeCAD": FreeCAD, "Sketcher": Sketcher, "Part": Part, "Base": FreeCAD.Base, "Vector": FreeCAD.Vector, "math": math}
    def cq_solid(i):
        s = Part.read(job + "/cq_%d.step" % int(i))
        return s.Solids[0] if len(s.Solids) == 1 else s
    ns["cq_solid"] = cq_solid
    exec(compile(src, "script.py", "exec"), ns)
    shape = ns.get("result")
    if shape is None: raise ValueError("script must assign a Part shape to `result`")
    if hasattr(shape, "Shape"): shape = shape.Shape
    if shape.isNull() or not shape.Solids and not shape.Faces: raise ValueError("`result` has no geometry")
    mode = json.load(open(job + "/mode.json")) if os.path.exists(job + "/mode.json") else {"mode": "run"}
    if mode["mode"] == "drawing":
        return drawing(shape, mode.get("params", {}))
    if mode["mode"] == "fem":
        return fem(shape, mode.get("params", {}))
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
