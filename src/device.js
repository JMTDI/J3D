// Device workspace: live Flashforge status and job controls.
import { flashforgeDetail } from './print.js';

const $ = id => document.getElementById(id);
let ctx, timer = 0;
const fmt = s => { s = Math.max(0, Math.round(+s || 0)); return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`; };
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function control(cmd, value) {
  const c = ctx.cfg();
  const q = new URLSearchParams({ ip: c.url.replace(/^https?:\/\//, '').replace(/[:/].*$/, ''), serial: c.serial, code: c.key, cmd, ...(value ? { value } : {}) });
  const r = await (await fetch('/api/flashforge/control?' + q, { method: 'POST' })).json();
  if (r.error) throw new Error(r.error);
  if (r.code !== undefined && r.code !== 0) throw new Error(r.message);
}

function draw(d) {
  const pct = Math.round((+d.printProgress || 0) * 100);
  const busy = /print|pause/i.test(d.status || '');
  $('device-panel').innerHTML = `<div class="dev-grid">
    <div class="dev-card"><h4>${esc(d.name || 'Printer')}</h4><div class="big">${esc(d.status)}</div><div class="muted">Firmware ${esc(d.firmwareVersion)}</div></div>
    <div class="dev-card"><h4>Temperatures</h4><div>Nozzle <b>${Math.round(d.rightTemp)}°</b> / ${Math.round(d.rightTargetTemp)}°</div><div>Bed <b>${Math.round(d.platTemp)}°</b> / ${Math.round(d.platTargetTemp)}°</div></div>
    <div class="dev-card"><h4>Job</h4><div>${esc(d.printFileName) || '—'}</div><div class="bar"><i style="width:${pct}%"></i></div>
      <div class="muted">${pct}% · layer ${d.printLayer || 0}/${d.targetPrintLayer || 0} · ${fmt(d.estimatedTime)} left · ${fmt(d.printDuration)} elapsed</div>
      <div class="toolbar"><button data-c="pause" ${busy ? '' : 'disabled'}>Pause</button><button data-c="continue" ${busy ? '' : 'disabled'}>Resume</button><button data-c="cancel" class="danger" ${busy ? '' : 'disabled'}>Cancel</button>
      <button data-c="light" data-v="${d.lightStatus === 'open' ? 'close' : 'open'}">💡 Light</button></div></div>
    ${d.cameraStreamUrl ? `<div class="dev-card"><h4>Camera</h4><img class="cam" src="${esc(d.cameraStreamUrl)}" alt="camera" /></div>` : ''}
  </div>`;
  $('device-panel').querySelectorAll('button[data-c]').forEach(b => {
    b.onclick = async () => {
      if (b.dataset.c === 'cancel' && !confirm('Cancel the current print?')) return;
      try { await control(b.dataset.c, b.dataset.v); ctx.toast('Command sent ✓'); poll(); } catch (e) { ctx.toast('Printer: ' + e.message, 6000); }
    };
  });
}

async function poll() {
  const c = ctx.cfg();
  if (c.type !== 'flashforge' || !c.url || !c.serial) {
    $('device-panel').innerHTML = '<div class="dev-card empty">Set printer type to Flashforge with its IP, serial number and check code in <b>⚙ Settings</b>.</div>';
    return;
  }
  try { draw(await flashforgeDetail(c)); }
  catch (e) { $('device-panel').innerHTML = `<div class="dev-card empty">Cannot reach printer: ${esc(e.message)}</div>`; }
}

export function onWorkspace(ws) {
  clearInterval(timer);
  if (ws === 'device') { poll(); timer = setInterval(poll, 3000); }
}
export function init(c) { ctx = c; }
