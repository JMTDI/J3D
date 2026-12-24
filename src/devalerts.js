// Device → Alerts: phone alerts, browser notifications and the AI print watcher.
import { api } from './printlog.js';
import { esc } from './devspools.js';
import * as notify from './notify.js';

const time = at => new Date(at).toLocaleString();
const randomTopic = () => 'j3d-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(36).padStart(2, '0')).join('');

function state(d) {
  const c = d.config, needed = c.alerts.on || c.watch.on;
  return `
    <div class="muted">${d.polling ? 'Watching on the J3D computer, also with the app closed.' : needed ? 'Starting…' : 'Not watching. Nothing is being polled.'}</div>
    ${d.printers.length ? d.printers.map(p => `<div><b>${esc(p.name)}</b> <span class="muted">${esc(p.error ? 'unreachable: ' + p.error : p.status || '—')}${p.file ? ' · ' + esc(p.file) : ''}</span></div>`).join('')
    : '<div class="muted">No Flashforge printer is set up, so there is nothing to watch.</div>'}
    ${d.sent ? `<div class="muted">Last phone alert ${esc(time(d.sent.at))}: ${d.sent.error ? 'failed – ' + esc(d.sent.error) : 'sent'}</div>` : ''}
    ${d.events.length ? '<h4>Recent</h4>' + d.events.map(e => `<div>${esc(e.printer)}: ${esc(e.status)} <span class="muted">${esc(e.file)} · ${esc(time(e.at))}</span></div>`).join('') : ''}`;
}

export async function drawAlerts(root, ctx) {
  let d;
  try { d = await api('monitor/status'); } catch (e) { root.innerHTML = `<div class="dev-card muted">${esc(e.message)}</div>`; return; }
  if (!root.isConnected) return;
  const { alerts, watch, outcomes } = d.config;
  root.innerHTML = `
    <div class="dev-card">
      <h4>Phone alerts</h4>
      <label class="row"><input type="checkbox" data-on ${alerts.on ? 'checked' : ''} /> Alert me when a print finishes, stops, errors or pauses</label>
      <label>ntfy server <input data-server value="${esc(alerts.server)}" placeholder="https://ntfy.sh" /></label>
      <label>Topic <input data-topic value="${esc(d.suggestedTopic)}" maxlength="64" autocomplete="off" /></label>
      <div class="row-buttons"><button data-new>New random topic</button><button data-test>Test</button></div>
      <p class="muted">Install the free <b>ntfy</b> app on your phone, tap + and subscribe to this topic (and server). Anyone who knows the topic can read the messages, so keep it random. A message holds only the printer name, file name and status.</p>
      <label class="row"><input type="checkbox" data-browser ${notify.enabled() ? 'checked' : ''} ${notify.supported() ? '' : 'disabled'} /> Also notify this browser while J3D is open</label>
      ${notify.supported() ? '' : '<p class="muted">Browser notifications need https or localhost. Phone alerts work anyway.</p>'}
    </div>
    <div class="dev-card">
      <h4>AI print watcher</h4>
      <label class="row"><input type="checkbox" data-watch ${watch.on ? 'checked' : ''} /> Check the camera for failed prints</label>
      <label>Check every (minutes) <input data-minutes type="number" min="1" max="60" value="${esc(watch.minutes)}" /></label>
      <label class="row"><input type="checkbox" data-pause ${watch.pause ? 'checked' : ''} /> Pause the print if it looks failed</label>
      <p class="muted">${d.ai ? `Sends a camera picture to your AI model (${esc(d.ai)}), which must be able to read images.` : 'Set up an AI model in Settings first. It must be able to read images.'} Two bad checks in a row raise an alert, sent to your phone when phone alerts are on. It can miss failures or be wrong.</p>
      <div class="row-buttons"><button data-vision>Test AI with a picture</button></div>
      <p class="muted" data-vision-msg></p>
    </div>
    <div class="dev-card">
      <h4>Status</h4>
      <label class="row"><input type="checkbox" data-outcomes ${outcomes ? 'checked' : ''} /> Record how prints from J3D end (polls the printer while one runs)</label>
      <div data-state>${state(d)}</div>
    </div>`;

  const q = s => root.querySelector(s);
  const form = () => ({ server: q('[data-server]').value, topic: q('[data-topic]').value });
  let saved = d.config;
  const save = async () => {
    try {
      const next = await api('monitor/config', {
        alerts: { on: q('[data-on]').checked, ...form() },
        watch: { on: q('[data-watch]').checked, minutes: q('[data-minutes]').value, pause: q('[data-pause]').checked },
        outcomes: q('[data-outcomes]').checked,
      });
      saved = next.config;
      q('[data-state]').innerHTML = state(next);
      q('[data-server]').value = saved.alerts.server;
      q('[data-minutes]').value = saved.watch.minutes;
    } catch (e) {
      // the ticks must show what is really on
      q('[data-on]').checked = saved.alerts.on;
      q('[data-watch]').checked = saved.watch.on;
      ctx.toast(e.message, 6000);
    }
  };
  root.querySelectorAll('[data-on],[data-server],[data-topic],[data-watch],[data-minutes],[data-pause],[data-outcomes]').forEach(el => { el.onchange = save; });
  q('[data-new]').onclick = () => { q('[data-topic]').value = randomTopic(); save(); };
  q('[data-test]').onclick = async () => {
    try {
      await api('monitor/test', form());
      await save();
      ctx.toast('Test sent. It should show up in the ntfy app.', 5000);
    } catch (e) { ctx.toast(e.message, 6000); }
  };
  q('[data-browser]').onchange = async e => {
    try { await notify.enable(e.target.checked); } catch (err) { e.target.checked = false; ctx.toast(err.message, 6000); }
  };
  q('[data-vision]').onclick = async () => {
    const msg = q('[data-vision-msg]');
    msg.textContent = 'Asking the model about a test picture…';
    try { msg.textContent = `It can read images (${(await api('monitor/vision', {})).model}).`; }
    catch (e) { msg.textContent = e.message; }
  };
  const refresh = setInterval(async () => {
    const box = q('[data-state]');
    if (!box?.isConnected) return clearInterval(refresh);
    try { box.innerHTML = state(await api('monitor/status')); } catch { /* server restarting */ }
  }, 5000);
}
