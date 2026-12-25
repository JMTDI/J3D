// Small JSON files in the data folder, written atomically and one change at a time.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DATA as DIR } from './paths.js';

export { DIR };

export async function writeAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

const stores = [];

// runs `change` while nothing is being written, then has every file read again
export async function replaceFiles(change) {
  let release;
  const held = new Promise(r => { release = r; });
  // One at a time, newest store first: a store's writes may wait on the stores it imports (history takes filament
  // off spools), which were created before it. Holding them all at once would leave each waiting for the other.
  for (const s of [...stores].reverse()) await new Promise(ready => s.hold(() => { ready(); return held; }));
  try { await change(); } finally { stores.forEach(s => s.forget()); release(); }
}

export function jsonFile(name, empty) {
  const file = join(DIR, name);
  let loading = null, queue = Promise.resolve();
  const read = () => (loading ??= (async () => {
    let data;
    try { data = JSON.parse(await readFile(file, 'utf8')); } catch (e) {
      // an unreadable file is kept for recovery rather than overwritten
      if (e.code !== 'ENOENT') await rename(file, file + '.broken').catch(() => {});
    }
    return { ...empty(), ...(data && typeof data === 'object' ? data : {}) };
  })());
  // change(data) edits in place and may return a value
  const update = change => {
    const r = queue.then(async () => {
      const data = await read();
      const out = await change(data);
      await writeAtomic(file, JSON.stringify(data));
      return out;
    });
    queue = r.catch(() => {});
    return r;
  };
  stores.push({ hold: f => { queue = queue.then(f).catch(() => {}); }, forget: () => { loading = null; } });
  return { read, update };
}
