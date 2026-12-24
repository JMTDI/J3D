// Device → Spools: filament rolls and which printer slot each is loaded in.
import { api } from './printlog.js';
import * as fleet from './fleet.js';

export const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const slotCount = p => (p['pr-model'] === 'ender3v3se' ? 1 : 4);
export const swatch = color => `<i class="swatch" style="background:${/^#[0-9a-f]{6}$/i.test(color) ? color : '#ccc'}"></i>`;
export const money = v => (Math.round(v * 100) / 100).toFixed(2);

const blank = { id: '', name: '', material: 'PLA', color: '#f2754e', total: 1000, left: 1000, price: '' };

export async function drawSpools(root, ctx, editing = null) {
  let data;
  try { data = await api('spools'); } catch (e) { root.innerHTML = `<div class="dev-card muted">${esc(e.message)}</div>`; return; }
  if (!root.isConnected) return;
  const s = data.spools.find(x => x.id === editing) || blank;
  const where = id => fleet.list().flatMap(p => Object.entries(data.assign[p.id] || {}).filter(([, v]) => v === id).map(([n]) => `${p.name} slot ${n}`)).join(', ');
  root.innerHTML = `
    <form class="dev-card spool-form">
      <h4>${s.id ? 'Edit spool' : 'Add spool'}</h4>
      <label class="wide-field">Name <input name="name" maxlength="60" required placeholder="e.g. Sunlu PLA black" value="${esc(s.name)}" /></label>
      <label>Material <input name="material" maxlength="30" list="spool-materials" value="${esc(s.material)}" /></label>
      <label>Colour <input name="color" type="color" value="${esc(s.color)}" /></label>
      <label>Grams total <input name="total" type="number" min="1" step="any" required value="${esc(s.total)}" /></label>
      <label>Grams left <input name="left" type="number" min="0" step="any" required value="${esc(s.left)}" /></label>
      <label>Price per kg <input name="price" type="number" min="0" step="any" value="${esc(s.price || '')}" /></label>
      <datalist id="spool-materials"><option>PLA</option><option>PETG</option><option>TPU</option><option>ABS</option><option>ASA</option><option>PA</option><option>PC</option></datalist>
      <div class="row-buttons"><button class="primary">${s.id ? 'Save' : 'Add'}</button>${s.id ? '<button type="button" data-cancel>Cancel</button>' : ''}</div>
    </form>
    <div class="dev-card"><h4>Loaded in printers</h4>${fleet.list().map(p => `
      <div class="load-row"><b>${esc(p.name)}</b>${Array.from({ length: slotCount(p) }, (_, i) => `
        <label>Slot ${i + 1}<select data-printer="${esc(p.id)}" data-slot="${i + 1}"><option value="">—</option>${data.spools.map(x => `<option value="${esc(x.id)}" ${data.assign[p.id]?.[i + 1] === x.id ? 'selected' : ''}>${esc(x.name)} (${Math.floor(x.left)} g)</option>`).join('')}</select></label>`).join('')}</div>`).join('')}
    </div>
    <div class="dev-card list-card"><h4>Spools</h4>${data.spools.length ? data.spools.map(x => `
      <div class="spool-row" data-id="${esc(x.id)}">
        ${swatch(x.color)}
        <div class="grow"><b>${esc(x.name)}</b> <span class="muted">${esc(x.material)}${x.price ? ` · ${money(x.price)}/kg` : ''}</span>
          <div class="bar"><i style="width:${Math.min(100, Math.round(x.left / x.total * 100))}%"></i></div>
          <div class="muted">${Math.floor(x.left)} of ${Math.round(x.total)} g left${where(x.id) ? ' · ' + esc(where(x.id)) : ''}</div></div>
        <button data-edit>Edit</button><button data-remove class="danger">Remove</button>
      </div>`).join('') : '<div class="muted">No spools yet. Add one above, then load it into a printer slot.</div>'}
    </div>`;

  const save = async body => {
    try { await api('spools', body); drawSpools(root, ctx); } catch (e) { ctx.toast(e.message, 5000); }
  };
  root.querySelector('form').onsubmit = e => {
    e.preventDefault();
    save({ action: 'save', spool: { ...Object.fromEntries(new FormData(e.target)), id: s.id } });
  };
  root.querySelector('[data-cancel]')?.addEventListener('click', () => drawSpools(root, ctx));
  root.querySelectorAll('select[data-slot]').forEach(sel => { sel.onchange = () => save({ action: 'assign', printerId: sel.dataset.printer, slot: +sel.dataset.slot, spoolId: sel.value }); });
  root.querySelectorAll('.spool-row').forEach(row => {
    const id = row.dataset.id;
    row.querySelector('[data-edit]').onclick = async () => { await drawSpools(root, ctx, id); root.querySelector('form').scrollIntoView({ block: 'nearest' }); };
    row.querySelector('[data-remove]').onclick = () => confirm(`Remove the spool “${data.spools.find(x => x.id === id).name}”?`) && save({ action: 'remove', id });
  });
}
