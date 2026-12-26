// One long-lived real FreeCAD (headless) per server, driven through forge/freecad/j3d_service.py (JSON lines on stdio).
// The live document survives server restarts and FreeCAD crashes through an autosave file.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomic } from './jsonfile.js';
import { DATA } from './paths.js';
import { bundled, freecadProgram } from './platform.js';
import * as versions from './cadversions.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const SERVICE = join(here, '..', 'forge', 'freecad', 'j3d_service.py');
const CACHE = join(homedir(), '.cache', 'j3d', 'freecad');
export const PROJECTS = process.env.J3D_PROJECTS || join(homedir(), 'J3D-projects');
const AUTOSAVE = join(DATA, 'cad', 'autosave.FCStd');
// which document is loaded and the project it came from, so a screen still showing another one can't save over it
const CURRENT = join(DATA, 'cad', 'current.json');
const holding = project => ({ docId: randomUUID().slice(0, 8), project });
let current = holding('');
const APPIMAGE = () => [process.env.J3D_FREECAD, join(homedir(), 'AppImages/freecad.appimage')].filter(Boolean).find(p => existsSync(p) && /appimage$/i.test(p));
// the steps between 'begin' and 'end' make one undo step, which 'revert' or 'abort' can take back
const MUTATING = new Set(['add', 'boolean', 'fillet', 'sketch', 'extrude', 'set', 'label', 'visible', 'color', 'delete', 'exec', 'undo', 'redo', 'import', 'new', 'end', 'abort', 'revert']);
const METHODS = new Set([...MUTATING, 'begin', 'ping', 'state', 'tree', 'mesh', 'recompute', 'params', 'sketch_solve', 'sketch_load', 'faces']);
const TIMEOUT = 120000;
// analysis tools (forge/freecad/j3d_analysis.py); a mate moves parts
for (const m of ['topo', 'measure', 'drawing', 'fem', 'mate']) METHODS.add(m);
MUTATING.add('mate');
const LIMIT = { mesh: 180000, state: 180000, fem: 720000, drawing: 300000 };
// modelling features (shell, holes, patterns, text, loft/sweep) in j3d_service.py
for (const m of ['shell', 'case', 'hole', 'bolt', 'pattern', 'mirror', 'text', 'loft', 'sweep']) { METHODS.add(m); MUTATING.add(m); }
for (const m of ['face_at', 'preview', 'fonts']) METHODS.add(m);

let proc = null, starting = null, queue = Promise.resolve(), seq = 0, pending = new Map(), buf = '', stderrTail = '', autosaveTimer = null;
let status = { state: 'idle', freecad: null, error: null };

const sh = (cmd, args, opts = {}) => new Promise((ok, no) => execFile(cmd, args, { maxBuffer: 1 << 24, ...opts }, (e, out, err) => e ? no(new Error(String(err || e.message).slice(-400))) : ok(out)));

