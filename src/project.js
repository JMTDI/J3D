// Project tools for the Design workspace: parts list (BOM with costs) and a written assembly guide.
import { box, volume, worldTris } from './geom.js';
import { chat } from './cad.js';
import { download } from './print.js';
import * as design from './design.js';

const $ = id => document.getElementById(id);
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let ctx;

const DENSITY = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PA: 1.14 };
const bom = { rows: [], spares: 10, infill: 35, material: 'PLA', spool: 20 };
const save = () => localStorage.setItem('j3d-bom', JSON.stringify(bom));
export const snapshot = () => JSON.parse(JSON.stringify(bom));
export function load(d) {
  if (d && typeof d === 'object') Object.assign(bom, { rows: [], ...d });
  else bom.rows = [];
  save();
}
try { Object.assign(bom, JSON.parse(localStorage.getItem('j3d-bom') || '{}')); } catch { /* keep defaults */ }
bom.rows = Array.isArray(bom.rows) ? bom.rows : [];

// The Strength slider sets the infill used for the weight and cost estimate.
export function setInfill(v) {
  bom.infill = v; save();
  if ($('bom-infill')) $('bom-infill').value = v;
}

const money = v => (Number.isFinite(v) ? v.toFixed(2) : '0.00');

// Printed parts: identical objects (same name and volume) are grouped into one line with a quantity.
export function printedParts() {
  const groups = new Map();
  for (const m of ctx.solids()) {
    const t = worldTris(m), vol = volume(t), size = box(t).getSize(new ctx.THREE.Vector3());
    const key = `${m.userData.name}|${Math.round(vol)}`;
    const g = groups.get(key) || { name: m.userData.name || 'Part', qty: 0, vol, size };
    g.qty++;
    groups.set(key, g);
  }
  // Infill-weighted mass: shells and top/bottom skins print solid, the rest at the infill percentage.
  const fill = Math.min(1, 0.25 + 0.75 * (bom.infill / 100));
  return [...groups.values()].map(g => ({ ...g, grams: g.vol / 1000 * (DENSITY[bom.material] || 1.24) * fill }));
}

export function totals() {
  const parts = printedParts();
  const grams = parts.reduce((s, p) => s + p.grams * p.qty, 0);
  const filament = grams / 1000 * bom.spool;
  const hardware = bom.rows.reduce((s, r) => s + (+r.price || 0) * Math.ceil((+r.qty || 0) * (1 + bom.spares / 100)), 0);
  return { parts, grams, filament, hardware, total: filament + hardware };
}

const shop = q => ({
  Amazon: 'https://www.amazon.com/s?k=' + encodeURIComponent(q),
  AliExpress: 'https://www.aliexpress.com/w/wholesale-' + encodeURIComponent(q) + '.html',
  Google: 'https://www.google.com/search?tbm=shop&q=' + encodeURIComponent(q),
});
const query = r => [r.name, r.part].filter(Boolean).join(' ');

// ---- hardware suggestions ----
const METRIC = [[2.4, 'M2'], [3.5, 'M3'], [4.6, 'M4'], [5.6, 'M5'], [6.8, 'M6'], [8.8, 'M8']];

// Every Hole feature is a bolt candidate: pick the metric size whose clearance hole fits its diameter.
function offlineHardware() {
  const out = {};
  for (const b of design.snapshot().bodies) for (const f of b.features) {
    if (f.enabled === false || f.type !== 'hole') continue;
    const m = METRIC.find(([d]) => 2 * f.r <= d);
    if (m) out[m[1]] = (out[m[1]] || 0) + 1;
  }
  return Object.entries(out).flatMap(([size, n]) => [
    { name: `${size} socket head screw`, part: `${size}x12 mm, stainless`, qty: n, price: 0.12, note: 'Check length against the part thickness' },
    { name: `${size} hex nut`, part: `${size}, stainless`, qty: n, price: 0.04, note: '' },
  ]);
}

