# J3D — AI 3D design & print

Browser-based 3D design and print tool: real FreeCAD for CAD with an AI co-designer, a model Library, OrcaSlicer-based slicing and printing. Works from an iPad.

- **AI**: any OpenAI-compatible endpoint, including local ones (Ollama, llama.cpp `llama-server`, LM Studio, vLLM). Open Settings → *Detect local AI*; no API key needed. Ollama needs `OLLAMA_ORIGINS=*` for browser access. The AI chat lives in the CAD tab (open and close it with the AI button).
- **Print**: STL export with build-volume checks; one-click upload to OctoPrint or Moonraker. Slice to G-code in your slicer (or printer-side plugin).
- **Any printer OrcaSlicer supports**: Settings → Printer → pick the **brand** and **printer model and nozzle** (1,200 combinations from 70 makers). Each comes with its own print and filament presets, plate size and type, and nozzle size. The first time, J3D downloads the profiles matching your OrcaSlicer version (about 75 MB from OrcaSlicer's repository, needs `git`); after updating OrcaSlicer run `npm run profiles`. Every maker's profiles have been test-sliced with one printer each, not on real hardware. Uploading over the network works with OctoPrint, Moonraker (Klipper) and Flashforge LAN; for anything else use **Export G-code**.
- **Several printers, like Orca**: Prepare → Printer card → **Add printer**. Each keeps its own name, model and nozzle, connection, bed size and last-used print and filament profile. Pick one from the list to slice and print for it (printing asks by name first); G-code sliced for a different setup is thrown away when you switch. The **Device** tab shows all of them, with live status for the Flashforge ones. Your slicer setting edits and colours in slots 2–4 are shared by printers of the same model.
- **Creality Ender-3 V3 SE**: the printer has no network, so slice and use **Export G-code** to put the file on its SD card, or plug it by USB into a computer running OctoPrint and choose OctoPrint as the printer type. J3D does not print over USB itself. Multicolour needs manual filament changes.
- **Flashforge AD5X + OrcaSlicer**: Settings → printer type *Flashforge*, enter the printer IP, serial number and LAN check code (LAN mode on). **Print** slices the model with your installed OrcaSlicer (flatpak or `orca-slicer`) using the AD5X 0.4 nozzle profiles, then uploads the G-code and optionally starts the print. Pick the print profile and filament in Settings. Profiles are read from `~/.config/Orca-Flashforge/system/Flashforge` (override with `J3D_ORCA_PROFILES`; override the command with `J3D_ORCA`). *Send sliced G-code…* uploads a file you sliced yourself. Slicing and uploads go through the dev server, so use `npm run dev`.
- **Four workspaces:**
  - **CAD** — real FreeCAD with an AI co-designer (see below).
  - **Library** — search Thingiverse, MakerWorld and Printables, paste a file link, import STL / OBJ / 3MF / STEP / IGES / BREP / FCStd (or drop one anywhere; CAD formats open editable in CAD), reopen saved FreeCAD projects. Send models to the Prepare plate or into CAD.
  - **Prepare** — Orca-style: printer / filament / process profiles from your Orca-Flashforge install, a *Quick settings* card (layer height, walls, top/bottom, infill, supports, brim, speeds, temperatures) and **All settings…**, a full editor with Orca's own Printer / Filament / Process tabs, pages and groups, Simple / Advanced / Expert levels, search across every tab, edited-value markers and per-setting reset. Option names, tooltips, ranges and choices come from the OrcaSlicer source (`scripts/gen-orca-schema.py` regenerates `server/orca-schema.json`); values come from the selected profiles; machine G-code is editable too. Settings Orca keeps in a preset but doesn't show on its own tabs (e.g. per-filament flush temperatures, ironing expansion) sit on an *Other settings* page, so every FFF option the engine accepts is editable (resin/SLA options are left out). The slicing engine is the installed OrcaSlicer (2.5.4 flatpak), run headless with your edits applied; its GUI is a desktop window and cannot run inside a browser. Edits are validated, reset when you switch profile, and sent to OrcaSlicer as overrides. Auto-arrange packs objects on the plate. *Slice plate* runs OrcaSlicer headless, shows a colour-coded layer preview with a layer slider, time and filament estimates, then Print / Send / Export G-code.
  - **Device** — live Flashforge status (temperatures, progress, layer, time, camera) with Pause / Resume / Cancel / Light.
  Scripts run in a restricted sandbox and the API only answers requests from localhost.
- Export: STL, OBJ, GLB.

```
npm install
npm run dev
```


**Plan, check and document a design** (Prepare → *Project* and *Print quality*):
- **Ask first:** before building on an empty CAD document, the AI asks up to five questions that change the geometry (what it holds, how it is fixed, size, environment) and says when an off-the-shelf part is the better choice (*Make it anyway* continues). Answers are added to the prompt; follow-up edits don't ask again. Untick *Ask first* to turn it off. The CAD prompts also carry a condensed FDM playbook (minimum walls, hole clearances, overhangs).
- **Parts list:** printed parts (grouped, with weight and filament cost from your material, infill and $/kg) plus editable hardware rows with supplier, link, unit price and quantity, spares %, and Amazon / AliExpress / Google Shopping search links per row. *Suggest hardware* asks the AI. Export CSV, Markdown or print. It is saved in the project file.
- **Assembly guide:** a step list from your parts list (built in), or written by the AI from the CAD model; edit it, save as Markdown or print it with a picture of the plate.
- **Print check:** bed fit (and whether turning 90° helps), overhang share with the best of six orientations, bed contact and thin walls (rays through the mesh). Sending a plate to Orca also warns when something does not fit the bed.
- **Print quality:** *Detail* (layer height 0.28–0.08 mm) and *Strength* (walls, infill, shell layers) sliders set the process settings (the same ones as Quick settings and the full editor, so you can still fine-tune them). A flow warning compares layer height × speed with your hotend's max volumetric flow, with a rough time and weight estimate.

## CAD workspace (live FreeCAD) and iPad access

The **CAD** tab is the default. It drives a persistent, real FreeCAD document (headless `freecadcmd`, FreeCAD 1.1) running on the computer that hosts J3D; the browser is only the UI. Everything you do is a real FreeCAD operation inside an undoable transaction, so the model stays parametric:

- **Add** Box / Cylinder / Sphere / Cone / Torus, **Sketch** (see below) then **Pad**, **Pocket** or **Revolve**, **Union / Cut / Intersect**, **Fillet / Chamfer**, copy, delete, hide.
- **Sketcher** (solved by FreeCAD's real Sketcher solver on every edit): sketch on XY / XZ / YZ with an offset, or on any flat face of a solid; edit an existing sketch (inspector button or double-click in the tree). Draw: point, line, polyline, rectangle (corner / centre / rounded), slot, circle (centre / 3-point), arc (centre / 3-point), ellipse, elliptical arc, B-spline (control points / through points / closed), polygon, construction mode, snapping and auto-constraints. Constrain: coincident, point-on-object, horizontal, vertical, parallel, perpendicular, tangent, equal, symmetric, block, lock, distance / horizontal / vertical distance, radius, diameter, angle; driving or reference (named) dimensions, a constraint list with editing, and a live degrees-of-freedom / redundant / conflicting status. Modify: trim, extend, split, fillet, chamfer, mirror, copy, rotate, rectangular array, carbon copy, external geometry from other bodies, delete, undo/redo. Not supported: hyperbola / parabola arcs, offset, scale and move tools.
- The model tree and the property inspector (steppers, named sketch dimensions, placement) edit the real FreeCAD properties; the model recomputes and updates live. Undo/redo are FreeCAD's own.
- **Project** menu: new, save (to `~/J3D-projects`, override with `J3D_PROJECTS`), open, import STEP/STL/FCStd, export STEP/STL/FCStd. The document is autosaved and restored on restart.
- **AI co-designer** (bar at the bottom): describes what you want; the model sees the live document (objects, parameters, sizes) and answers with a list of FreeCAD operations (including raw Python for anything else). The plan runs as one undo group; a failed or invalid plan is rolled back and the model repairs it (twice at most). Result checks (build volume, below the plate) are reported and **Undo this** reverts the whole edit. Tick *Search the web* in the chat (or just ask for it, e.g. "search the web for sizes") and J3D searches, then **reads the pages and PDFs** it finds; a link you paste is always read. The answer lists the sources. Pages that refuse automated reading only give their search summary, and many parts simply have no published sizes, so measure the real part. The Python (`exec`) operation is off for requests that used web pages, so a page can't make the AI run code. Web search uses the same provider as the Sculpt chat (see *Web search for the AI*). Uses the AI endpoint from Settings; calls go through the server, so `localhost` means the computer running the model, also when you use an iPad. For a model on your own network (localhost, a private or Tailscale address, a `.local` name) J3D switches the model's thinking off, so it answers faster and can't use up the reply limit before writing anything.
- **Prepare / Slice & Print:** *Prepare* in the toolbar exports the solids as STL into the Prepare workspace, where the real OrcaSlicer engine slices and the Flashforge bridge sends the print.

**Use it from an iPad (or any device on your network):** start the server on the computer with `npm run lan` and open the printed URL (or `http://3d.local:6978/`) in Safari. There is no PIN: any device on your home network (private address ranges only, and a matching `Host` header) can use it, so only run it on a network you trust. Requests made by other websites are refused. The FreeCAD `exec` step runs Python as you. Slicing, FreeCAD and the printer connection all stay on that computer. Choose Share → Add to Home Screen for a full-screen app; the status bar is opaque so the header is never covered (re-add the icon after changing this).

**Settings sync:** printer address / serial / key, slicer edits, filament slots, API keys, parts list and the other saved settings are stored on the computer (`~/.cache/j3d/prefs.json`) and shared by every device. A device that was changed elsewhere shows a Reload bar. Layout choices (AI panel open, navigation style, open sections) stay per device. Printer fields that are still empty are filled from the printer preset in the computer's real OrcaSlicer, and the filament and process presets saved in real OrcaSlicer (`~/.config/OrcaSlicer/user`) appear in the slicer pickers.

With `npm run lan` the server also announces itself as `3d.local` (override with `J3D_HOST`), so `http://3d.local:6978/` works on an iPad or Mac without knowing the IP; the raw IP is printed too. To start it automatically at login: put a user unit like `~/.config/systemd/user/j3d.service` (`J3D_LAN=1`, `node node_modules/vite/bin/vite.js --port 6978 --strictPort`, working directory = this repo) and run `systemctl --user enable --now j3d`. Give the computer a fixed address (router DHCP reservation, or `nmcli con mod <wifi> ipv4.method manual ipv4.addresses <ip>/24 ipv4.gateway <router> ipv4.dns <router>`) so the IP fallback keeps working.

**Tailscale** (private, encrypted access from your own devices, at home or away): run `sudo tailscale up` and sign in, then `sudo tailscale serve --bg 6978`, which prints an `https://<computer>.<tailnet>.ts.net` address. Install Tailscale on each device with the same account. J3D has no PIN, so anyone on your tailnet can use it; don't use `tailscale funnel`, which would expose it to the internet. Start J3D without `J3D_LAN=1` to close plain home-network access and keep only this computer and Tailscale.

Environment: `J3D_FREECAD` (AppImage), `J3D_FREECAD_ROOT` / `J3D_FREECADCMD` (an extracted or installed FreeCAD), `J3D_LAN=1`, `J3D_PROJECTS`. The AppImage is extracted once to `~/.cache/j3d/freecad`.

## Advanced FreeCAD / Orca integration

**FreeCAD (real engine):** multi-body assemblies with placement and mates, constrained sketches (the real Sketcher solver),
TechDraw-style drawing sheets (SVG), and CalculiX FEM stress tests (pressure loads, region fixtures) coloured onto the model.

**OrcaSlicer (real engine, J3D's own UI):** J3D has no embedded Orca window: the Prepare workspace is J3D's own UI, and slicing runs the real OrcaSlicer binary headless (flatpak `com.orcaslicer.OrcaSlicer` or `orca-slicer`; Orca's settings schema comes from its source), so G-code and the Flashforge `.gcode.3mf` are Orca's own output.
- *Per-object settings* — Design → Slicer settings: any Orca process key (`key = value`) applied to one object.
- *Per-region settings* — "+ Region" adds a modifier box; its settings apply only inside it.
- *Support control* — "+ Blocker" / "+ Enforcer" boxes (Orca's volumes; a box approximation of painted supports).
- *Multi-colour* — four filament slots (Prepare → Filament); assign objects to slots. Orca rejects mixes with incompatible
  nozzle temperatures (e.g. PLA + PETG). Sending to the AD5X material station is best-effort and unverified on hardware.
- *3MF projects* — Save/Open 3MF in Orca's native layout (objects, parts, modifiers, per-object settings).

Limits: TechDraw has bbox dimensions only;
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

**Exact numbers:** select an object and type its position or rotation. In Prepare the **Object** panel has Position X/Y (the object's centre, from the plate's front-left corner), Z (gap above the plate) and Rotation X/Y/Z in degrees. In CAD the same kind of boxes are in **Properties** under *Position & rotation*.

**Mobile:** on narrow screens the side panels become slide-over drawers (menu and properties buttons in the header), the toolbar scrolls sideways, one finger orbits, two fingers pan/zoom, and a long-press opens the context menu.

**Right-click menu:** in CAD, right-click (or long-press on touch) a shape or a Model-tree row for Edit sketch / Pad / Pocket / Revolve, Fillet, Chamfer, Union / Cut / Intersect, Copy, Rename, Hide, Zoom, Send to Prepare and Delete. Empty space offers Add shape, New sketch, view presets, Undo / Redo and Project. Inside the sketcher it offers Finish shape, Select all, Delete, Undo / Redo, Done and Discard. In Prepare it has Move / Rotate / Scale, Duplicate, Drop to bed and Delete on a model, and Slice / Arrange / Undo on the plate. Right-drag still pans.

**Navigation (FreeCAD-style):** a view cube (click a face for Front/Top/Right/Rear/Bottom/Left), keys 0–6 for standard views,
F to fit, zoom-to-cursor, and three mouse styles (Orbit, FreeCAD gesture, middle-button orbit). The build plate is see-through
so you can orbit below it; toggle with the grid button under the cube.

## Model library

The **Library** tab.

- **All sites** (default) searches every available provider at once and interleaves the results; the chips above the search box filter to a single site. Each card is tagged with its source.
- **Printables**: search and download work without an account. Older models download directly from Printables' file CDN; Printables refuses anonymous downloads of newer models, which are listed with *download in browser* (use the *View on Printables* link, then drop the file onto J3D).
- **Thingiverse**: search and download straight into the scene. Needs a free app token (thingiverse.com/developers) in Settings → Model library.
- **MakerWorld**: search and file lists work without an account. MakerWorld only serves downloads to logged-in users, so download the 3MF on the site and drop it on J3D. Optionally paste your makerworld.com `token` cookie in Settings to try direct download (untested).
- **MyMiniFactory**: search and download with a free API key (myminifactory.com/settings/developer) in Settings → Model library. Not tested with a real key yet.
- **Link**: paste a direct https link to an STL/3MF/OBJ. Local and private addresses are refused, and files are capped at 120 MB.
- **File / drag and drop**: STL, OBJ, 3MF, STEP, IGES, BREP and FCStd.
- **Download button** (bottom of a model's sheet): imports all of the model's files when the site allows direct download. Otherwise it opens the model's page in a small window, where you log in or pass the site's check yourself and save the files.
- **Downloads watcher**: model files saved to `~/Downloads` (override with `J3D_DOWNLOADS`) on the computer running J3D are imported automatically into a J3D tab open on that computer. ZIP files are ignored. Other devices use *Import downloaded files*.
- **"Download to J3D" bar** (optional, computer only): get the add-on from Settings → Model library → *Download browser add-on* and unzip it (or use the `extension` folder of this repo). In Brave open `brave://extensions`, turn on *Developer mode*, choose *Load unpacked* and pick that folder. Model pages opened by the Download button then get a bar at the bottom that presses the site's own download button, one per tap.

Imported models land on the bed; CAD formats open in CAD. "Add & slice" jumps to Prepare. Check each model's license.

## AI print profiles

Prepare → Process → **✨ Create with AI…**: pick any filament OrcaSlicer knows (**brand**, then **filament**: about 1,060 from 69 brands including Bambu Lab's catalogue; ones your printer has no preset to start from are greyed out), or fill in **brand**, **material** and **kind** yourself (e.g. `Sunlu` / `PLA` / `Silk`), describe the print you want (or tap Strong, Smooth & detailed, Fast draft, Fuzzy texture or Vase mode) and press **Create**. CF, GF, Glow and similar filled filaments need a hardened nozzle.

The Filament list in Prepare also offers OrcaSlicer's shared filament library (several hundred brand and generic presets) under the printer's own.

- With **Search the web** ticked, J3D runs several searches for that filament and printer, reads the best pages and PDF data sheets (manufacturer pages first), and gives the settings from them to the AI model picked in J3D. Sources are listed with links. Searches use your search key (Settings → Serper.dev) or the server's search provider; PDFs need `pdftotext`. Pages that refuse automated reading only contribute their search summary.
- You get a **filament profile** (temperatures, bed, fans, flow, max volumetric speed, retraction) built on the closest preset of the same material, and a **print profile** for your goal, each value with a short reason. **Save & use** stores both as normal profiles named for the printer (`… @AD5X`, `… @Ender-3 V3 SE`); remove one with the × next to it.
- The model may only change the settings listed in `src/aiprofile-rules.js`, within limits for the material and the printer (the Ender-3 V3 SE has no ABS/ASA preset of its own, so those start from OrcaSlicer's generic library preset; it's an open printer, so expect warping). It can't touch G-code or printer settings.

Web values are read by an AI and can be wrong: compare temperatures with the spool label and do a test print.

## Importing OrcaSlicer profiles

Prepare → Process → **Import profiles (Orca JSON / bundle)…** accepts exported Orca presets (`.json`) and bundles (`.orca_filament`, `.zip`; Bambu Studio `.bbsflmt`/`.bbscfg` too). Imported profiles join the filament and print-profile lists (a × button removes them) and are stored in `~/.cache/j3d/profiles`. Printer/machine profiles are ignored, since J3D slices for the printer model picked in Settings, so a profile made for another printer keeps its speeds and accelerations. Check them before printing.

## Fix slice errors with AI

When slicing fails, the error appears under the Slice button with a **Fix with AI** button. The model sees the slicer's message, your current settings and the object count, then proposes changes to known settings only (for example turning off spiral vase or removing a bad override). Changes are listed, and **Slice again** retries. If the cause is the model itself (non-manifold, too large), the model explains what to change. Needs an AI model selected.

## Sending to a Flashforge printer

Like Orca-Flashforge, J3D sends a `.3mf` package (G-code, thumbnails, slice info) to the printer, produced by OrcaSlicer itself. If the printer rejects it, J3D sends plain G-code instead. Change this under Settings → Printer → Send format. **Export .gcode.3mf** in Prepare saves the same package.
