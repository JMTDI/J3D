// Small JSON files under ~/.cache/j3d, written atomically and one change at a time.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DIR = join(homedir(), '.cache', 'j3d');

export async function writeAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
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
  return { read, update };
}
