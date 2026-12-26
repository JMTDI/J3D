# J3D — AI 3D design & print

J3D is a free, open-source app for designing, preparing and printing 3D models. You design in a real FreeCAD (with an AI co-designer if you connect a model), find models in the Library, and slice with the real OrcaSlicer. It is a desktop app for Windows, macOS and Linux, and an iPad or another computer can use it over your network.

**This is an early pre-release (0.6.0).** J3D is tested by automated slicing and CAD checks, but the Windows and macOS apps have not been clicked through by hand, and prints have not been verified on real hardware. **Check the sliced G-code before printing** (layers, temperatures, the right printer) and watch the print. Please report problems in [Issues](https://github.com/JMTDI/J3D/issues).

## Download

Get the installer for your system from the [Releases page](https://github.com/JMTDI/J3D/releases):

| Your computer | File |
| --- | --- |
| Windows (64-bit Intel/AMD) | `J3D-…-win-x64.exe` |
| Mac with an Apple chip (M1 or later) | `J3D-…-mac-arm64.dmg` |
| Mac with an Intel chip | `J3D-…-mac-x64.dmg` |
| Linux, Ubuntu/Debian package (64-bit Intel/AMD) | `J3D-…-linux-amd64.deb` |
| Linux, single file that runs without installing (64-bit Intel/AMD) | `J3D-…-linux-x86_64.AppImage` |

The `.sig` files beside them are for the app's update check; you don't need to download them. The Linux builds need Ubuntu 24.04 or an equally new system.

**OrcaSlicer and FreeCAD are inside the app**, with the printer profiles, so there is nothing else to install. They get no menu entries or shortcuts of their own, and any copy you already have stays installed as it is. To keep the installers small, the parts of the two that J3D never uses (their windows, FreeCAD's building and CNC workbenches, science libraries) are left out (`scripts/trim-tools.mjs`); they are still a few hundred MB.

**Your system will warn you the first time**, because the installers are not signed with an Apple or Microsoft certificate:

- **Windows:** choose *More info → Run anyway*.
- **macOS:** open the app once (macOS refuses), then go to *System Settings → Privacy & Security → Open Anyway*.
- **Linux AppImage:** make it executable (`chmod +x J3D-*.AppImage`) and run it. It needs FUSE 2; on Ubuntu 24.04 that is `sudo apt install libfuse2t64`.

## What it does

- **AI** (optional; you bring the model): any OpenAI-compatible endpoint, including local ones (Ollama, llama.cpp `llama-server`, LM Studio, vLLM). For one on the computer running J3D, open Settings → *Detect local AI*; no API key needed. With a cloud service, what you ask and the details of your design are sent to it. The AI chat lives in the CAD tab (open and close it with the AI button).
- **Any printer OrcaSlicer supports**: Settings → Printer → pick the **brand** and **printer model and nozzle** (1,200 combinations from 70 makers). Each comes with its own print and filament presets, plate size and type, and nozzle size. The desktop app carries these profiles; when run from source, J3D downloads them the first time (about 75 MB from OrcaSlicer's repository, needs `git`), and `npm run profiles` fetches them again after you update OrcaSlicer. Every maker's profiles have been test-sliced with one printer each, not on real hardware. Uploading over the network works with OctoPrint, Moonraker (Klipper) and Flashforge LAN; for anything else use **Export G-code**.
- **Several printers, like Orca**: Prepare → Printer card → **Add printer**. Each keeps its own name, model and nozzle, connection, bed size and last-used print and filament profile. Pick one from the list to slice and print for it (printing asks by name first); G-code sliced for a different setup is thrown away when you switch. The **Device** tab shows all of them, with live status for the Flashforge ones. Your slicer setting edits and colours in slots 2–4 are shared by printers of the same model.
- **Creality Ender-3 V3 SE**: the printer has no network, so slice and use **Export G-code** to put the file on its SD card, or plug it by USB into a computer running OctoPrint and choose OctoPrint as the printer type. J3D does not print over USB itself. Multicolour needs manual filament changes.
- **Flashforge AD5X + OrcaSlicer**: Settings → printer type *Flashforge AD5X / 5M (LAN)*, enter the printer IP, serial number and LAN check code (LAN mode on). **Print** slices the model with OrcaSlicer, then uploads it and optionally starts the print. Pick the print profile and filament in Prepare. If Orca-Flashforge is installed, its Flashforge profiles are used first (override the folder with `J3D_ORCA_PROFILES`, and the slicer command with `J3D_ORCA`). *Send sliced G-code…* uploads a file you sliced yourself.
- **Four workspaces:**
  - **CAD** — real FreeCAD with an AI co-designer (see below).
  - **Library** — search Thingiverse, MakerWorld and Printables, paste a file link, import STL / OBJ / 3MF / STEP / IGES / BREP / FCStd (or drop one anywhere; CAD formats open editable in CAD), reopen saved FreeCAD projects. Send models to the Prepare plate or into CAD.
  - **Prepare** — Orca-style: OrcaSlicer's printer / filament / process profiles, a *Quick settings* card (layer height, walls, top/bottom, infill, supports, brim, speeds, temperatures) and **All settings…**, a full editor with Orca's own Printer / Filament / Process tabs, pages and groups, Simple / Advanced / Expert levels, search across every tab, edited-value markers and per-setting reset. Option names, tooltips, ranges and choices come from the OrcaSlicer source (`scripts/gen-orca-schema.py` regenerates `server/orca-schema.json`); values come from the selected profiles; machine G-code is editable too. Settings Orca keeps in a preset but doesn't show on its own tabs (e.g. per-filament flush temperatures, ironing expansion) sit on an *Other settings* page, so every FFF option the engine accepts is editable (resin/SLA options are left out). The slicing engine is the real OrcaSlicer (2.5.4 in the desktop app; your installed one when run from source), run headless with your edits applied; its GUI is a desktop window and cannot run inside a browser. Edits are validated, reset when you switch profile, and sent to OrcaSlicer as overrides. Auto-arrange packs objects on the plate. *Slice plate* runs OrcaSlicer headless, shows a colour-coded layer preview with a layer slider, time and filament estimates, then Print / Send / Export G-code.
  - **Device** — live Flashforge status (temperatures, progress, layer, time, camera) with Pause / Resume / Cancel / Light.
- Export: STL, OBJ, GLB.

## Running from source

This is for development, or if you don't want the installers. Nothing is bundled this way, so you need:

- **Node.js** 22.12 or newer, and `git`.
- **OrcaSlicer**, installed (J3D is tested with 2.5.4). On Linux the flatpak or an `orca-slicer` on your `PATH`; on Windows and macOS a normal install. `J3D_ORCA` sets a different command.
- **FreeCAD** 1.0 or newer (tested with 1.1). On Windows and macOS a normal install is found. On Linux a distribution package is not picked up by itself: put the official AppImage at `~/AppImages/freecad.appimage`, or set one of the variables below.
- Optional: `pdftotext`, so the AI can read PDF data sheets.

```
git clone https://github.com/JMTDI/J3D.git
cd J3D
npm install
npm run dev
```

Then open `http://localhost:6978/`.

Environment: `J3D_FREECAD` (path to the AppImage), `J3D_FREECAD_ROOT` / `J3D_FREECADCMD` (an extracted or installed FreeCAD), `J3D_LAN=1`, `J3D_PROJECTS`, `J3D_DATA`. The AppImage is extracted once to `~/.cache/j3d/freecad`.

### Building the installers

Push the `installers` branch or a `v*` tag, or run the **Desktop installers** workflow. GitHub builds them and attaches them to a draft release, which the maintainer checks and publishes. The workflow needs a signing key (see *Updates* below). For the computer you are on, `npm run tools` fetches what goes inside (official releases, checked against the checksums in `scripts/tools.json`) and `npm run dist` builds into `release/`. `npm run desktop` runs the app without packaging it.

## Desktop app (Windows, Linux, macOS)

The same J3D in its own window, with no terminal.

**Other computers on the same network** (the app's **Network** menu):

- *Share with other computers on this network* lets other computers, tablets and phones use this computer's J3D: its printers, slicer and FreeCAD. It asks you to set a password first (Settings → *Password for other devices*), and they sign in with it. *Addresses for other devices…* lists what to open. Allow J3D through the firewall if asked.
- *Use J3D on another computer…* finds computers that are sharing (or takes a typed address) and shows their J3D in this window. Slicing and printing then happen there. *Use J3D on this computer* switches back.

If J3D is already running on the computer (for example as a service), the app shows that one.

**Your plate is kept:** what is on the Prepare plates is saved in the browser or app and comes back after a reload or restart. **Clear all** empties it. Colours can be changed in Settings → *Colour theme*.

**Earlier versions:** if something gets removed, bring it back from **Earlier versions…** (under the plate list in Prepare, or in CAD's **Project** menu). A version is kept just before something is removed, and every 10 minutes while you work; the newest 20 are kept. Restoring keeps what you had, so you can switch back. Plate versions are kept by each browser or app; CAD versions are on the computer running J3D (`cad/versions` in the data folder).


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
- **AI co-designer** (the **AI** button): describes what you want; the model sees the live document (objects, parameters, sizes) and answers with a list of FreeCAD operations (including raw Python for anything else). A whole edit, however many steps, is one undo step; a failed or invalid plan is rolled back and the model repairs it (twice at most), and a result that sticks out of the build volume, sinks below the plate or sits on top of an older part gets one more try. Result checks are reported and **Undo this** reverts the whole edit and **Try again** replaces it with a fresh attempt; your messages have **Edit** and **Copy**. If the model keeps getting a step wrong, the rest is still built and you are told something was left out. Shaped things (vehicles, buildings, stands) are built from a side outline; how good they look depends on the model you connect, and small local models give simple, blocky results. Tick *Search the web* in the chat (or just ask for it, e.g. "search the web for sizes") and J3D searches, then **reads the pages and PDFs** it finds; a link you paste is always read. The answer lists the sources. Pages that refuse automated reading only give their search summary, and many parts simply have no published sizes, so measure the real part. J3D shows you any Python (`exec`) the model wants to run, and runs it only if you allow it; read it first, because text from imported files and web pages reaches the model. `exec` is also off for requests that used web pages. For the search provider, see *Web search for the AI*. Uses the AI endpoint from Settings; calls go through the server, so `localhost` means the computer running the model, also when you use an iPad. For a model on your own network (localhost, a private or Tailscale address, a `.local` name) J3D switches the model's thinking off, so it answers faster and can't use up the reply limit before writing anything.
- **Prepare / Slice & Print:** **Slice & Print** at the top exports the solids as STL into the Prepare workspace, where the real OrcaSlicer engine slices and the Flashforge bridge sends the print.
- The toolbar only shows the tools that fit what is selected: select a sketch for Pad, Pocket, Revolve, Loft and Sweep, two or more solids for Union, Cut and Intersect, and a solid for Fillet and Chamfer. **More** has the other shapes; Copy and Delete are in Properties, the right-click menu and the Del key.

**Use it from an iPad (or any device on your network):** turn on sharing in the desktop app (above), or from source start the server with `npm run lan`. **Set a password** in Settings → *Password for other devices* on the computer running J3D: until one is set, no other device on your network is served. Then open the printed or listed address (or `http://3d.local:6978/`) in Safari and sign in once. The computer running J3D (localhost) is never asked. Forgotten it? Set a new one there. Devices coming through `tailscale serve` (below) are let in even without a password. Traffic on your home network is plain http, so use a password you don't use elsewhere, and share only on a network you trust. Only private network addresses may connect, and requests made by other websites are refused. Open J3D by its IP address, `3d.local` (or your `J3D_HOST`), this computer's own name, or its Tailscale name; other names are refused, so nothing on the network can point a name of its own at J3D. The FreeCAD `exec` step runs Python as you. Slicing, FreeCAD and the printer connection all stay on that computer. Choose Share → Add to Home Screen for a full-screen app; the status bar is opaque so the header is never covered (re-add the icon after changing this).

**Settings sync:** printer address / serial / key, slicer edits, filament slots, API keys, parts list and the other saved settings are stored on the computer (`prefs.json` in the data folder, below) and shared by every device. A device that was changed elsewhere shows a Reload bar. Layout choices (AI panel open, navigation style, open sections) stay per device. Printer fields that are still empty are filled from the printer preset in the computer's real OrcaSlicer, and the filament and process presets saved in real OrcaSlicer (the `user` folder of its settings, `~/.config/OrcaSlicer/user` on Linux) appear in the slicer pickers.

With `J3D_LAN=1` the server also announces itself as `3d.local` (override with `J3D_HOST`), so `http://3d.local:6978/` works on an iPad or Mac without knowing the IP; the raw IP is printed too.

**Everyday use from source, starting at login (Linux):** run the built app rather than the development server: it loads faster and nothing reloads under you while the code changes. Put this in `~/.config/systemd/user/j3d.service` (adjust the paths) and run `systemctl --user enable --now j3d`. After updating the code, `systemctl --user restart j3d` rebuilds and serves the new version.

```
[Service]
WorkingDirectory=/path/to/J3D
Environment=J3D_LAN=1
ExecStartPre=/usr/bin/node node_modules/vite/bin/vite.js build --logLevel warn
ExecStart=/usr/bin/node server/serve.js
KillMode=mixed
Restart=on-failure

[Install]
WantedBy=default.target
```

Give the computer a fixed address (router DHCP reservation, or `nmcli con mod <wifi> ipv4.method manual ipv4.addresses <ip>/24 ipv4.gateway <router> ipv4.dns <router>`) so the IP fallback keeps working.

**Tailscale** (private, encrypted access from your own devices, at home or away): run `sudo tailscale up` and sign in, then `sudo tailscale serve --bg 6978`, which prints an `https://<computer>.<tailnet>.ts.net` address. Install Tailscale on each device with the same account. Without a J3D password (above), anyone on your tailnet can use it.

**Public address (from anywhere, no app on the other device):** Settings → *Public address* → choose a provider → **Turn on**.

| Provider | What you need | Address |
| --- | --- | --- |
| Tailscale Funnel | Tailscale installed and signed in on the computer running J3D | `https://<computer>.<tailnet>.ts.net`, stays the same |
| Cloudflare ([quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)) | nothing, no account | random `trycloudflare.com` name, new each time J3D starts; Cloudflare offers it without any uptime promise |
| [zgrok](https://zgrok.io) | a free account; paste an [API key](https://zgrok.io/dashboard/api-keys) once, or run `zgrok login` yourself. Linux and Windows PCs and Apple-chip Macs; needs outgoing UDP port 4433 | `https://<name>--<project>.zgrok.io`; on the free plan new each time J3D starts, and at least every 24 hours |

For Cloudflare and zgrok, J3D downloads the official program the first time (about 40 and 15 MB, checksum verified). Each provider has its own terms of use. Cloudflare and zgrok decrypt the traffic on their servers, and zgrok keeps a log of the addresses requested, which you can see in its dashboard. For Tailscale, you may first be asked to allow Funnel for your account (J3D shows the link), and on Linux to run `sudo tailscale set --operator=$USER` once.

You need a password of at least 12 characters and **two-step sign-in**: Settings → *Two-step sign-in* → **Set up**, scan the QR code with an authenticator app (Google or Microsoft Authenticator, Aegis…) and type the code it shows. A visitor from the public address then has to give the password *and* a code, and stays signed in for a month; at home nothing changes. You get ten recovery codes to keep somewhere safe: each works once in place of the app. Lost the phone and the codes? Set it up again on the computer running J3D. After ten wrong codes in an hour (with the right password), signing in from outside pauses for up to an hour.

Only the computer running J3D can switch the public address or change the sign-in; the address is up only while J3D runs, and removing or shortening the password, or turning two-step sign-in off, switches it off. **Anyone who finds the address gets your sign-in page, and whoever gets past it can run programs on that computer and control your printers,** so use a long password you use nowhere else and turn it off when you don't need it. On a work or school network, ask whoever manages it first; a network that inspects connections may block all three.

**Where your data is:** `~/.local/share/j3d` in your home folder, on Windows and macOS too (or `J3D_DATA`), holds settings and API keys, imported and calibrated profiles, spools, print history, alert settings, the password and the CAD autosave. Back up that folder and `~/J3D-projects`. `~/.cache/j3d` only holds things J3D can rebuild. Data from older versions, which was kept in the cache folder, is moved over on first start.

**Backups:** once a day, if something changed, J3D copies your settings, profiles, spools, print history and alert settings to `j3d-backups` beside the data folder (or `J3D_BACKUPS`), keeping 30. Settings → *Backups* has **Back up now** and **Restore…** (on the computer running J3D only; what you have is backed up first, and the password is left as it is). They hold your API keys. They are on the same disk, so point `J3D_BACKUPS` at another drive to survive a disk failure. `~/J3D-projects` is not included.

**Updates (desktop app):** a few seconds after starting, and every six hours, the app looks for a newer installer among this project's GitHub releases (pre-releases included, drafts not). **To do this it contacts `api.github.com`**, and downloads signatures and installers from GitHub. It also looks in `~/J3D-installers` (or `J3D_INSTALLERS`) on this computer and on the one chosen under *Network → Use J3D on another computer*, so you can pass installers around your own network (put each there **with its `.sig` file**). **Help → Check for updates** looks right away. The app offers to download a newer version; you then quit J3D and open the installer yourself.

Only installers with a valid Ed25519 signature are offered, wherever they come from; anything else is ignored, and a download that doesn't match its signature is deleted. Installers built with `npm run dist` are unsigned and are not offered as updates.

**If you fork J3D**, you need your own key pair (`openssl genpkey -algorithm ed25519 -out key.pem`, then `openssl pkey -in key.pem -pubout`). Put the public half in `desktop/updates.js`, set `REPOSITORY` there to your repository, and store the private key as the `J3D_SIGNING_KEY` repository secret, never in the code; the build workflow fails without a matching one. The same goes if a key is lost, and people then have to install the next version by hand.

## Advanced FreeCAD / Orca integration

**FreeCAD (real engine):** every tool below is a FreeCAD operation in the live document.

**OrcaSlicer (real engine, J3D's own UI):** J3D has no embedded Orca window: the Prepare workspace is J3D's own UI, and slicing runs the real OrcaSlicer binary headless (the one inside the desktop app, or an installed one; Orca's settings schema comes from its source), so G-code and the Flashforge `.gcode.3mf` are Orca's own output.
- *Per-object settings* — Prepare → Slicer settings: any Orca process key (`key = value`) applied to one object.
- *Per-region settings* — "+ Region" adds a modifier box; its settings apply only inside it.
- *Support control* — "+ Blocker" / "+ Enforcer" boxes (Orca's volumes), or paint supports straight onto the model (see below).
- *Multi-colour* — four filament slots (Prepare → Filament); assign objects to slots. Orca rejects mixes with incompatible
  nozzle temperatures (e.g. PLA + PETG). Sending to the AD5X material station is best-effort and unverified on hardware.
- *3MF projects* — Save/Open 3MF in Orca's native layout (objects, parts, modifiers, per-object settings, plates, pauses and paint).

## CAD tools: screw holes, shells, text, patterns, curves

- **Hole**: tap a flat face, pick M2–M8 and the kind: clearance, tapping, counterbore, countersink or printed thread (with a matching bolt).
- **Shell**: hollow a solid with the faces you tap left open. **More → Case** makes a box with 2 mm walls and an open top.
- **More → Printable bolt**: an M2–M8 bolt with a hex or socket head.
- **Text**: raised or engraved on a flat face.
- **Repeat**: a row or grid, a circle, or a mirror, of a hole, a cut or a whole part.
- **Loft** joins two or more sketches at different heights; **Sweep** runs a cross-section sketch along a path sketch.

## CAD checks: measure, section, mate, drawing, stress

The **Check** menu in the CAD toolbar:

- **Measure** corners, edges, circles and faces, or the distance and angle between two of them.
- **Section** cuts the view open to show the inside; the model is not changed.
- **Mate** moves one part onto another: face to face, centred on a face, or hole to hole. It is placed once and does not follow later size changes.
- **Drawing** makes an A4 sheet with front, top, right and isometric views, overall sizes and a hole table; print it or save it as SVG.
- **Stress**: tap the faces that are held and the faces the force pushes on; a PLA, PETG or ABS result is coloured onto the model (CalculiX, needs one solid piece). It is a rough guide: it assumes a solid part that is equally stiff in every direction, and real prints are weaker.

## Plates, cutting, orienting and pauses

- **Plates**: **+** at the bottom of Prepare adds a plate; each has its own objects, pauses and slice. Move a part with **Object → Move to plate**.
- **Orient** turns the selected part (or all parts) to the position that needs the least support.
- **Cut** splits a part along X, Y or Z, optionally with pegs and matching holes, and lays the halves flat. Its modifier and blocker regions go with them; one that crosses the cut is split into a box on each side.
- **Pauses & colour changes**: after slicing, add a pause or a change to another filament slot at any layer. On a single-extruder printer (Ender-3 V3 SE) a colour change is a pause.

## Testing

`npm test` runs the tests in `tests/`, in a throwaway home folder, so your settings, projects and printers are never touched. They cover the server (data, password, alerts against a stand-in printer), 3MF and cutting, and, when installed, real OrcaSlicer, real FreeCAD and the app in a headless Chromium-based browser (`J3D_BROWSER` picks one); what isn't installed is skipped. They don't replace a test print.

## Web search for the AI

The chat has a **Search the web** toggle: the J3D server looks your request up and gives the results to the model (dimensions, reference details). Endpoint: `GET /api/search?q=…` (same access rules as the rest of J3D). Provider, by priority:

1. Serper — [serper.dev](https://serper.dev) (Google results). Paste the key in **Settings → Web search**, or, when running from source, put `SERPER_API_KEY` in a git-ignored `.env` file or the environment (restart the server after changing it).
2. `SEARXNG_URL` — your own SearXNG instance with JSON output enabled.
3. `BRAVE_API_KEY` — Brave Search API.
4. Otherwise DuckDuckGo, which often blocks automated requests, so use one of the above.

## Interface

Four tabs (CAD, Library, Prepare, Device) with collapsible side panels, a floating transform toolbar,
an AI chat in the CAD tab (follow-up messages such as "make it taller" edit the last result; the model sees the recent conversation), and a status bar showing printer/AI connection.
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
- **Cults3D**: search with your username and a free API key (cults3d.com/en/api/keys) in Settings → Model library. Its API never hands out model files, so **Download on Cults3D** opens the model's page; save the files there and J3D asks to import them. Not tested with a real key yet.
- **MyMiniFactory**: search and download with a free API key (myminifactory.com/settings/developer) in Settings → Model library. Not tested with a real key yet.
- **Link**: paste a direct https link to an STL/3MF/OBJ. Local and private addresses are refused, and files are capped at 120 MB.
- **File / drag and drop**: STL, OBJ, 3MF, STEP, IGES, BREP, FCStd, and ZIPs holding any of these. Use **Import file**, the **Open** button at the top, or drop files on the page; several parts that would overlap are arranged. The parts of a multi-part 3MF object stay together (*Split to objects* in the right-click menu separates them), a file's custom G-code is shown and kept only if you say so, and a FreeCAD file that could run code is refused.
- **Download button** (bottom of a model's sheet): imports all of the model's files when the site allows direct download. Otherwise it opens the model's page in a small window, where you log in or pass the site's check yourself and save the files.
- **Downloads watcher**: when a model file (or a ZIP holding some) lands in `~/Downloads` (override with `J3D_DOWNLOADS`) on the computer running J3D, a J3D tab open on that computer asks whether to import it. Other devices use *Import downloaded files*.
- **"Download to J3D" bar** (optional, computer only): get the add-on from Settings → Model library → *Download browser add-on* and unzip it (or use the `extension` folder of this repo). In a Chromium-based browser (Chrome, Brave, Edge) open its extensions page (for example `brave://extensions`), turn on *Developer mode*, choose *Load unpacked* and pick that folder. Model pages opened by the Download button then get a bar at the bottom that presses the site's own download button, one per tap.

Imported models land on the bed; CAD formats open in CAD. "Add & slice" jumps to Prepare. Check each model's license.

## Painting colours, supports and seams

Prepare → **Paint** (in the toolbar over the plate) paints straight onto models, like OrcaSlicer's paint tools. **Done** or Esc leaves it.

- **Colour**: pick filament 1–4 (the colours of the filament slots). **Supports** and **Seam**: **Enforce** (green) or **Block** (red). **Erase** removes paint.
- **Brush**: drag on the model; set its radius with the slider or `[` `]`. Large triangles are split under the brush, so flat parts can be painted finely. **Fill face** paints a whole face, stopping at edges sharper than the angle you set. **Clear all** removes the current kind of paint from the plate.
- Drag beside the model (or right-drag) to turn and pan the view; two fingers zoom on touch screens. Undo/redo works per stroke.
- Painted supports only work with supports on, so if they are off J3D turns on manual supports for that object when slicing (painted areas only).
- Paint is kept in scene files and 3MF projects (Orca's `paint_color`, `paint_supports`, `paint_seam`; opening a 3MF reads it back, PrusaSlicer's too). Colours above filament 4 become filament 4.
- Paint belongs to a model's triangles. Cutting carries it over to both halves (the new cut faces are unpainted); replacing a model's shape from CAD drops it. STL/OBJ/GLB exports carry no paint.

## AI print profiles

Prepare → Process → **✨ Create with AI…**: pick any filament OrcaSlicer knows (**brand**, then **filament**: about 1,060 from 69 brands including Bambu Lab's catalogue; ones your printer has no preset to start from are greyed out), or fill in **brand**, **material** and **kind** yourself (e.g. `Sunlu` / `PLA` / `Silk`), describe the print you want (or tap Strong, Smooth & detailed, Fast draft, Fuzzy texture or Vase mode) and press **Create**. CF, GF, Glow and similar filled filaments need a hardened nozzle.

The Filament list in Prepare also offers OrcaSlicer's shared filament library (several hundred brand and generic presets) under the printer's own.

- With **Search the web** ticked, J3D runs several searches for that filament and printer, reads the best pages and PDF data sheets (manufacturer pages first), and gives the settings from them to the AI model picked in J3D. Sources are listed with links. Searches use your search key (Settings → Serper.dev) or the server's search provider; PDFs need `pdftotext`. Pages that refuse automated reading only contribute their search summary.
- You get a **filament profile** (temperatures, bed, fans, flow, max volumetric speed, retraction) built on the closest preset of the same material, and a **print profile** for your goal, each value with a short reason. **Save & use** stores both as normal profiles named for the printer (`… @AD5X`, `… @Ender-3 V3 SE`); remove one with the × next to it.
- The model may only change the settings listed in `src/aiprofile-rules.js`, within limits for the material and the printer (the Ender-3 V3 SE has no ABS/ASA preset of its own, so those start from OrcaSlicer's generic library preset; it's an open printer, so expect warping). It can't touch G-code or printer settings.

Web values are read by an AI and can be wrong: compare temperatures with the spool label and do a test print.

## Importing OrcaSlicer profiles

Prepare → Process → **Import…** accepts exported Orca presets (`.json`) and bundles (`.orca_filament`, `.zip`; Bambu Studio `.bbsflmt`/`.bbscfg` too). Imported profiles join the filament and print-profile lists (a × button removes them) and are stored in `profiles/` in the data folder. A profile can't take a built-in preset's name, and settings that name OrcaSlicer plugins are dropped. Printer/machine profiles are ignored, since J3D slices for the printer model picked in Settings, so a profile made for another printer keeps its speeds and accelerations. Check them before printing.

## Calibrating a filament

Prepare → Filament → **Calibrate…** makes a test for the selected printer and the filament in slot 1:

- **Temperature**: a tower with one labelled 8 mm block per temperature (posts, bridge, overhang).
- **Flow**: nine labelled tiles, each with its own flow ratio (±20 %, ±8 % or ±4 %).
- **Pressure advance**: a one-wall tower that changes the value every 6 mm (`SET_PRESSURE_ADVANCE` on Klipper, `M900` on Marlin).

The test goes on the plate (on a new *Calibration* plate if you have other work there). Slice and print it, open **Calibrate…** again and tap the value that looked best: it is saved into a filament profile (`… cal`, one per filament: later tests update it), which gets selected. Do temperature first, then flow, then pressure advance, so each builds on the last.

## Photo to print

Prepare → Plate → **Photo to print…** turns a PNG or JPG into:

- a **lithophane**, flat or curved, that prints standing up (100 % infill and a brim are set for it);
- a **keychain** with a hole, or a flat **sign** with optional screw holes, as two colours or a raised relief. Two colours use a change to filament 2 at the right height (AD5X), or a pause to swap the spool (Ender-3 V3 SE), and go on their own plate if the current one isn't empty.

HEIC photos only work in browsers that can read them (Safari); otherwise save them as JPG first.

## Fix slice errors with AI

When slicing fails, the error appears under the Slice button with a **Fix with AI** button. The model sees the slicer's message, your current settings and the object count, then proposes changes to known settings only (for example turning off spiral vase or removing a bad override). Changes are listed, and **Slice again** retries. If the cause is the model itself (non-manifold, too large), the model explains what to change. Needs an AI model selected.

## Sending to a Flashforge printer

Like Orca-Flashforge, J3D sends a `.3mf` package (G-code, thumbnails, slice info) to the printer, produced by OrcaSlicer itself. If the printer rejects it, J3D sends plain G-code instead. Change this under Settings → Printer → Send format. **Export .gcode.3mf** in Prepare saves the same package.

## Alerts, print watcher, spools and history

All in the **Device** tab. Monitoring runs on the computer hosting J3D, so it works with every browser closed (the J3D server must be running). It covers Flashforge printers only.

- **Phone alerts** (Device → Alerts, off by default): finished, stopped, error and paused, sent through [ntfy](https://ntfy.sh). Install the ntfy app on your phone, subscribe to the topic J3D shows (random; anyone who knows it can read it), tick the box and press **Test**. A message holds only the printer name, file name and status. Your own ntfy server works too. Browser notifications while J3D is open need https or localhost.
- **AI print watcher** (off by default): every few minutes during a print, a camera picture goes to the AI model from Settings, which must read images (**Test AI with a picture**). Two "failed" answers in a row raise an alert; the print is paused only if you tick that. It is not a safety device: it can miss failures or raise false ones.
- **Spools**: name, material, colour, grams and price per kg; load them into printer slots. J3D warns before sending a print that needs more than is left and deducts the slicer's estimate when a print is started (a stopped print returns the unprinted share, estimated from its progress). For printers without a network (Ender-3 V3 SE), **Print plate** counts as printed.
- **History**: every print sent from J3D, with time, grams, cost, outcome, notes and **Print again** (same printer model only, asks first). The sliced files of the newest 20 are kept (500 MB at most). Outcomes are filled in by polling the printer while a print from J3D runs; turn that off under Device → Alerts.

Data is stored in the data folder (`monitor.json`, `spools.json`, `history.json`, `history/`), not in the synced settings.

## License

J3D is licensed under **AGPL-3.0-only** (see the [LICENSE](LICENSE) file). Copyright (C) 2026 JMTDI.

- `server/orca-schema.json` is generated from OrcaSlicer's source (AGPL-3.0).
- The installers include OrcaSlicer (AGPL-3.0) and FreeCAD (LGPL-2.1+) as separate programs, with unused parts removed (`scripts/trim-tools.mjs`). Their licence texts and source links are in the app's `tools` folder (for the system libraries the Linux builds carry, in `tools/orca/lib/j3d-licences`); keep them with any copy you pass on.
- 3D models found through the Library belong to their authors; check each model's license.
- J3D comes with **no warranty**. 3D printers get hot and move, so supervise your prints.
- J3D is not affiliated with OrcaSlicer, FreeCAD, Flashforge, Creality or the model sites.