// Where FreeCAD lives: inside the desktop app; else an installed copy on Windows and macOS, or on Linux an unpacked
// AppImage (fast to start; extracted once); anywhere, a custom build via J3D_FREECAD_ROOT / J3D_FREECADCMD.
async function binary() {
  if (process.env.J3D_FREECADCMD) return { cmd: process.env.J3D_FREECADCMD, args: [], env: {} };
  if (process.platform !== 'linux') {
    const cmd = freecadProgram();
    if (!cmd) throw new Error('FreeCAD not found. Install FreeCAD 1.0 or newer, or set J3D_FREECADCMD to its freecadcmd program');
    return { cmd, args: [], env: {} };
  }
  const root = process.env.J3D_FREECAD_ROOT || bundled('freecad') || join(CACHE, 'squashfs-root');
  if (!existsSync(join(root, 'AppRun'))) {
    const app = APPIMAGE();
    if (!app) throw new Error('FreeCAD not found. Put the AppImage at ~/AppImages/freecad.appimage or set J3D_FREECAD / J3D_FREECAD_ROOT / J3D_FREECADCMD');
    status = { ...status, state: 'extracting' };
    await mkdir(CACHE, { recursive: true });
    const tmp = join(CACHE, 'fc.AppImage');
    await copyFile(app, tmp);
    try { await sh(tmp, ['--appimage-extract'], { cwd: CACHE, env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' }, timeout: 300000 }); } finally { await rm(tmp, { force: true }); }
  }
  return { cmd: join(root, 'AppRun'), args: ['freecadcmd'], env: { APPDIR: root } };
}

function onData(d) {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    const p = pending.get(msg.id);
    if (!p) continue;
    pending.delete(msg.id); clearTimeout(p.timer);
    msg.ok ? p.ok(msg.result) : p.no(new Error(msg.error || 'FreeCAD error'));
  }
}

function die(reason) {
  proc = null; buf = '';
  // a pending save would write the restarted, still empty document over the autosave
  clearTimeout(autosaveTimer); autosaveTimer = null;
  status = { ...status, state: 'idle', error: reason };
  for (const [, p] of pending) { clearTimeout(p.timer); p.no(new Error(reason)); }
  pending.clear();
}

// FreeCAD can run under a wrapper (on Linux the AppImage's AppRun shell), so its whole process group is killed:
// killing only the wrapper would leave a busy FreeCAD running.
function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { child.kill('SIGKILL'); }
}
// it is in a group of its own, so it doesn't get the terminal's Ctrl-C with the server
process.on('exit', () => killTree(proc));

const send = (method, params, timeout = TIMEOUT) => new Promise((ok, no) => {
  if (!proc) return no(new Error('FreeCAD is not running'));
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); no(new Error(`FreeCAD timed out on "${method}"`)); const p = proc; die('timed out'); killTree(p); }, timeout);
  pending.set(id, { ok, no, timer });
  proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
});

async function start() {
  // checked first: proc exists before the autosave has been reopened
  if (starting) return starting;
  if (proc) return;
  starting = (async () => {
    status = { state: 'starting', freecad: null, error: null };
    const b = await binary();
    status.state = 'starting';
    const env = { ...process.env, ...(process.platform === 'linux' ? { QT_QPA_PLATFORM: 'offscreen' } : {}), ...b.env, J3D_FORGE: join(SERVICE, '..'), J3D_WORK: join(CACHE, 'work'),
      // no cache files inside the program's folder: in the desktop app it is read-only or signed
      PYTHONDONTWRITEBYTECODE: '1', J3D_SERVER_PID: String(process.pid) };
    // without a UTF-8 locale, a non-ASCII label crashes FreeCAD
    if (!/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '')) env.LC_ALL = 'C.UTF-8';
    const child = spawn(b.cmd, [...b.args, '-c', `exec(open(${JSON.stringify(SERVICE)}).read())`], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    proc = child;
    child.stdout.setEncoding('utf8').on('data', onData);
    child.stderr.setEncoding('utf8').on('data', d => { stderrTail = (stderrTail + d).slice(-4000); });
    // writing to a FreeCAD that just died must not take the server down; "exit" reports it
    child.stdin.on('error', () => {});
    child.on('exit', c => {
      if (process.platform !== 'win32') killTree(child); // whatever the wrapper left running
      if (proc === child) die(`FreeCAD exited (${c}). ${stderrTail.split('\n').filter(Boolean).slice(-2).join(' ')}`);
    });
    child.on('error', e => { if (proc === child) die(e.message); });
    const ping = await send('ping', {}, 180000);
    status = { state: 'ready', freecad: ping.freecad, error: null };
    if (existsSync(AUTOSAVE)) {
      const held = await readFile(CURRENT, 'utf8').then(JSON.parse).catch(() => null);
      // one that can't be read is set aside, or the next autosave would overwrite it
      await send('open', { path: AUTOSAVE, trusted: true }).then(() => { if (held?.docId) current = held; }, () => {
        current = holding('');
        return rename(AUTOSAVE, AUTOSAVE.replace('.FCStd', `-unreadable-${Date.now()}.FCStd`)).catch(() => {});
      });
    } else current = holding('');
  })().finally(() => { starting = null; });
  return starting;
}

