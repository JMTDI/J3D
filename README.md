# J3D — AI 3D design & print

Browser-based 3D design tool: generate models from text, edit them, and print.

- **AI generate**: any OpenAI-compatible endpoint, including local ones (Ollama, llama.cpp `llama-server`, LM Studio, vLLM). Open Settings → *Detect local AI*; no API key needed. Ollama needs `OLLAMA_ORIGINS=*` for browser access. Without a key, a built-in offline generator (robot, vase, house, table, mug, tree, …) is used.
- **Edit**: primitives, move/rotate/scale gizmo, colour, snap, duplicate, drop-to-bed, undo/redo, save/load.
- **Print**: STL export with build-volume checks; one-click upload to OctoPrint or Moonraker. Slice to G-code in your slicer (or printer-side plugin).
- **Flashforge AD5X + OrcaSlicer**: Settings → printer type *Flashforge*, enter the printer IP, serial number and LAN check code (LAN mode on). **Print** slices the model with your installed OrcaSlicer (flatpak or `orca-slicer`) using the AD5X 0.4 nozzle profiles, then uploads the G-code and optionally starts the print. Pick the print profile and filament in Settings. Profiles are read from `~/.config/Orca-Flashforge/system/Flashforge` (override with `J3D_ORCA_PROFILES`; override the command with `J3D_ORCA`). *Send sliced G-code…* uploads a file you sliced yourself. Slicing and uploads go through the dev server, so use `npm run dev`.
- **Three workspaces** (FreeCAD/Orca-inspired, one J3D look):
  - **Design** — FreeCAD-style parametric *Model* tree: Box/Cylinder/Sphere/Cone/Torus/Ellipsoid/Prism/Tube (add or cut), Sketch pad and Revolve from point profiles, Hole, Fillet, Chamfer, Shell, Linear/Polar array, Mirror, Placement and raw Script features (STEP export too) with a property grid. Every edit is rebuilt by headless FreeCAD. *CAD solid (FreeCAD)* generation makes the AI write the first Script feature (offline templates: enclosure, bracket, gear, washer; errors are fed back for up to two repairs). *Open in FreeCAD* opens the model in the GUI (start the server from a desktop terminal). FreeCAD is found at `~/AppImages/freecad.appimage` or via `J3D_FREECAD`.
  - **Prepare** — Orca-style: printer/filament/quality profiles from your Orca-Flashforge install plus walls, infill, pattern, top/bottom layers, supports, brim, layer height, speed, seam, ironing, fuzzy skin, raft, spiral vase, temperatures, and free-form `key = value` boxes that reach any other Orca process/filament setting. *Browse all settings* is a searchable list of every Orca process and filament option (read from Orca itself) with modified markers and per-setting reset. Auto-arrange packs objects on the plate. *Slice plate* runs OrcaSlicer headless, shows a colour-coded layer preview with a layer slider, time and filament estimates, then Print / Send / Export G-code.
  - **Device** — live Flashforge status (temperatures, progress, layer, time, camera) with Pause / Resume / Cancel / Light.
  Scripts run in a restricted sandbox and the API only answers requests from localhost.
- Export: STL, OBJ, GLB.

```
npm install
npm run dev
```
