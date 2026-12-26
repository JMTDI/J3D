// A copy a day of what can't be made again: settings (with API keys), profiles, spools, print history and alert
// settings. CAD has its own earlier versions. They are folders in j3d-backups beside the data folder (or J3D_BACKUPS).
import { cp, link, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { replaceFiles } from './jsonfile.js';
import { wake } from './monitor.js';
import { DATA } from './paths.js';
import { replacePrefs } from './prefs.js';
import { clearSettingsCache } from './orca.js';

export const DIR = process.env.J3D_BACKUPS || join(dirname(DATA), 'j3d-backups');
const KEEP = 30, DAY = 24 * 3600e3;
const ITEMS = ['prefs.json', 'spools.json', 'history.json', 'history', 'profiles', 'monitor.json'];
const ID = /^\d{13}$/;

const ids = async () => (await readdir(DIR).catch(() => [])).filter(n => ID.test(n)).sort().reverse();
const info = path => stat(path).catch(() => null);

// when anything that gets backed up last changed, or 0 if there is nothing yet
async function changedAt(path) {
  const s = await info(path);
  if (!s) return 0;
  if (!s.isDirectory()) return s.mtimeMs;
  const inside = await Promise.all((await readdir(path)).map(n => changedAt(join(path, n))));
  return Math.max(s.mtimeMs, ...inside);
}
const changed = async () => Math.max(0, ...await Promise.all(ITEMS.map(n => changedAt(join(DATA, n)))));

async function copy(from, to, name) {
  const source = join(from, name), target = join(to, name);
  if (!await info(source)) return;
  // the sliced files of past prints are written once and never changed, so a second name costs no space
  if (name === 'history') {
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const f of await readdir(source)) await link(join(source, f), join(target, f)).catch(() => cp(join(source, f), join(target, f)));
  } else await cp(source, target, { recursive: true, filter: f => !f.endsWith('.tmp') });
}

let queue = Promise.resolve();
const oneAtATime = f => { const r = queue.then(f); queue = r.catch(() => {}); return r; };

// half-made copies left by a run that was killed; young ones may still be in the making
async function sweep() {
  for (const n of await readdir(DIR).catch(() => [])) {
    if (/^\d{13}\.part$/.test(n) && Date.now() - parseInt(n, 10) > 3600e3) await rm(join(DIR, n), { recursive: true, force: true });
  }
}

async function make() {
  await sweep();
  if (!await changed()) return null;
  let id = Date.now();
  while ((await ids()).includes(String(id))) id++;
  // copied under another name first, so a half-made backup is never offered
  const part = join(DIR, `${id}.part`);
  try {
    await mkdir(part, { recursive: true, mode: 0o700 });
    for (const name of ITEMS) await copy(DATA, part, name);
    await rename(part, join(DIR, String(id)));
  } catch (e) {
    // a full disk must not be filled further by every try
    await rm(part, { recursive: true, force: true });
    throw e;
  }
  for (const old of (await ids()).slice(KEEP)) await rm(join(DIR, old), { recursive: true, force: true });
  return String(id);
}
export const backUp = () => oneAtATime(make);

// one a day, and only when something changed since the last
export const daily = () => oneAtATime(async () => {
  const newest = +(await ids())[0] || 0;
  if (Date.now() - newest < DAY || await changed() <= newest) return null;
  return make();
});

const count = async (folder, file, key) => { try { return JSON.parse(await readFile(join(folder, file), 'utf8'))[key].length; } catch { return 0; } };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export async function list() {
  return Promise.all((await ids()).map(async id => {
    const folder = join(DIR, id);
    const [prints, spools] = [await count(folder, 'history.json', 'entries'), await count(folder, 'spools.json', 'spools')];
    let profiles = 0;
    for (const kind of await readdir(join(folder, 'profiles')).catch(() => [])) profiles += (await readdir(join(folder, 'profiles', kind)).catch(() => [])).length;
    return { id, time: +id, detail: `${plural(prints, 'print')}, ${plural(spools, 'spool')}, ${plural(profiles, 'own profile')}` };
  }));
}

// puts the data back as it was; what is there now is backed up first. The password stays as it is.
export const restore = id => oneAtATime(async () => {
  if (!ID.test(id) || !(await ids()).includes(id)) throw new Error('that backup is no longer there');
  const from = join(DIR, id), hold = join(DIR, 'restoring');
  // taken aside, so that the backup made next can't push it off the list
  await rm(hold, { recursive: true, force: true });
  await cp(from, hold, { recursive: true });
  try {
    await make();
    await replacePrefs(() => replaceFiles(async () => {
      for (const name of ITEMS) {
        await rm(join(DATA, name), { recursive: true, force: true });
        if (await info(join(hold, name))) await cp(join(hold, name), join(DATA, name), { recursive: true });
      }
    }));
    clearSettingsCache();
    // the restored settings may turn alerts or the watcher on while nothing is being polled
    wake();
  } finally { await rm(hold, { recursive: true, force: true }); }
});

let timer = null;
export function start() {
  const run = () => daily().catch(e => console.warn('[backups]', e.message));
  run();
  timer = setInterval(run, 3600e3);
  timer.unref?.();
}
export const stop = () => clearInterval(timer);
