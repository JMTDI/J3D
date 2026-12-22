// CAD workspace: the real FreeCAD (running on the J3D server) behind a touch-first web UI.
import { byName, busy, call, download, onBusy, onChange, refresh, state, upload } from './fc/rpc.js';
import { createView } from './fc/view.js';
import { PLANES, createSketcher } from './fc/sketch.js';
import { ic } from './fc/icons.js';
import * as copilot from './fc/ai.js';
import { download as saveFile } from './print.js';
import { importBuffer } from './library.js';
import * as prepare from './prepare.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const PALETTE = ['#6ea8ff', '#ff9f6e', '#7ee2a8', '#e58cff', '#ffd36e', '#6ee0e0', '#ff7e9d', '#cfd8e3'];
const KINDS = {
  'Part::Box': ['Box', 'box'], 'Part::Cylinder': ['Cylinder', 'cylinder'], 'Part::Sphere': ['Sphere', 'sphere'], 'Part::Cone': ['Cone', 'cone'],
  'Part::Torus': ['Torus', 'torus'], 'Part::Cut': ['Cut', 'cut'], 'Part::MultiFuse': ['Union', 'union'], 'Part::MultiCommon': ['Intersect', 'common'],
  'Part::Fuse': ['Union', 'union'], 'Part::Common': ['Intersect', 'common'], 'Part::Fillet': ['Fillet', 'fillet'], 'Part::Chamfer': ['Chamfer', 'chamfer'],
  'Sketcher::SketchObject': ['Sketch', 'sketch'], 'Part::Extrusion': ['Pad', 'pad'], 'Part::Revolution': ['Revolve', 'revolve'], 'Part::Feature': ['Imported', 'box'],
};
const HIDE = new Set(['FullyConstrained', 'MakeInternals', '_ExternalGeoVersion', 'Refine', 'FirstAngle', 'SecondAngle', 'TaperAngleRev', 'Symmetric', 'Reversed']);
const ROT = { 'Placement.roll': 'Rotate X', 'Placement.pitch': 'Rotate Y', 'Placement.yaw': 'Rotate Z' };

let ctx, view, sk, sel = [], multi = false, tool = 'rect', sketchPlane = 'XY';
const expanded = new Set();
let sentMeshes = [];
let lastProject = '';

const toast = (m, ms) => ctx.toast(m, ms);
const kind = o => KINDS[o.type] || [o.type.split('::').pop(), 'box'];
const primary = () => byName(sel[sel.length - 1]);
const leafSolids = () => state.objects.filter(o => o.shape && !o.consumed && o.type !== 'Sketcher::SketchObject');

async function act(fn, ok) {
  try { const r = await fn(); if (ok) toast(ok); return r; } catch (e) { toast(e.message, 6000); return null; }
}

