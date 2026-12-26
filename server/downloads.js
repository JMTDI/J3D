// Watches the Downloads folder on this computer. A finished model file (STEP, STL, 3MF, ...) is announced to open
// J3D tabs, which take it and import it. Browsers do the downloading; J3D only reads the file once it's complete.
import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { unzip } from './threemf.js';

const DIR = process.env.J3D_DOWNLOADS || join(homedir(), 'Downloads');
const MODEL = /\.(stl|obj|3mf|step|stp|iges|igs|brep|fcstd)$/i;
const MAX = 120 * 1024 * 1024;
const KEEP_MS = 60 * 60 * 1000;

const pending = new Map(); // id -> { name, path, at }
const clients = new Set(); // open SSE responses
const seen = new Map(); // file name -> mtime ms last announced, so a re-save isn't announced twice
let started = false;

// arrived from the internet: on the port the tunnels use, or marked by a tunnel someone set up by hand
export const outside = req => !!(req.socket.j3dOutside || req.headers['tailscale-funnel-request'] || req.headers['cf-connecting-ip']);

// The watcher only serves browsers on this computer: the Downloads folder is this computer's.
// That includes browsing to it by its own network address, not just localhost.
export function isLocal(req) {
  if (outside(req)) return false;
  const plain = a => (a || '').trim().replace(/^::ffff:/, '');
  const loopback = a => a === '::1' || a === '127.0.0.1';
  let ip = plain(req.socket.remoteAddress);
  // A proxy on this computer (tailscale serve) connects from loopback and names the real device in X-Forwarded-For.
  const via = req.headers['x-forwarded-for'];
  if (via && loopback(ip)) ip = plain(via.split(',').pop());
  return loopback(ip) || Object.values(networkInterfaces()).flat().some(a => a.address === ip);
}

function announce(event, data) {
  for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// A browser writes the file while downloading, so wait until its size stops changing.
async function settled(path) {
  let last = -1;
  for (let i = 0; i < 20; i++) {
    const s = await stat(path).catch(() => null);
    if (!s || !s.isFile()) return null;
    if (s.size === last && s.size > 0) return s;
    last = s.size;
    await new Promise(r => setTimeout(r, 750));
  }
  return null;
}

const hasModels = async path => {
  try { return [...unzip(await readFile(path))].some(([n]) => MODEL.test(n) && !n.startsWith('__MACOSX/')); } catch { return false; }
};

async function consider(name) {
  if (!MODEL.test(name) && !/\.zip$/i.test(name)) return;
  const path = join(DIR, name);
  const s = await settled(path);

  // forgotten once it's gone, so deleting a file and downloading it again imports it
  if (!s && !existsSync(path)) seen.delete(name);
  if (!s || s.size > MAX || seen.get(name) === s.mtimeMs) return;
  // marked before anything is awaited: several events arrive for one download
  seen.set(name, s.mtimeMs);
  // any other ZIP in Downloads is none of J3D's business
  if (/\.zip$/i.test(name) && !await hasModels(path)) return;
  const id = randomUUID();
  pending.set(id, { name, path, at: Date.now() });
  announce('ready', { id, name, size: s.size });
}

// what is already there is not a new download, even when something about it changes later
function remember() {
  for (const name of readdirSync(DIR)) {
    if (!MODEL.test(name) && !/\.zip$/i.test(name)) continue;
    try { seen.set(name, statSync(join(DIR, name)).mtimeMs); } catch { /* unreadable */ }
  }
}

let watching;
export const stopDownloads = () => watching?.close();

export function startDownloads() {
  if (started) return;
  started = true;
  try {
    watching = watch(DIR, (_, name) => { if (name) consider(name.toString()).catch(() => {}); });
    remember();
    console.log(`  Watching ${DIR} for downloaded model files`);
  } catch (e) {
    console.log(`  Not watching ${DIR}: ${e.message}`);
  }
  setInterval(() => {
    const now = Date.now();
    for (const [id, p] of pending) if (now - p.at > KEEP_MS) pending.delete(id);
    for (const res of clients) res.write(': ping\n\n');
  }, 20000).unref();
}

// Streams announcements to one open tab; anything still waiting is sent first.
export function subscribe(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': connected\n\n');
  for (const [id, p] of pending) res.write(`event: ready\ndata: ${JSON.stringify({ id, name: p.name })}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
}

// Returns the file once; a second tab asking for the same file gets null.
export async function take(id) {
  const p = pending.get(id);
  if (!p) return null;
  pending.delete(id);
  return { name: p.name, buf: await readFile(p.path) };
}
