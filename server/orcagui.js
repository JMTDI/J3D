// Runs the real OrcaSlicer GUI in the linuxserver/orcaslicer container (streamed to the browser) and
// exchanges files with it through a folder that is mounted as the container's /config.
import { execFile, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { unzip } from './threemf.js';

const NAME = 'j3d-orcaslicer';
const IMAGE = process.env.J3D_ORCA_IMAGE || 'lscr.io/linuxserver/orcaslicer:latest';
export const CONTAINER_PORT = +process.env.J3D_ORCA_PORT || 6980;
// The container forbids framing from other origins, so J3D embeds a header-stripping loopback proxy instead.
export const PORT = CONTAINER_PORT + 1;
export const CONFIG = join(homedir(), '.cache', 'j3d', 'orca-gui');
const EXCHANGE = join(CONFIG, 'j3d');
export const PLATE = join(EXCHANGE, 'plate.3mf');
const SKIP = new Set(['.config', '.cache', '.local', '.fontconfig', '.dbus', 'Desktop']);

const docker = (args, timeout = 60000) => new Promise(ok => execFile('docker', args, { timeout, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
  ok({ ok: !err, out: String(stdout).trim(), err: String(stderr || err?.message || '').trim() })));

let pull = null; // { lines, done, error }

async function reachable() {
  try { return (await fetch(`http://127.0.0.1:${CONTAINER_PORT}/`, { signal: AbortSignal.timeout(2000) })).status < 500; } catch { return false; }
}


let proxy;
function ensureProxy() {
  if (proxy) return;
  proxy = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: CONTAINER_PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${CONTAINER_PORT}` } }, r => {
      const h = { ...r.headers };
      delete h['content-security-policy']; delete h['x-frame-options'];
      res.writeHead(r.statusCode, h); r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  proxy.on('upgrade', (req, sock, head) => {
    const up = net.connect(CONTAINER_PORT, '127.0.0.1', () => {
      const hdr = Object.entries({ ...req.headers, host: `127.0.0.1:${CONTAINER_PORT}`, origin: `http://127.0.0.1:${CONTAINER_PORT}` }).flatMap(([k, v]) => [].concat(v).map(x => `${k}: ${x}`));
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${hdr.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      sock.pipe(up); up.pipe(sock);
    });
    const end = () => { up.destroy(); sock.destroy(); };
    up.on('error', end); sock.on('error', end); up.on('close', end); sock.on('close', end);
  });
  proxy.on('error', () => { proxy = null; });
  proxy.listen(PORT, '127.0.0.1');
}

export async function status() {
  ensureProxy();
  const v = await docker(['version', '--format', '{{.Server.Version}}'], 8000);
  if (!v.ok) return { state: 'no-docker', error: v.err.split('\n')[0] || 'Docker is not running', port: PORT };
  if (pull && !pull.done) return { state: 'pulling', progress: pull.lines.slice(-3), port: PORT };
  const img = await docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}'], 8000);
  if (!img.ok) return { state: 'no-image', error: pull?.error, port: PORT };
  const c = await docker(['inspect', NAME, '--format', '{{.State.Status}}'], 8000);
  if (!c.ok) return { state: 'stopped', port: PORT };
  if (c.out !== 'running') return { state: 'stopped', port: PORT };
  return { state: (await reachable()) ? 'running' : 'starting', port: PORT };
}

function startPull() {
  if (pull && !pull.done) return;
  pull = { lines: [], done: false, error: '' };
  const p = spawn('docker', ['pull', IMAGE], { stdio: ['ignore', 'pipe', 'pipe'] });
  const take = d => { for (const l of String(d).split(/\r?\n/).filter(Boolean)) pull.lines.push(l.slice(0, 120)); pull.lines = pull.lines.slice(-20); };
  p.stdout.on('data', take); p.stderr.on('data', take);
  p.on('close', code => { pull.done = true; if (code) pull.error = pull.lines.slice(-1)[0] || 'docker pull failed'; });
}

// Orca only hands a file to a running window when single_instance is on, and drop_project_action=false opens a
// plate as a project without asking. Orca rewrites its config on exit, so this only takes effect while stopped.
const PREFS = { single_instance: 'true', drop_project_action: 'false' };
const CONF = join(CONFIG, '.config', 'OrcaSlicer', 'OrcaSlicer.conf');