// ---------- layout ----------
function build() {
  const root = $('fc');
  root.innerHTML = `
  <aside class="fc-panel fc-left" id="fc-left">
    <div class="fc-head"><b>Model</b><span class="sp"></span>
      <button id="fc-multi" class="fc-ico" title="Select several objects (for Union, Cut, Intersect)">${ic('multi')}</button>
      <button id="fc-proj" class="fc-ico" title="Project: open, save, import, export">${ic('folder')}</button></div>
    <div id="fc-tree" class="fc-tree"></div>
  </aside>
  <div class="fc-stage" id="fc-stage">
    <div class="fc-sheets"><button id="fc-show-left" class="fc-pill">${ic('layers')}Model</button><button id="fc-show-right" class="fc-pill">${ic('sliders')}Properties</button></div>
    <div class="fc-toolbar" id="fc-toolbar"></div>
    <div class="fc-sketchbar" id="fc-sketchbar" hidden></div>
    <div class="fc-views" id="fc-views">
      <button data-v="fit" title="Fit to view">${ic('fit')}</button><button data-v="iso">Iso</button><button data-v="top">Top</button><button data-v="front">Front</button><button data-v="right">Right</button>
    </div>
    <div class="fc-hud" id="fc-hud"></div>
    <div class="fc-status" id="fc-status"></div>
    <div class="fc-ai" id="fc-ai"></div>
  </div>
  <aside class="fc-panel fc-right" id="fc-right"><div id="fc-insp" class="fc-insp"></div></aside>
  <div class="fc-scrim" id="fc-scrim"></div>`;

  view = createView($('fc-stage'), { onPick: pick, bed: () => ctx.cfg().bed });
  sk = createSketcher(view, {
    onHud: (t, e) => { const h = $('fc-hud'); h.textContent = t; h.hidden = !t; if (e) { const r = $('fc-stage').getBoundingClientRect(); h.style.left = e.clientX - r.left + 16 + 'px'; h.style.top = e.clientY - r.top - 34 + 'px'; } },
    onChange: () => sketchBar(),
  });

  $('fc-views').onclick = e => {
    const v = e.target.closest('button')?.dataset.v;
    if (!v) return;
    if (sk.active) return;
    v === 'fit' ? view.fit(sel.length ? sel : undefined) : view.setView(v, sel.length ? sel : undefined);
  };
  $('fc-multi').onclick = () => { multi = !multi; $('fc-multi').classList.toggle('on', multi); if (!multi) setSel(sel.slice(-1)); };
  $('fc-proj').onclick = projectDialog;
  const sheet = which => { root.dataset.sheet = root.dataset.sheet === which ? '' : which; };
  $('fc-show-left').onclick = () => sheet('left');
  $('fc-show-right').onclick = () => sheet('right');
  $('fc-scrim').onclick = () => { root.dataset.sheet = ''; };

  toolbar();
  copilot.init({ root: $('fc-ai'), ctx, getSel: () => sel, setSel, toast, fit: () => view.fit() });
}

// ---------- toolbar ----------
const ADD = [['box', 'Box'], ['cylinder', 'Cylinder'], ['sphere', 'Sphere'], ['cone', 'Cone'], ['torus', 'Torus']];
function toolbar() {
  const b = (id, icon, label, title) => `<button id="${id}" title="${esc(title || label)}">${ic(icon)}<span>${label}</span></button>`;
  $('fc-toolbar').innerHTML = `
    <div class="fc-group"><em>Add</em><div>${ADD.map(([k, l]) => `<button data-add="${k}" title="Add ${l}">${ic(k)}<span>${l}</span></button>`).join('')}</div></div>
    <div class="fc-group"><em>Sketch</em><div>${b('t-sketch', 'sketch', 'Sketch', 'Draw a 2D outline, then extrude it')}${b('t-pad', 'pad', 'Pad', 'Extrude the selected sketch')}${b('t-pocket', 'pocket', 'Pocket', 'Cut the selected sketch into the solid below it')}${b('t-rev', 'revolve', 'Revolve', 'Revolve the selected sketch')}</div></div>
    <div class="fc-group"><em>Combine</em><div>${b('t-union', 'union', 'Union', 'Select 2+ objects')}${b('t-cut', 'cut', 'Cut', 'Select the solid, then the cutter')}${b('t-common', 'common', 'Intersect', 'Select 2+ objects')}</div></div>
    <div class="fc-group"><em>Modify</em><div>${b('t-fillet', 'fillet', 'Fillet')}${b('t-chamfer', 'chamfer', 'Chamfer')}${b('t-dup', 'copy', 'Copy')}${b('t-del', 'trash', 'Delete')}</div></div>
    <div class="fc-group"><em>Print</em><div>${b('t-prep', 'layers', 'Prepare', 'Send to Prepare and slice')}</div></div>`;
  $('fc-toolbar').onclick = e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.add) return add(btn.dataset.add);
    ({ 't-sketch': startSketch, 't-pad': () => extrude('pad'), 't-pocket': () => extrude('pocket'), 't-rev': () => extrude('revolve'),
      't-union': () => combine('fuse'), 't-cut': () => combine('cut'), 't-common': () => combine('common'),
      't-fillet': () => fillet(false), 't-chamfer': () => fillet(true), 't-dup': duplicate, 't-del': del, 't-prep': toPrepare })[btn.id]?.();
  };
}

