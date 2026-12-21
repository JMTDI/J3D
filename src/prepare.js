// Prepare workspace: the real OrcaSlicer GUI (linuxserver/orcaslicer container) embedded as-is.
// J3D hands it the plate as a 3MF, then sends whatever G-code Orca exports on to the printer.
import * as orca from './orca.js';
import * as checks from './checks.js';
import { download, sendFlashforge, sendToPrinter } from './print.js';
import { gcodeTools } from './gcode.js';

const $ = id => document.getElementById(id);
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let ctx, state = { state: 'unknown' }, timer = 0, framed = '', files = [];

const call = async (path, opts = {}) => {
  const r = await fetch('/api/orca/' + path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || `request failed (${r.status})`);
  return j;
};

const LABEL = {
  unknown: 'Checking Docker…',
  'no-docker': 'Docker is not available',
  'no-image': 'OrcaSlicer is not installed yet',
  pulling: 'Downloading the OrcaSlicer image…',
  stopped: 'OrcaSlicer is stopped',
  starting: 'OrcaSlicer is starting…',
  running: 'OrcaSlicer is running',
};

function paintState() {
  const s = state.state;
  $('orca-state').textContent = LABEL[s] || s;
  $('orca-state').dataset.s = s;
  $('orca-detail').textContent = s === 'no-docker' ? (state.error || 'Install Docker and start it.')
    : s === 'pulling' ? (state.progress || []).slice(-1)[0] || ''
    : s === 'no-image' && state.error ? state.error
    : s === 'no-image' ? 'One-time download of the linuxserver/orcaslicer image (about 1 GB).' : '';
  const go = $('orca-start');
  go.hidden = !['no-image', 'stopped'].includes(s);
  go.textContent = s === 'no-image' ? 'Install & start OrcaSlicer' : 'Start OrcaSlicer';
  $('orca-stop').hidden = !['running', 'starting'].includes(s);
  const live = s === 'running';
  $('orca-send').disabled = !live;
  $('orca-tab').hidden = !live;
  $('orca-empty').hidden = live;
  const frame = $('orca-frame');
  const want = live ? `http://${location.hostname}:${state.port}/` : '';
  if (want && framed !== want) { frame.src = want; framed = want; }
  if (!live && framed) { frame.removeAttribute('src'); framed = ''; }
  frame.hidden = !live;
}

async function refresh() {
  try { state = await call('status'); } catch (e) { state = { state: 'no-docker', error: e.message }; }
  paintState();
  schedule();
}

// Poll quickly while something is changing, slowly otherwise, and only while this workspace is open.
function schedule() {
  clearTimeout(timer);
  if (document.body.dataset.ws !== 'prepare') return;
  const busy = ['pulling', 'starting', 'unknown'].includes(state.state);
  timer = setTimeout(refresh, busy ? 1500 : 5000);
  if (state.state === 'running') loadExports();
}

async function start() {
  try { state = await call('start', { method: 'POST' }); } catch (e) { ctx.toast(e.message, 6000); }
  paintState();
  schedule();
}

async function sendPlate() {
  const solids = ctx.solids();
  if (!solids.length) return ctx.toast('Nothing on the plate yet — design or add a model first');
  if (solids.some(m => Math.abs(new ctx.THREE.Box3().setFromObject(m).min.y) > 0.5)) ctx.dropToBed();
  const { plate, orphans } = orca.buildPlate();
  const probs = checks.quickProblems();
  $('orca-send').disabled = true;
  try {
    await call('open', { method: 'POST', body: JSON.stringify(plate) });
    const note = probs.length ? ` Heads-up: ${probs[0]}` : '';
    ctx.toast((orphans ? `Plate sent to Orca — ${orphans} region box(es) outside any object were skipped.` : 'Plate sent to OrcaSlicer.') + note, probs.length ? 9000 : 4000);
  } catch (e) { ctx.toast('Could not open the plate in Orca: ' + e.message, 7000); }
  $('orca-send').disabled = state.state !== 'running';
}

const when = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const size = n => (n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' kB');

