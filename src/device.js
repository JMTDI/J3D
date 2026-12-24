// Device workspace: every one of your printers, with live status and job controls for Flashforge ones.
import { flashforgeDetail } from './print.js';
import { PRINTERS } from './printers.js';
import * as fleet from './fleet.js';

const $ = id => document.getElementById(id);
let ctx, timer = 0;
const asking = new Set();
const fmt = s => { s = Math.max(0, Math.round(+s || 0)); return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`; };
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const connection = p => ({ url: (p['pr-url'] || '').trim(), serial: (p['pr-serial'] || '').trim(), key: (p['pr-key'] || '').trim() });
const live = p => p['pr-type'] === 'flashforge' && p['pr-url'] && p['pr-serial'];

async function control(p, cmd, value) {
  const c = connection(p);
  const q = new URLSearchParams({ ip: c.url.replace(/^https?:\/\//, '').replace(/[:/].*$/, ''), serial: c.serial, code: c.key, cmd, ...(value ? { value } : {}) });
  const r = await (await fetch('/api/flashforge/control?' + q, { method: 'POST' })).json();
  if (r.error) throw new Error(r.error);
  if (r.code !== undefined && r.code !== 0) throw new Error(r.message);
}

// why there is no live status, and what can be done instead
function noStatus(p) {
  if (p['pr-type'] === 'flashforge') return 'Add its IP, serial number and check code with <b>Set up</b> in Prepare.';
  if (p['pr-type'] !== 'octoprint' && p['pr-type'] !== 'moonraker') return 'No network connection set up: slice, then use Export G-code.';
  const web = /^https?:\/\//i.test(p['pr-url'] || '') ? `<a href="${esc(p['pr-url'])}" target="_blank" rel="noopener noreferrer">Open its web page</a>` : '';
  return `Live status is shown for Flashforge printers only. ${web}`;
}

function section(p) {
  const el = document.createElement('section');
  el.className = 'dev-printer';
  el.innerHTML = `<div class="dev-head"><h3>${esc(p.name)}</h3><span class="muted">${esc(PRINTERS[p['pr-model']]?.label ?? p['pr-model'])}</span><span class="spacer"></span>
    ${p.id === fleet.active().id ? '<span class="muted">Selected for printing</span>' : '<button data-use>Use this printer</button>'}</div>
    <div class="dev-grid"><div class="dev-status"><div class="dev-card muted">${live(p) ? 'Connecting…' : noStatus(p)}</div></div><div class="dev-card" data-cam hidden><h4>Camera</h4><img class="cam" alt="camera" /></div></div>`;
  el.querySelector('[data-use]')?.addEventListener('click', () => { ctx.switchPrinter(p.id); draw(); });
  return el;
}

function show(el, p, d) {
  const pct = Math.round((+d.printProgress || 0) * 100);
  const busy = /print|pause/i.test(d.status || '');
  el.querySelector('.dev-status').innerHTML = `
    <div class="dev-card"><h4>${esc(d.name || 'Printer')}</h4><div class="big">${esc(d.status)}</div><div class="muted">Firmware ${esc(d.firmwareVersion)}</div></div>
    <div class="dev-card"><h4>Temperatures</h4><div>Nozzle <b>${Math.round(d.rightTemp)}°</b> / ${Math.round(d.rightTargetTemp)}°</div><div>Bed <b>${Math.round(d.platTemp)}°</b> / ${Math.round(d.platTargetTemp)}°</div></div>
    <div class="dev-card"><h4>Job</h4><div>${esc(d.printFileName) || '—'}</div><div class="bar"><i style="width:${pct}%"></i></div>
      <div class="muted">${pct}% · layer ${+d.printLayer || 0}/${+d.targetPrintLayer || 0} · ${fmt(d.estimatedTime)} left · ${fmt(d.printDuration)} elapsed</div>
      <div class="toolbar"><button data-c="pause" ${busy ? '' : 'disabled'}>Pause</button><button data-c="continue" ${busy ? '' : 'disabled'}>Resume</button><button data-c="cancel" class="danger" ${busy ? '' : 'disabled'}>Cancel</button>
      <button data-c="light" data-v="${d.lightStatus === 'open' ? 'close' : 'open'}">Light</button></div></div>`;
  const cam = el.querySelector('[data-cam]'), img = cam.querySelector('img');
  cam.hidden = !d.cameraStreamUrl;
  // setting the same address again would restart the video
  if (d.cameraStreamUrl && img.getAttribute('src') !== d.cameraStreamUrl) img.src = d.cameraStreamUrl;
  el.querySelectorAll('button[data-c]').forEach(b => {
    b.onclick = async () => {
      if (b.dataset.c === 'cancel' && !confirm(`Cancel the current print on "${p.name}"?`)) return;
      try { await control(p, b.dataset.c, b.dataset.v); ctx.toast(`Command sent to ${p.name}`); poll(p, el); } catch (e) { ctx.toast(`${p.name}: ${e.message}`, 6000); }
    };
  });
}

// each printer is asked on its own, so one that is switched off doesn't hold up the others
async function poll(p, el) {
  if (!live(p) || asking.has(el)) return;
  asking.add(el);
  try {
    const status = await flashforgeDetail(connection(p));
    // the tab may have been left while waiting; filling a removed card would restart its camera
    if (el.isConnected) show(el, p, status);
  }
  catch (e) { el.querySelector('.dev-status').innerHTML = `<div class="dev-card muted">Cannot reach printer: ${esc(e.message)}</div>`; }
  finally { asking.delete(el); }
}

function draw() {
  clearInterval(timer);
  const shown = fleet.list().map(p => [p, section(p)]);
  $('device-panel').replaceChildren(...shown.map(([, el]) => el));
  const all = () => shown.forEach(([p, el]) => poll(p, el));
  all();
  timer = setInterval(all, 3000);
}

export function onWorkspace(ws) {
  if (ws === 'device') return draw();
  clearInterval(timer);
  // leaving the tab also stops the camera streams
  $('device-panel').replaceChildren();
}
export function init(c) { ctx = c; }
