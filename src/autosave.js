// Keeps the Prepare plate across reloads and restarts, in this browser's own storage. The project snapshot and the
// imported geometry it refers to are written together, so one is never newer than the other.
const STORE = 'plate';
let db, opening, timer, snapshot, geometry;
// edits made, and how many of them the last finished write held
let edits = 0, saved = 0, warned = false;

const opened = () => (opening ||= new Promise((ok, no) => {
  const r = indexedDB.open('j3d', 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE);
  r.onsuccess = () => ok(db = r.result);
  r.onerror = () => no(r.error);
}));
const done = tx => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error); });
const partsOf = state => (state.plates ? state.plates.flatMap(p => p.parts) : state.parts);
const warn = e => { if (!warned) console.warn('[autosave]', e?.message); warned = true; };

// `closing`: the page is going away, so everything has to be handed over now; an answer from the database would
// come too late to act on.
function write(closing) {
  const number = edits, { json, plate } = snapshot(), ids = new Set(partsOf(JSON.parse(json)).map(p => p.cadId).filter(Boolean));
  const tx = db.transaction(STORE, 'readwrite'), store = tx.objectStore(STORE);
  const put = have => {
    for (const id of ids) if (!have.has('geo:' + id)) store.put(geometry(id), 'geo:' + id);
    store.put({ json, plate }, 'scene');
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
  const keys = store.getAllKeys();
  keys.onsuccess = () => {
    const have = new Set(keys.result);
    put(have);
    for (const k of have) if (k.startsWith('geo:') && !ids.has(k.slice(4))) store.delete(k);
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
  opened().catch(warn);
  addEventListener('pagehide', () => save(true));
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(true); });
}