function describe() {
  const snap = design.snapshot();
  const bodies = snap.bodies.map((b, i) => ({
    index: i, name: b.name, place: b.place, mate: b.mate.mode === 'none' ? 'free' : `${b.mate.mode} on body ${b.mate.ref}`,
    features: b.features.filter(f => f.enabled !== false).map(f => (f.type === 'cadquery' || f.type === 'script' ? { type: f.type, code: f.code } : f)),
  })).filter(b => b.features.length);
  const printed = printedParts().map(p => ({ name: p.name, qty: p.qty, size_mm: p.size.toArray().map(v => +v.toFixed(1)) }));
  return JSON.stringify({ cad_bodies: bodies, scene_objects: printed });
}

async function suggest() {
  const c = ctx.cfg(), status = $('bom-status');
  if (!ctx.solids().length) return ctx.toast('Add or generate a model first');
  let items;
  if (!c.aiUrl) {
    items = offlineHardware();
    status.textContent = items.length ? 'Built-in suggestions from your Hole features (connect an AI model for a smarter list).' : 'No Hole features found. Connect an AI model for a hardware list, or add rows by hand.';
  } else {
    status.textContent = 'Asking the model…';
    try {
      const raw = await chat({ url: c.aiUrl, key: c.aiKey, model: c.aiModel }, [
        { role: 'system', content: 'You list the NON-PRINTED hardware needed to build a 3D-printed design (screws, nuts, heat-set inserts, magnets, bearings, springs, rods, electronics). Reply with ONLY JSON: {"items":[{"name":string,"part":string spec (size, material, standard),"qty":number,"price":number unit price in USD estimate,"note":string}]}. Be conservative: only hardware the design clearly needs (e.g. one screw per hole), no printed parts, at most 15 items.' },
        { role: 'user', content: describe() },
      ]);
      items = JSON.parse(raw).items;
      status.textContent = 'Model suggestions added. Prices are estimates; check the supplier links.';
    } catch (e) { return void (status.textContent = 'Error: ' + e.message); }
  }
  for (const it of (items || []).slice(0, 20)) {
    if (bom.rows.some(r => r.name === it.name && r.part === it.part)) continue;
    bom.rows.push({ name: String(it.name || '').slice(0, 80), part: String(it.part || '').slice(0, 80), supplier: '', url: '', price: +it.price || 0, qty: Math.max(1, Math.round(+it.qty || 1)), note: String(it.note || '').slice(0, 120) });
  }
  save(); renderBom();
}

// ---- BOM table ----
function cell(row, key, type = 'text', w = '') {
  const i = document.createElement('input');
  i.type = type; i.value = row[key] ?? ''; if (type === 'number') { i.step = 'any'; i.min = 0; }
  if (w) i.style.width = w;
  i.oninput = () => { row[key] = type === 'number' ? +i.value || 0 : i.value; save(); renderTotals(); };
  const td = document.createElement('td'); td.appendChild(i);
  return td;
}

function renderBom() {
  const body = $('bom-rows');
  body.innerHTML = '';
  const t = totals();
  for (const p of t.parts) {
    const tr = document.createElement('tr');
    tr.className = 'printed';
    tr.innerHTML = `<td>${esc(p.name)} <span class="tag">printed</span></td><td>${bom.material}, ${p.size.toArray().map(v => v.toFixed(0)).join('×')} mm, ~${p.grams.toFixed(1)} g</td><td>—</td><td></td><td>${money(p.grams / 1000 * bom.spool)}</td><td>${p.qty}</td><td>${money(p.grams * p.qty / 1000 * bom.spool)}</td><td></td>`;
    body.appendChild(tr);
  }
  bom.rows.forEach((r, i) => {
    const tr = document.createElement('tr');
    tr.append(cell(r, 'name', 'text', '100%'), cell(r, 'part', 'text', '100%'), cell(r, 'supplier', 'text', '90px'), cell(r, 'url', 'text', '100%'));
    tr.append(cell(r, 'price', 'number', '64px'), cell(r, 'qty', 'number', '52px'));
    const sum = document.createElement('td'); sum.className = 'sum'; tr.appendChild(sum);
    const act = document.createElement('td');
    const links = query(r).trim() ? shop(query(r)) : {};
    act.className = 'acts';
    for (const [k, href] of Object.entries(r.url ? { Open: r.url, ...links } : links)) {
      const a = document.createElement('a'); a.textContent = k; a.href = href; a.target = '_blank'; a.rel = 'noopener'; act.appendChild(a);
    }
    const del = document.createElement('button'); del.textContent = '✕'; del.className = 'icon sm'; del.title = 'Remove row';
    del.onclick = () => { bom.rows.splice(i, 1); save(); renderBom(); };
    act.appendChild(del); tr.appendChild(act);
    body.appendChild(tr);
  });
  renderTotals();
}