// the note of what the autosave holds is written with it
async function saveAutosave() {
  await send('save', { path: AUTOSAVE }, 180000);
  await writeAtomic(CURRENT, JSON.stringify(current));
}

// Queued like any other request, and only ever saves the document that is loaded: a restarted FreeCAD is still
// empty until it has reopened the autosave. Not pushed back by further edits, so it can't be postponed forever.
function autosave() {
  const job = queue.then(async () => {
    await mkdir(join(AUTOSAVE, '..'), { recursive: true });
    return proc && saveAutosave();
  });
  return queue = job.catch(() => {});
}

function scheduleAutosave() {
  autosaveTimer ||= setTimeout(() => { autosaveTimer = null; autosave(); }, 2500);
}

// Before a change: keeps the document as it is when something is about to be removed (once for a run of deletions),
// and otherwise every ten minutes. `CLEARING` methods take things away; exec runs any Python, which may also have
// built something that wants keeping, so it never counts as part of a run.
const CLEARING = new Set(['delete', 'new', 'open', 'exec', 'restore']);
const EVERY = 10 * 60 * 1000;
let deleting = false;
async function keepVersion(method) {
  const inRun = method === 'delete' && deleting;
  deleting = method === 'delete';
  const due = (CLEARING.has(method) && !inRun) || Date.now() - await versions.newest() > EVERY;
  if (!due) return;
  // the autosave file is copied, so it has to be up to date first
  if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; await saveAutosave(); }
  // a version that can't be kept must not stop the change itself
  if (existsSync(AUTOSAVE)) await versions.keep(AUTOSAVE).catch(e => console.warn('[versions]', e.message));
}

// saves what is still waiting or running, before the app quits or the service stops
export async function flushFreecad() {
  for (;;) {
    // a change still running only asks for its save when it is done
    const seen = queue;
    await seen;
    if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; autosave(); } else if (queue === seen) return;
  }
}

const safeName = n => String(n || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 80);

// states sent to the browser say which document they show
function tagged(r) {
  const state = r?.state ?? (r?.objects && r?.sigs ? r : null);
  if (state) Object.assign(state, current);
  return r;
}

// Serialised: the FreeCAD document is single-threaded state.
export function rpc(method, params = {}) {
  const job = queue.then(async () => {
    if (!METHODS.has(method) && !['save', 'open', 'projects', 'export', 'import', 'status', 'versions', 'restore'].includes(method)) throw new Error(`unknown method "${method}"`);
    if (method === 'status') return status;
    if (method === 'versions') return { versions: await versions.list() };
    await mkdir(PROJECTS, { recursive: true });
    if (method === 'projects') {
      const out = [];
      for (const f of await readdir(PROJECTS)) if (/\.fcstd$/i.test(f)) out.push({ name: f.replace(/\.fcstd$/i, ''), mtime: (await stat(join(PROJECTS, f))).mtimeMs });
      return { projects: out.sort((a, b) => b.mtime - a.mtime), dir: PROJECTS };
    }
    await start();
    if (method === 'save' || method === 'open') {
      const name = safeName(params.name);
      if (!name) throw new Error('missing project name');
      const path = join(PROJECTS, name + '.FCStd');
      if (method === 'open') {
        if (!existsSync(path)) throw new Error('no such project');
        await keepVersion(method);
        const r = await send(method, { path });
        current = holding(name);
        scheduleAutosave();
        return tagged({ ...r, state: await send('state', { have: params.have }) });
      }
      // a screen still showing an earlier document must not save the loaded one in its place
      if (params.docId && params.docId !== current.docId) throw new Error('nothing was saved: another model was loaded from another screen or tab. Look at it, then save again');
      if (name !== current.project && !params.overwrite && existsSync(path)) throw new Error(`nothing was saved: there is already a project called "${name}"`);
      const r = await send(method, { path });
      current.project = name;
      scheduleAutosave();
      return { ...r, name, docId: current.docId };
    }
    if (method === 'restore') {
      const path = await versions.pathOf(String(params.id));
      // opened from a copy: keeping the present document may push this version off the list
      const copy = join(CACHE, 'restore.FCStd');
      // the folder is only there already if FreeCAD was unpacked into it
      await mkdir(CACHE, { recursive: true });
      await copyFile(path, copy);
      await keepVersion(method);
      await send('open', { path: copy, trusted: true });
      current = holding('');
      scheduleAutosave();
      return tagged({ state: await send('state', { have: params.have }) });
    }
    if (method === 'export' || method === 'import') throw new Error(`use the ${method} endpoint`);
    if (MUTATING.has(method)) await keepVersion(method);
    // a failed step of a group has the steps before it run again
    const r = await send(method, params, (LIMIT[method] || TIMEOUT) * (params.grouped ? 3 : 1));
    if (method === 'new') current = holding('');
    if (MUTATING.has(method)) scheduleAutosave();
    return tagged(r);
  });
  queue = job.catch(() => {});
  return job;
}