async function tuneConfig() {
  let text;
  try { text = await readFile(CONF, 'utf8'); } catch { return false; }
  let changed = false;
  for (const [k, v] of Object.entries(PREFS)) {
    const re = new RegExp(`("${k}":\\s*)(true|false)`);
    const m = text.match(re);
    if (m && m[2] !== v) { text = text.replace(re, `$1${v}`); changed = true; }
  }
  if (changed) await writeFile(CONF, text);
  return changed;
}

async function prefsNeedRestart() {
  try {
    const text = await readFile(CONF, 'utf8');
    return Object.entries(PREFS).some(([k, v]) => new RegExp(`"${k}":\\s*${v === 'true' ? 'false' : 'true'}`).test(text));
  } catch { return false; }
}

export async function start() {
  const s = await status();
  if (s.state === 'no-docker' || s.state === 'running' || s.state === 'starting' || s.state === 'pulling') return s;
  if (s.state === 'no-image') { startPull(); return status(); }
  await mkdir(EXCHANGE, { recursive: true });
  await tuneConfig();
  const exists = (await docker(['inspect', NAME], 8000)).ok;
  const r = exists ? await docker(['start', NAME]) : await docker([
    'run', '-d', '--name', NAME, '--shm-size=1gb',
    '-e', `PUID=${process.getuid()}`, '-e', `PGID=${process.getgid()}`, '-e', 'TZ=Etc/UTC',
    '-p', `127.0.0.1:${CONTAINER_PORT}:3000`,
    '-v', `${CONFIG}:/config`, IMAGE]);
  if (!r.ok) throw new Error(r.err.split('\n').pop() || 'could not start the container');
  return status();
}

export async function stop() {
  await docker(['stop', '-t', '10', NAME], 30000);
  return status();
}

// Writes the plate and asks the running Orca to open it (a second launch hands the file to the open window).
// A second Orca process only forwards the file to the running one when it shares the session's display and D-Bus.
const SESSION_ENV = ['HOME=/config', 'DISPLAY=:0', 'WAYLAND_DISPLAY=wayland-0', 'XDG_RUNTIME_DIR=/config/.XDG', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/config/.XDG/bus', 'XDG_SESSION_TYPE=wayland'];

export async function openPlate(bytes) {
  const s = await status();
  if (s.state !== 'running') throw new Error('The Orca container is not running yet');
  if (await prefsNeedRestart()) {
    await stop();
    await start();
    for (let i = 0; i < 40 && (await status()).state !== 'running'; i++) await new Promise(r => setTimeout(r, 1500));
    await new Promise(r => setTimeout(r, 12000));
  }
  await mkdir(EXCHANGE, { recursive: true });
  await writeFile(PLATE, bytes);
  const r = await docker(['exec', '-u', 'abc', ...SESSION_ENV.flatMap(e => ['-e', e]), '-d', NAME, '/opt/orcaslicer/AppRun', '/config/j3d/plate.3mf'], 20000);
  if (!r.ok) throw new Error(r.err.split('\n').pop() || 'could not hand the plate to Orca');
  return { ok: true };
}

// G-code that Orca saved anywhere in its home folder, newest first.
export async function exported() {
  const out = [];
  const walk = async (dir, depth) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4 && !SKIP.has(e.name)) await walk(p, depth + 1); continue; }
      if (!/\.(gcode|gcode\.3mf|bgcode)$/i.test(e.name)) continue;
      const st = await stat(p).catch(() => null);
      if (st) out.push({ path: relative(CONFIG, p), size: st.size, mtime: st.mtimeMs });
    }
  };
  await walk(CONFIG, 0);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 12);
}

// `gcode` pulls the plain G-code out of a .gcode.3mf package.
export async function readExport(rel, gcode = false) {
  const p = resolve(CONFIG, rel);
  if (!p.startsWith(CONFIG + '/') || !/\.(gcode|gcode\.3mf|bgcode)$/i.test(p)) throw new Error('not an exported G-code file');
  const bytes = await readFile(p);
  if (!gcode || !/\.3mf$/i.test(p)) return bytes;
  const files = unzip(bytes), name = [...files.keys()].find(n => /\.gcode$/i.test(n));
  if (!name) throw new Error('that package holds no G-code');
  return Buffer.from(files.get(name)());
}
