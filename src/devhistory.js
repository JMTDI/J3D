// Device → History: every print sent from J3D.
import { api, compatible, printAgain } from './printlog.js';
import { esc, money } from './devspools.js';

const OUTCOMES = { sent: 'Sent, not started', started: 'Started', finished: 'Finished', stopped: 'Stopped', error: 'Error', exported: 'Exported', unknown: 'Unknown' };

function row(e) {
  const printers = e.stored ? compatible(e) : [];
  const used = e.taken.reduce((s, t) => s + t.grams, 0);
  const facts = [e.time, e.grams && `${(+e.grams).toFixed(1)} g`, e.cost !== null && `cost ${money(e.cost)}`,
    ...e.use.map(u => `slot ${u.slot}: ${u.name}`), used && `${used.toFixed(1)} g taken off spools`].filter(Boolean);
  return `<div class="dev-card job" data-id="${esc(e.id)}">
    ${e.thumb ? `<img class="job-thumb" alt="" loading="lazy" src="/api/history/thumb?id=${encodeURIComponent(e.id)}" />` : '<div class="job-thumb"></div>'}
    <div class="job-main"><b>${esc(e.file)}</b><div class="muted">${esc(new Date(e.date).toLocaleString())} · ${esc(e.printer)}</div><div class="muted">${esc(facts.join(' · '))}</div></div>
    <select data-outcome title="Outcome">${Object.entries(OUTCOMES).map(([k, v]) => `<option value="${k}" ${e.outcome === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <textarea data-notes rows="2" placeholder="Notes" maxlength="2000">${esc(e.notes)}</textarea>
    <div class="row-buttons">
      ${printers.length > 1 ? `<select data-target title="Printer">${printers.map(p => `<option value="${esc(p.id)}" ${p.id === e.printerId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>` : ''}
      ${printers.length ? '<button data-again class="primary">Print again</button>' : ''}
      ${e.stored ? `<a class="button" href="/api/history/file?id=${encodeURIComponent(e.id)}" download="${esc(e.file)}">Download</a>` : ''}
      ${e.use.length ? `<button data-used="${used ? '' : '1'}">${used ? 'Return to spool' : 'Take off spool'}</button>` : ''}
      <button data-remove class="danger">Remove</button>
    </div>
  </div>`;
}

export async function drawHistory(root, ctx) {
  let entries;
  try { ({ entries } = await api('history')); } catch (e) { root.innerHTML = `<div class="dev-card muted">${esc(e.message)}</div>`; return; }
  if (!root.isConnected) return;
  const grams = entries.reduce((s, e) => s + e.taken.reduce((a, t) => a + t.grams, 0), 0);
  root.innerHTML = `
    <div class="history-head"><span class="muted">${entries.length ? `${entries.length} print${entries.length === 1 ? '' : 's'} · ${grams.toFixed(grams < 100 ? 1 : 0)} g taken off spools. The sliced files of the newest 20 are kept.` : 'Prints you send from J3D are listed here.'}</span><span class="spacer"></span><button data-refresh>Refresh</button></div>
    ${entries.map(row).join('')}`;
  root.querySelector('[data-refresh]').onclick = () => drawHistory(root, ctx);
  root.querySelectorAll('.job').forEach(card => {
    const e = entries.find(x => x.id === card.dataset.id), find = s => card.querySelector(s);
    const run = async action => {
      try { await action(); } catch (err) { ctx.toast(err.message, 6000); }
    };
    const redraw = action => run(async () => { await action(); await drawHistory(root, ctx); });
    find('[data-outcome]').onchange = ev => redraw(() => api('history/edit', { id: e.id, outcome: ev.target.value }));
    // saved without redrawing, so a click on a button next to the box isn't lost
    find('[data-notes]').onchange = ev => run(() => api('history/edit', { id: e.id, notes: ev.target.value }));
    find('[data-used]')?.addEventListener('click', ev => redraw(() => api('history/edit', { id: e.id, used: !!ev.target.dataset.used })));
    find('[data-remove]').onclick = () => confirm(`Remove “${e.file}” from the history?`) && redraw(() => api('history/remove', { id: e.id }));
    find('[data-again]')?.addEventListener('click', async ev => {
      const printers = compatible(e), target = find('[data-target]')?.value;
      const p = printers.find(x => x.id === target) || printers[0];
      ev.target.disabled = true;
      await run(async () => { if (await printAgain(e, p, ctx.toast)) await drawHistory(root, ctx); });
      ev.target.disabled = false;
    });
  });
}
