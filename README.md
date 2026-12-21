# J3D — AI 3D design & print

Browser-based 3D design tool: generate models from text, edit them, and print.

- **AI generate**: any OpenAI-compatible endpoint, including local ones (Ollama, llama.cpp `llama-server`, LM Studio, vLLM). Open Settings → *Detect local AI*; no API key needed. Ollama needs `OLLAMA_ORIGINS=*` for browser access. Without a key, a built-in offline generator (robot, vase, house, table, mug, tree, …) is used.
- **Edit**: primitives, move/rotate/scale gizmo, colour, snap, duplicate, drop-to-bed, undo/redo, save/load.
- **Print**: STL export with build-volume checks; one-click upload to OctoPrint or Moonraker. Slice to G-code in your slicer (or printer-side plugin).
- **Flashforge AD5X + OrcaSlicer**: Settings → printer type *Flashforge*, enter the printer IP, serial number and LAN check code (LAN mode on). **Print** slices the model with your installed OrcaSlicer (flatpak or `orca-slicer`) using the AD5X 0.4 nozzle profiles, then uploads the G-code and optionally starts the print. Pick the print profile and filament in Settings. Profiles are read from `~/.config/Orca-Flashforge/system/Flashforge` (override with `J3D_ORCA_PROFILES`; override the command with `J3D_ORCA`). *Send sliced G-code…* uploads a file you sliced yourself. Slicing and uploads go through the dev server, so use `npm run dev`.
- **Three workspaces** (FreeCAD/Orca-inspired, one J3D look):
  - **Design** — FreeCAD-style parametric *Model* tree: Box/Cylinder/Sphere/Cone/Torus/Ellipsoid/Prism/Tube (add or cut), Sketch pad and Revolve from point profiles, Hole, Fillet, Chamfer, Shell, Linear/Polar array, Mirror, Placement and raw Script features (STEP export too) with a property grid. Every edit is rebuilt by headless FreeCAD. *CAD solid (FreeCAD)* generation makes the AI write the first Script feature (offline templates: enclosure, bracket, gear, washer; errors are fed back for up to two repairs). *Open in FreeCAD* opens the model in the GUI (start the server from a desktop terminal). FreeCAD is found at `~/AppImages/freecad.appimage` or via `J3D_FREECAD`.
  - **Prepare** — Orca-style: printer / filament / process profiles from your Orca-Flashforge install, a *Quick settings* card (layer height, walls, top/bottom, infill, supports, brim, speeds, temperatures) and **All settings…**, a full editor with Orca's own Printer / Filament / Process tabs, pages and groups, Simple / Advanced / Expert levels, search across every tab, edited-value markers and per-setting reset. Option names, tooltips, ranges and choices come from the OrcaSlicer source (`scripts/gen-orca-schema.py` regenerates `server/orca-schema.json`); values come from the selected profiles; machine G-code is editable too. Edits are validated, reset when you switch profile, and sent to OrcaSlicer as overrides. Auto-arrange packs objects on the plate. *Slice plate* runs OrcaSlicer headless, shows a colour-coded layer preview with a layer slider, time and filament estimates, then Print / Send / Export G-code.
  - **Device** — live Flashforge status (temperatures, progress, layer, time, camera) with Pause / Resume / Cancel / Light.
  Scripts run in a restricted sandbox and the API only answers requests from localhost.
- Export: STL, OBJ, GLB.

```
npm install
npm run dev
```

## Advanced FreeCAD / Orca integration

**FreeCAD (real engine):** multi-body assemblies with placement and mates, constrained sketches (the real Sketcher solver),
TechDraw-style drawing sheets (SVG), and CalculiX FEM stress tests (pressure loads, region fixtures) coloured onto the model.