async function loadExports() {
  try { files = await call('exports'); } catch { return; }
  const box = $('orca-files');
  if (!files.length) { box.innerHTML = '<div class="muted">Nothing exported yet. In Orca, slice the plate and use <b>Export G-code</b> (or <b>Export plate sliced file</b>).</div>'; return; }
  box.innerHTML = files.map((f, i) => `<div class="xfile"><b title="${esc(f.path)}">${esc(f.path.split('/').pop())}</b>
    <span class="muted">${when(f.mtime)} · ${size(f.size)}</span>
    <div class="three"><button data-i="${i}" data-a="send">Send</button><button data-i="${i}" data-a="print" class="primary">Print</button><button data-i="${i}" data-a="save">Save</button></div></div>`).join('');
}

async function fetchFile(f, gcodeOnly) {
  const r = await fetch(`/api/orca/export?path=${encodeURIComponent(f.path)}${gcodeOnly ? '&gcode=1' : ''}`);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `could not read ${f.path}`);
  return r;
}

async function deliver(f, start) {
  const c = ctx.cfg();
  const base = f.path.split('/').pop();
  try {
    if (c.type === 'flashforge') {
      const text = await (await fetchFile(f, true)).text();
      const tools = gcodeTools(text);
      let sent = 'G-code', plain = true;
      // the printer's own slicer sends the .gcode.3mf package; try it first and fall back to plain G-code
      if (/\.3mf$/i.test(base) && c.format !== 'gcode') {
        try { await sendFlashforge(await (await fetchFile(f, false)).blob(), base, c, { print: start, tools }); sent = '3MF'; plain = false; }
        catch (e) { ctx.toast('Printer did not take the 3MF (' + e.message + '). Sending plain G-code instead.', 5000); }
      }
      if (plain) await sendFlashforge(new Blob([text]), base.replace(/\.gcode\.3mf$/i, '.gcode'), c, { print: start, tools });
      ctx.toast(start ? `Print started (${sent})` : `Sent to printer (${sent})`);
    } else if (c.url && c.type !== 'download') {
      await sendToPrinter(await (await fetchFile(f, true)).blob(), base.replace(/\.gcode\.3mf$/i, '.gcode'), c);
      ctx.toast('Sent to printer');
    } else { download(await (await fetchFile(f, false)).blob(), base); ctx.toast('Saved ' + base); }
  } catch (e) { ctx.toast('Printer error: ' + e.message, 7000); }
}

export function setWorkspace(ws) {
  document.body.dataset.ws = ws;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.ws === ws));
  if (ws === 'prepare') { ctx.gizmo.detach(); refresh(); } else {
    clearTimeout(timer);
    if (ws === 'design' && ctx.selected()) ctx.gizmo.attach(ctx.selected()); else if (ws === 'device') ctx.gizmo.detach();
  }
  ctx.onWorkspace?.(ws);
}

// Header "Slice & Print": make sure Orca is up and give it the plate.
export async function sliceInOrca() {
  setWorkspace('prepare');
  if (state.state !== 'running') { await start(); return ctx.toast('Starting OrcaSlicer — press “Send plate to Orca” when it is ready', 6000); }
  await sendPlate();
}

export function init(c) {
  ctx = c;
  $('orca-start').onclick = start;
  $('orca-stop').onclick = async () => { try { state = await call('stop', { method: 'POST' }); } catch (e) { ctx.toast(e.message); } paintState(); };
  $('orca-send').onclick = sendPlate;
  $('orca-tab').onclick = () => window.open(`http://${location.hostname}:${state.port}/`, '_blank');
  $('orca-files').onclick = e => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    const f = files[+b.dataset.i];
    if (b.dataset.a === 'save') return fetchFile(f, false).then(async r => download(await r.blob(), f.path.split('/').pop())).catch(x => ctx.toast(x.message, 5000));
    if (b.dataset.a === 'print' && !confirm(`Start printing ${f.path.split('/').pop()} now?`)) return;
    deliver(f, b.dataset.a === 'print');
  };
  paintState();
}