// Files in and out: STEP/STL/FCStd exports and uploads of STEP/IGES/STL/FCStd from the browser.
export async function exportFile(fmt, objs) {
  const ext = { step: 'step', stl: 'stl', fcstd: 'FCStd' }[fmt];
  if (!ext) throw new Error('format must be step, stl or fcstd');
  const dir = join(CACHE, 'out'); await mkdir(dir, { recursive: true });
  const path = join(dir, `export-${Date.now()}.${ext}`);
  const job = queue.then(async () => {
    await start();
    return fmt === 'fcstd' ? send('save', { path }) : send('export', { path, format: fmt, objs, tol: 0.02 });
  });
  queue = job.catch(() => {});
  await job;
  return path;
}

// The upload keeps its own name (in a private folder) because FreeCAD labels imported objects after the file.
async function stash(name, data) {
  const ext = (/\.(step|stp|iges|igs|brep|stl|fcstd)$/i.exec(name) || [])[0];
  if (!ext) throw new Error('supported: STEP, IGES, BREP, STL, FCStd');
  const root = join(CACHE, 'in'); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'up-'));
  const path = join(dir, (safeName(name.slice(0, -ext.length)) || 'model') + ext.toLowerCase());
  await writeFile(path, data);
  return { dir, path, ext };
}

export async function importFile(name, data) {
  const { dir, path, ext } = await stash(name, data);
  const job = queue.then(async () => {
    await start();
    if (/fcstd$/i.test(ext)) {
      await keepVersion('open');
      const r = await send('open', { path });
      current = holding('');
      scheduleAutosave();
      return tagged({ ...r, state: await send('state', {}) });
    }
    await keepVersion('import');
    const r = await send('import', { path, state: false });
    // asked for inside the job, so that a shutdown waiting on the queue sees it
    scheduleAutosave();
    return r;
  });
  queue = job.catch(() => {});
  try { return await job; } finally { rm(dir, { recursive: true, force: true }); }
}

export async function meshFile(name, data) {
  const { dir, path } = await stash(name, data), out = join(dir, 'mesh-out.stl');
  const job = queue.then(async () => {
    await start();
    await send('tomesh', { path, out }, 180000);
    return readFile(out);
  });
  queue = job.catch(() => {});
  try { return await job; } finally { rm(dir, { recursive: true, force: true }); }
}

export const fcStatus = () => ({ ...status, service: existsSync(SERVICE), installed: !!process.env.J3D_FREECADCMD || (process.platform === 'linux'
  ? existsSync(join(process.env.J3D_FREECAD_ROOT || bundled('freecad') || join(CACHE, 'squashfs-root'), 'AppRun')) || !!APPIMAGE() : !!freecadProgram()) });

export function stopFreecad() { clearTimeout(autosaveTimer); autosaveTimer = null; killTree(proc); }
