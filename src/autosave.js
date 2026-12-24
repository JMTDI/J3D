// Keeps the Prepare plate across reloads and restarts, in this browser's own storage. The project snapshot and the
// imported geometry it refers to are written together, so one is never newer than the other. Earlier versions are
// kept too: the plate as it was before something was removed, and otherwise every ten minutes.
const STORE = 'plate', KEEP = 20, EVERY = 10 * 60 * 1000;
let db, opening, timer, snapshot, geometry;
// edits made, and how many of them the last finished write held
let edits = 0, saved = 0, warned = false;
// the plate as last written, the time of the newest earlier version, and whether to keep one whatever happens
let last = null, newest = 0, force = false;

const opened = () => (opening ||= new Promise((ok, no) => {
  const r = indexedDB.open('j3d', 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE);
  r.onsuccess = () => ok(db = r.result);
  r.onerror = () => no(r.error);
}));
const done = tx => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error); });
const partsOf = json => { const state = JSON.parse(json); return state.plates ? state.plates.flatMap(p => p.parts) : state.parts; };
const geometryIds = parts => [...new Set(parts.map(p => p.cadId).filter(Boolean))];
const versionKeys = () => IDBKeyRange.bound('ver:', 'ver:\uffff');
const warn = e => { if (!warned) console.warn('[autosave]', e?.message); warned = true; };

// the plate about to be replaced by `json`, if it is one to hold on to
function earlier(json, count) {
  if (!last?.count || last.json === json) return null;
  // once for a run of removals: the plate as it was before the first one
  if (!(force || (count < last.count && !last.removal) || Date.now() - newest > EVERY)) return null;
  newest = Math.max(Date.now(), newest + 1);
  const parts = partsOf(last.json);
  return { json: last.json, plate: last.plate, time: newest, ids: geometryIds(parts), names: parts.map(p => p.name || p.type) };
}

// `closing`: the page is going away, so everything has to be handed over now; an answer from the database would
// come too late to act on.
function write(closing) {
  const number = edits, { json, plate } = snapshot(), parts = partsOf(json), ids = geometryIds(parts);
  const old = earlier(json, parts.length);
  force = false;
  const removal = !!last && parts.length < last.count;
  last = { json, plate, count: parts.length, removal };
  const tx = db.transaction(STORE, 'readwrite'), store = tx.objectStore(STORE);
  const put = have => {
    for (const id of new Set([...ids, ...(old?.ids || [])])) if (!have.has('geo:' + id)) store.put(geometry(id), 'geo:' + id);
    if (old) store.put(old, 'ver:' + old.time);
    store.put({ json, plate, removal }, 'scene');
  };
  tx.oncomplete = () => { saved = Math.max(saved, number); };
  tx.onabort = () => warn(tx.error);
  if (closing) {
    // what is stored already isn't known without asking, so it all goes; the next normal save tidies up
    put(new Set());
    tx.commit();
    return;
  }
  // asked each time, as another tab may have changed what is stored
  const keys = store.getAllKeys(), versions = store.getAll(versionKeys());
  versions.onsuccess = () => {
    const have = new Set(keys.result), all = [...versions.result, ...(old ? [old] : [])].sort((a, b) => b.time - a.time);
    put(have);
    for (const v of all.slice(KEEP)) store.delete('ver:' + v.time);
    const wanted = new Set([...ids, ...all.slice(0, KEEP).flatMap(v => v.ids)]);
    for (const k of have) if (k.startsWith('geo:') && !wanted.has(k.slice(4))) store.delete(k);
  };
}

function save(closing) {
  clearTimeout(timer);
  // nothing new, or a database that could not be opened
  if (saved === edits || !db) return;
  try { write(closing); } catch (e) { warn(e); }
}

export function changed() {
  if (!snapshot) return;
  edits++;
  clearTimeout(timer);
  timer = setTimeout(save, 400);
}

// before the plate is replaced as a whole: the next save keeps what is there now
export function keepNow() {
  save(false);
  force = true;
}

const geometries = async ids => {
  const tx = (await opened()).transaction(STORE), store = tx.objectStore(STORE);
  const requests = ids.map(id => [id, store.get('geo:' + id)]);
  await done(tx);
  return new Map(requests.filter(([, r]) => r.result).map(([id, r]) => [id, r.result]));
};

async function get(request) {
  const tx = (await opened()).transaction(STORE), r = request(tx.objectStore(STORE));
  await done(tx);
  return r.result;
}

// The saved plate as { json, plate, geometries: Map(id -> Float32Array) }, or null.
export async function read() {
  const scene = await get(s => s.get('scene'));
  const times = await get(s => s.getAllKeys(versionKeys()));
  newest = Math.max(0, ...times.map(k => +k.slice(4)));
  if (!scene) return null;
  const parts = partsOf(scene.json);
  last = { ...scene, count: parts.length };
  return { ...scene, geometries: await geometries(geometryIds(parts)) };
}

// earlier versions, newest first
export const versions = async () => (await get(s => s.getAll(versionKeys()))).reverse().map(v => ({ id: v.time, time: v.time, names: v.names }));

// one of them, in the same form as read()
export async function version(id) {
  const v = await get(s => s.get('ver:' + id));
  return v ? { json: v.json, plate: v.plate, geometries: await geometries(v.ids) } : null;
}

// Nothing is written before this, so an empty plate at start-up can't replace the saved one.
export function start(take, positions) {
  snapshot = take; geometry = positions;
  opened().catch(warn);
  addEventListener('pagehide', () => save(true));
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(true); });
}
