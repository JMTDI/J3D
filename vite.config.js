import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { freecadPath, openInFreecad, removeDir, runScript } from './server/freecad.js';

// OrcaSlicer (flatpak or native) with the Flashforge AD5X profiles from Orca-Flashforge / OrcaSlicer.
// Override with J3D_ORCA ("cmd args"), J3D_ORCA_PROFILES (the .../system/Flashforge folder).
// The flatpak can only read under $HOME, so work files live in ~/.cache/j3d.
function orcaConfig() {
  let cmd = process.env.J3D_ORCA;
  if (!cmd) {
    try { execFileSync('flatpak', ['info', 'com.orcaslicer.OrcaSlicer'], { stdio: 'ignore' }); cmd = 'flatpak run --command=orca-slicer com.orcaslicer.OrcaSlicer'; }
    catch { cmd = 'orca-slicer'; }
  }
  const dirs = [process.env.J3D_ORCA_PROFILES, join(homedir(), '.config/Orca-Flashforge/system/Flashforge'),
    join(homedir(), '.config/OrcaSlicer/system/Flashforge')].filter(Boolean);
  const profiles = dirs.find(d => existsSync(join(d, 'machine')));
  return { cmd: cmd.split(/\s+/), profiles };
}
const AD5X = /@FF AD5X\.json$/;
const listProfiles = async (dir, kind) =>
  (await readdir(join(dir, kind)).catch(() => [])).filter(f => AD5X.test(f)).map(f => f.replace(/\.json$/, '')).sort();

// Dev/preview-server bridge: browsers can't talk to Flashforge's HTTP API (no CORS) or run a slicer,
// so these endpoints do it server-side.
// J3D_SLICER_CMD example (placeholders {in} {out}):
//   prusa-slicer --export-gcode --load /path/ad5x.ini --output {out} {in}
function bridge() {
  const body = req => new Promise((res, rej) => {
    const c = [];
    req.on('data', d => c.push(d)).on('end', () => res(Buffer.concat(c))).on('error', rej);
  });
  const json = (res, code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
  const priv = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|[\w-]+\.local$|localhost$)/;

  const handler = async (req, res, next) => {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return next();
    // These endpoints run local programs, so only this machine may call them.
    if (!/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress || '')) return json(res, 403, { error: 'local access only' });
    try {
      if (url.pathname === '/api/freecad/status') return json(res, 200, { available: !!freecadPath() });
      if (url.pathname === '/api/freecad/run' && req.method === 'POST') {
        const { dir, result } = await runScript((await body(req)).toString());
        try {
          if (!result.ok) return json(res, 200, result);
          return json(res, 200, { ...result, stl: (await readFile(join(dir, 'out.stl'))).toString('base64') });
        } finally { await removeDir(dir); }
      }
      if (url.pathname === '/api/freecad/open' && req.method === 'POST') {
        const data = await body(req);
        await openInFreecad(url.searchParams.get('kind') === 'script' ? { script: data.toString() } : { stl: data });
        return json(res, 200, { ok: true });
      }

      if (url.pathname === '/api/slicer') {
        const { profiles } = orcaConfig();
        if (!profiles) return json(res, 200, { available: !!process.env.J3D_SLICER_CMD, processes: [], filaments: [] });
        return json(res, 200, { available: true, processes: await listProfiles(profiles, 'process'), filaments: await listProfiles(profiles, 'filament') });
      }

      if (url.pathname === '/api/slice' && req.method === 'POST') {
        const { cmd, profiles } = orcaConfig();
        const root = join(homedir(), '.cache', 'j3d');
        await mkdir(root, { recursive: true });
        const dir = await mkdtemp(join(root, 'job-'));
        try {
          await writeFile(join(dir, 'model.stl'), await body(req));
          let args;
          if (profiles) {
            const pick = (kind, name, fallback) => {
              const n = (name || fallback).replace(/[\\/]/g, '');
              return join(profiles, kind, n + '.json');
            };
            const settings = [join(profiles, 'machine', 'Flashforge AD5X 0.4 nozzle.json'), pick('process', url.searchParams.get('process'), '0.20mm Standard @FF AD5X')];
            args = [...cmd, '--slice', '0', '--outputdir', dir, '--load-settings', settings.join(';'),
              '--load-filaments', pick('filament', url.searchParams.get('filament'), 'Flashforge PLA Basic @FF AD5X'), join(dir, 'model.stl')];
          } else if (process.env.J3D_SLICER_CMD) {
            args = process.env.J3D_SLICER_CMD.split(/\s+/).map(a => a.replace('{in}', join(dir, 'model.stl')).replace('{out}', join(dir, 'plate_1.gcode')));
          } else return json(res, 501, { error: 'OrcaSlicer AD5X profiles not found (set J3D_ORCA_PROFILES)' });
          await new Promise((ok, no) => execFile(args[0], args.slice(1), { timeout: 600000 }, (e, so, se) => (e ? no(new Error((se || so || e.message).slice(-400))) : ok())));
          res.setHeader('Content-Type', 'text/plain');
          return res.end(await readFile(join(dir, 'plate_1.gcode')));
        } finally { await rm(dir, { recursive: true, force: true }); }
      }

      if (url.pathname.startsWith('/api/flashforge/')) {
        const q = url.searchParams, ip = q.get('ip') || '';
        if (!priv.test(ip)) return json(res, 400, { error: 'Printer must be a LAN address' });
        const base = `http://${ip}:8898`;
        const auth = { serialNumber: q.get('serial') || '', checkCode: q.get('code') || '' };
        const timeout = AbortSignal.timeout(120000);

        if (url.pathname.endsWith('/detail')) {
          const r = await fetch(`${base}/detail`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(auth), signal: timeout });
          return json(res, 200, await r.json());
        }
        if (url.pathname.endsWith('/upload') && req.method === 'POST') {
          const data = await body(req);
          const name = (q.get('name') || 'j3d.gcode').replace(/[^\w.\- ]/g, '_');
          const form = new FormData();
          form.append('gcodeFile', new Blob([data]), name);
          const r = await fetch(`${base}/uploadGcode`, {
            method: 'POST', signal: timeout, body: form,
            headers: {
              ...auth, fileSize: String(data.length), printNow: q.get('print') === '1' ? 'true' : 'false',
              levelingBeforePrint: q.get('level') === '1' ? 'true' : 'false',
              flowCalibration: 'false', useMatlStation: 'false', gcodeToolCnt: '0', firstLayerInspection: 'false', timeLapseVideo: 'false',
            },
          });
          const text = await r.text();
          let out; try { out = JSON.parse(text); } catch { out = { code: r.ok ? 0 : r.status, message: text }; }
          return json(res, 200, out);
        }
      }
      json(res, 404, { error: 'not found' });
    } catch (e) { json(res, 502, { error: e.message }); }
  };
  return {
    name: 'j3d-bridge',
    configureServer(s) { s.middlewares.use(handler); },
    configurePreviewServer(s) { s.middlewares.use(handler); },
  };
}

export default { plugins: [bridge()] };