function renderTotals() {
  const t = totals();
  [...$('bom-rows').querySelectorAll('tr:not(.printed)')].forEach((tr, i) => {
    const r = bom.rows[i];
    if (r) tr.querySelector('.sum').textContent = money((+r.price || 0) * Math.ceil((+r.qty || 0) * (1 + bom.spares / 100)));
  });
  $('bom-total').innerHTML = `Filament ${t.grams.toFixed(0)} g ≈ $${money(t.filament)} · Hardware $${money(t.hardware)} (incl. ${bom.spares}% spares, rounded up) · <b>Total $${money(t.total)}</b>`;
}

// ---- exports ----
const hwLine = r => ({ ...r, order: Math.ceil((+r.qty || 0) * (1 + bom.spares / 100)) });
const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;

export function bomCsv() {
  const t = totals(), lines = [['Item', 'Spec', 'Supplier', 'Link', 'Unit price', 'Qty', 'Order qty (with spares)', 'Line total', 'Notes']];
  for (const p of t.parts) lines.push([p.name + ' (printed)', `${bom.material}, ~${p.grams.toFixed(1)} g`, 'Print', '', money(p.grams / 1000 * bom.spool), p.qty, p.qty, money(p.grams * p.qty / 1000 * bom.spool), '']);
  for (const r of bom.rows.map(hwLine)) lines.push([r.name, r.part, r.supplier, r.url, money(+r.price), r.qty, r.order, money(r.price * r.order), r.note]);
  lines.push(['Total', '', '', '', '', '', '', money(t.total), '']);
  return lines.map(l => l.map(csvCell).join(',')).join('\n');
}

export function bomMarkdown() {
  const t = totals(), cellMd = v => String(v ?? '').replace(/\|/g, '\\|');
  const rows = [
    ...t.parts.map(p => `| ${cellMd(p.name)} (printed) | ${bom.material}, ~${p.grams.toFixed(1)} g | Print | ${p.qty} | $${money(p.grams * p.qty / 1000 * bom.spool)} |`),
    ...bom.rows.map(hwLine).map(r => `| ${cellMd(r.name)} | ${cellMd(r.part)} | ${r.url ? `[${cellMd(r.supplier || 'link')}](${r.url})` : cellMd(r.supplier)} | ${r.order} | $${money(r.price * r.order)} |`),
  ];
  return `# Parts list\n\n| Item | Spec | Source | Qty | Cost |\n|---|---|---|---|---|\n${rows.join('\n')}\n\n**Total: $${money(t.total)}** (filament ${t.grams.toFixed(0)} g at $${bom.spool}/kg; hardware includes ${bom.spares}% spares)\n`;
}

function openPrint(title, html) {
  const w = window.open('', '_blank');
  if (!w) return ctx.toast('Allow pop-ups to print');
  w.document.write(`<title>${esc(title)}</title><style>body{font:14px/1.5 Helvetica,Arial,sans-serif;margin:24px;color:#111}table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:4px 8px;text-align:left}img{max-width:100%}h1,h2{margin:.6em 0 .3em}</style>${html}`);
  w.document.close();
  w.onload = () => w.print();
}

function bomHtml() {
  const t = totals();
  return `<h1>Parts list</h1><table><tr><th>Item</th><th>Spec</th><th>Source</th><th>Qty</th><th>Cost</th></tr>${[
    ...t.parts.map(p => `<tr><td>${esc(p.name)} (printed)</td><td>${bom.material}, ~${p.grams.toFixed(1)} g</td><td>Print</td><td>${p.qty}</td><td>$${money(p.grams * p.qty / 1000 * bom.spool)}</td></tr>`),
    ...bom.rows.map(hwLine).map(r => `<tr><td>${esc(r.name)}</td><td>${esc(r.part)}</td><td>${esc(r.supplier || r.url)}</td><td>${r.order}</td><td>$${money(r.price * r.order)}</td></tr>`),
  ].join('')}</table><p><b>Total: $${money(t.total)}</b></p>`;
}