function updateToolbar() {
  const p = primary(), solid = p && p.shape && p.type !== 'Sketcher::SketchObject', sketch = p?.type === 'Sketcher::SketchObject';
  const en = (id, v) => { const el = $(id); if (el) el.disabled = !v; };
  en('t-pad', sketch); en('t-pocket', sketch && leafSolids().length); en('t-rev', sketch);
  en('t-union', sel.length >= 2); en('t-cut', sel.length >= 2); en('t-common', sel.length >= 2);
  en('t-fillet', solid); en('t-chamfer', solid); en('t-dup', !!p); en('t-del', !!p); en('t-prep', leafSolids().length);
  $('fc-toolbar').hidden = sk.active;
}

// ---------- document actions ----------
function placeFor(k) {
  const [bx, by] = ctx.cfg().bed;
  const n = state.objects.filter(o => o.shape && o.type !== 'Sketcher::SketchObject').length;
  const cx = bx / 2 + ((n % 4) * 30 - 45), cy = by / 2;
  return { box: [cx - 10, cy - 10, 0], sphere: [cx, cy, 10], torus: [cx, cy, 4] }[k] || [cx, cy, 0];
}

async function add(k) {
  const r = await act(() => call('add', { kind: k, pos: placeFor(k) }));
  if (r?.created) setSel(r.created);
}

async function combine(op) {
  const names = [...sel];
  if (names.length < 2) return toast('Select two or more objects first (use the multi-select button on touch screens)');
  const r = await act(() => call('boolean', { op, objs: names }));
  if (r?.created) { multi = false; $('fc-multi').classList.remove('on'); setSel(r.created); }
}

async function fillet(chamfer) {
  const p = primary();
  const r = await act(() => call('fillet', { obj: p.name, radius: 1.5, chamfer }));
  if (r?.created) setSel(r.created);
}

async function del() {
  const names = [...sel];
  if (!names.length) return;
  setSel([]);
  for (const n of names) if (byName(n)) await act(() => call('delete', { obj: n }));
}

async function duplicate() {
  const p = primary();
  const code = `src = doc.getObject(${JSON.stringify(p.name)})
r = doc.copyObject(src, True)
objs = list(r) if isinstance(r, (list, tuple)) else [r]
for o in objs:
    if not o.OutList and hasattr(o, 'Placement'):
        pl = o.Placement; pl.Base.x += 25; o.Placement = pl
`;
  const r = await act(() => call('exec', { code }));
  const made = (r?.created || []).map(byName).filter(o => o && !o.consumed);
  if (made.length) setSel([made[made.length - 1].name]);
}

async function extrude(mode) {
  const p = primary();
  if (p?.type !== 'Sketcher::SketchObject') return toast('Select a sketch first');
  const cut = mode === 'pocket' ? leafSolids().slice(-1)[0]?.name : undefined;
  if (mode === 'pocket' && !cut) return toast('There is no solid to cut into');
  const r = await act(() => call('extrude', { sketch: p.name, mode, length: mode === 'pocket' ? 5 : 10, cut_from: cut }));
  if (r?.created) setSel([r.created[r.created.length - 1]]);
}

async function toPrepare() {
  const solids = leafSolids();
  if (!solids.length) return toast('Nothing to print yet. Add a shape first.');
  try {
    const buf = await download('stl');
    for (const m of sentMeshes) if (ctx.meshes.includes(m)) ctx.removeMesh(m);
    const before = ctx.meshes.length;
    await importBuffer(buf, (state.doc || 'cad') + '.stl');
    sentMeshes = ctx.meshes.slice(before);
    ctx.pushHistory();
    prepare.setWorkspace('prepare');
  } catch (e) { toast('Send to Prepare failed: ' + e.message, 6000); }
}

// ---------- selection ----------
function pick(name, e) {
  if (!name) return multi ? undefined : setSel([]);
  if (multi || e?.shiftKey || e?.ctrlKey || e?.metaKey) return setSel(sel.includes(name) ? sel.filter(n => n !== name) : [...sel, name]);
  setSel([name]);
}

