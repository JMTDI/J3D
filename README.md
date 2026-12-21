# J3D — AI 3D design & print

Browser-based 3D design tool: generate models from text, edit them, and print.

- **AI generate**: any OpenAI-compatible endpoint, including local ones (Ollama, llama.cpp `llama-server`, LM Studio, vLLM). Open Settings → *Detect local AI*; no API key needed. Ollama needs `OLLAMA_ORIGINS=*` for browser access. Without a key, a built-in offline generator (robot, vase, house, table, mug, tree, …) is used.
- **Edit**: primitives, move/rotate/scale gizmo, colour, snap, duplicate, drop-to-bed, undo/redo, save/load.
- **Print**: STL export with build-volume checks; one-click upload to OctoPrint or Moonraker. Slice to G-code in your slicer (or printer-side plugin).
- **Flashforge AD5X / 5M**: Settings → printer type *Flashforge*, enter the printer IP, serial number and LAN check code (turn on LAN mode on the printer). The AD5X only prints G-code, so either slice the STL yourself and use *Send sliced G-code*, or set a slicer command and Print slices and uploads in one click:
  `J3D_SLICER_CMD="prusa-slicer --export-gcode --load /path/ad5x.ini --output {out} {in}" npm run dev`
  (Orca CLI works the same way.) Uploads go through the dev server, so use `npm run dev`/`npm run preview`.
- Export: STL, OBJ, GLB.

```
npm install
npm run dev
```
