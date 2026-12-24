// Every print sent from J3D (history.json in the data folder), with the sliced file of the newest ones kept in
// history/ beside it for "Print again".
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DIR, jsonFile } from './jsonfile.js';
import * as spools from './spools.js';

const FILES = join(DIR, 'history');
const MAX_ENTRIES = 500, MAX_FILES = 20, MAX_BYTES = 500e6, MAX_FILE = 150e6;
// how long a print is waited for before it is given up on
const OPEN_FOR = 72 * 3600e3, NEVER_SEEN_AFTER = 30 * 60e3;
const OUTCOMES = ['sent', 'started', 'finished', 'stopped', 'error', 'exported', 'unknown'];

const store = jsonFile('history.json', () => ({ entries: [] }));
const text = (v, n) => String(v ?? '').slice(0, n);
const num = v => (Number.isFinite(+v) && +v > 0 ? +v : 0);
const path = (e, what) => join(FILES, `${e.id}.${what === 'thumb' ? 'jpg' : e.ext}`);
const drop = async e => { if (e.stored) await rm(path(e), { force: true }); if (e.thumb) await rm(path(e, 'thumb'), { force: true }); };

export const list = async () => (await store.read()).entries;
const find = async id => (await list()).find(e => e.id === id);

// takes (or returns) filament so that `fraction` of the print has come off the rolls
async function deduct(e, fraction) {
  e.taken = await spools.adjust(e.taken, fraction > 0 ? e.use.map(u => ({ id: u.id, grams: u.grams * fraction })) : []);
}

async function prune(d) {
  for (const e of d.entries.splice(MAX_ENTRIES)) await drop(e);
  let files = 0, bytes = 0;
  for (const e of d.entries) {
    if (!e.stored) continue;
    files++; bytes += e.size;
    if (files > MAX_FILES || bytes > MAX_BYTES) { await rm(path(e), { force: true }); e.stored = false; }
  }
}

export async function add(meta, file) {
  const { spools: rolls, assign } = await spools.list();
  const printerId = /^\w{1,40}$/.test(meta.printerId) ? meta.printerId : '';
  const slotGrams = [0, 1, 2, 3].map(i => num(meta.slotGrams?.[i]));
  const use = slotGrams.map((grams, i) => {
    const roll = grams && rolls.find(s => s.id === assign[printerId]?.[i + 1]);
    return roll ? { slot: i + 1, id: roll.id, name: roll.name, grams, price: roll.price } : null;
  }).filter(Boolean);
  const priced = use.filter(u => u.price > 0);
  const e = {
    id: Date.now().toString(36) + randomBytes(5).toString('hex'), date: Date.now(),
    printerId, printer: text(meta.printer, 60), model: text(meta.model, 120), type: text(meta.type, 20),
    // the same clean-up the upload does, so it matches the name the printer reports
    file: text(meta.file, 160).replace(/[^\w.\- ]/g, '_') || 'print.gcode',
    time: text(meta.time, 40), grams: num(meta.grams) || slotGrams.reduce((a, b) => a + b, 0), slotGrams,
    tools: (Array.isArray(meta.tools) ? meta.tools.slice(0, 4) : []).map(t => ({ tool: Math.min(3, Math.max(0, t.tool | 0)), color: text(t.color, 9), material: text(t.material, 20) })),
    cost: priced.length ? Math.round(priced.reduce((s, u) => s + u.grams * u.price / 1000, 0) * 100) / 100 : null,
    use: use.map(({ price, ...u }) => u), taken: [],
    outcome: meta.type === 'download' ? 'exported' : meta.start ? 'started' : 'sent',
    notes: '', progress: 0, seen: false, stored: false, size: 0, thumb: false,
    ext: /\.3mf$/i.test(meta.file) ? '3mf' : 'gcode',
  };
  if (meta.start) await deduct(e, 1);
  await mkdir(FILES, { recursive: true });
  if (file.length && file.length <= MAX_FILE) {
    await writeFile(path(e), file, { mode: 0o600 });
    e.stored = true; e.size = file.length;
  }
  const thumb = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]{1,200000})$/.exec(meta.thumb || '');
  // a reprint keeps the picture of the print it repeats
  const source = !thumb && meta.thumbFrom && await thumbnail(meta.thumbFrom).catch(() => null);
  const picture = thumb ? Buffer.from(thumb[1], 'base64') : source;
  if (picture) { await writeFile(path(e, 'thumb'), picture, { mode: 0o600 }); e.thumb = true; }
  await store.update(async d => { d.entries.unshift(e); await prune(d); });
  return e;
}