function setSel(names) {
  sel = names.filter(n => byName(n));
  view.select(sel, state);
  renderTree(); renderInspector(); updateToolbar(); copilot.onSelection?.(sel);
}

// ---------- model tree ----------
function renderTree() {
  const el = $('fc-tree');
  if (!state.objects.length) { el.innerHTML = `<div class="fc-empty">${ic('box', 'i big')}<p>Empty document</p><span>Add a shape, draw a sketch, or ask the AI.</span></div>`; return; }
  const row = (o, depth) => {
    const [label, icon] = kind(o), kids = o.children.map(byName).filter(Boolean), open = expanded.has(o.name);
    const hidden = !o.visible || o.consumed;
    return `<div class="fc-row${sel.includes(o.name) ? ' sel' : ''}${hidden ? ' dim' : ''}" data-n="${esc(o.name)}" style="--d:${depth}">
      <button class="fc-tw${kids.length ? '' : ' none'}${open ? ' open' : ''}" data-tw="${esc(o.name)}">${ic('chevron')}</button>
      <span class="fc-ty">${ic(icon)}</span><span class="fc-nm">${esc(o.label)}</span><em>${esc(label)}</em>
      <button class="fc-eye" data-eye="${esc(o.name)}" title="Show or hide">${ic(o.visible ? 'eye' : 'eyeoff')}</button></div>${open ? kids.map(k => row(k, depth + 1)).join('') : ''}`;
  };
  el.innerHTML = state.objects.filter(o => !o.parents.length).map(o => row(o, 0)).join('');
}

function bindTree() {
  $('fc-tree').onclick = async e => {
    const tw = e.target.closest('[data-tw]'), eye = e.target.closest('[data-eye]'), row = e.target.closest('.fc-row');
    if (tw) { const n = tw.dataset.tw; expanded.has(n) ? expanded.delete(n) : expanded.add(n); return renderTree(); }
    if (eye) { const o = byName(eye.dataset.eye); return act(() => call('visible', { obj: o.name, visible: !o.visible })); }
    if (row) pick(row.dataset.n, e);
  };
}

// ---------- inspector ----------
const fmt = v => Number.isInteger(v) ? String(v) : String(+Number(v).toFixed(4));
const stepOf = (v, t) => t === 'App::PropertyInteger' ? 1 : /angle|rot|yaw|pitch|roll/i.test(t) ? 5 : Math.abs(v) >= 100 ? 10 : Math.abs(v) >= 10 ? 1 : 0.5;

const nice = prop => { const n = prop.replace('Placement.', '').replace('Constraints.', '').replace(/([a-z])([A-Z])/g, '$1 $2'); return n[0].toUpperCase() + n.slice(1); };

function field(o, prop, p) {
  const label = ROT[prop] || (prop.startsWith('Placement.') ? 'Position ' + prop.slice(-1).toUpperCase() : nice(prop));
  if (typeof p.value === 'boolean') return `<label class="fc-fld"><span>${esc(label)}</span><input type="checkbox" class="fc-sw" data-obj="${esc(o.name)}" data-prop="${esc(prop)}" ${p.value ? 'checked' : ''}></label>`;
  const unit = /angle|yaw|pitch|roll/i.test(prop + p.type) ? '°' : /Integer|Float$/.test(p.type) && !/Constraints/.test(prop) ? '' : 'mm';
  return `<div class="fc-fld"><span>${esc(label)}</span><div class="fc-num">
    <button data-step="-1" tabindex="-1">${ic('minus')}</button>
    <input inputmode="decimal" value="${fmt(p.value)}" data-obj="${esc(o.name)}" data-prop="${esc(prop)}" data-type="${esc(p.type)}"><i>${unit}</i>
    <button data-step="1" tabindex="-1">${ic('plus')}</button></div></div>`;
}

