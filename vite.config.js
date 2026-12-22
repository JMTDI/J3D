import { cadqueryStatus, installCadquery } from './server/cadquery.js';
import { freecadPath, openInFreecad, removeDir, runScript } from './server/freecad.js';
import { read3mf } from './server/threemf.js';
import { LAST_3MF, SCHEMA, allSettings, listProfiles, orcaConfig, plateTo3mf, slice } from './server/orca.js';
import { importProfiles, removeUser } from './server/profiles.js';
import * as library from './server/library.js';
import { provider, search } from './server/search.js';
import { exportFile, fcStatus, importFile, rpc, stopFreecad } from './server/fcsession.js';
import { access, announce, login } from './server/access.js';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readFile as readLast } from 'node:fs/promises';

// Dev/preview-server bridge: browsers can't talk to Flashforge's HTTP API (no CORS), run a slicer or run
// FreeCAD, so these endpoints do it server-side. Only this machine may call them.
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
    // These endpoints run local programs: this machine is trusted; other devices (an iPad) need J3D_LAN=1 and the PIN.
    if (url.pathname === '/api/auth' && req.method === 'POST') {
      const r = login(req, JSON.parse((await body(req)).toString() || '{}').pin);
      if (r.cookie) res.setHeader('Set-Cookie', r.cookie);
      return json(res, r.cookie ? 200 : r.code, r.cookie ? { ok: true } : { error: r.error, auth: true });
    }
    const gate = access(req);
    if (gate) return json(res, gate.code, gate.body);
    try {
      if (url.pathname === '/api/fc/status') return json(res, 200, fcStatus());
      if (url.pathname === '/api/fc/rpc' && req.method === 'POST') {
        const { method, params } = JSON.parse((await body(req)).toString() || '{}');
        try { return json(res, 200, await rpc(String(method), params || {})); } catch (e) { return json(res, 200, { error: e.message }); }
      }
      if (url.pathname === '/api/fc/export') {
        const fmt = url.searchParams.get('fmt') || 'step', objs = (url.searchParams.get('objs') || '').split(',').filter(Boolean);
        const path = await exportFile(fmt, objs.length ? objs : undefined);
        try {
          res.setHeader('Content-Type', 'application/octet-stream');
          return res.end(await readFile(path));
        } finally { rm(path, { force: true }); }
      }
      if (url.pathname === '/api/fc/import' && req.method === 'POST') {
        try { return json(res, 200, await importFile(url.searchParams.get('name') || '', await body(req))); } catch (e) { return json(res, 200, { error: e.message }); }
      }
      if (url.pathname === '/api/ai' && req.method === 'POST') {
        const a = JSON.parse((await body(req)).toString());
        if (!/^https?:\/\//i.test(a.url || '')) return json(res, 400, { error: 'AI base URL must be http(s)' });
        const get = a.method === 'GET';
        const ac = new AbortController();
        res.on('close', () => ac.abort());
        // Streaming: the model may need minutes to read the prompt, so only silence counts as a timeout.
        let timer;
        const arm = ms => { clearTimeout(timer); timer = setTimeout(() => ac.abort(new Error('the AI model stopped answering')), ms); };
        arm(get ? 30000 : 240000);
        try {
          const r = await fetch(a.url.replace(/\/$/, '') + String(a.path || '/chat/completions'), {
            method: get ? 'GET' : 'POST', signal: ac.signal,
            headers: { ...(get ? {} : { 'Content-Type': 'application/json' }), ...(a.key ? { Authorization: `Bearer ${a.key}` } : {}) },
            body: get ? undefined : JSON.stringify(a.body ?? {}),
          });
          res.statusCode = r.status; res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
          if (a.body?.stream && r.ok && r.body) {
            res.setHeader('Cache-Control', 'no-cache'); res.flushHeaders?.();
            for await (const chunk of r.body) { arm(90000); res.write(chunk); }
            return res.end();
          }
          const buf = Buffer.from(await r.arrayBuffer());
          return res.end(buf);
        } catch (e) {
          if (res.headersSent) return res.end();
          const why = ac.signal.aborted && ac.signal.reason?.message ? ac.signal.reason.message : e.cause?.code === 'ECONNREFUSED' ? 'nothing is listening at that AI address' : (e.cause?.code || e.message);
          return json(res, 502, { error: `Cannot reach the AI model: ${why}` });
        } finally { clearTimeout(timer); }
      }
      if (url.pathname === '/api/library/providers') return json(res, 200, library.providers);
      if (url.pathname === '/api/library/search') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
        if (!q) return json(res, 400, { error: 'missing q' });
        return json(res, 200, await library.search(url.searchParams.get('provider'), q, Math.max(1, +url.searchParams.get('page') || 1), req.headers['x-thingiverse-token'] || ''));
      }
      if (url.pathname === '/api/library/files') return json(res, 200, await library.files(url.searchParams.get('provider'), url.searchParams.get('id') || '', req.headers['x-thingiverse-token'] || '', req.headers['x-makerworld-token'] || ''));
      if (url.pathname === '/api/library/download') {
        const { buf, name } = await library.download(url.searchParams.get('url') || '', req.headers['x-thingiverse-token'] || '');
        res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('X-File-Name', encodeURIComponent(name));
        return res.end(buf);
      }
      if (url.pathname === '/api/search/status') return json(res, 200, { provider: provider() });
      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 300);
        if (!q) return json(res, 400, { error: 'missing q' });
        return json(res, 200, await search(q, Math.min(+url.searchParams.get('n') || 5, 10), req.headers['x-serper-key']));
      }
      if (url.pathname === '/api/cadquery/status') return json(res, 200, await cadqueryStatus());
      if (url.pathname === '/api/cadquery/install' && req.method === 'POST') { installCadquery(); return json(res, 200, await cadqueryStatus()); }
      if (url.pathname === '/api/freecad/status') return json(res, 200, { available: !!freecadPath() });
      if (url.pathname === '/api/freecad/run' && req.method === 'POST') {
        const { dir, result } = await runScript((await body(req)).toString());
        try {
          if (!result.ok) return json(res, 200, result);
          return json(res, 200, { ...result, stl: (await readFile(join(dir, 'out.stl'))).toString('base64'), step: (await readFile(join(dir, 'out.step'))).toString('base64') });
        } finally { await removeDir(dir); }
      }
      if ((url.pathname === '/api/freecad/drawing' || url.pathname === '/api/freecad/fem') && req.method === 'POST') {
        const { script, params } = JSON.parse((await body(req)).toString());
        const { dir, result } = await runScript(String(script), false, { mode: url.pathname.endsWith('fem') ? 'fem' : 'drawing', params: params || {} });
        await removeDir(dir);
        return json(res, 200, result);
      }
      if (url.pathname === '/api/freecad/open' && req.method === 'POST') {
        const data = await body(req);
        await openInFreecad(url.searchParams.get('kind') === 'script' ? { script: data.toString() } : { stl: data });
        return json(res, 200, { ok: true });
      }

      if (url.pathname === '/api/slicer') {
        const { profiles } = orcaConfig();
        if (!profiles) return json(res, 200, { available: !!process.env.J3D_SLICER_CMD, processes: [], filaments: [] });
        const [p, f] = [await listProfiles(profiles, 'process'), await listProfiles(profiles, 'filament')];
        return json(res, 200, { available: true, processes: [...p.system, ...p.user], filaments: [...f.system, ...f.user], userProcesses: p.user, userFilaments: f.user });
      }
      if (url.pathname === '/api/profiles/import' && req.method === 'POST') return json(res, 200, await importProfiles(await body(req)));
      if (url.pathname === '/api/profiles/remove' && req.method === 'POST') {
        await removeUser(url.searchParams.get('kind'), url.searchParams.get('name') || '');
        return json(res, 200, { ok: true });
      }

      if (url.pathname === '/api/slicer/schema') return json(res, 200, SCHEMA);
      if (url.pathname === '/api/slicer/settings') return json(res, 200, await allSettings(url.searchParams));
      if (url.pathname === '/api/read3mf' && req.method === 'POST') return json(res, 200, read3mf(await body(req)));
      if (url.pathname === '/api/plate3mf' && req.method === 'POST') {
        res.setHeader('Content-Type', 'model/3mf');
        return res.end(plateTo3mf(JSON.parse((await body(req)).toString())));
      }
      if (url.pathname === '/api/slice/last3mf') {
        const f = await readLast(LAST_3MF).catch(() => null);
        if (!f) return json(res, 404, { error: 'no sliced 3MF available; slice again' });
        res.setHeader('Content-Type', 'model/3mf');
        return res.end(f);
      }
      if (url.pathname === '/api/slice' && req.method === 'POST') {
        const raw = await body(req);
        const g = await slice(url.searchParams.get('plate') ? JSON.parse(raw.toString()) : raw, url.searchParams);
        res.setHeader('Content-Type', 'text/plain');
        return res.end(g);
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
        if (url.pathname.endsWith('/control') && req.method === 'POST') {
          const act = q.get('cmd');
          const payload = act === 'light' ? { cmd: 'lightControl_cmd', args: { status: q.get('value') === 'open' ? 'open' : 'close' } }
            : ['pause', 'continue', 'cancel'].includes(act) ? { cmd: 'jobCtl_cmd', args: { jobID: '', action: act } } : null;
          if (!payload) return json(res, 400, { error: 'unknown command' });
          const r = await fetch(`${base}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...auth, payload }), signal: timeout });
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
              flowCalibration: 'false', useMatlStation: q.get('mappings') ? 'true' : 'false', gcodeToolCnt: q.get('mappings') ? String(JSON.parse(Buffer.from(q.get('mappings'), 'base64').toString()).length) : '0',
              ...(q.get('mappings') ? { materialMappings: q.get('mappings') } : {}), firstLayerInspection: 'false', timeLapseVideo: 'false',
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
    configureServer(s) { s.middlewares.use(handler); s.httpServer?.once('listening', () => announce(s.config.server.port)); s.httpServer?.once('close', stopFreecad); },
    configurePreviewServer(s) { s.middlewares.use(handler); s.httpServer?.once('listening', () => announce(s.config.preview.port)); s.httpServer?.once('close', stopFreecad); },
  };
}

// J3D_LAN=1 serves the app on the network (iPad, phone); those devices must enter the PIN printed at start.
const lan = !!process.env.J3D_LAN;
export default {
  plugins: [bridge()],
  server: { host: lan ? true : 'localhost', allowedHosts: lan ? true : undefined },
  preview: { host: lan ? true : 'localhost', allowedHosts: lan ? true : undefined },
};
