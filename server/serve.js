// J3D without Vite, serving the built app from dist/: what the desktop app runs. `npm run serve` after a build.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import { reachable } from './access.js';
import { bridge } from './bridge.js';
import { flushFreecad } from './fcsession.js';
import * as tunnel from './tunnel.js';

const BUILT = fileURLToPath(new URL('../dist', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
};

const COMPRESS = new Set(['.html', '.js', '.css', '.json', '.wasm', '.svg', '.webmanifest']);

const end = (res, code, text) => { res.statusCode = code; res.setHeader('Content-Type', 'text/plain'); res.end(text); };

async function file(dist, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405, 'Method not allowed');
  let path;
  try { path = normalize(join(dist, decodeURIComponent(new URL('http://x' + req.url).pathname))); } catch { return end(res, 400, 'Bad request'); }
  if (path !== dist && !path.startsWith(dist + sep)) return end(res, 404, 'Not found');
  let info = await stat(path).catch(() => null);
  if (info?.isDirectory()) info = await stat(path = join(path, 'index.html')).catch(() => null);
  if (!info?.isFile()) return end(res, 404, 'Not found');
  res.setHeader('Content-Type', TYPES[extname(path)] || 'application/octet-stream');
  // built assets carry a hash in their name; everything else is checked again after an update
  res.setHeader('Cache-Control', path.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
  // the app's code is a few megabytes, which matters to an iPad on Wi-Fi
  const squeeze = COMPRESS.has(extname(path)) && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (squeeze) res.setHeader('Content-Encoding', 'gzip');
  else res.setHeader('Content-Length', info.size);
  res.setHeader('Vary', 'Accept-Encoding');
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(path), ...(squeeze ? [createGzip()] : []), res).catch(() => res.destroy());
}

export async function serve({ port = 6978, host = process.env.J3D_LAN ? undefined : '127.0.0.1', dist = BUILT } = {}) {
  await stat(join(dist, 'index.html')).catch(() => { throw new Error('The app has not been built yet: run `npm run build`'); });
  const j3d = bridge();
  j3d.prepare();
  const server = createServer((req, res) => {
    const no = reachable(req);
    if (no) return end(res, no.code, no.body.error);
    Promise.resolve(j3d.handler(req, res, () => file(dist, req, res))).catch(e => { console.error('[j3d]', e); if (!res.headersSent) end(res, 500, 'Server error'); else res.destroy(); });
  });
  j3d.attach(server, () => server.address().port);
  await new Promise((ok, no) => { server.once('error', no); server.listen({ port, host }, ok); });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await serve({ port: +process.env.J3D_PORT || 6978 });
  console.log(`  J3D is running at http://localhost:${server.address().port}/`);
  const stop = async () => {
    // a CAD change made a moment ago is still waiting to be saved
    await Promise.race([flushFreecad(), new Promise(r => setTimeout(r, 30000))]);
    // the server's "close" comes too late for this: the process is gone by then
    tunnel.stop();
    server.close();
    server.closeAllConnections();
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
}