function renderInspector() {
  const el = $('fc-insp'), o = primary();
  if (!o) {
    const solids = leafSolids();
    const vol = solids.reduce((s, x) => s + (state.bodies.get(x.name)?.volume || 0), 0);
    el.innerHTML = `<div class="fc-ihead"><b>Properties</b></div><div class="fc-empty">${ic('sliders', 'i big')}<p>${solids.length ? `${solids.length} solid${solids.length > 1 ? 's' : ''} · ${(vol / 1000).toFixed(1)} cm³` : 'Nothing selected'}</p><span>Tap a shape to edit its dimensions, position and colour.</span></div>`;
    return;
  }
  const [label, icon] = kind(o), body = state.bodies.get(o.name);
  const props = Object.entries(o.props).filter(([k]) => !HIDE.has(k));
  const dims = props.filter(([k]) => !k.startsWith('Placement.')), place = props.filter(([k]) => k.startsWith('Placement.'));
  const bb = body?.bbox;
  const size = bb ? `${(bb[3] - bb[0]).toFixed(1)} × ${(bb[4] - bb[1]).toFixed(1)} × ${(bb[5] - bb[2]).toFixed(1)} mm` : '';
  const order = ['Placement.x', 'Placement.y', 'Placement.z', 'Placement.roll', 'Placement.pitch', 'Placement.yaw'];
  const placeSorted = order.map(k => place.find(([n]) => n === k)).filter(Boolean);
  const swatches = PALETTE.map(c => `<button class="fc-sw-c" data-color="${c}" style="background:${c}" title="${c}"></button>`).join('');
  el.innerHTML = `
    <div class="fc-ihead">${ic(icon)}<input class="fc-name" value="${esc(o.label)}" data-obj="${esc(o.name)}" aria-label="Name"><em>${esc(label)}</em></div>
    ${bb ? `<div class="fc-chips"><span>${size}</span>${body.volume ? `<span>${(body.volume / 1000).toFixed(2)} cm³</span>` : ''}</div>` : ''}
    ${sel.length > 1 ? `<div class="fc-note">${sel.length} objects selected. Union, Cut and Intersect are ready. For Cut the first one tapped is the solid, the second is the cutter.</div>` : ''}
    ${state.errors.find(x => x.name === o.name) ? `<div class="fc-err">${esc(state.errors.find(x => x.name === o.name).error)}</div>` : ''}
    ${dims.length ? `<section><h4>Dimensions</h4>${dims.map(([k, p]) => field(o, k, p)).join('')}</section>` : ''}
    ${placeSorted.length ? `<section><h4>Position &amp; rotation</h4>${placeSorted.map(([k, p]) => field(o, k, p)).join('')}</section>` : ''}
    ${o.shape ? `<section><h4>Colour</h4><div class="fc-swatches">${swatches}</div></section>` : ''}
    <section class="fc-actions"><button data-act="dup">${ic('copy')}Copy</button><button data-act="del" class="danger">${ic('trash')}Delete</button></section>`;
}

async function commit(input) {
  const o = byName(input.dataset.obj);
  if (!o) return;
  if (input.classList.contains('fc-name')) { if (input.value.trim() && input.value !== o.label) await act(() => call('label', { obj: o.name, label: input.value.trim() })); return; }
  if (input.type === 'checkbox') return act(() => call('set', { obj: o.name, prop: input.dataset.prop, value: input.checked }));
  const v = Number(String(input.value).replace(',', '.'));
  if (!Number.isFinite(v)) { renderInspector(); return toast('Enter a number'); }
  const cur = o.props[input.dataset.prop]?.value;
  if (v === cur) return;
  const r = await act(() => call('set', { obj: o.name, prop: input.dataset.prop, value: input.dataset.type === 'App::PropertyInteger' ? Math.round(v) : v }));
  if (!r) renderInspector();
  else if (state.errors.length) toast(state.errors[0].error || 'FreeCAD could not rebuild that', 5000);
}

