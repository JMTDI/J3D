// What happens around sending a print: check the loaded spools have enough, and write it into the history.
import { gcodeStats } from './gcode.js';
import { flashforgeDetail, sendFlashforge, sendToPrinter } from './print.js';
import * as fleet from './fleet.js';

export async function api(path, data) {
  const r = await fetch('/api/' + path, data === undefined ? undefined : { method: 'POST', body: JSON.stringify(data) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok || out.error) throw new Error(out.error || `HTTP ${r.status}`);
  return out;
}

// grams for each of the four filament slots, from the slicer's comments
export function slotGrams(gcode, slots = [1]) {
  const out = [0, 0, 0, 0];
  const list = /; filament used \[g\] ?= ?([\d., ]+)/.exec(gcode)?.[1].split(',').map(v => parseFloat(v) || 0);
  if (list && list.length >= Math.max(...slots)) list.slice(0, 4).forEach((g, i) => { out[i] = g; });
  else if (list && list.length === slots.length) slots.forEach((n, i) => { out[n - 1] = list[i]; });
  else out[(slots[0] || 1) - 1] = +gcodeStats(gcode).grams || 0;
  return out;
}

// false when a spool is too empty and the user would rather not send
export async function roomOnSpools(printerId, grams) {
  let d;
  try { d = await api('spools'); } catch { return true; }
  const short = grams.flatMap((g, i) => {
    const s = d.spools.find(x => x.id === d.assign[printerId]?.[i + 1]);
    return s && g > s.left ? [`Slot ${i + 1}: “${s.name}” has ${s.left.toFixed(1)} g left, this print needs ${g.toFixed(1)} g.`] : [];
  });
  return !short.length || confirm(`Not enough filament.\n${short.join('\n')}\n\nSend it anyway?`);
}

// a small picture of what is on screen
export function snapshot({ renderer, scene, camera }) {
  try {
    // the canvas can only be read straight after drawing it
    renderer.render(scene, camera);
    const from = renderer.domElement, to = document.createElement('canvas');
    to.width = 160; to.height = 120;
    const g = to.getContext('2d'), k = Math.max(160 / from.width, 120 / from.height);
    g.fillStyle = '#1a1a1a';
    g.fillRect(0, 0, 160, 120);
    g.drawImage(from, (160 - from.width * k) / 2, (120 - from.height * k) / 2, from.width * k, from.height * k);
    return to.toDataURL('image/jpeg', 0.8);
  } catch { return ''; }
}

// Called once the printer has the file. A failure here must not look like a failed print.
export async function record({ printer, file, gcode, blob, slots, start, tools, thumb, ...known }, toast) {
  try {
    const stats = gcode ? gcodeStats(gcode) : {};
    const meta = new TextEncoder().encode(JSON.stringify({
      printerId: printer.printerId, printer: printer.name, model: printer.model, type: printer.type,
      file, start, tools, thumb, time: stats.time, grams: stats.grams,
      slotGrams: gcode ? slotGrams(gcode, slots) : undefined, ...known,
    }));
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, meta.length, true);
    const r = await fetch('/api/history', { method: 'POST', body: new Blob([length, meta, blob ?? gcode]) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
  } catch (e) { toast?.('Sent, but not saved to the print history: ' + e.message, 6000); }
}

// printers that can take a stored file: same model, reachable over the network, and able to read its format
export const compatible = entry => fleet.list().filter(p => p['pr-model'] === entry.model && p['pr-url']
  && (p['pr-type'] === 'flashforge' ? p['pr-serial'] : ['octoprint', 'moonraker'].includes(p['pr-type']) && entry.ext !== '3mf'));

export async function printAgain(entry, p, toast) {
  if (!confirm(`Start printing “${entry.file}” on “${p.name}” now?\nCheck that the bed is clear and the right filament is loaded.`)) return false;
  if (!await roomOnSpools(p.id, entry.slotGrams)) return false;
  const r = await fetch('/api/history/file?id=' + encodeURIComponent(entry.id));
  if (!r.ok) throw new Error('the sliced file is no longer kept');
  const blob = await r.blob();
  const cfg = { type: p['pr-type'], url: p['pr-url'].trim(), serial: (p['pr-serial'] || '').trim(), key: (p['pr-key'] || '').trim() };
  if (cfg.type === 'flashforge') {
    if (/print|pause|heating|busy/i.test((await flashforgeDetail(cfg)).status)) throw new Error('the printer is busy');
    await sendFlashforge(blob, entry.file, cfg, { print: true, tools: entry.tools });
  } else await sendToPrinter(blob, entry.file, cfg, { print: true });
  await record({
    printer: { printerId: p.id, name: p.name, model: p['pr-model'], type: cfg.type }, file: entry.file, blob, start: true, tools: entry.tools,
    time: entry.time, grams: entry.grams, slotGrams: entry.slotGrams, thumbFrom: entry.id,
  }, toast);
  toast(`Print started on ${p.name}`);
  return true;
}
