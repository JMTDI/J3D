// Keeps the Prepare plate across reloads and restarts, in this browser's own storage. The project snapshot and the
// imported geometry it refers to are written together, so one is never newer than the other.
const STORE = 'plate';
let db, timer, snapshot, geometry;

const opened = () => (db ||= new Promise((ok, no) => {
  const r = indexedDB.open('j3d', 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE);
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
}));
const done = tx => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error); });
const partsOf = state => (state.plates ? state.plates.flatMap(p => p.parts) : state.parts);

async function write() {
  timer = null;
  const { json, plate } = snapshot(), ids = new Set(partsOf(JSON.parse(json)).map(p => p.cadId).filter(Boolean));
  const tx = (await opened()).transaction(STORE, 'readwrite'), store = tx.objectStore(STORE);
  const keys = store.getAllKeys();
  keys.onsuccess = () => {
    const have = new Set(keys.result);
    for (const id of ids) if (!have.has('geo:' + id)) store.put(geometry(id), 'geo:' + id);
    for (const k of have) if (k.startsWith('geo:') && !ids.has(k.slice(4))) store.delete(k);
    store.put({ json, plate }, 'scene');
  };
  await done(tx);
}

let warned = false;
const flush = () => {
  if (!timer) return;
  clearTimeout(timer);
  write().catch(e => { if (!warned) console.warn('[autosave]', e?.message); warned = true; });
};

export function changed() {
  if (!snapshot) return;
  clearTimeout(timer);
  timer = setTimeout(flush, 400);
}

// The saved plate as { json, plate, geometries: Map(id -> Float32Array) }, or null.
export async function read() {
  const tx = (await opened()).transaction(STORE), store = tx.objectStore(STORE);
  const scene = store.get('scene'), keys = store.getAllKeys(), values = store.getAll();
  await done(tx);
  if (!scene.result) return null;
  const geometries = new Map(keys.result.flatMap((k, i) => (k.startsWith('geo:') ? [[k.slice(4), values.result[i]]] : [])));
  return { ...scene.result, geometries };
}

// Nothing is written before this, so an empty plate at start-up can't replace the saved one.
export function start(take, positions) {
  snapshot = take; geometry = positions;
  addEventListener('pagehide', flush);
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
}
