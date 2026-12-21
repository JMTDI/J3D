import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    try {
      if (url.pathname === '/api/slicer') return json(res, 200, { available: !!process.env.J3D_SLICER_CMD });

      if (url.pathname === '/api/slice' && req.method === 'POST') {
        const cmd = process.env.J3D_SLICER_CMD;
        if (!cmd) return json(res, 501, { error: 'J3D_SLICER_CMD is not set' });
        const dir = await mkdtemp(join(tmpdir(), 'j3d-'));
        try {
          await writeFile(join(dir, 'in.stl'), await body(req));
          const args = cmd.split(/\s+/).map(a => a.replace('{in}', join(dir, 'in.stl')).replace('{out}', join(dir, 'out.gcode')));
          await new Promise((ok, no) => execFile(args[0], args.slice(1), { timeout: 600000 }, (e, so, se) => (e ? no(new Error(se || e.message)) : ok())));
          res.setHeader('Content-Type', 'text/plain');
          return res.end(await readFile(join(dir, 'out.gcode')));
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
