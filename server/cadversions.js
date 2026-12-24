// Earlier copies of the CAD document, to get back something that was removed. fcsession.js decides when to keep one.
import { copyFile, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA } from './paths.js';
import { unzip } from './threemf.js';

const DIR = join(DATA, 'cad', 'versions');
const KEEP = 20;
const ID = /^\d{13}\.FCStd$/;

const ids = async () => (await readdir(DIR).catch(() => [])).filter(f => ID.test(f)).sort().reverse();
export const newest = async () => parseInt((await ids())[0], 10) || 0;

// the labels of the objects in a saved document, without FreeCAD's own origin axes and planes
async function contents(path) {
  const xml = unzip(await readFile(path)).get('Document.xml')?.() || '';
  const names = new Set([...xml.matchAll(/<Object type="([^"]+)" name="([^"]+)"/g)].filter(m => !/^App::(Origin|Plane|Line|Point)$/.test(m[1])).map(m => m[2]));
  const data = xml.slice(xml.indexOf('<ObjectData'));
  return [...data.matchAll(/<Object name="([^"]+)"[\s\S]*?<Property name="Label" type="App::PropertyString"[^>]*>\s*<String value="([^"]*)"/g)]
    .filter(m => names.has(m[1])).map(m => m[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
}

// keeps a copy of the saved document `file`, unless there is nothing in it
export async function keep(file) {
  if (!(await contents(file).catch(() => [])).length) return;
  await mkdir(DIR, { recursive: true });
  let time = Date.now();
  while (time <= await newest()) time++;
  await copyFile(file, join(DIR, `${time}.FCStd`));
  for (const old of (await ids()).slice(KEEP)) await rm(join(DIR, old), { force: true });
}

export async function list() {
  return Promise.all((await ids()).map(async id => ({ id, time: parseInt(id, 10), names: await contents(join(DIR, id)).catch(() => []) })));
}

export async function pathOf(id) {
  if (!ID.test(id) || !(await ids()).includes(id)) throw new Error('that version is no longer kept');
  return join(DIR, id);
}