// ---- assembly guide ----
const MATE_TEXT = {
  stack: 'on top of {ref}, centred', top: 'on top of {ref}, keeping its X/Y position', center: 'centred on {ref} (keeping its height)',
  side: 'beside {ref} (on its +X side)', front: 'beside {ref} (on its +Y side)',
};

function offlineGuide(title) {
  const t = totals(), snap = design.snapshot();
  const bodies = snap.bodies.filter(b => b.features.some(f => f.enabled !== false));
  const md = [`# ${title} — assembly guide`, '', '## What you need', ''];
  md.push('**Printed parts**', '', ...t.parts.map(p => `- ${p.qty} × ${p.name} (${p.size.toArray().map(v => v.toFixed(0)).join(' × ')} mm, ~${p.grams.toFixed(0)} g ${bom.material})`), '');
  if (bom.rows.length) md.push('**Hardware**', '', ...bom.rows.map(r => `- ${r.qty} × ${r.name}${r.part ? ` (${r.part})` : ''}`), '');
  md.push('**Tools**: hobby knife, flush cutters, small files or sandpaper' + (bom.rows.some(r => /insert/i.test(r.name)) ? ', soldering iron for heat-set inserts' : '') + (bom.rows.some(r => /screw|bolt/i.test(r.name)) ? ', screwdriver or hex key' : '') + '.', '', '## Steps', '');
  let n = 1;
  md.push(`${n++}. **Print** every part in the list above (${bom.material}). Lay each part on its flattest face; check the Print check dialog for overhangs and thin walls first.`);
  md.push(`${n++}. **Clean up**: remove brims and supports, trim stringing, and test-fit each hole with the matching screw (ream gently if it is tight).`);
  if (bodies.length > 1) {
    const order = [], seen = new Set();
    const visit = i => { if (seen.has(i)) return; seen.add(i); const r = snap.bodies[i].mate.ref; if (snap.bodies[i].mate.mode !== 'none' && r >= 0 && r < i) visit(r); order.push(i); };
    snap.bodies.forEach((_, i) => bodies.includes(snap.bodies[i]) && visit(i));
    for (const i of order) {
      const b = snap.bodies[i], m = b.mate, ref = snap.bodies[m.ref]?.name;
      md.push(m.mode === 'none' || !ref || !MATE_TEXT[m.mode]
        ? `${n++}. Set **${b.name}** in place${i === order[0] ? ' as the base' : ''}.`
        : `${n++}. Fit **${b.name}** ${MATE_TEXT[m.mode].replace('{ref}', `**${ref}**`)}${m.gap ? ` with a ${m.gap} mm gap` : ''}.`);
    }
  }
  for (const r of bom.rows) if (/screw|bolt|nut|insert|magnet|bearing|spring|rod/i.test(r.name)) md.push(`${n++}. Install the ${r.name} (${r.qty} total${r.part ? `, ${r.part}` : ''}). ${/screw|bolt/i.test(r.name) ? 'Snug them down without cracking the plastic.' : ''}`.trim());
  md.push(`${n++}. **Check** that moving parts turn freely and nothing is loose. Done.`, '');
  return md.join('\n');
}

async function aiGuide(title) {
  const c = ctx.cfg();
  const raw = await chat({ url: c.aiUrl, key: c.aiKey, model: c.aiModel }, [
    { role: 'system', content: 'You write clear assembly guides for 3D-printed products. Reply with ONLY JSON: {"markdown": string}. The markdown has: a "# <title> — assembly guide" heading, "## What you need" (printed parts with quantities, hardware, tools), and "## Steps" as a numbered list of short imperative steps (print orientation hint, cleanup, which part goes where using the mates given, which fasteners go in which holes, final check). Use only parts and hardware given; do not invent parts. Keep it under 20 steps.' },
    { role: 'user', content: JSON.stringify({ title, design: JSON.parse(describe()), hardware: bom.rows.map(r => ({ name: r.name, part: r.part, qty: r.qty })), material: bom.material }) },
  ]);
  const md = JSON.parse(raw).markdown;
  if (typeof md !== 'string' || !md.trim()) throw new Error('the model returned no guide');
  return md;
}

