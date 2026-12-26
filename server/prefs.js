// Settings shared by every device that opens J3D (computer, iPad, phone): the browser keeps its j3d-* keys in
// localStorage, and src/sync.js mirrors them here so they follow you everywhere.
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA } from './paths.js';
import { writeAtomic } from './jsonfile.js';
import { configHome } from './platform.js';

const FILE = join(DATA, 'prefs.json');
let state = null, loading = null, queue = Promise.resolve();

// read once: two first requests reading separately would each get their own copy, and one write would be lost
const load = () => (loading ??= (async () => {
  let text, read = {};
  try { text = await readFile(FILE, 'utf8'); } catch (e) {
    // only a missing file is empty: one that can't be read now is tried again, not written over
    if (e.code !== 'ENOENT') { loading = null; throw e; }
  }
  if (text !== undefined) {
    read = parse(text);
    // a damaged file is kept for recovery, as jsonfile.js does
    if (!isObject(read)) { await rename(FILE, FILE + '.broken').catch(() => {}); read = {}; }
  }
  state = read;
  state.rev ||= 0; state.data ||= {};
  return state;
})());

// The printer connection saved in the computer's real OrcaSlicer (user machine preset), used to pre-fill empty fields.
async function orcaPrinter() {
  const root = join(configHome(), 'OrcaSlicer', 'user');
  for (const u of await readdir(root).catch(() => [])) {
    const dir = join(root, u, 'machine');
    for (const f of (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.json'))) {
      try {
        const d = JSON.parse(await readFile(join(dir, f), 'utf8'));
        if (d.print_host) return { 'pr-type': d.host_type === 'flashforge' ? 'flashforge' : undefined, 'pr-url': d.print_host, 'pr-serial': d.flashforge_serial_number, 'pr-key': d.printhost_apikey };
      } catch { /* skip unreadable preset */ }
    }
  }
  return null;
}

export async function readPrefs() {
  const s = await load();
  return { rev: s.rev, data: s.data, orca: await orcaPrinter() };
}

const isObject = v => v && typeof v === 'object' && !Array.isArray(v);
const parse = s => { try { return JSON.parse(s); } catch { return undefined; } };

// Settings are JSON blobs. When another device changed the same one meanwhile, only the fields this device
// actually changed (ours vs. base) are applied on top, so the other device's API keys and addresses survive.
function merge(base, theirs, ours) {
  const [b, t, o] = [parse(base ?? '{}'), parse(theirs), parse(ours)];
  if (![b, t, o].every(isObject)) return ours;
  for (const k of new Set([...Object.keys(b), ...Object.keys(o)])) {
    if (JSON.stringify(o[k]) === JSON.stringify(b[k])) continue;
    if (k in o) t[k] = o[k];
    else delete t[k];
  }
  return JSON.stringify(t);
}

// runs `change`, which replaces the settings file, between writes. Other devices are told to reload: the revision
// moves on from the one they have, whatever the file that came back says.
export function replacePrefs(change) {
  const r = queue.then(async () => {
    const rev = (await load()).rev;
    try { await change(); } finally { state = null; loading = null; }
    const s = await load();
    s.rev = Math.max(rev, s.rev) + 1;
    await writeAtomic(FILE, JSON.stringify(s));
  });
  queue = r.catch(() => {});
  return r;
}

export function writePrefs({ set = {}, del = [], base = {} }) {
  const run = async () => {
    const s = await load();
    // changed on a copy, kept only once it is on disk: after a failed write, a retry has to write again
    const data = { ...s.data };
    let changed = false;
    for (const [k, v] of Object.entries(set)) {
      if (!/^j3d-/.test(k) || typeof v !== 'string') continue;
      const next = k in base && k in data && data[k] !== base[k] ? merge(base[k], data[k], v) : v;
      if (data[k] !== next) { data[k] = next; changed = true; }
    }
    for (const k of del) if (k in data) { delete data[k]; changed = true; }
    if (changed) {
      const rev = s.rev + 1;
      await mkdir(join(FILE, '..'), { recursive: true });
      // holds API keys and printer codes
      await writeFile(FILE + '.tmp', JSON.stringify({ ...s, rev, data }), { mode: 0o600 });
      await rename(FILE + '.tmp', FILE);
      Object.assign(s, { rev, data });
    }
    return { rev: s.rev };
  };
  const r = queue.then(run);
  queue = r.catch(() => {});
  return r;
}
