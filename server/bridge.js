import { read3mf } from './threemf.js';
import { LAST_3MF, SCHEMA, allSettings, clearSettingsCache, createProfile, last3mfId, listProfiles, orcaConfig, plateTo3mf, slice } from './orca.js';
import { importProfiles, removeUser } from './profiles.js';
import * as library from './library.js';
import { provider, search } from './search.js';
import { lookup, research } from './research.js';
import * as catalog from './catalog.js';
import { exportFile, fcStatus, importFile, meshFile, rpc, stopFreecad } from './fcsession.js';
import { access, announce, reachable } from './access.js';
import * as auth from './auth.js';
import * as tunnel from './tunnel.js';
import { prepareData } from './paths.js';
import { isLocal, outside, startDownloads, subscribe, take } from './downloads.js';
import { readPrefs, writePrefs } from './prefs.js';
import * as printjobs from './printjobs.js';
import * as monitor from './monitor.js';
import * as backups from './backups.js';
import * as installers from './installers.js';
import { claim, send } from './outbound.js';
import { createReadStream } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { pipeline } from 'node:stream/promises';

// SHA-256 of the script in index.html that sets the theme before the page is drawn (the desktop app's package has no
// index.html to read it from; tests/serve.test.js keeps the two in step)
const THEME_HASH = 'ir4AftRKPW5R0BECIUQawA9fcK5aFRtY8/+1kvGAI3c=';

