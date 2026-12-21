// Searchable browser for every OrcaSlicer process/filament setting of the selected profiles.
// Edits are stored as key = value lines in the Advanced boxes, which the slicer bridge applies.
const $ = id => document.getElementById(id);
let data = null, kind = 'process';
const boxOf = () => $(kind === 'process' ? 'pp-extra' : 'pp-fextra');
const show = v => (Array.isArray(v) ? v.join(', ') : String(v));

function overrides() {
  return Object.fromEntries(boxOf().value.split('\n').map(l => /^\s*([a-z][a-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map(m => [m[1], m[2]]));
}
function setOverride(key, val, base) {
  const o = overrides();
  if (val === '' || val === base) delete o[key]; else o[key] = val;
  boxOf().value = Object.entries(o).map(([k, v]) => `${k} = ${v}`).join('\n');
}

function render() {
  const q = $('as-search').value.trim().toLowerCase(), modOnly = $('as-mod').checked;
  const base = data[kind], ov = overrides();
  let keys = Object.keys(base).sort().filter(k => (!q || k.includes(q) || k.replace(/_/g, ' ').includes(q) || show(base[k]).toLowerCase().includes(q)) && (!modOnly || k in ov));
  const total = keys.length;
  keys = keys.slice(0, 150);
  const list = $('as-list');
  list.innerHTML = '';
  for (const k of keys) {
    const row = document.createElement('div');
    row.className = 'as-row' + (k in ov ? ' mod' : '');
    const name = document.createElement('div');
    name.innerHTML = `<b>${k.replace(/_/g, ' ')}</b><small>${k}</small>`;
    const inp = document.createElement('input');
    inp.value = k in ov ? ov[k] : show(base[k]);
    inp.onchange = () => { setOverride(k, inp.value.trim(), show(base[k])); row.classList.toggle('mod', k in overrides()); render.foot(total); };
    const reset = document.createElement('button');
    reset.textContent = '↺'; reset.title = 'Reset to profile value';
    reset.onclick = () => { setOverride(k, '', show(base[k])); inp.value = show(base[k]); row.classList.remove('mod'); render.foot(total); };
    row.append(name, inp, reset);
    list.appendChild(row);
  }
  render.foot = n => { $('as-foot').textContent = `${n} setting${n === 1 ? '' : 's'}${n > 150 ? ' — showing 150, refine your search' : ''} · ${Object.keys(overrides()).length} modified`; };
  $('as-foot').textContent = `${total} setting${total === 1 ? '' : 's'}${total > 150 ? ' — showing 150, refine your search' : ''} · ${Object.keys(ov).length} modified`;
}

async function load() {
  const q = new URLSearchParams({ process: $('sl-process').value, filament: $('sl-filament').value });
  $('as-list').textContent = 'Loading…';
  try {
    const r = await fetch('/api/slicer/settings?' + q);
    data = await r.json();
    if (data.error) throw new Error(data.error);
    render();
  } catch (e) { $('as-list').textContent = 'Could not load settings: ' + e.message; }
}

export function init() {
  $('all-settings').onclick = async () => { $('allset-dlg').showModal(); await load(); $('as-search').focus(); };
  $('as-close').onclick = () => $('allset-dlg').close();
  $('as-search').oninput = () => data && render();
  $('as-mod').onchange = () => data && render();
  for (const [id, k] of [['as-proc', 'process'], ['as-fil', 'filament']]) {
    $(id).onclick = () => { kind = k; $('as-proc').classList.toggle('active', k === 'process'); $('as-fil').classList.toggle('active', k === 'filament'); data && render(); };
  }
}
