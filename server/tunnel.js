// A public address for this J3D, through Tailscale Funnel, Cloudflare or zgrok. Off unless switched on at the computer
// running J3D, only with a long password and two-step sign-in, and only while J3D runs. What comes through a tunnel
// arrives on a port of its own and is treated as a stranger, whatever it says about itself.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as auth from './auth.js';
import { writeAtomic } from './jsonfile.js';
import { claim } from './outbound.js';
import { CACHE, DATA } from './paths.js';
import { available, downloaded, program } from './tunnelprograms.js';

const FILE = join(DATA, 'public.json');
// what was asked for, through which provider, the port it came in on and the zgrok key pasted here
let saved;
const settings = () => {
  if (!saved) try { saved = JSON.parse(readFileSync(FILE, 'utf8')); } catch { saved = { on: false }; }
  // zrok was replaced by zgrok, which needs a key of its own
  if (saved.provider === 'zrok') saved = { ...saved, provider: 'zgrok', on: false };
  return saved;
};
const save = next => writeAtomic(FILE, JSON.stringify(saved = next));

let main = null, mainPort = 0, doors = [], through = '', stopTunnel = null, url = '', error = '', retry = null, working = Promise.resolve();

// ---- the public port ----
// what comes through a tunnel is given a local name and then handled like any request to J3D
function relay(req, res) {
  const { origin, host } = req.headers;
  // Cloudflare also answers plain http, where a password would travel unprotected
  if (through === 'cloudflare' && req.headers['x-forwarded-proto'] === 'http') {
    const get = req.method === 'GET' || req.method === 'HEAD';
    res.writeHead(get && url ? 308 : 403, get && url ? { location: url + req.url } : {});
    return res.end();
  }
  let from = '';
  try { from = new URL(origin).host; } catch { /* no Origin */ }
  req.headers.host = 'localhost';
  // J3D's own page at its public address may call it; a page from anywhere else stays refused
  if (from && (from === host || (url && from === new URL(url).host))) req.headers.origin = 'http://localhost';
  req.headers['x-forwarded-proto'] = 'https';
  // only Cloudflare names the caller there; through the other tunnels a stranger can write anything into it
  if (through !== 'cloudflare') delete req.headers['cf-connecting-ip'];
  main.emit('request', req, res);
}

const listen = (server, port, host) => new Promise((ok, no) => {
  server.once('error', no);
  server.listen({ port, host }, () => { server.removeListener('error', no); ok(server.address().port); });
});

function publicServer() {
  const server = createServer(relay);
  claim(server);
  server.on('connection', socket => { socket.j3dOutside = true; });
  doors.push(server);
  return server;
}