function bindInspector() {
  const el = $('fc-insp');
  el.addEventListener('change', e => { if (e.target.matches('input[data-obj]')) commit(e.target); });
  el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) e.target.blur(); });
  el.addEventListener('focusin', e => { if (e.target.matches('.fc-num input')) e.target.select(); });
  el.addEventListener('click', async e => {
    const st = e.target.closest('[data-step]'), c = e.target.closest('[data-color]'), a = e.target.closest('[data-act]');
    if (st) {
      const input = st.parentElement.querySelector('input'), t = input.dataset.type, v = Number(input.value) || 0;
      const s = stepOf(v, t) * Number(st.dataset.step);
      input.value = fmt(+(v + s).toFixed(4));
      return commit(input);
    }
    if (c) { const h = c.dataset.color, rgb = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255); return act(() => call('color', { obj: primary().name, color: rgb })); }
    if (a) return a.dataset.act === 'del' ? del() : duplicate();
  });
}

// ---------- sketching ----------
function startSketch() {
  const d = document.createElement('dialog');
  d.className = 'fc-dlg';
  d.innerHTML = `<form method="dialog"><h3>Sketch on which plane?</h3>
    <div class="fc-planes">${[['XY', 'Top (XY)', 'Draw the footprint'], ['XZ', 'Front (XZ)', 'Draw the front profile'], ['YZ', 'Right (YZ)', 'Draw the side profile']].map(([p, t, s]) => `<button value="${p}" class="${p === sketchPlane ? 'on' : ''}"><b>${t}</b><span>${s}</span></button>`).join('')}</div>
    <label class="fc-fld"><span>Offset along the plane normal</span><div class="fc-num"><input id="sk-off" inputmode="decimal" value="0"><i>mm</i></div></label>
    <div class="fc-dlg-actions"><button value="">Cancel</button></div></form>`;
  document.body.append(d);
  d.showModal();
  d.addEventListener('close', () => {
    const p = d.returnValue; const off = Number(d.querySelector('#sk-off').value) || 0;
    d.remove();
    if (!PLANES[p]) return;
    sketchPlane = p; setSel([]);
    sk.start(p, off); sk.setTool(tool); sketchBar();
    $('fc-sketchbar').hidden = false; updateToolbar();
  });
}

