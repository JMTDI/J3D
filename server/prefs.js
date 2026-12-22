// Settings shared by every device that opens J3D (computer, iPad, phone): the browser keeps its j3d-* keys in
// localStorage, and src/sync.js mirrors them here so they follow you everywhere.
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILE = join(homedir(), '.cache', 'j3d', 'prefs.json');
let state = null, queue = Promise.resolve();

async function load() {
  if (!state) {
    try { state = JSON.parse(await readFile(FILE, 'utf8')); } catch { state = {}; }
    state.rev ||= 0; state.data ||= {};
  }
  return state;
}

// The printer connection saved in the computer's real OrcaSlicer (user machine preset), used to pre-fill empty fields.
async function orcaPrinter() {
  const root = join(homedir(), '.config', 'OrcaSlicer', 'user');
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

export function writePrefs({ set = {}, del = [] }) {
  const run = async () => {
    const s = await load();
    let changed = false;
    for (const [k, v] of Object.entries(set)) if (/^j3d-/.test(k) && typeof v === 'string' && s.data[k] !== v) { s.data[k] = v; changed = true; }
    for (const k of del) if (k in s.data) { delete s.data[k]; changed = true; }
    if (changed) {
      s.rev++;
      await mkdir(join(FILE, '..'), { recursive: true });
      await writeFile(FILE + '.tmp', JSON.stringify(s));
      await rename(FILE + '.tmp', FILE);
    }
    return { rev: s.rev };
  };
  const r = queue.then(run);
  queue = r.catch(() => {});
  return r;
}