**OrcaSlicer (real CLI):**
- *Per-object settings* — Design → Slicer settings: any Orca process key (`key = value`) applied to one object.
- *Per-region settings* — "+ Region" adds a modifier box; its settings apply only inside it.
- *Support control* — "+ Blocker" / "+ Enforcer" boxes (Orca's volumes; a box approximation of painted supports).
- *Multi-colour* — four filament slots (Prepare → Filament); assign objects to slots. Orca rejects mixes with incompatible
  nozzle temperatures (e.g. PLA + PETG). Sending to the AD5X material station is best-effort and unverified on hardware.
- *3MF projects* — Save/Open 3MF in Orca's native layout (objects, parts, modifiers, per-object settings).

Limits: the sketcher is a constraint DSL rather than a full interactive sketcher; TechDraw has bbox dimensions only;
FEM is pressure-only on a coarse mesh.

## Web search for the AI

The chat has a **Search web** toggle: the dev server looks your request up and gives the top results to the model (dimensions, reference details). Endpoint: `GET /api/search?q=…` (local access only). Provider, by priority:

1. Serper — [serper.dev](https://serper.dev) (Google results). Paste the key in **Settings → Web search**, or put `SERPER_API_KEY` in a git-ignored `.env` file or the environment (restart the server after changing it).
2. `SEARXNG_URL` — your own SearXNG instance with JSON output enabled.
3. `BRAVE_API_KEY` — Brave Search API.
4. Otherwise DuckDuckGo, which often blocks automated requests, so use one of the above.

## Interface

Three guided steps (Design → Prepare → Device) with collapsible side panels, a floating transform toolbar,
an AI chat at the bottom of the viewport (follow-up messages such as "make it taller" edit the last result; the model sees the recent conversation), and a status bar showing printer/AI connection.
Shortcuts: W/E/R move/rotate/scale, G drop to bed, Ctrl+D duplicate, Del delete, Enter in the chat to send.

**Mobile:** on narrow screens the side panels become slide-over drawers (menu and properties buttons in the header), the toolbar scrolls sideways, one finger orbits, two fingers pan/zoom, and a long-press opens the context menu.

**Navigation (FreeCAD-style):** a view cube (click a face for Front/Top/Right/Rear/Bottom/Left), keys 0–6 for standard views,
F to fit, zoom-to-cursor, and three mouse styles (Orbit, FreeCAD gesture, middle-button orbit). The build plate is see-through
so you can orbit below it; toggle with the grid button under the cube.

## AI builds sketches, not scripts

In **CAD solid (FreeCAD)** mode the model returns an editable feature tree (constrained sketches, pads, revolves, holes, fillets, patterns). Nothing is run as code. You can open any sketch in the Model tree and change it, or ask the assistant to modify it ("Edit last result"). Invalid trees are sent back to the model for up to two repairs. The manual Script feature still exists.

## Model library

Toolbar-free: **Model library…** at the top of the left panel.

- **Thingiverse**: search and download straight into the scene. Needs a free app token (thingiverse.com/developers) in Settings → Model library.
- **MakerWorld**: search and file lists work without an account. MakerWorld only serves downloads to logged-in users, so download the 3MF on the site and drop it on J3D. Optionally paste your makerworld.com `token` cookie in Settings to try direct download (untested).
- **Printables**: search and preview work without an account. Printables protects downloads with a Turnstile check, so download the file in your browser and drop it on J3D.
- **Link**: paste a direct https link to an STL/3MF/OBJ. Local and private addresses are refused, and files are capped at 120 MB.
- **File / drag and drop**: STL, OBJ and 3MF.

Imported models land on the bed. "Add & Prepare" jumps to the slicer. Check each model's license.

## Importing OrcaSlicer profiles

Prepare → Quality → **Import filament / print profiles…** accepts exported Orca presets (`.json`) and bundles (`.orca_filament`, `.zip`; Bambu Studio `.bbsflmt`/`.bbscfg` too). Imported profiles join the filament and print-profile lists (a × button removes them) and are stored in `~/.cache/j3d/profiles`. Printer/machine profiles are ignored, since J3D slices for the AD5X, so a profile made for another printer keeps its speeds and accelerations. Check them before printing.

## Fix slice errors with AI

When slicing fails, the error appears under the Slice button with a **Fix with AI** button. The model sees the slicer's message, your current settings and the object count, then proposes changes to known settings only (for example turning off spiral vase or removing a bad override). Changes are listed, and **Slice again** retries. If the cause is the model itself (non-manifold, too large), the model explains what to change. Needs an AI model selected.

## Sending to a Flashforge printer

Like Orca-Flashforge, J3D sends a `.3mf` package (G-code, thumbnails, slice info) to the printer, produced by OrcaSlicer itself. If the printer rejects it, J3D sends plain G-code instead. Change this under Settings → Printer → Send format. **Export .gcode.3mf** in Prepare saves the same package.
