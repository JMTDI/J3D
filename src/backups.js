// Settings → Backups: the daily copies of settings, profiles, spools and print history, and putting one back.
import { showVersions } from './versions.js';
import { adopt } from './sync.js';

const $ = id => document.getElementById(id);
let list = [];

async function ask(path = '', body) {
  const r = await fetch('/api/backups' + path, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) });
  const out = await r.json();
  if (!r.ok || out.error && out.here !== false) throw new Error(out.error || 'the backup did not work');
  return out;
}

function draw(out) {
  list = out.backups || [];
  for (const id of ['bk-now', 'bk-restore']) $(id).disabled = !out.here;
  $('bk-restore').disabled ||= !list.length;
  $('bk-msg').textContent = !out.here ? 'Backups are managed on the computer running J3D.'
    : `${list.length ? `Last one ${new Date(list[0].time).toLocaleString()}` : 'None yet'}. One a day is kept for 30 days, in ${out.folder}. They include your API keys and printer codes.`;
}

const failed = e => { $('bk-msg').textContent = e.message; };
export const show = () => ask().then(draw, failed);

export function init(toast) {
  $('bk-now').onclick = () => ask('', {}).then(out => { draw(out); toast('Backed up'); }, failed);
  $('bk-restore').onclick = () => showVersions('Restore a backup', list, async id => {
    if (!confirm('Put your settings, profiles, spools and print history back as they were then? What you have now is backed up first.')) return;
    try { await ask('/restore', { id }); } catch (e) { return failed(e); }
    adopt();
    location.reload();
  }, 'Your password, plates and CAD documents are not changed.');
}