async function openDoor() {
  if (doors[0]?.listening) return doors[0].address().port;
  // the port of last time if free, so that what Tailscale still holds is recognised as J3D's
  for (const wanted of [settings().port || 0, 0, 0]) {
    try {
      const port = await listen(publicServer(), wanted, '127.0.0.1');
      // zgrok connects to "localhost", which may mean ::1: that is held too, so visitors can't reach another program
      await listen(publicServer(), port, '::1').catch(e => { if (e.code === 'EADDRINUSE') throw e; });
      return port;
    } catch (e) {
      closeDoor();
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  throw new Error('no free port for the public address');
}

function closeDoor() {
  for (const server of doors) {
    server.closeAllConnections();
    server.close();
  }
  doors = [];
}

// ---- running the tunnel programs ----
const run = (command, args, timeout = 20000) => new Promise(done => execFile(command, args, { timeout },
  (e, out, err) => done({ ok: !e, out: String(out), text: `${out}\n${err}` })));

const explain = said => {
  if (/x509|certificate signed by unknown authority|invalid peer certificate|UnknownIssuer/i.test(said)) return 'This network is inspecting the connection, so the tunnel can’t be made. Ask whoever manages the network.';
  if (/Could not reach \S+ within/.test(said)) return 'zgrok.io could not be reached. It needs outgoing UDP port 4433, which some networks block.';
  const refused = /Authentication failed:?\s*([^\n]*)/.exec(said);
  if (refused) return `zgrok did not accept the API key${refused[1] ? ` (${refused[1].trim().slice(0, 150)})` : ''}. Paste a new one.`;
  return `The tunnel did not start: ${said.trim().split('\n').pop().slice(0, 300) || 'no reason given'}`;
};

// runs a tunnel program; resolves once it has said its address, and passes on any later change of it
function tunnel(command, args, address, { env, waiting = 90000 } = {}) {
  return new Promise((ok, no) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    const ended = new Promise(r => child.once('exit', r));
    let said = '', settled = false, current = '', moved = () => {};
    const fail = why => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      no(new Error(why));
    };
    const read = data => {
      said = (said + data).slice(-20000);
      // a refused key won't be accepted later either
      if (!settled && /Authentication failed/.test(said)) return fail(explain(said));
      const found = address(said);
      if (!found || found === current) return;
      current = found;
      if (settled) return moved(found);
      settled = true;
      clearTimeout(timer);
      ok({ url: found, stop: () => child.kill(), ended, onMove: f => { moved = f; f(current); } });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', e => fail(e.message));
    child.on('exit', () => fail(explain(said)));
    const timer = setTimeout(() => fail(explain(said)), waiting);
  });
}

// ---- Tailscale Funnel ----
const PLACES = {
  win32: ['C:\\Program Files\\Tailscale\\tailscale.exe'],
  darwin: ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale'],
}[process.platform] || ['/usr/bin/tailscale', '/snap/bin/tailscale', '/usr/local/bin/tailscale'];
const tailscaleProgram = () => process.env.J3D_TAILSCALE || PLACES.find(existsSync) || null;
const OFF = ['funnel', '--https=443', 'off'];

// this computer's tailnet name and what Tailscale already serves on the https port
async function look(port) {
  const command = tailscaleProgram();
  if (!command) return { installed: false };
  const json = async args => { try { return JSON.parse((await run(command, args)).out) || {}; } catch { return {}; } };
  const info = await json(['status', '--json']);
  if (info.BackendState !== 'Running') return { installed: true, signedIn: false };
  const host = String(info.Self?.DNSName || '').replace(/\.$/, '');
  const serving = await json(['serve', 'status', '--json']);
  const target = serving.Web?.[`${host}:443`]?.Handlers?.['/']?.Proxy || '';
  const to = p => !!p && target.endsWith(`:${p}`);
  const open = !!serving.AllowFunnel?.[`${host}:443`];
  const ours = to(port) || to(settings().port) || to(mainPort);
  return { installed: true, signedIn: true, host, open, ours, private: to(mainPort) && !open, taken: !!serving.TCP?.[443] && !ours };
}

// why `tailscale funnel` would not, in words that say what to do about it
function why(text) {
  const link = /https:\/\/login\.tailscale\.com\/\S+/.exec(text)?.[0];
  if (link) return `Funnel has to be allowed for your Tailscale account first: open ${link} and then switch this on again.`;
  if (/access denied|--operator/i.test(text)) return 'Tailscale needs your permission first. Run this once in a terminal, then switch this on again: sudo tailscale set --operator=$USER';
  return explain(text);
}

function tailscaleOff(wasPrivate) {
  const command = tailscaleProgram();
  const quiet = args => { try { execFileSync(command, args, { stdio: 'ignore', timeout: 5000 }); } catch { /* Tailscale is gone too */ } };
  quiet(OFF);
  // the private (tailnet only) address that was there before comes back
  if (wasPrivate) quiet(['serve', '--bg', String(mainPort)]);
}

const tailscale = {
  async status() {
    const now = await look();
    return { installed: now.installed, signedIn: !!now.signedIn };
  },
  async start(port) {
    const now = await look(port);
    if (!now.installed) throw new Error('Tailscale is not installed on this computer');
    if (!now.signedIn) throw new Error('Sign in to Tailscale on this computer first (on Linux: sudo tailscale up)');
    if (now.taken) throw new Error('Tailscale already serves something else from this computer, so J3D left it alone');
    const wasPrivate = !!(settings().wasPrivate || now.private);
    const made = await run(tailscaleProgram(), ['funnel', '--bg', String(port)]);
    if (!made.ok) throw new Error(why(made.text));
    await save({ ...settings(), wasPrivate });
    return { url: `https://${now.host}`, stop: () => tailscaleOff(wasPrivate) };
  },
};

// ---- Cloudflare quick tunnel ----
const cloudflare = {
  async status() {
    return { installed: true, signedIn: true, downloaded: downloaded('cloudflare') };
  },
  async start(port) {
    const command = await program('cloudflare');
    // an empty one, so that a Cloudflare set-up of the user's own can't change what this tunnel does
    const config = join(CACHE, 'tunnel', 'quick.yml');
    await mkdir(join(CACHE, 'tunnel'), { recursive: true });
    await writeFile(config, '');
    return tunnel(command, ['tunnel', '--config', config, '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
      said => /Registered tunnel connection/.test(said) && /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(said)?.[0]);
  },
};

// ---- zgrok ----
// the key pasted into J3D, else the one the user's own `zgrok login` left in ~/.zgrok
const loggedIn = () => {
  try { return /^\s*api_key:\s*\S/m.test(readFileSync(join(homedir(), '.zgrok', 'config.yaml'), 'utf8')); } catch { return false; }
};
const zgrok = {
  async status() {
    return { installed: available('zgrok'), signedIn: !!settings().zgrokKey || loggedIn(), downloaded: downloaded('zgrok') };
  },
  async start(port, token) {
    if (token && !/^[\w-]{8,200}$/.test(token)) throw new Error('That does not look like a zgrok API key');
    const key = token || settings().zgrokKey;
    if (!key && !loggedIn()) throw new Error('Paste an API key from your zgrok.io account first');
    const command = await program('zgrok');
    try {
      // its request inspector keeps every request, passwords included, and can send them again: off
      const live = await tunnel(command, ['http', String(port), '--no-inspect', '--no-log', '--skip-update-check'],
        said => [...said.matchAll(/Forwarding:\s+(https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.zgrok\.io)(?=\s)/g)].at(-1)?.[1],
        // passed in the environment, where other users of this computer can't read it
        { env: key ? { ...process.env, ZGROK_API_KEY: key } : process.env });
      if (token) await save({ ...settings(), zgrokKey: token });
      return live;
    } catch (e) {
      // a refused key is forgotten, so another can be pasted
      if (e.message.startsWith('zgrok did not accept')) await save({ ...settings(), zgrokKey: undefined });
      throw e;
    }
  },
};

// ---- switching ----
const PROVIDERS = { tailscale, cloudflare, zgrok };

function close() {
  const stop = stopTunnel;
  stopTunnel = null;
  url = '';
  through = '';
  stop?.();
}

async function change(on, provider, token, restoring) {
  clearTimeout(retry);
  error = '';
  close();
  // a public address Tailscale still holds from a run that didn't end properly
  if (settings().provider === 'tailscale' && (!on || provider !== 'tailscale')) {
    const now = await look();
    if (now.ours && now.open) tailscaleOff(settings().wasPrivate);
  }
  if (!on) {
    closeDoor();
    return save({ ...settings(), on: false, wasPrivate: false });
  }
  try {
    if (!auth.strong()) throw new Error('Set a password of at least 12 characters first');
    if (!auth.twoStep()) throw new Error('Set up two-step sign-in first');
    if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('there is no such provider');
    const port = await openDoor();
    through = provider;
    const live = await PROVIDERS[provider].start(port, token);
    stopTunnel = live.stop;
    url = live.url;
    live.onMove?.(next => { if (stopTunnel === live.stop) url = next; });
    await save({ ...settings(), on: true, provider, port });
    live.ended?.then(() => {
      if (stopTunnel !== live.stop) return;
      close();
      error = 'The tunnel stopped. Trying again shortly.';
      later(5);
    });
  } catch (e) {
    error = e.message;
    closeDoor();
    // asked for by hand and refused: off. At start-up it stays wanted, and is tried again
    if (!restoring) await save({ ...settings(), on: false });
  }
}

// one change at a time
export function set(on, provider, token = '', restoring = false) {
  const job = () => change(on, provider || settings().provider || 'tailscale', token, restoring);
  return (working = working.then(job, job));
}

function later(tries) {
  clearTimeout(retry);
  if (tries > 0) retry = setTimeout(() => restore(tries - 1), 30000).unref();
}

// at boot J3D can be up before the network or Tailscale is
export async function restore(tries = 5) {
  if (!settings().on) return;
  await set(true, settings().provider, '', true);
  if (error) later(tries);
}

export async function status() {
  const [t, c, z] = await Promise.all([tailscale.status(), cloudflare.status(), zgrok.status()]);
  return { provider: settings().provider || 'tailscale', strong: auth.strong(), twoStep: auth.twoStep(), on: !!url, url, error: url ? '' : error, providers: { tailscale: t, cloudflare: c, zgrok: z } };
}

// a password that was removed or made short, or a second step turned off, takes the public address down with it
export async function signInChanged() {
  if (settings().on && !(auth.strong() && auth.twoStep())) await set(false);
}

export function attach(server, port) {
  main = server;
  mainPort = port;
  return restore();
}

// synchronous: the program is about to exit
export function stop() {
  clearTimeout(retry);
  close();
  closeDoor();
}
