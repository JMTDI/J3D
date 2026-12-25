// A public address through Tailscale Funnel: https://<computer>.<tailnet>.ts.net reaching this J3D from anywhere.
// Off unless switched on at the computer running J3D, only with a long password, and only while J3D runs.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as auth from './auth.js';
import { writeAtomic } from './jsonfile.js';
import { DATA } from './paths.js';

const FILE = join(DATA, 'public.json');
const PLACES = {
  win32: ['C:\\Program Files\\Tailscale\\tailscale.exe'],
  darwin: ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale'],
}[process.platform] || ['/usr/bin/tailscale', '/snap/bin/tailscale', '/usr/local/bin/tailscale'];
const program = () => process.env.J3D_TAILSCALE || PLACES.find(existsSync) || null;
const OFF = ['funnel', '--https=443', 'off'];

// what was asked for, the port it was set up for, and whether a private (tailnet only) address was there before
let saved, port = 0, live = false, error = '';
const settings = () => {
  if (!saved) try { saved = JSON.parse(readFileSync(FILE, 'utf8')); } catch { saved = { on: false }; }
  return saved;
};
const save = next => writeAtomic(FILE, JSON.stringify(saved = next));

const run = (args, timeout = 20000) => new Promise(done => execFile(program(), args, { timeout },
  (e, out, err) => done({ ok: !e, out: String(out), text: `${out}\n${err}` })));
const json = async args => { try { return JSON.parse((await run(args)).out) || {}; } catch { return {}; } };

// this computer's tailnet name and what Tailscale already serves on the https port
async function look() {
  if (!program()) return { installed: false };
  const info = await json(['status', '--json']);
  if (info.BackendState !== 'Running') return { installed: true, signedIn: false };
  const host = String(info.Self?.DNSName || '').replace(/\.$/, '');
  const serving = await json(['serve', 'status', '--json']);
  const target = serving.Web?.[`${host}:443`]?.Handlers?.['/']?.Proxy || '';
  const ours = [port, settings().port].some(p => p && target.endsWith(`:${p}`));
  return { installed: true, signedIn: true, host, ours, taken: !!serving.TCP?.[443] && !ours, public: !!serving.AllowFunnel?.[`${host}:443`] };
}

export async function status() {
  const now = await look();
  const on = !!(now.ours && now.public);
  return { installed: now.installed, signedIn: !!now.signedIn, strong: auth.strong(), on, url: on ? `https://${now.host}` : '', error: on ? '' : error };
}

// why `tailscale funnel` would not, in words that say what to do about it
function why(text) {
  const link = /https:\/\/login\.tailscale\.com\/\S+/.exec(text)?.[0];
  if (link) return `Funnel has to be allowed for your Tailscale account first: open ${link} and then switch this on again.`;
  if (/access denied|--operator/i.test(text)) return 'Tailscale needs your permission first. Run this once in a terminal, then switch this on again: sudo tailscale set --operator=$USER';
  return `Tailscale would not switch it on: ${text.trim().split('\n').pop().slice(0, 300) || 'no reason given'}`;
}

async function open() {
  if (!auth.strong()) throw new Error('Set a password of at least 12 characters first');
  const now = await look();
  if (!now.installed) throw new Error('Tailscale is not installed on this computer');
  if (!now.signedIn) throw new Error('Sign in to Tailscale on this computer first (on Linux: sudo tailscale up)');
  if (now.taken) throw new Error('Tailscale already serves something else from this computer, so J3D left it alone');
  const wasPrivate = settings().on ? settings().wasPrivate : now.ours && !now.public;
  const made = await run(['funnel', '--bg', String(port)]);
  if (!made.ok) throw new Error(why(made.text));
  live = true;
  await save({ on: true, port, wasPrivate });
}

export async function set(on) {
  error = '';
  if (on) return open().catch(e => { error = e.message; });
  const now = await look();
  if (now.ours) {
    const off = await run(OFF);
    if (!off.ok) { error = why(off.text); return; }
    if (settings().wasPrivate) await run(['serve', '--bg', String(port)]);
  }
  live = false;
  await save({ on: false });
}

// a password that was removed or made short takes the public address down with it
export async function passwordChanged() {
  if (settings().on && !auth.strong()) await set(false);
}

export async function start(listening, tries = 5) {
  port = listening;
  if (!settings().on) return;
  await set(true);
  // at boot J3D can be up before Tailscale is
  if (error && tries > 1) setTimeout(() => start(listening, tries - 1), 30000).unref();
}

// synchronous: the program is about to exit
export function stop() {
  if (!live) return;
  live = false;
  const quiet = args => { try { execFileSync(program(), args, { stdio: 'ignore', timeout: 5000 }); } catch { /* Tailscale is gone too */ } };
  quiet(OFF);
  if (settings().wasPrivate) quiet(['serve', '--bg', String(port)]);
}