// The server's side of J3D, used by the Vite dev/preview server and by server/serve.js (the desktop app): browsers
// can't talk to Flashforge's HTTP API (no CORS), run a slicer or run FreeCAD, so these endpoints do it here.
export function bridge() {
  // whatever text ends up in a page, no script runs but J3D's own files and the two inline ones named here (the
  // theme in index.html and the sign-in page's); and nothing may frame J3D, to have its buttons pressed unseen
  const csp = `script-src 'self' 'wasm-unsafe-eval' 'sha256-${THEME_HASH}' ${auth.SIGN_IN_HASH}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`;
  const body = req => new Promise((res, rej) => {
    const c = [];
    req.on('data', d => c.push(d)).on('end', () => res(Buffer.concat(c))).on('error', rej);
  });
  const json = (res, code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
  // whole addresses only: a name like 10.example.com or a path smuggled into "ip" must not get through
  const priv = /^((10|127)(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[\w-]+\.local|localhost)$/;
  // For what only this computer may do: J3D's own page sends an Origin with a POST (access() has checked that it
  // matches), and the requests J3D makes for a caller (the AI, an alert test) send none.
  const fromPage = req => req.method !== 'POST' || !!req.headers.origin;
  // Sent by one of J3D's own pages. Browsers leave Sec-Fetch-Site out over plain http to a LAN address, where the
  // Referer (which another site can hide but not fake) has to do.
  const ownPage = req => {
    const site = req.headers['sec-fetch-site'];
    if (site) return site === 'same-origin';
    try { return new URL(req.headers.referer).host === req.headers.host; } catch { return false; }
  };

  const handler = async (req, res, next) => {
    res.setHeader('Content-Security-Policy', csp);
    // Host and home-network rules come first, for every request: under Vite, whatever gets past here can be served
    // the app's files and open the editor, not only call /api
    const no = reachable(req);
    if (no) return json(res, no.code, no.body);
    // parsed against a fixed origin: a path starting with // would otherwise be read as a host, and throw
    let url;
    try { url = new URL('http://x' + req.url); } catch { return next(); }
    // lets the desktop app find J3D computers on the network; says nothing a network scan wouldn't. From the internet
    // (the public address) it only says that this is J3D, so the app knows to show the sign-in page.
    if (url.pathname === '/api/hello') return json(res, 200, outside(req) ? { app: 'j3d' } : { app: 'j3d', name: hostname(), password: auth.enabled() });
    // with a password set, nothing at all is served to another device that hasn't given it
    if (await auth.gate(req, res, url.pathname)) return;
    // Vite opens the file named here in your editor for any web page that asks
    if (/__open-in-editor/i.test(req.url) && !ownPage(req)) return json(res, 403, { error: 'cross-site request refused' });
    if (!url.pathname.startsWith('/api/')) return next();
    // These endpoints run local programs: this machine is trusted; other devices on the home network (an iPad) need J3D_LAN=1.
    const gate = access(req);
    if (gate) return json(res, gate.code, gate.body);
    try {
      if (url.pathname === '/api/password') {
        if (req.method === 'POST') {
          if (!auth.here(req) || !fromPage(req)) return json(res, 403, { error: 'Set the password on the computer running J3D' });
          await auth.setPassword(String(JSON.parse((await body(req)).toString() || '{}').password || ''));
          await tunnel.signInChanged();
        }
        return json(res, 200, { on: auth.enabled(), here: auth.here(req) });
      }
      // the second step for signing in from the internet: set up and turned off at this computer only
      if (url.pathname === '/api/2fa') {
        const status = () => ({ here: auth.here(req), on: auth.twoStep(), recovery: auth.recoveryLeft() });
        if (req.method !== 'POST') return json(res, 200, status());
        if (!auth.here(req) || !fromPage(req)) return json(res, 403, { error: 'Two-step sign-in is set up on the computer running J3D' });
        const { action, code } = JSON.parse((await body(req)).toString() || '{}');
        if (action === 'setup') return json(res, 200, { ...status(), setup: auth.beginSetup() });
        if (action === 'confirm') {
          try { return json(res, 200, { codes: await auth.confirmSetup(code), ...status() }); } catch (e) { return json(res, 400, { error: e.message }); }
        }
        if (action !== 'off') return json(res, 400, { error: 'unknown action' });
        await auth.turnOff();
        await tunnel.signInChanged();
        return json(res, 200, status());
      }
      // the public address (Tailscale Funnel, Cloudflare or zgrok)
      if (url.pathname === '/api/public') {
        if (!auth.here(req) || !fromPage(req)) return json(res, req.method === 'GET' ? 200 : 403, { here: false, error: 'The public address is switched on the computer running J3D' });
        if (req.method === 'POST') {
          const want = JSON.parse((await body(req)).toString() || '{}');
          await tunnel.set(!!want.on, want.provider && String(want.provider), String(want.token || '').trim());
        }
        return json(res, 200, { here: true, ...await tunnel.status() });
      }
      // alerts and print watcher, spools, print history
      if (await printjobs.handle(url, req, res, { body, json })) return;
      if (url.pathname.startsWith('/api/backups')) {
        // they hold API keys and replace the settings, so only the computer running J3D
        if (!auth.here(req) || !fromPage(req)) return json(res, req.method === 'GET' ? 200 : 403, { here: false, error: 'Backups are managed on the computer running J3D' });
        if (url.pathname === '/api/backups/restore' && req.method === 'POST') await backups.restore(String(JSON.parse((await body(req)).toString() || '{}').id || ''));
        else if (req.method === 'POST' && !await backups.backUp()) return json(res, 200, { here: true, error: 'There is nothing to back up yet' });
        return json(res, 200, { here: true, folder: backups.DIR, backups: await backups.list() });
      }
      if (url.pathname === '/api/installers') return json(res, 200, { files: await installers.list() });
      if (url.pathname.startsWith('/api/installers/')) {
        const file = await installers.find(decodeURIComponent(url.pathname.slice('/api/installers/'.length))).catch(() => null);
        if (!file) return json(res, 404, { error: 'no such installer' });
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', file.size);
        res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
        return pipeline(createReadStream(file.path), res).catch(() => res.destroy());
      }
      if (url.pathname === '/api/prefs') {
        if (req.method === 'POST') return json(res, 200, await writePrefs(JSON.parse((await body(req)).toString() || '{}')));
        return json(res, 200, await readPrefs());
      }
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
      if (url.pathname.startsWith('/api/downloads/') && (!isLocal(req) || !fromPage(req))) return json(res, 403, { error: 'the download watcher only works on the computer running J3D' });
      if (url.pathname === '/api/downloads/events') return subscribe(req, res);
      if (url.pathname === '/api/downloads/take' && req.method === 'POST') {
        const f = await take(url.searchParams.get('id') || '');
        if (!f) return json(res, 404, { error: 'already imported' });
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.end(f.buf);
      }
      if (url.pathname === '/api/fc/import' && req.method === 'POST') {
        try { return json(res, 200, await importFile(url.searchParams.get('name') || '', await body(req))); } catch (e) { return json(res, 200, { error: e.message }); }
      }
      if (url.pathname === '/api/fc/mesh' && req.method === 'POST') {
        const stl = await meshFile(url.searchParams.get('name') || '', await body(req));
        res.setHeader('Content-Type', 'model/stl');
        return res.end(stl);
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
          const r = await send(a.url.replace(/\/$/, '') + String(a.path || '/chat/completions'), {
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
        const page = Math.max(1, +url.searchParams.get('page') || 1), prov = url.searchParams.get('provider') || 'all';
        const tokens = libTokens(req);
        if (prov === 'all') return json(res, 200, await library.searchAll(q, page, tokens));
        return json(res, 200, { items: await library.search(prov, q, page, tokens), errors: [], skipped: [] });
      }
      if (url.pathname === '/api/library/files') return json(res, 200, await library.files(url.searchParams.get('provider'), url.searchParams.get('id') || '', libTokens(req)));
      if (url.pathname === '/api/library/download') {
        const { buf, name } = await library.download(url.searchParams.get('url') || '', libTokens(req));
        res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('X-File-Name', encodeURIComponent(name));
        return res.end(buf);
      }
      if (url.pathname === '/api/search/status') return json(res, 200, { provider: provider() });
      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 300);
        if (!q) return json(res, 400, { error: 'missing q' });
        return json(res, 200, await search(q, Math.min(+url.searchParams.get('n') || 5, 10), req.headers['x-serper-key']));
      }
      if (url.pathname === '/api/research') {
        const get = (k, n) => (url.searchParams.get(k) || '').trim().slice(0, n);
        if (!get('filament', 80)) return json(res, 400, { error: 'missing filament' });
        return json(res, 200, await research({ filament: get('filament', 80), model: get('model', 200), goal: get('goal', 200) }, req.headers['x-serper-key']));
      }
      if (url.pathname === '/api/lookup') {
        const topic = (url.searchParams.get('q') || '').trim().slice(0, 150), links = url.searchParams.getAll('url').slice(0, 3);
        if (!topic && !links.length) return json(res, 400, { error: 'missing q or url' });
        return json(res, 200, await lookup({ topic, links }, req.headers['x-serper-key']));
      }
      if (url.pathname === '/api/printers') {
        catalog.startDownload();
        return json(res, 200, { printers: await catalog.load(), installed: catalog.installed(), downloading: catalog.status.downloading, error: catalog.status.error });
      }
      if (url.pathname === '/api/filaments') return json(res, 200, { filaments: await catalog.filaments() });
      if (url.pathname === '/api/printer') return json(res, 200, await catalog.describe(url.searchParams.get('id') || ''));
      if (url.pathname === '/api/slicer') {
        const model = url.searchParams.get('model');
        await catalog.use(model);
        const { profiles } = orcaConfig(model);
        if (!profiles) return json(res, 200, { available: !!process.env.J3D_SLICER_CMD, processes: [], filaments: [] });
        const [p, f] = [await listProfiles(profiles, 'process', model), await listProfiles(profiles, 'filament', model)];
        return json(res, 200, { available: true, processes: [...p.system, ...p.user], filaments: [...f.system, ...f.user], userProcesses: p.user, userFilaments: f.user, libraryFilaments: f.library });
      }
      if (url.pathname === '/api/profiles/import' && req.method === 'POST') {
        const result = await importProfiles(await body(req));
        clearSettingsCache();
        return json(res, 200, result);
      }
      if (url.pathname === '/api/profiles/create' && req.method === 'POST') return json(res, 200, await createProfile(JSON.parse((await body(req)).toString() || '{}')));
      if (url.pathname === '/api/profiles/remove' && req.method === 'POST') {
        await removeUser(url.searchParams.get('kind'), url.searchParams.get('name') || '');
        clearSettingsCache();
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
        const id = url.searchParams.get('id'), current = () => id && id === last3mfId();
        const f = current() && await readFile(LAST_3MF).catch(() => null);
        // checked again: another slice may have replaced the file while it was read
        if (!f || !current()) return json(res, 404, { error: 'no sliced 3MF available; slice again' });
        res.setHeader('Content-Type', 'model/3mf');
        return res.end(f);
      }
      if (url.pathname === '/api/slice' && req.method === 'POST') {
        // body: a 4-byte length, that much query string (edited G-code is too long for a URL), then the model
        const raw = await body(req), n = raw.readUInt32LE(0);
        const q = new URLSearchParams(raw.subarray(4, 4 + n).toString()), model = raw.subarray(4 + n);
        const g = await slice(q.get('plate') ? JSON.parse(model.toString()) : model, q);
        res.setHeader('X-Slice-Id', g.sliceId);
        res.setHeader('Content-Type', 'text/plain');
        return res.end(g);
      }

      if (url.pathname.startsWith('/api/flashforge/')) {
        const q = url.searchParams, ip = q.get('ip') || '';
        if (!priv.test(ip)) return json(res, 400, { error: 'Printer must be a LAN address' });
        const base = `http://${ip}:8898`;
        // sent in headers, URL-encoded: what's in an address ends up in the logs of whatever forwards it
        const sent = name => { try { return decodeURIComponent(req.headers[name] || ''); } catch { return ''; } };
        const auth = { serialNumber: sent('x-printer-serial'), checkCode: sent('x-printer-code') };
        // the printer's time starts when it is asked, not while an upload is still coming in from the browser
        const limit = () => AbortSignal.timeout(120000);

        if (url.pathname.endsWith('/detail')) {
          const r = await send(`${base}/detail`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(auth), signal: limit() });
          return json(res, 200, await r.json());
        }
        if (url.pathname.endsWith('/control') && req.method === 'POST') {
          const act = q.get('cmd');
          const payload = act === 'light' ? { cmd: 'lightControl_cmd', args: { status: q.get('value') === 'open' ? 'open' : 'close' } }
            : ['pause', 'continue', 'cancel'].includes(act) ? { cmd: 'jobCtl_cmd', args: { jobID: '', action: act } } : null;
          if (!payload) return json(res, 400, { error: 'unknown command' });
          const r = await send(`${base}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...auth, payload }), signal: limit() });
          return json(res, 200, await r.json());
        }
        if (url.pathname.endsWith('/upload') && req.method === 'POST') {
          const data = await body(req);
          const name = (q.get('name') || 'j3d.gcode').replace(/[^\w.\- ]/g, '_');
          const form = new FormData();
          form.append('gcodeFile', new Blob([data]), name);
          const r = await send(`${base}/uploadGcode`, {
            method: 'POST', signal: limit(), body: form,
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
  // the live-reload websocket never reaches the middleware, yet it can read the app's files: same Host and password rules
  const guardSocket = s => s.httpServer?.prependListener('upgrade', (req, socket) => { if (reachable(req) || !auth.allowed(req)) socket.destroy(); });
  // `port` is read once listening; the monitor's timer and FreeCAD follow the server, so restarts leave neither behind
  const attach = (server, port) => {
    startDownloads();
    claim(server);
    server?.once('listening', () => { monitor.start(); backups.start(); announce(port()); tunnel.attach(server, port()).catch(e => console.warn('[public address]', e.message)); });
    server?.once('close', () => { monitor.stop(); backups.stop(); stopFreecad(); tunnel.stop(); });
  };
  // before anything is served
  const prepare = () => { prepareData(); };
  return { handler, prepare, guardSocket, attach };
}

const libTokens = req => ({ thingiverse: req.headers['x-thingiverse-token'] || '', makerworld: req.headers['x-makerworld-token'] || '', myminifactory: req.headers['x-myminifactory-key'] || '', cults3d: /^[A-Za-z0-9+/=]+$/.exec(req.headers['x-cults-auth'] || '')?.[0] || '' });
