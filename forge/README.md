# J3D forge: modded OrcaSlicer + modded FreeCAD as one app

Goal: one application where the real FreeCAD kernel/workbenches and the real OrcaSlicer slicer share a
document, instead of J3D shelling out to either.

## Architecture

OrcaSlicer (wxWidgets/GTK) and FreeCAD (Qt) cannot share one window or event loop, so the merge is
**Orca as the host app, FreeCAD as a live in-session service**:

```
OrcaSlicer (modded, host window)           FreeCAD (modded, child process)
  Design tab  ──── JSON lines over pipe ──▶  forge/freecad/j3d_service.py
  (model tree, dimensions)                   open / tree / set / recompute / mesh / export
  Plate  ◀─── tessellated bodies ───────────  real Part/PartDesign/Sketcher/FEM
  slicing, preview, printer send
```

- Orca already ships a parametric Design tab (OCCT), a Python plugin host and MCP control, so FreeCAD plugs
  in beside them rather than replacing them: *Commit to Plate* takes meshes from the live FreeCAD document,
  and editing a dimension recomputes in FreeCAD and refreshes the plate object.
- Model recipe (`.FCStd`) travels inside the Orca project 3MF, like the Design tab's own recipe.
- J3D's AI, parts list, checks and assembly guide stay in the J3D web app and talk to the same service.

## Layout

| Path | What |
| --- | --- |
| `freecad/j3d_service.py` | The FreeCAD side of the bridge. Works with stock FreeCAD today (tested against 1.1.1). |
| `scripts/build-freecad.sh` | Builds FreeCAD from source with pixi (conda-forge toolchain, no sudo). |
| `scripts/build-orca.sh` | Builds OrcaSlicer from source in Docker (Ubuntu 24.04). |
| `patches/` | Patches applied to the Orca and FreeCAD sources (added as they are written). |

Sources are cloned to `~/j3d-forge` (`J3D_FORGE`): `freecad` at tag 1.1.4 and `orca` at v2.5.4.

## Building here

- Needs `pixi` (github.com/prefix-dev/pixi/releases) in `$J3D_FORGE/bin`, and Docker.
- Behind a TLS-intercepting proxy, bake its CA into a base image and point the Orca build at it:
  `ORCA_DOCKER_BASE_IMAGE`. Orca's script runs `docker build --pull`, so build the runner image yourself
  with the same Dockerfile and tag it with the name `build_linux.sh -D` prints, or it fails resolving the base.
- A full FreeCAD compile is ~6,700 steps and Orca's dependency build is hours more; on 4 cores run them one
  after the other.

## Service protocol

One JSON object per line on stdin, one reply per line on stdout (`{"id","ok","result"|"error"}`):
`ping`, `new`, `open`, `save`, `exec`, `tree`, `set {obj,prop,value}`, `recompute`, `mesh {objs?,tol?}`,
`export {path,format}`, `params`. `mesh` returns base64 float32 vertices and uint32 triangles per body (mm, Z up).

```
~/AppImages/freecad.appimage -c "exec(open('forge/freecad/j3d_service.py').read())"
```

## Status

Verified in the built, modded Orca 2.5.4 (under Xvfb): the **FreeCAD** tab starts the real FreeCAD (1.1.1 AppImage) as a
child process, lists its objects, edits properties (Length 40 -> 60 recomputed), and **Commit to Plate** puts the
body on Orca's plate at the right size (60 x 25 x 10 mm, 15000 mm³).

Known gaps: Commit adds a new object each time (it does not replace the last commit); the UI blocks while FreeCAD
starts (AppImage extraction is slow, a built `FreeCADCmd` is much faster); the `.FCStd` is not yet stored in the
project 3MF; the FreeCAD source build is paused (see `scripts/build-freecad.sh`).
