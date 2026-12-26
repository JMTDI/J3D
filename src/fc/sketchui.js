// The sketcher's chrome: tool tabs, options, constraint list, dialogs and the commit flow. The drawing itself is in sketch.js.
import { ic } from './icons.js';
import { LABEL, PLANES } from './sketch.js';
import { DATUM, DEG } from './skgeom.js';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = s => { const v = Number(String(s).trim().replace(',', '.')); return String(s).trim() === '' ? NaN : v; };

const DRAW = [
  ['select', 'Select', 'select'], ['point', 'Point', 'sk-point'], ['line', 'Line', 'sk-line'], ['polyline', 'Polyline', 'sk-polyline'],
  ['rect', 'Rectangle', 'rect'], ['crect', 'Centre rect', 'sk-crect'], ['rrect', 'Rounded rect', 'sk-rrect'], ['slot', 'Slot', 'sk-slot'],
  ['circle', 'Circle', 'circle'], ['circle3', '3-point circle', 'sk-circle3'], ['arc', 'Arc', 'sk-arc'], ['arc3', '3-point arc', 'sk-arc3'],
  ['ellipse', 'Ellipse', 'sk-ellipse'], ['earc', 'Elliptic arc', 'sk-earc'], ['bspline', 'B-spline', 'sk-bspline'], ['pspline', 'Closed spline', 'sk-pspline'], ['polygon', 'Polygon', 'poly'],
];
const CONSTRAIN = [
  ['coincident', 'Coincident', '●', 'Make points meet, or put a point on a curve'], ['pointon', 'On object', '◎', 'Keep a point on a curve'],
  ['horizontal', 'Horizontal', '―', 'Make lines horizontal'], ['vertical', 'Vertical', '│', 'Make lines vertical'],
  ['parallel', 'Parallel', '∥', 'Make lines parallel'], ['perpendicular', 'Perpendicular', '⊥', 'Make two lines square to each other'],
  ['tangent', 'Tangent', '⌒', 'Make curves touch smoothly'], ['equal', 'Equal', '＝', 'Make lines, or circles and arcs, the same size'],
  ['symmetric', 'Symmetric', '⇋', 'Mirror two points about a line or point'], ['block', 'Block', '■', 'Lock a curve so it cannot change'],
  ['lock', 'Lock', '⌖', 'Pin points at their position'],
  null,
  ['dimension', 'Dimension', '↔', 'Smart dimension: length, distance, radius or angle from the selection'], ['dx', 'Horizontal', 'X↔', 'Horizontal distance'], ['dy', 'Vertical', 'Y↕', 'Vertical distance'],
  ['radius', 'Radius', 'R', 'Radius of a circle or arc'], ['diameter', 'Diameter', 'Ø', 'Diameter of a circle or arc'], ['angle', 'Angle', '∠', 'Angle between lines, or of an arc'],
];
const MODIFY = [
  { k: 'fillet', l: 'Fillet', i: 'fillet', tap: true }, { k: 'chamfer', l: 'Chamfer', i: 'chamfer', tap: true }, { k: 'trim', l: 'Trim', i: 'sk-trim', tap: true },
  { k: 'split', l: 'Split', i: 'sk-split', tap: true }, { k: 'extend', l: 'Extend', i: 'sk-extend', tap: true }, { k: 'mirror', l: 'Mirror', i: 'mirror', tap: true },
  null,
  { k: 'copy', l: 'Copy', i: 'copy' }, { k: 'array', l: 'Array', i: 'sk-array' }, { k: 'rotate', l: 'Rotate copy', i: 'revolve' },
  null,
  { k: 'external', l: 'External', i: 'link' }, { k: 'carbon', l: 'Carbon copy', i: 'sk-carbon' }, { k: 'constr', l: 'Construction', i: 'sk-constr' },
  { k: 'nurbs', l: 'To B-spline', i: 'sk-bspline' }, { k: 'degup', l: 'Degree +', i: 'plus' }, { k: 'degdn', l: 'Degree −', i: 'minus' },
  null,
  { k: 'validate', l: 'Validate', i: 'check' }, { k: 'redundant', l: 'Remove redundant', i: 'x' }, { k: 'delete', l: 'Delete', i: 'trash' },
];

