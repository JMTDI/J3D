// Keeps the app's saved settings (printer, slicer edits, filament slots, API keys, parts list…) on the server so the
// computer and the iPad share them. localStorage stays the working copy; changes are mirrored to /api/prefs.
const SKIP = /^j3d-(ai-open|nav|open:)/; // per-device layout choices stay per device
const mine = k => k.startsWith('j3d-') && !SKIP.test(k);
// keys changed here that the server hasn't confirmed yet, each with the value it had before; kept across reloads
const PENDING = 'sync:pending';
// Keys that were deleted, synced like any other: only these are deleted on other devices too. Anything else the server
// lacks (new or reset server, a restored older backup) is uploaded again rather than lost.
const DELETED = 'j3d-deleted';
const deletions = text => { try { const d = JSON.parse(text); return d && typeof d === 'object' ? d : {}; } catch { return {}; } };
const deletedOn = data => Object.keys(deletions(data[DELETED])).filter(k => mine(k) && !(k in data));
let rev = 0, timer = 0, stale = false, busy = false, edits = 0;
let pending = {};
// writes that must not count as changes made on this device
let write, drop;

const queue = (ms = 400) => { timer ||= setTimeout(flush, ms); };
const savePending = () => write(PENDING, JSON.stringify(pending));

async function flush() {
  clearTimeout(timer);
  timer = 0;
  if (stale || busy || !Object.keys(pending).length) return;
  busy = true;
  const sent = {}, set = {}, base = {}, del = [];
  for (const k of Object.keys(pending)) {
    const v = sent[k] = localStorage.getItem(k);
    if (v === null) del.push(k);
    else { set[k] = v; base[k] = pending[k]; }
  }
  const body = JSON.stringify({ set, del, base });
  let failed = false;
  try {
    // browsers refuse keepalive requests over 64 KB
    const r = await fetch('/api/prefs', { method: 'POST', body, keepalive: new Blob([body]).size < 60000 });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    for (const [k, v] of Object.entries(sent)) {
      if (localStorage.getItem(k) === v) delete pending[k];
      else pending[k] = v;
    }
    savePending();
  } catch { failed = true; }
  busy = false;
  if (Object.keys(pending).length) queue(failed ? 5000 : 400);
}

function banner() {
  if (document.getElementById('sync-banner')) return;
  const b = document.createElement('div');
  b.id = 'sync-banner';
  b.innerHTML = 'Settings were changed on another device. <button>Reload</button>';
  b.querySelector('button').onclick = () => location.reload();
  document.body.append(b);
}

async function check() {
  if (stale || busy) return;
  // our own changes go up first, so the server's copy can't overwrite them
  if (Object.keys(pending).length) return queue();
  const before = edits;
  try {
    const d = await (await fetch('/api/prefs')).json();
    if (stale || busy || before !== edits || d.rev === rev) return;
    const changed = Object.entries(d.data).filter(([k, v]) => mine(k) && localStorage.getItem(k) !== v);
    const gone = deletedOn(d.data).filter(k => localStorage.getItem(k) !== null);
    rev = d.rev;
    if (changed.length || gone.length) {
      stale = true;
      for (const [k, v] of changed) write(k, v);
      gone.forEach(drop);
      banner();
    }
  } catch { /* offline: keep working locally */ }
}

// takes the computer's settings as they are now, dropping this device's copy: for after a backup was restored
export function adopt() {
  stale = true;
  pending = {};
  savePending();
  for (const k of Object.keys(localStorage).filter(mine)) localStorage.removeItem(k);
}

export async function startSync() {
  const set = Storage.prototype.setItem, del = Storage.prototype.removeItem;
  write = (k, v) => { try { set.call(localStorage, k, v); } catch { /* storage full */ } };
  drop = k => del.call(localStorage, k);
  try { pending = JSON.parse(localStorage.getItem(PENDING)) || {}; } catch { pending = {}; }
  const changed = (k, before) => {
    // once the server's copy has arrived, the app still holds the old values until Reload: those must not go up
    if (stale) return;
    if (!(k in pending)) pending[k] = before;
    if (k !== DELETED) {
      const list = deletions(localStorage.getItem(DELETED)), gone = localStorage.getItem(k) === null;
      if (!!list[k] !== gone) {
        if (gone) list[k] = 1;
        else delete list[k];
        if (!(DELETED in pending)) pending[DELETED] = localStorage.getItem(DELETED);
        write(DELETED, JSON.stringify(list));
      }
    }
    edits++;
    savePending();
    queue();
  };
  Storage.prototype.setItem = function (k, v) {
    const before = this.getItem(k);
    set.call(this, k, v);
    if (this === localStorage && mine(String(k)) && before !== String(v)) changed(k, before);
  };
  Storage.prototype.removeItem = function (k) {
    const before = this.getItem(k);
    del.call(this, k);
    if (this === localStorage && mine(String(k)) && before !== null) changed(k, before);
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); else flush(); });
  setInterval(check, 8000);

  // whatever didn't reach the server last time goes first
  await flush();
  let remote;
  try { remote = await (await fetch('/api/prefs')).json(); } catch { return; }
  const data = remote.data || {};
  for (const [k, v] of Object.entries(data)) if (mine(k) && !(k in pending)) write(k, v);
  rev = remote.rev || 0;
  for (const k of deletedOn(data)) if (!(k in pending)) drop(k);
  // whatever else the server lacks (first run on a device, a new or reset server) is uploaded so nothing is lost
  for (const k of Object.keys(localStorage)) if (mine(k) && !(k in data) && !(k in pending)) changed(k, null);
  // printer connection from the computer's real OrcaSlicer fills fields that are still empty
  if (remote.orca) {
    const cur = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
    let add = false;
    for (const [k, v] of Object.entries(remote.orca)) if (v && !cur[k]) { cur[k] = v; add = true; }
    if (add) localStorage.setItem('j3d-settings', JSON.stringify(cur));
  }
}