// the user's own edits: notes, the outcome, or whether the filament counts as used
export function edit({ id, notes, outcome, used }) {
  return store.update(async d => {
    const e = d.entries.find(x => x.id === id);
    if (!e) throw new Error('that print is no longer in the history');
    if (typeof notes === 'string') e.notes = notes.slice(0, 2000);
    if (outcome !== undefined && OUTCOMES.includes(outcome)) {
      e.outcome = outcome;
      e.closed = true;
      if (outcome === 'finished') await deduct(e, 1);
    }
    if (used !== undefined) await deduct(e, used ? 1 : 0);
    return e;
  });
}

export function remove(id) {
  return store.update(async d => {
    const e = d.entries.find(x => x.id === id);
    if (e) await drop(e);
    d.entries = d.entries.filter(x => x.id !== id);
  });
}

export async function file(id) {
  const e = await find(id);
  return e?.stored ? { name: e.file, buf: await readFile(path(e)) } : null;
}
export async function thumbnail(id) {
  const e = await find(id);
  return e?.thumb ? readFile(path(e, 'thumb')) : null;
}

// ---- outcomes, reported by the monitor ----
const open = e => !e.closed && e.type === 'flashforge' && (e.outcome === 'started' || e.outcome === 'sent') && Date.now() - e.date < OPEN_FOR;
const base = name => String(name).replace(/[^\w.\- ]/g, '_').toLowerCase().replace(/(\.gcode)?\.(3mf|gcode|gx)$/, '');

// printers with a print from J3D whose end isn't known yet
export const waiting = async () => new Set((await list()).filter(e => open(e) && e.outcome === 'started').map(e => e.printerId));

// what: 'running' | 'finished' | 'stopped' | 'error'. watched: the monitor saw this very job running before.
// since: when the running job was first seen.
export async function report(printerId, name, what, { progress = 0, watched = false, since = Date.now() } = {}) {
  const match = x => x.printerId === printerId && open(x) && base(x.file) === base(name);
  const entries = await list();
  // Without having watched the job, "finished" may be left over from an earlier print of the same file. A file that
  // was only sent counts if it was there before the job began: the same name sent during a print is another one.
  const e = entries.find(x => match(x) && x.outcome === 'started' && (what === 'running' || watched || x.seen))
    ?? (what === 'running' ? entries.find(x => match(x) && x.date <= since + 60000) : undefined);
  if (!e || (what === 'running' && e.seen && Math.abs(e.progress - progress) < 0.01)) return;
  await store.update(async () => {
    if (what === 'running') {
      if (e.outcome === 'sent') await deduct(e, 1);
      Object.assign(e, { outcome: 'started', seen: true, progress });
      return;
    }
    e.outcome = what;
    e.closed = true;
    if (what === 'finished') await deduct(e, 1);
    // a stopped print only used part of the filament
    else await deduct(e, Math.min(1, Math.max(0, progress || e.progress)));
  });
}

// the printer is idle and the print that was started never showed up on it
export async function idle(printerId) {
  const lost = (await list()).filter(e => e.printerId === printerId && open(e) && e.outcome === 'started' && Date.now() - e.date > NEVER_SEEN_AFTER);
  if (lost.length) await store.update(() => { for (const e of lost) { e.outcome = 'unknown'; e.closed = true; } });
}
