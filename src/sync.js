// Keeps the app's saved settings (printer, slicer edits, filament slots, API keys, parts list…) on the server so the
// computer and the iPad share them. localStorage stays the working copy; changes are mirrored to /api/prefs.
const SKIP = /^j3d-(ai-open|nav|open:)/; // per-device layout choices stay per device
const mine = k => k.startsWith('j3d-') && !SKIP.test(k);
let rev = 0, timer = 0, stale = false;
const dirty = { set: {}, del: new Set() };

const flush = () => {
  timer = 0;
  if (stale) return;
  const body = JSON.stringify({ set: dirty.set, del: [...dirty.del] });
  dirty.set = {}; dirty.del = new Set();
  fetch('/api/prefs', { method: 'POST', body, keepalive: true }).then(r => r.json()).then(d => { if (d.rev) rev = d.rev; }).catch(() => {});
};
const queue = () => { timer ||= setTimeout(flush, 400); };

function banner() {
  if (document.getElementById('sync-banner')) return;
  const b = document.createElement('div');
  b.id = 'sync-banner';
  b.innerHTML = 'Settings were changed on another device. <button>Reload</button>';
  b.querySelector('button').onclick = () => location.reload();
  document.body.append(b);
}

async function check() {
  try {
    const d = await (await fetch('/api/prefs')).json();
    if (d.rev !== rev && !stale) {
      const differs = Object.entries(d.data).some(([k, v]) => mine(k) && localStorage.getItem(k) !== v);
      if (differs) {
        stale = true;
        for (const [k, v] of Object.entries(d.data)) if (mine(k)) Storage.prototype.setItem.call(localStorage, k, v);
        banner();
      } else rev = d.rev;
    }
  } catch { /* offline: keep working locally */ }
}

export async function startSync() {
  let remote;
  try { remote = await (await fetch('/api/prefs')).json(); } catch { return; }
  const up = {};
  for (const [k, v] of Object.entries(remote.data || {})) if (mine(k)) localStorage.setItem(k, v);
  // first run on a device: whatever it already had is uploaded so nothing is lost
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (mine(k) && !(k in (remote.data || {}))) up[k] = localStorage.getItem(k); }
  // printer connection from the computer's real OrcaSlicer fills fields that are still empty
  if (remote.orca) {
    const cur = JSON.parse(localStorage.getItem('j3d-settings') || '{}');
    let add = false;
    for (const [k, v] of Object.entries(remote.orca)) if (v && !cur[k]) { cur[k] = v; add = true; }
    if (add) up['j3d-settings'] = JSON.stringify(cur), localStorage.setItem('j3d-settings', up['j3d-settings']);
  }
  rev = remote.rev || 0;
  if (Object.keys(up).length) fetch('/api/prefs', { method: 'POST', body: JSON.stringify({ set: up }) }).then(r => r.json()).then(d => { if (d.rev) rev = d.rev; }).catch(() => {});

  const set = Storage.prototype.setItem, del = Storage.prototype.removeItem;
  Storage.prototype.setItem = function (k, v) {
    set.call(this, k, v);
    if (this === localStorage && mine(String(k))) { dirty.set[k] = String(v); dirty.del.delete(k); queue(); }
  };
  Storage.prototype.removeItem = function (k) {
    del.call(this, k);
    if (this === localStorage && mine(String(k))) { delete dirty.set[k]; dirty.del.add(k); queue(); }
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); else if (timer) { clearTimeout(timer); flush(); } });
  setInterval(check, 8000);
}
