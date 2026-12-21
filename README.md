# J3D — AI 3D design & print

Browser-based 3D design tool: generate models from text, edit them, and print.

- **AI generate**: any OpenAI-compatible endpoint, including local ones (Ollama, llama.cpp `llama-server`, LM Studio, vLLM). Open Settings → *Detect local AI*; no API key needed. Ollama needs `OLLAMA_ORIGINS=*` for browser access. Without a key, a built-in offline generator (robot, vase, house, table, mug, tree, …) is used.
- **Edit**: primitives, move/rotate/scale gizmo, colour, snap, duplicate, drop-to-bed, undo/redo, save/load.
- **Print**: STL export with build-volume checks; one-click upload to OctoPrint or Moonraker. Slice to G-code in your slicer (or printer-side plugin).
- **Flashforge AD5X + OrcaSlicer**: Settings → printer type *Flashforge*, enter the printer IP, serial number and LAN check code (LAN mode on). **Print** slices the model with your installed OrcaSlicer (flatpak or `orca-slicer`) using the AD5X 0.4 nozzle profiles, then uploads the G-code and optionally starts the print. Pick the print profile and filament in Settings. Profiles are read from `~/.config/Orca-Flashforge/system/Flashforge` (override with `J3D_ORCA_PROFILES`; override the command with `J3D_ORCA`). *Send sliced G-code…* uploads a file you sliced yourself. Slicing and uploads go through the dev server, so use `npm run dev`.
- **FreeCAD (precise CAD)**: pick *CAD solid (FreeCAD)* in the AI panel. The AI writes a FreeCAD Part script (or an offline template: enclosure, bracket, gear, washer), headless FreeCAD builds the exact solid, and it lands in the scene ready to slice. Script errors are fed back to the AI for up to two repairs. *CAD script* lets you edit and re-run; *Open in FreeCAD* opens the STEP in the FreeCAD GUI (start the server from a desktop terminal). FreeCAD is found at `~/AppImages/freecad.appimage` or via `J3D_FREECAD`. Scripts run in a restricted sandbox and the API only answers requests from localhost.
- Export: STL, OBJ, GLB.

```
npm install
npm run dev
```