let skMode = 'pad', skLen = 10;
function sketchBar() {
  const bar = $('fc-sketchbar');
  if (!sk.active) { bar.hidden = true; return; }
  const t = (id, icon, label) => `<button data-tool="${id}" class="${tool === id ? 'on' : ''}">${ic(icon)}<span>${label}</span></button>`;
  bar.hidden = false;
  bar.innerHTML = `<div class="fc-skrow">
    <div class="fc-seg">${t('rect', 'rect', 'Rectangle')}${t('circle', 'circle', 'Circle')}${t('poly', 'poly', 'Polygon')}</div>
    ${tool === 'poly' ? `<button data-a="close" ${sk.count || 1 ? '' : 'disabled'}>${ic('check')}<span>Close shape</span></button>` : ''}
    <label class="fc-snap">Snap <select id="sk-snap">${[1, 2, 5, 10].map(s => `<option${s === (sk._snap || 5) ? ' selected' : ''}>${s}</option>`).join('')}</select></label>
    <button data-a="undo">${ic('undo')}<span>Undo</span></button><button data-a="clear">${ic('trash')}<span>Clear</span></button></div>
  <div class="fc-skrow">
    <div class="fc-seg">${[['pad', 'Pad'], ['pocket', 'Pocket'], ['revolve', 'Revolve'], ['none', 'Sketch only']].map(([m, l]) => `<button data-mode="${m}" class="${skMode === m ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${skMode === 'pad' || skMode === 'pocket' ? `<label class="fc-snap">Length <input id="sk-len" inputmode="decimal" value="${skLen}" size="4"> mm</label>` : ''}
    <span class="sp"></span><span class="muted">${sk.count} shape${sk.count === 1 ? '' : 's'}</span>
    <button data-a="cancel">${ic('x')}<span>Cancel</span></button><button data-a="done" class="primary" ${sk.count ? '' : 'disabled'}>${ic('check')}<span>Done</span></button></div>`;
}

function bindSketchBar() {
  const bar = $('fc-sketchbar');
  bar.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.tool) { tool = b.dataset.tool; sk.setTool(tool); return sketchBar(); }
    if (b.dataset.mode) { skMode = b.dataset.mode; return sketchBar(); }
    ({ undo: () => sk.undo(), clear: () => sk.clear(), close: () => sk.closePoly(), cancel: () => { sk.stop(); sketchBar(); updateToolbar(); } })[b.dataset.a]?.();
    if (b.dataset.a === 'done') await finishSketch();
  });
  bar.addEventListener('change', e => {
    if (e.target.id === 'sk-snap') { sk._snap = +e.target.value; sk.setSnap(sk._snap); }
    if (e.target.id === 'sk-len') skLen = Number(e.target.value) || 10;
  });
}

async function finishSketch() {
  const ents = sk.entities();
  if (!ents.length) return toast('Draw at least one shape');
  const plane = sk.plane, offset = sk.offset;
  const cut = skMode === 'pocket' ? leafSolids().slice(-1)[0]?.name : undefined;
  if (skMode === 'pocket' && !cut) return toast('There is no solid to cut into. Make a Pad first.');
  const extrude = skMode === 'none' ? undefined : { mode: skMode, length: skLen, cut_from: cut };
  sk.stop(); sketchBar(); updateToolbar();
  const r = await act(() => call('sketch', { plane, offset, entities: ents, extrude }));
  if (r?.created) setSel([r.created[r.created.length - 1]]);
  view.setView('iso');
}

// ---------- projects ----------
async function projectDialog() {
  const list = (await act(() => call('projects')))?.projects || [];
  const d = document.createElement('dialog');
  d.className = 'fc-dlg wide';
  d.innerHTML = `<form method="dialog"><h3>Project</h3>
    <div class="fc-proj-actions">
      <button type="button" data-p="new">${ic('plus')}New</button>
      <button type="button" data-p="save">${ic('download')}Save as…</button>
      <button type="button" data-p="import">${ic('upload')}Import STEP / STL / FCStd…</button></div>
    <h4>Saved on this computer</h4>
    <div class="fc-projlist">${list.length ? list.map(p => `<button type="button" data-open="${esc(p.name)}">${ic('folder')}<b>${esc(p.name)}</b><span>${new Date(p.mtime).toLocaleString()}</span></button>`).join('') : '<p class="muted">No saved projects yet.</p>'}</div>
    <h4>Export the current model</h4>
    <div class="fc-proj-actions"><button type="button" data-x="step">STEP</button><button type="button" data-x="stl">STL</button><button type="button" data-x="fcstd">FreeCAD (.FCStd)</button></div>
    <div class="fc-dlg-actions"><button value="">Close</button></div></form>`;
  document.body.append(d);
  d.showModal();
  d.addEventListener('close', () => d.remove());
  d.onclick = async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const close = () => d.close();
    if (b.dataset.open) { close(); const r = await act(() => call('open', { name: b.dataset.open })); if (r) { lastProject = b.dataset.open; setSel([]); view.fit(); toast('Opened ' + lastProject); } }
    else if (b.dataset.p === 'new') { if (!state.objects.length || confirm('Start a new empty document? Unsaved work in this one is lost.')) { close(); await act(() => call('new')); await act(refresh); setSel([]); lastProject = ''; } }
    else if (b.dataset.p === 'save') { close(); saveProject(true); }
    else if (b.dataset.p === 'import') {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.step,.stp,.iges,.igs,.brep,.stl,.fcstd';
      inp.onchange = async () => { if (inp.files[0]) { close(); await act(() => upload(inp.files[0]), 'Imported ' + inp.files[0].name); view.fit(); } };
      inp.click();
    } else if (b.dataset.x) {
      try { saveFile(new Blob([await download(b.dataset.x)]), `${lastProject || state.doc || 'model'}.${b.dataset.x === 'fcstd' ? 'FCStd' : b.dataset.x}`); } catch (er) { toast(er.message, 6000); }
    }
  };
}

async function saveProject(ask) {
  let name = lastProject;
  if (ask || !name) name = (prompt('Project name', name || 'my-design') || '').trim();
  if (!name) return;
  const r = await act(() => call('save', { name }));
  if (r) { lastProject = r.name; toast(`Saved "${r.name}" on the computer running J3D`); }
}

// ---------- status ----------
function renderStatus() {
  const el = $('fc-status');
  const err = state.errors.length;
  const solids = leafSolids();
  el.innerHTML = `<span class="dot ${busy.n || !state.ready ? 'busy' : err ? 'bad' : 'ok'}"></span><span>${!state.ready ? 'Starting FreeCAD…' : busy.n ? 'FreeCAD working…' : err ? `${err} problem${err > 1 ? 's' : ''}` : 'FreeCAD ready'}</span>
    <span class="muted">${state.objects.length} objects${solids.length ? ' · ' + solids.length + ' solid' + (solids.length > 1 ? 's' : '') : ''}</span>`;
  el.classList.toggle('bad', !!err);
  el.title = err ? state.errors.map(x => `${x.name}: ${x.error}`).join('\n') : '';
  const undo = $('undo'), redo = $('redo');
  if (document.body.dataset.ws === 'cad') { undo.disabled = !state.undo; redo.disabled = !state.redo; }
}

// ---------- header integration ----------
function hookHeader() {
  const inCad = () => document.body.dataset.ws === 'cad';
  const cap = (id, fn) => $(id).addEventListener('click', e => { if (inCad()) { e.stopImmediatePropagation(); e.preventDefault(); fn(); } }, true);
  cap('undo', () => act(() => call('undo')).then(() => setSel(sel)));
  cap('redo', () => act(() => call('redo')).then(() => setSel(sel)));
  cap('load', projectDialog);
  cap('save', () => saveProject(false));
  cap('print', toPrepare);
  addEventListener('keydown', e => {
    if (!inCad() || sk.active && e.key !== 'Escape' || /input|textarea|select/i.test(e.target.tagName)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.stopImmediatePropagation(); act(() => call(e.shiftKey ? 'redo' : 'undo')); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); act(() => call('redo')); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { if (sel.length) { e.preventDefault(); del(); } }
    else if (e.key === 'Escape') { if (sk.active) { sk.stop(); sketchBar(); updateToolbar(); } else setSel([]); }
    else if (e.key === 'f') view.fit(sel.length ? sel : undefined);
  }, true);
}

// ---------- init ----------
let started = false, solidCount = 0;
async function ensure() {
  if (started) return;
  started = true;
  $('fc-status').innerHTML = '<span class="dot busy"></span><span>Starting FreeCAD…</span>';
  await act(refresh);
  if (!state.ready) started = false;
}

export function init(c) {
  ctx = c;
  build();
  bindTree(); bindInspector(); bindSketchBar();
  hookHeader();
  onChange(s => {
    view.sync(s);
    const n = leafSolids().length;
    if (n && !solidCount) requestAnimationFrame(() => view.fit());
    solidCount = n;
    sel = sel.filter(n => byName(n));
    view.select(sel, s);
    renderTree(); updateToolbar(); renderStatus();
    if (!document.activeElement?.closest?.('#fc-insp')) renderInspector();
    copilot.onState?.(s);
  });
  onBusy(renderStatus);
  $('fc-insp').addEventListener('focusout', () => setTimeout(() => { if (!document.activeElement?.closest?.('#fc-insp')) renderInspector(); }, 150));
  renderTree(); renderInspector(); updateToolbar();
  c.onWorkspace = (prev => ws => { prev?.(ws); view.setActive(ws === 'cad'); if (ws === 'cad') { ensure(); view.resize(); renderStatus(); } else if (sk.active) { sk.stop(); sketchBar(); } })(c.onWorkspace);
  view.setActive(document.body.dataset.ws === 'cad');
  if (document.body.dataset.ws === 'cad') ensure();
  window.__fc = { state, call, view, sk, setSel };
}
