// Client for the live FreeCAD document on the server. Every call goes through one queue (the document is
// single-threaded) and every mutating reply carries the new document state.
export const state = { doc: null, objects: [], sigs: {}, bodies: new Map(), undo: 0, redo: 0, rev: 0, opened: 0, errors: [], ready: false };
// the saved project the document came from, so Save writes back to that one and no other
export const project = { name: '' };
// While a sketch is open, Done writes to the sketch of that name, so the document must not be swapped underneath it.
export const sketching = { active: () => false };
const swapCheck = () => { if (sketching.active()) throw new Error('finish or discard the sketch in CAD first'); };
const listeners = new Set();
export const onChange = f => { listeners.add(f); return () => listeners.delete(f); };
const emit = () => listeners.forEach(f => f(state));

export const byName = n => state.objects.find(o => o.name === n);

function apply(s) {
  state.doc = s.doc; state.objects = s.objects; state.sigs = s.sigs; state.undo = s.undo; state.rev = s.rev; state.redo = s.redo; state.errors = s.errors || [];
  for (const k of [...state.bodies.keys()]) if (!(k in s.sigs)) state.bodies.delete(k);
  for (const b of s.bodies) state.bodies.set(b.name, b);
  state.ready = true;
}

let chain = Promise.resolve();
export const busy = { n: 0 };
const busyListeners = new Set();
export const onBusy = f => busyListeners.add(f);

export function call(method, params = {}) {
  const run = async () => {
    busy.n++; busyListeners.forEach(f => f(busy.n));
    try {
      if (method === 'open' || method === 'new' || method === 'restore') swapCheck();
      const have = Object.fromEntries([...state.bodies].map(([k, b]) => [k, b.sig]));
      const res = await fetch('/api/fc/rpc', { method: 'POST', body: JSON.stringify({ method, params: { ...params, have } }) });
      const r = await res.json();
      if (r.error) throw new Error(r.error);
      // counts documents swapped in, so a stale "undo" can tell it is looking at another one
      if (method === 'open' || method === 'new' || method === 'restore') state.opened++;
      if (method === 'open') project.name = params.name;
      else if (method === 'save') project.name = r.name;
      // a restored version isn't a saved project yet, so Save asks for a name
      else if (method === 'new' || method === 'restore') project.name = '';
      const s = r.state || (r.objects && r.sigs ? r : null);
      if (s) { apply(s); emit(); }
      return r;
    } finally { busy.n--; busyListeners.forEach(f => f(busy.n)); }
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

export const refresh = () => call('state', { check: true });

// Returns null if the user keeps the open document instead of replacing it with an .FCStd.
export async function upload(file) {
  if (/\.fcstd$/i.test(file.name)) {
    swapCheck();
    await refresh();
    if (state.objects.length && !confirm(`Opening ${file.name} replaces the current CAD document. Unsaved changes are lost.`)) return null;
  }
  const res = await fetch('/api/fc/import?name=' + encodeURIComponent(file.name), { method: 'POST', body: await file.arrayBuffer() });
  const r = await res.json();
  if (r.error) throw new Error(r.error);
  if (/\.fcstd$/i.test(file.name)) { project.name = ''; state.opened++; }
  await refresh();
  return r;
}

export async function download(fmt, objs = []) {
  const res = await fetch(`/api/fc/export?fmt=${fmt}&objs=${objs.join(',')}`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'export failed');
  return res.arrayBuffer();
}

export const b64 = s => { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; };