// Minimal Markdown (headings, bold, bullets, numbered lists) for the printable guide.
function mdHtml(md) {
  const inline = t => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>');
  let out = '', list = '';
  const close = () => { if (list) out += `</${list}>`; list = ''; };
  for (const line of md.split('\n')) {
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)/))) { close(); out += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; }
    else if ((m = line.match(/^\s*(\d+)\.\s+(.*)/))) { if (list !== 'ol') { close(); out += '<ol>'; list = 'ol'; } out += `<li>${inline(m[2])}</li>`; }
    else if ((m = line.match(/^\s*[-*]\s+(.*)/))) { if (list !== 'ul') { close(); out += '<ul>'; list = 'ul'; } out += `<li>${inline(m[1])}</li>`; }
    else if (line.trim()) { close(); out += `<p>${inline(line)}</p>`; }
  }
  close();
  return out;
}

function shot() {
  try { ctx.renderer.render(ctx.scene, ctx.camera); return ctx.renderer.domElement.toDataURL('image/png'); } catch { return ''; }
}

async function openGuide(ai) {
  if (!ctx.solids().length) return ctx.toast('Add or generate a model first');
  const title = ($('guide-title').value || 'Assembly').trim();
  $('guide-dlg').showModal();
  if (!ai) { $('guide-md').value = offlineGuide(title); return void ($('guide-status').textContent = 'Built from your parts, mates and parts list. Edit freely.'); }
  if (!ctx.cfg().aiUrl) { $('guide-md').value = offlineGuide(title); return void ($('guide-status').textContent = 'No AI model configured: used the built-in guide.'); }
  $('guide-status').textContent = 'Asking the model…';
  try { $('guide-md').value = await aiGuide(title); $('guide-status').textContent = 'Written by the model from your design. Check it against the real parts.'; }
  catch (e) { $('guide-md').value = offlineGuide(title); $('guide-status').textContent = `Model failed (${e.message}); used the built-in guide.`; }
}

export function init(c) {
  ctx = c;
  for (const m of Object.keys(DENSITY)) $('bom-mat').add(new Option(m, m));
  const bind = (id, key, num) => {
    $(id).value = bom[key];
    $(id).oninput = () => { bom[key] = num ? +$(id).value || 0 : $(id).value; save(); renderBom(); };
  };
  bind('bom-mat', 'material'); bind('bom-infill', 'infill', true); bind('bom-spool', 'spool', true); bind('bom-spares', 'spares', true);
  $('p-bom').onclick = () => { if (!ctx.solids().length && !bom.rows.length) return ctx.toast('Add or generate a model first'); renderBom(); $('bom-status').textContent = ''; $('bom-dlg').showModal(); };
  $('bom-add').onclick = () => { bom.rows.push({ name: '', part: '', supplier: '', url: '', price: 0, qty: 1, note: '' }); save(); renderBom(); };
  $('bom-suggest').onclick = suggest;
  $('bom-csv').onclick = () => download(bomCsv(), 'parts-list.csv', 'text/csv');
  $('bom-md').onclick = () => download(bomMarkdown(), 'parts-list.md', 'text/markdown');
  $('bom-print').onclick = () => openPrint('Parts list', bomHtml());
  $('bom-close').onclick = () => $('bom-dlg').close();
  $('p-guide').onclick = () => openGuide(false);
  $('guide-ai').onclick = () => openGuide(true);
  $('guide-md-save').onclick = () => download($('guide-md').value, 'assembly-guide.md', 'text/markdown');
  $('guide-print').onclick = () => { const img = shot(); openPrint('Assembly guide', (img ? `<img src="${img}" style="max-height:260px;background:#24262b" />` : '') + mdHtml($('guide-md').value)); };
  $('guide-close').onclick = () => $('guide-dlg').close();
}