export function createSketchUI(env) {
  const { bar, stage, toast, view, call, state, byName, leafSolids, onCommit } = env;
  let sk = null, tab = 'draw', drawer = false, dirty = false;
  const drawerEl = document.createElement('div');
  drawerEl.className = 'sk-drawer';
  drawerEl.hidden = true;
  stage.append(drawerEl);

  // ---------- dialogs ----------
  function dialog(html, onOpen) {
    return new Promise(res => {
      const d = document.createElement('dialog');
      d.className = 'fc-dlg';
      d.innerHTML = html;
      document.body.append(d);
      d.showModal();
      d.querySelectorAll('[data-cancel]').forEach(b => b.addEventListener('click', () => d.close('')));
      onOpen?.(d);
      d.addEventListener('close', () => { const v = d.returnValue; res({ v, d }); setTimeout(() => d.remove(), 0); });
    });
  }

  async function ask({ title, value, unit }) {
    const { v, d } = await dialog(`<form method="dialog"><h3>${esc(title)}</h3>
      <label class="fc-fld"><span>Value</span><div class="fc-num"><input id="ask-v" inputmode="decimal" value="${esc(value ?? '')}" autocomplete="off"><i>${esc(unit || '')}</i></div></label>
      <div class="fc-dlg-actions"><button type="button" data-cancel>Cancel</button><button value="ok" class="primary">OK</button></div></form>`,
    d => { const i = d.querySelector('#ask-v'); i.focus(); i.select(); });
    return v === 'ok' ? num(d.querySelector('#ask-v').value) : null;
  }

  async function form(title, fields) {
    const { v, d } = await dialog(`<form method="dialog"><h3>${esc(title)}</h3>
      ${fields.map(f => `<label class="fc-fld"><span>${esc(f.label)}</span><div class="fc-num"><input data-k="${f.k}" inputmode="decimal" value="${f.value}" autocomplete="off"><i>${esc(f.unit || '')}</i></div></label>`).join('')}
      <div class="fc-dlg-actions"><button type="button" data-cancel>Cancel</button><button value="ok" class="primary">OK</button></div></form>`,
    d => d.querySelector('input').focus());
    if (v !== 'ok') return null;
    const out = {};
    for (const f of fields) {
      const x = num(d.querySelector(`[data-k="${f.k}"]`).value);
      if (!Number.isFinite(x)) { toast('Enter a number for ' + f.label); return null; }
      out[f.k] = f.int ? Math.max(1, Math.round(x)) : x;
    }
    return out;
  }

  const hooks = {
    onChange: () => render(),
    onHud: (t, e) => { const h = document.getElementById('fc-hud'); h.textContent = t; h.hidden = !t; if (e) { const r = stage.getBoundingClientRect(); h.style.left = e.clientX - r.left + 16 + 'px'; h.style.top = e.clientY - r.top - 34 + 'px'; } },
    toast, ask, form,
  };

  // ---------- starting a sketch ----------
  const nameOfNormal = n => {
    const a = [[0, 0, 1, 'top'], [0, 0, -1, 'bottom'], [1, 0, 0, 'right'], [-1, 0, 0, 'left'], [0, -1, 0, 'front'], [0, 1, 0, 'back']].find(([x, y, z]) => n[0] * x + n[1] * y + n[2] * z > 0.98);
    return a ? a[3] : 'angled';
  };

  async function begin(from) {
    picked = from;
    const faces = (await call('faces').catch(() => ({ faces: [] }))).faces || [];
    const { v, d } = await dialog(`<form method="dialog"><h3>Sketch on…</h3>
      <div class="fc-planes">${[['XY', 'Top (XY)', 'Draw the footprint'], ['XZ', 'Front (XZ)', 'Draw the front profile'], ['YZ', 'Right (YZ)', 'Draw the side profile']].map(([p, t, s]) => `<button value="${p}"><b>${t}</b><span>${s}</span></button>`).join('')}</div>
      <label class="fc-fld"><span>Offset along the plane normal</span><div class="fc-num"><input id="sk-off" inputmode="decimal" value="0"><i>mm</i></div></label>
      ${faces.length ? `<h4>Or on a flat face of a solid</h4><div class="sk-faces">${faces.map((f, i) => `<button value="face${i}"><b>${esc(f.label)}</b><span>${nameOfNormal(f.n)} face · ${Math.round(f.area)} mm²</span></button>`).join('')}</div>` : ''}
      <div class="fc-dlg-actions"><button type="button" data-cancel>Cancel</button></div></form>`,
    // Enter in the offset field would otherwise press the first plane's button
    d => { d.querySelector('#sk-off').onkeydown = e => { if (e.key === 'Enter') e.preventDefault(); }; });
    const off = num(d.querySelector('#sk-off').value) || 0;
    if (PLANES[v]) { await sk.start({ plane: v, offset: off }); }
    else if (v?.startsWith('face')) { const f = faces[+v.slice(4)]; await sk.start({ attach: { obj: f.obj, face: f.face } }); }
    else return false;
    tab = 'draw'; drawer = false;
    open();
    return true;
  }

  async function edit(name) {
    let r;
    try { r = await call('sketch_load', { sketch: name }); } catch (e) { toast(e.message, 6000); return false; }
    await sk.start({ model: r, name });
    view.hide(name, state);
    tab = 'draw'; drawer = false;
    open();
    return true;
  }

  function open() { bar.hidden = false; render(true); env.updateToolbar(); }
  function close() { view.hide(null, state); drawer = false; drawerEl.hidden = true; bar.hidden = true; env.updateToolbar(); }

  async function cancel() {
    if ((sk.name ? sk.canUndo : sk.count) && !confirm(sk.name ? 'Discard your changes to this sketch?' : 'Discard this sketch?')) return;
    sk.stop(); close();
  }

  // ---------- finishing ----------
  let saving = false, picked;
  // the sketcher only closes once FreeCAD has taken the sketch, so a refused save loses nothing
  async function commit(params, editing) {
    saving = true;
    try {
      const r = await call('sketch', params);
      sk.stop(); close();
      onCommit(r, editing);
    } catch (e) { toast(e.message, 6000); } finally { saving = false; }
  }

  async function done() {
    if (saving) return;
    if (!sk.count) return toast('Draw at least one shape first.');
    if (!sk.status.ok) toast('The sketch has conflicting constraints. It will still be saved.', 4000);
    if (sk.name) return commit({ model: sk.result(), name: sk.name }, true);
    const pick = await extrudeDialog(null, true, { on: sk.result().attach?.obj, picked });
    if (!pick) return;
    return commit({ model: sk.result(), extrude: pick.extrude }, false);
  }

  // the solid a pocket goes into: the one the sketch is on (as it is now), else the selected one, else the last made
  function pocketTarget({ on, picked }) {
    let o = byName(on);
    while (o?.consumed) o = o.parents.map(byName).find(p => p?.shape && p.type !== 'Sketcher::SketchObject' && !['hole', 'text'].includes(p.role));
    if (o?.shape && o.type !== 'Sketcher::SketchObject') return o.name;
    const list = leafSolids().filter(s => s.role !== 'bolt');
    return (list.find(s => s.name === picked) || list.at(-1))?.name;
  }

  // Pad / pocket / revolve options. With `withNone` there is also a "Sketch only" choice.
  async function extrudeDialog(mode, withNone, near = {}) {
    const modes = [['pad', 'Pad'], ['pocket', 'Pocket'], ['revolve', 'Revolve'], ...(withNone ? [['none', 'Sketch only']] : [])];
    let cur = mode || 'pad';
    const { v, d } = await dialog(`<form method="dialog"><h3>${withNone ? 'Finish the sketch' : 'Extrude the sketch'}</h3>
      <div class="fc-seg" id="ex-modes">${modes.map(([m, l]) => `<button type="button" data-m="${m}" class="${m === cur ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div id="ex-len"><label class="fc-fld"><span>Length</span><div class="fc-num"><input id="ex-l" inputmode="decimal" value="${cur === 'pocket' ? 5 : 10}"><i>mm</i></div></label>
        <label class="fc-fld"><span>Both directions (symmetric)</span><input type="checkbox" class="fc-sw" id="ex-sym"></label>
        <label class="fc-fld"><span>Flip direction</span><input type="checkbox" class="fc-sw" id="ex-flip"></label></div>
      <div id="ex-rev"><label class="fc-fld"><span>Revolve around the sketch's</span><div class="fc-seg" id="ex-ax"><button type="button" data-a="x" class="on">X axis</button><button type="button" data-a="y">Y axis</button></div></label>
        <label class="fc-fld"><span>Angle</span><div class="fc-num"><input id="ex-ang" inputmode="decimal" value="360"><i>°</i></div></label></div>
      <div class="fc-dlg-actions"><button type="button" data-cancel>Cancel</button><button value="ok" class="primary">OK</button></div></form>`,
    d => {
      const sync = () => { d.querySelector('#ex-len').hidden = cur === 'revolve' || cur === 'none'; d.querySelector('#ex-rev').hidden = cur !== 'revolve'; };
      sync();
      d.querySelector('#ex-modes').onclick = e => { const b = e.target.closest('button'); if (!b) return; cur = b.dataset.m; d.querySelectorAll('#ex-modes button').forEach(x => x.classList.toggle('on', x === b)); sync(); };
      d.querySelector('#ex-ax').onclick = e => { const b = e.target.closest('button'); if (!b) return; d.querySelectorAll('#ex-ax button').forEach(x => x.classList.toggle('on', x === b)); };
    });
    if (v !== 'ok') return null;
    if (cur === 'none') return { extrude: undefined };
    const q = s => d.querySelector(s);
    let cut;
    if (cur === 'pocket') { cut = pocketTarget(near); if (!cut) { toast('There is no solid to cut into. Make a Pad first.'); return null; } }
    const ex = { mode: cur, cut_from: cut };
    if (cur === 'revolve') { ex.axis_local = q('#ex-ax .on').dataset.a === 'x' ? [1, 0, 0] : [0, 1, 0]; ex.angle = num(q('#ex-ang').value) || 360; }
    else { ex.length = num(q('#ex-l').value) || 10; ex.symmetric = q('#ex-sym').checked; ex.flip = q('#ex-flip').checked; }
    return { extrude: ex };
  }

  // ---------- external geometry ----------
  async function external() {
    // what is built from the sketch being edited can't also be a reference for it
    const dependent = new Set();
    const todo = sk.name ? [sk.name] : [];
    while (todo.length) for (const n of byName(todo.pop())?.parents || []) if (!dependent.has(n)) { dependent.add(n); todo.push(n); }
    const objs = state.objects.filter(o => o.shape && !o.consumed && o.type !== 'Sketcher::SketchObject' && !dependent.has(o.name));
    const sketches = state.objects.filter(o => o.type === 'Sketcher::SketchObject' && o.name !== sk.name);
    let faces = [];
    try { faces = (await call('faces')).faces.filter(f => !dependent.has(f.obj)); } catch { /* the object list is enough */ }
    if (!objs.length && !faces.length && !sketches.length) return toast('There is nothing in the document to reference yet.');
    const { v } = await dialog(`<form method="dialog"><h3>Reference geometry</h3><p class="muted">Edges of other objects become pink reference curves you can constrain to. They follow the object if it changes.</p>
      ${faces.length ? `<h4>Edges of a flat face</h4><div class="sk-faces">${faces.map((f, i) => `<button value="face${i}"><b>${esc(f.label)}</b><span>${f.face} · ${Math.round(f.area)} mm²</span></button>`).join('')}</div>` : ''}
      ${objs.length ? `<h4>All edges of a solid</h4><div class="sk-faces">${objs.map(o => `<button value="obj:${esc(o.name)}"><b>${esc(o.label)}</b><span>every edge</span></button>`).join('')}</div>` : ''}
      <div class="fc-dlg-actions"><button type="button" data-cancel>Cancel</button></div></form>`);
    if (v?.startsWith('face')) { const f = faces[+v.slice(4)]; return sk.addExternal({ obj: f.obj, face: f.face }); }
    if (v?.startsWith('obj:')) return sk.addExternal({ obj: v.slice(4) });
  }

  async function carbon() {
    const list = state.objects.filter(o => o.type === 'Sketcher::SketchObject' && o.name !== sk.name);
    if (!list.length) return toast('There is no other sketch to copy from.');
    const { v } = await dialog(`<form method="dialog"><h3>Copy geometry from a sketch</h3><div class="sk-faces">${list.map(o => `<button value="${esc(o.name)}"><b>${esc(o.label)}</b><span>${esc(o.name)}</span></button>`).join('')}</div>
      <div class="fc-dlg-actions"><button type="button" data-cancel>Cancel</button></div></form>`);
    if (v) return sk.runOp({ op: 'carbon', obj: v }, 'Copied the sketch geometry');
  }

  // ---------- actions ----------
  const ACT = {
    copy: () => sk.copies('copy'), array: () => sk.copies('array'), rotate: () => sk.copies('rotate'), external, carbon, constr: () => sk.toggleConstruction(),
    validate: () => sk.runOp({ op: 'validate' }, 'Added the missing coincident, horizontal, vertical and equal constraints'),
    redundant: () => sk.removeRedundant(), delete: () => sk.deleteSel(),
    nurbs: () => { const ids = sk.geoSel(); if (!ids.length) return toast('Select a line, arc, circle or ellipse to convert.'); return sk.runOp({ op: 'nurbs', g: ids[0] }, 'Converted to a B-spline'); },
    degup: () => { const i = sk.bsplineSel()[0]; if (i === undefined) return toast('Select a B-spline first.'); return sk.runOp({ op: 'degree', g: i, by: 1 }); },
    degdn: () => { const i = sk.bsplineSel()[0]; if (i === undefined) return toast('Select a B-spline first.'); return sk.runOp({ op: 'degree', g: i, by: -1 }); },
  };

  // ---------- rendering ----------
  const tabBtn = (k, l) => `<button data-tab="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`;
  const tb = (k, l, icon, extra = '') => `<button class="sk-t${extra}" data-tool="${k}" title="${esc(l)}">${icon}<span>${esc(l)}</span></button>`;
  const glyph = g => `<i class="sk-g">${g}</i>`;

  function toolsRow() {
    const o = sk.opts;
    if (tab === 'draw') return DRAW.map(([k, l, i]) => tb(k, l, ic(i), sk.tool === k ? ' on' : '')).join('');
    if (tab === 'constrain') return CONSTRAIN.map(c => c ? `<button class="sk-t${sk.can(c[0]).ok ? '' : ' dis'}" data-con="${c[0]}" title="${esc(c[3])}">${glyph(c[2])}<span>${c[1]}</span></button>` : '<em class="sk-sep"></em>').join('');
    return MODIFY.map(m => m ? (m.tap ? tb(m.k, m.l, ic(m.i), sk.tool === m.k ? ' on' : '') : `<button class="sk-t" data-act="${m.k}" title="${esc(m.l)}">${ic(m.i)}<span>${m.l}</span></button>`) : '<em class="sk-sep"></em>').join('');
  }

  function optsRow() {
    const o = sk.opts, t = sk.tool, parts = [];
    const tog = (k, l, on) => `<button class="sk-o${on ? ' on' : ''}" data-opt="${k}">${l}</button>`;
    if (tab === 'draw') {
      parts.push(tog('construction', 'Construction', o.construction), tog('auto', 'Auto-constrain', o.auto));
      parts.push(`<label class="fc-snap">Grid <select data-sel="grid">${[0, 1, 2, 5, 10, 20].map(s => `<option value="${s}"${s === o.grid ? ' selected' : ''}>${s ? s + ' mm' : 'Off'}</option>`).join('')}</select></label>`);
      if (t === 'polygon') parts.push(`<label class="fc-snap">Sides <input data-num="sides" inputmode="numeric" value="${o.sides}" size="2"></label>`);
      if (t === 'rrect' || t === 'slot') parts.push(`<label class="fc-snap">Radius <input data-num="r" inputmode="decimal" value="${o.r}" size="4"> mm</label>`);
      if (t === 'arc') parts.push(tog('cw', o.cw ? 'Clockwise' : 'Anticlockwise', false));
      if (['polyline', 'bspline', 'pspline'].includes(t)) {
        parts.push(`<button class="sk-o primary" data-a="finish" ${sk.drafting ? '' : 'disabled'}>${ic('check')}Finish</button>`);
        if (t === 'polyline') parts.push(`<button class="sk-o" data-a="close" ${sk.drafting ? '' : 'disabled'}>Close shape</button>`);
      }
    } else if (tab === 'modify' && (t === 'fillet' || t === 'chamfer')) parts.push(`<label class="fc-snap">Size <input data-num="r" inputmode="decimal" value="${o.r}" size="4"> mm</label>`);
    return parts.join('');
  }

  function statusChip() {
    const s = sk.status;
    if (sk.busy) return '<span class="sk-chip busy">Solving…</span>';
    if (s.st === 'failed') return `<span class="sk-chip bad">Cannot solve${s.conflicting?.length ? ` · ${s.conflicting.length} conflicting` : ''}</span>`;
    if (s.redundant?.length) return `<span class="sk-chip bad">${s.redundant.length} redundant</span><button class="sk-fix" data-a="redundant">Remove</button>`;
    if (!sk.count) return '<span class="sk-chip">Empty</span>';
    if (s.fully) return '<span class="sk-chip ok">Fully constrained</span>';
    return `<span class="sk-chip">${s.dof} degree${s.dof === 1 ? '' : 's'} of freedom</span>`;
  }

  function render(force) {
    if (!sk?.active || bar.hidden) return;
    if (!force && bar.contains(document.activeElement) && /input|select/i.test(document.activeElement.tagName)) { dirty = true; return; }
    dirty = false;
    const row = bar.querySelector('.sk-tools'), sx = row ? row.scrollLeft : 0;
    bar.innerHTML = `
      <div class="sk-top">
        <button class="sk-x" data-a="cancel" title="Discard">${ic('x')}</button>
        <b class="sk-name">${esc(sk.name ? 'Editing ' + (byName(sk.name)?.label || sk.name) : 'New sketch')}</b>
        <div class="fc-seg sk-tabs">${tabBtn('draw', 'Draw')}${tabBtn('constrain', 'Constrain')}${tabBtn('modify', 'Modify')}</div>
        <span class="sp"></span>${statusChip()}
        <button class="sk-ico" data-a="undo" ${sk.canUndo ? '' : 'disabled'} title="Undo">${ic('undo')}</button>
        <button class="sk-ico" data-a="redo" ${sk.canRedo ? '' : 'disabled'} title="Redo">${ic('redo')}</button>
        <button class="sk-o${drawer ? ' on' : ''}" data-a="drawer">Constraints <em>${sk.model.constraints.filter(c => !c.t.startsWith('InternalAlignment')).length}</em></button>
        <button class="primary sk-done" data-a="done">${ic('check')}<span>Done</span></button>
      </div>
      <div class="sk-tools">${toolsRow()}</div>
      ${optsRow() ? `<div class="sk-opts">${optsRow()}</div>` : ''}
      <div class="sk-hint">${esc(tab === 'constrain' ? constraintHint() : sk.hint)}</div>`;
    const r2 = bar.querySelector('.sk-tools');
    if (r2) r2.scrollLeft = sx;
    renderDrawer();
  }

  function constraintHint() {
    const n = sk.sel.length;
    return n ? `${n} selected. Tap a constraint to apply it.` : 'Tap points, lines or circles to select them, then tap a constraint. Tap a dimension on the sketch to change its value.';
  }

  function renderDrawer() {
    drawerEl.hidden = !drawer;
    if (!drawer) return;
    if (drawerEl.contains(document.activeElement) && /input/i.test(document.activeElement.tagName)) return;
    const st = drawerEl.scrollTop;
    const rows = sk.model.constraints.map((c, i) => ({ c, i })).filter(({ c }) => !c.t.startsWith('InternalAlignment'));
    const bad = new Set(sk.status.bad);
    drawerEl.innerHTML = `<div class="sk-dh"><b>Constraints</b><span class="sp"></span><button class="sk-ico" data-a="drawer" title="Close">${ic('x')}</button></div>
      ${rows.length ? rows.map(({ c, i }) => {
    const datum = DATUM.has(c.t), selected = sk.sel.some(s => s.c === i);
    const v = datum ? (c.t === 'Angle' ? c.v / DEG : c.v) : null;
    return `<div class="sk-row${selected ? ' sel' : ''}${bad.has(i) ? ' bad' : ''}" data-i="${i}">
        <span class="sk-rl">${esc(LABEL[c.t] || c.t)}</span>
        ${datum ? `<input class="sk-rv" data-val="${i}" inputmode="decimal" value="${Math.round(v * 1000) / 1000}"><i>${c.t === 'Angle' ? '°' : 'mm'}</i>
          <input class="sk-rn" data-name="${i}" placeholder="name" value="${esc(c.n || '')}">
          <button class="sk-ico${c.d ? '' : ' on'}" data-ref="${i}" title="${c.d ? 'Make this a reference (measured, not driving)' : 'Make this driving'}">${c.d ? '🔒' : '👁'}</button>` : '<span class="sp"></span>'}
        <button class="sk-ico" data-del="${i}" title="Delete">${ic('trash')}</button></div>`;
  }).join('') : '<p class="muted pad">No constraints yet. Draw shapes with auto-constrain on, or use the Constrain tab.</p>'}`;
    drawerEl.scrollTop = st;
  }

  // ---------- events ----------
  bar.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !sk) return;
    if (b.dataset.tab) { tab = b.dataset.tab; if (sk.tool !== 'select') sk.setTool('select'); render(true); bar.querySelector('.sk-tools').scrollLeft = 0; return; }
    if (b.dataset.tool) { const k = b.dataset.tool; sk.setTool(sk.tool === k && k !== 'select' ? 'select' : k); return; }
    if (b.dataset.con) return sk.constrain(b.dataset.con);
    if (b.dataset.act) return ACT[b.dataset.act]?.();
    if (b.dataset.opt) { const k = b.dataset.opt; return sk.setOpt(k, !sk.opts[k]); }
    const a = b.dataset.a;
    if (a === 'cancel') return cancel();
    if (a === 'done') return done();
    if (a === 'undo') return sk.undo();
    if (a === 'redo') return sk.redo();
    if (a === 'finish') return sk.finishDraft();
    if (a === 'close') return sk.closeDraft();
    if (a === 'redundant') return sk.removeRedundant();
    if (a === 'drawer') { drawer = !drawer; return render(true); }
  });
  bar.addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.sel === 'grid') sk.setOpt('grid', Number(t.value));
    if (t.dataset.num) { const v = num(t.value); if (Number.isFinite(v) && v > 0) sk.setOpt(t.dataset.num, t.dataset.num === 'sides' ? Math.min(32, Math.max(3, Math.round(v))) : v); else render(true); }
  });
  bar.addEventListener('focusout', () => setTimeout(() => { if (dirty) render(true); }, 120));
  bar.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) e.target.blur(); });

  drawerEl.addEventListener('click', e => {
    const b = e.target.closest('button'), row = e.target.closest('.sk-row');
    if (b?.dataset.a === 'drawer') { drawer = false; return render(true); }
    if (b?.dataset.del) return sk.removeConstraint(+b.dataset.del);
    if (b?.dataset.ref) { const c = sk.model.constraints[+b.dataset.ref]; return sk.setConstraint(+b.dataset.ref, { d: !c.d }, 'That change'); }
    if (row && !e.target.closest('input')) { const i = +row.dataset.i; sk.sel.some(s => s.c === i) ? sk.clearSel() : (sk.clearSel(), sk.sel.push({ c: i }), hooks.onChange()); }
  });
  drawerEl.addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.val) { const v = num(t.value), c = sk.model.constraints[+t.dataset.val]; if (!Number.isFinite(v)) return render(true); sk.setConstraint(+t.dataset.val, { v: c.t === 'Angle' ? v * DEG : v }, 'That value'); }
    if (t.dataset.name) sk.setConstraint(+t.dataset.name, { n: t.value.trim().replace(/[^A-Za-z0-9_]/g, '_') }, 'That name');
  });
  drawerEl.addEventListener('focusout', () => setTimeout(() => { if (!drawerEl.contains(document.activeElement)) renderDrawer(); }, 120));

  function key(e) {
    if (!sk?.active || e.target.closest?.('dialog,input,textarea,select') || document.querySelector('dialog[open]')) return false;
    const mod = e.ctrlKey || e.metaKey, k = e.key;
    if (mod && k.toLowerCase() === 'z') { e.shiftKey ? sk.redo() : sk.undo(); return true; }
    if (mod && k.toLowerCase() === 'y') { sk.redo(); return true; }
    if (mod && k.toLowerCase() === 'a') { sk.selectAll(); return true; }
    if (k === 'Escape') { if (!sk.cancelDraft()) { if (sk.tool !== 'select') sk.setTool('select'); else if (sk.sel.length) sk.clearSel(); else cancel(); } return true; }
    if (k === 'Delete' || k === 'Backspace') { sk.deleteSel(); return true; }
    if (k === 'Enter' && sk.drafting) { sk.finishDraft(); return true; }
    return false;
  }

  return { hooks, bind(s) { sk = s; }, begin, edit, done, cancel, key, extrudeDialog, render: () => render(true) };
}
