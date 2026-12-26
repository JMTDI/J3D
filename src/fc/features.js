// Shell, holes, bolts, text, patterns, mirror, loft and sweep: a small tool panel beside the model. You tap the faces
// in the view while it is open; FreeCAD does the geometry (forge/freecad/j3d_service.py).
import * as THREE from 'three';
import { onChange } from './rpc.js';

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = s => Number(String(s).trim().replace(',', '.'));
const snap = v => Math.round(v * 2) / 2 || 0;
export const SIZES = ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8'];
const KINDS = [['clearance', 'Clearance (screw passes)'], ['tapping', 'Tapping (screw bites in)'], ['counterbore', 'Counterbore (socket head)'], ['countersink', 'Countersink (flat head)'], ['thread', 'Printed thread']];
const SKETCH = 'Sketcher::SketchObject';

export function createFeatures(env) {
  const { stage, view, call, state, byName, leafSolids, toast, setSel, getSel } = env;
  const panel = document.createElement('div');
  panel.className = 'fc-tool';
  panel.hidden = true;
  stage.append(panel);
  const overlay = new THREE.Group();
  view.scene.add(overlay);
  let tool = null, previewTimer = 0, seq = 0;

  // ---------- overlay: picked faces and the preview ----------
  function addMesh(d, color, opacity, onTop) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(d.vertices, 3));
    g.setIndex(d.triangles);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false, depthTest: !onTop, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    m.renderOrder = onTop ? 3 : 2;
    overlay.add(m);
    return m;
  }
  const clear = keep => { for (const m of [...overlay.children]) if (!keep?.(m)) { overlay.remove(m); m.geometry.dispose(); m.material.dispose(); } };
  function drawFaces() {
    clear(m => m.userData.preview);
    for (const f of tool?.faces || []) addMesh(f, 0xf59e0b, 0.45);
  }

  function preview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const t = tool, n = ++seq;
      if (!t?.preview) return;
      const p = t.preview(t.vals);
      let mesh = null, error = '';
      if (p) try { mesh = await call('preview', p); } catch (e) { error = e.message; }
      if (tool !== t || n !== seq) return;
      clear(m => !m.userData.preview);
      if (mesh) addMesh(mesh, t.color || 0xf59e0b, 0.55, true).userData.preview = true;
      panel.querySelector('.fc-terr').textContent = error;
    }, 160);
  }

  // ---------- panel ----------
  function fieldHtml(f) {
    const v = tool.vals[f.k];
    const label = `<span>${esc(f.label)}</span>`;
    if (f.type === 'select') return `<label class="fc-fld">${label}<select data-k="${f.k}">${f.options.map(([o, l]) => `<option value="${esc(o)}"${String(o) === String(v) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    if (f.type === 'seg') return `<div class="fc-fld">${f.label ? label : ''}<div class="fc-seg" data-seg="${f.k}">${f.options.map(([o, l]) => `<button type="button" data-v="${esc(o)}" class="${String(o) === String(v) ? 'on' : ''}">${esc(l)}</button>`).join('')}</div></div>`;
    if (f.type === 'check') return `<label class="fc-fld">${label}<input type="checkbox" class="fc-sw" data-k="${f.k}"${v ? ' checked' : ''}></label>`;
    if (f.type === 'text') return `<label class="fc-fld">${label}<input type="text" class="fc-str" data-k="${f.k}" value="${esc(v)}" placeholder="${esc(f.placeholder || '')}" autocomplete="off"></label>`;
    if (f.type === 'sketches') return `<div class="fc-checks">${f.options.map(([o, l]) => `<label><input type="checkbox" data-many="${f.k}" value="${esc(o)}"${v.includes(o) ? ' checked' : ''}> ${esc(l)}</label>`).join('')}</div>`;
    if (f.type === 'note') return `<p class="fc-tnote">${esc(f.text)}</p>`;
    if (f.type === 'button') return `<button type="button" data-btn="${f.k}">${esc(f.label)}</button>`;
    return `<label class="fc-fld">${label}<div class="fc-num"><input inputmode="decimal" data-k="${f.k}" data-num value="${esc(v)}" autocomplete="off"><i>${esc(f.unit ?? 'mm')}</i></div></label>`;
  }

  function sync() {
    if (!tool) return;
    for (const f of tool.fields) {
      const row = panel.querySelector(`[data-row="${f.k}"]`);
      if (row) row.hidden = f.show ? !f.show(tool.vals) : false;
    }
    const on = panel.querySelector('.fc-ton');
    if (on) on.textContent = tool.on?.() || '';
  }

  function render() {
    panel.innerHTML = `<div class="fc-thead"><b>${esc(tool.title)}</b><button type="button" data-x title="Cancel">✕</button></div>
      <div class="fc-tbody">${tool.pick ? '<p class="fc-ton"></p>' : ''}${tool.fields.map(f => `<div data-row="${f.k}">${fieldHtml(f)}</div>`).join('')}<p class="fc-terr"></p></div>
      <div class="fc-tfoot"><button type="button" data-x>Cancel</button><button type="button" data-ok class="primary">${esc(tool.ok || 'OK')}</button></div>`;
    sync();
  }

  function open(t) {
    close();
    tool = t;
    tool.faces = tool.faces || [];
    panel.hidden = false;
    render();
    drawFaces();
    preview();
    // the model sheet would cover it on a phone
    document.getElementById('fc').dataset.sheet = '';
  }

  function close() {
    if (!tool) return;
    const t = tool;
    tool = null;
    clearTimeout(previewTimer);
    panel.hidden = true;
    panel.innerHTML = '';
    clear();
    t.onClose?.();
  }

  function changed(k) {
    tool.onField?.(k);
    sync();
    preview();
  }

  panel.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || !tool) return;
    if ('x' in b.dataset) return close();
    if ('ok' in b.dataset) return apply();
    const seg = b.closest('[data-seg]');
    if (seg) {
      tool.vals[seg.dataset.seg] = b.dataset.v;
      seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      return changed(seg.dataset.seg);
    }
    if (b.dataset.btn) { tool.press?.(b.dataset.btn); changed(b.dataset.btn); }
  });
  panel.addEventListener('input', e => {
    const t = e.target;
    if (!tool) return;
    if (t.dataset.many) {
      const list = tool.vals[t.dataset.many];
      t.checked ? list.push(t.value) : list.splice(list.indexOf(t.value), 1);
      return changed(t.dataset.many);
    }
    const k = t.dataset.k;
    if (!k) return;
    tool.vals[k] = t.type === 'checkbox' ? t.checked : t.value;
    changed(k);
  });
  panel.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); apply(); }
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  });

  function setValue(k, v) {
    tool.vals[k] = v;
    const el = panel.querySelector(`[data-k="${k}"]`);
    if (el) el.value = v;
  }

  // what to select afterwards: if later features were built on the changed one, the finished solid
  function result(name) {
    for (let o = byName(name); o?.consumed;) {
      const next = o.parents.map(byName).find(p => p?.shape && p.type !== SKETCH && !['hole', 'text'].includes(p.role));
      if (!next) break;
      name = next.name;
      o = next;
    }
    return name;
  }

  let applying = false;
  async function apply() {
    const t = tool;
    if (!t || applying) return;
    for (const f of t.fields) {
      if ((f.type && f.type !== 'num') || (f.show && !f.show(t.vals))) continue;
      if (String(t.vals[f.k]).trim() === '' || !Number.isFinite(num(t.vals[f.k]))) return toast('Enter a number for ' + f.label);
    }
    applying = true;
    panel.querySelector('[data-ok]').disabled = true;
    try {
      const r = await t.apply(t.vals);
      if (tool === t) close();
      if (r?.created?.length) setSel([result(r.created[0])]);
      if (r?.warn) toast(r.warn, 6000);
    } catch (e) {
      if (tool === t) { panel.querySelector('.fc-terr').textContent = e.message; panel.querySelector('[data-ok]').disabled = false; } else toast(e.message, 6000);
    } finally { applying = false; }
  }

  // ---------- face picking ----------
  const solid = o => o && o.shape && !o.consumed && o.visible && o.type !== SKETCH;
  // what a feature goes on when nothing was tapped: the selected solid, else the only one there is
  function target() {
    const p = byName(getSel().at(-1));
    if (solid(p)) return p;
    const list = leafSolids().filter(o => o.role !== 'bolt');
    return list.length === 1 ? list[0] : null;
  }

  const dirName = n => (n ? [['top', 0, 0, 1], ['bottom', 0, 0, -1], ['front', 0, -1, 0], ['back', 0, 1, 0], ['left', -1, 0, 0], ['right', 1, 0, 0]].find(([, x, y, z]) => n[0] * x + n[1] * y + n[2] * z > 0.99)?.[0] || 'angled' : '');
  const faceName = f => `${f.label}, ${dirName(f.n)} face`;

  async function faceAt(params) {
    try {
      const f = await call('face_at', params);
      if (!f.planar) { toast('That face is curved. Pick a flat one.'); return null; }
      f.sig = state.sigs[f.obj];
      return f;
    } catch (e) { toast(e.message, 5000); return null; }
  }

  // For one-face tools (hole, text): the first tap chooses the face, tapping it again moves the position there.
  function setFace(f, atPoint) {
    const same = tool.face && tool.face.obj === f.obj && tool.face.face === f.face;
    tool.face = f;
    tool.faces = [f];
    setValue('x', atPoint || same ? snap(f.u) : 0);
    setValue('y', atPoint || same ? snap(f.v) : 0);
    drawFaces();
    changed('face');
  }

  async function tap(e) {
    if (!tool?.pick) return;
    const t = tool, hit = view.hitAt(e, n => (t.only ? n === t.only : solid(byName(n))));
    if (!hit) return;
    const f = await faceAt({ obj: hit.name, point: hit.point, normal: hit.normal });
    if (f && tool === t) t.pick(f);
  }

  async function facePanel(t, hit, fallback = 'top') {
    open(t);
    const o = !hit && target();
    const f = hit ? await faceAt({ obj: hit.name, point: hit.point, normal: hit.normal }) : o && await faceAt({ obj: o.name, face: fallback }).catch(() => null);
    if (f && tool === t) t.pick(f, !!hit);
  }

  // ---------- the tools ----------
  function hole(hit) {
    const t = {
      title: 'Screw hole', ok: 'Make hole', color: 0xf59e0b,
      vals: { size: 'M3', type: 'clearance', through: true, depth: 10, x: 0, y: 0, bolt: true },
      fields: [
        { k: 'size', label: 'Screw', type: 'select', options: SIZES.map(s => [s, s]) },
        { k: 'type', label: 'Kind', type: 'select', options: KINDS },
        { k: 'through', label: 'Through all', type: 'check' },
        { k: 'depth', label: 'Depth', show: v => !v.through },
        { k: 'x', label: 'X from middle' }, { k: 'y', label: 'Y from middle' },
        { k: 'mid', label: 'Put in the middle', type: 'button' },
        { k: 'bolt', label: 'Also make the matching bolt', type: 'check', show: v => v.type === 'thread' },
        { k: 'tip', type: 'note', text: 'Printed threads work best from M5 up.', show: v => v.type === 'thread' },
      ],
      on: () => (t.face ? `On: ${faceName(t.face)}. Tap it again to move the hole there.` : 'Tap a flat face.'),
      pick: setFace,
      press: () => { setValue('x', 0); setValue('y', 0); },
      preview: v => t.face && { kind: 'hole', obj: t.face.obj, face: t.face.face, size: v.size, type: v.type, through: v.through, depth: num(v.depth), x: num(v.x), y: num(v.y) },
      apply: async v => {
        if (!t.face) throw new Error('Tap a flat face first.');
        const box = state.bodies.get(t.face.obj)?.bbox;
        const thick = box ? Math.abs(t.face.n.reduce((s, n, i) => s + n * (box[i + 3] - box[i]), 0)) : 10;
        const r = await call('hole', { obj: t.face.obj, face: t.face.face, size: v.size, type: v.type, through: v.through, depth: v.through ? null : num(v.depth), x: num(v.x), y: num(v.y) });
        if (v.type === 'thread' && v.bolt) await call('bolt', { size: v.size, length: Math.max(6, Math.round(v.through ? thick : num(v.depth))) });
        return r;
      },
    };
    facePanel(t, hit);
  }

  async function text(hit) {
    let fonts = { fonts: [], default: '' };
    try { fonts = await call('fonts'); } catch (e) { return toast(e.message, 8000); }
    const t = {
      title: 'Text', ok: 'Add text', color: 0x3b82f6,
      vals: { text: '', size: 8, raised: 'no', depth: 0.6, x: 0, y: 0, angle: 0, font: fonts.default },
      fields: [
        { k: 'text', label: 'Text', type: 'text', placeholder: 'Your text' },
        { k: 'raised', type: 'seg', options: [['no', 'Engraved'], ['yes', 'Raised']] },
        { k: 'size', label: 'Letter height' }, { k: 'depth', label: 'Depth' },
        { k: 'x', label: 'X from middle' }, { k: 'y', label: 'Y from middle' },
        { k: 'angle', label: 'Turn', unit: '°' },
        { k: 'font', label: 'Font', type: 'select', options: fonts.fonts.map(f => [f, f]) },
      ],
      on: () => (t.face ? `On: ${faceName(t.face)}. Tap it again to move the text there.` : 'Tap a flat face.'),
      pick: setFace,
      onField: k => {
        if (k === 'raised') setValue('depth', t.vals.raised === 'yes' ? 0.8 : 0.6);
        if (k === 'size') t.sized = true;
        // until a height is typed, shrink the letters to fit the face (about 0.9 of the height wide each)
        else if (!t.sized && t.face?.w) setValue('size', Math.max(3, Math.floor(Math.min(8, t.face.h * 0.5, t.face.w * 0.9 / (0.9 * Math.max(1, t.vals.text.length))))));
      },
      preview: v => t.face && v.text.trim() && args(v),
      apply: async v => {
        if (!t.face) throw new Error('Tap a flat face first.');
        return call('text', args(v));
      },
    };
    const args = v => ({ kind: 'text', obj: t.face.obj, face: t.face.face, text: v.text, size: num(v.size), depth: num(v.depth), raised: v.raised === 'yes', x: num(v.x), y: num(v.y), angle: num(v.angle), font: v.font });
    await facePanel(t, hit);
    if (tool === t && matchMedia('(pointer:fine)').matches) panel.querySelector('[data-k=text]')?.focus();
  }

  // `edit` is an existing shell: its open faces are picked again on the solid it was made from
  function shell(hit, edit) {
    const t = {
      title: edit ? 'Open faces' : 'Shell (hollow)', ok: edit ? 'Change' : 'Hollow it',
      vals: { wall: 2 },
      fields: edit ? [] : [{ k: 'wall', label: 'Wall thickness' }],
      on: () => (t.faces.length ? `Open: ${t.faces.map(f => dirName(f.n)).join(', ')}. Tap faces to add or remove them.` : 'Tap the face(s) to leave open.'),
      pick: f => {
        if (t.faces.length && t.faces[0].obj !== f.obj) t.faces = [];
        const i = t.faces.findIndex(x => x.face === f.face);
        i < 0 ? t.faces.push(f) : t.faces.splice(i, 1);
        drawFaces();
        sync();
      },
      apply: async v => {
        if (!t.faces.length) throw new Error('Tap at least one face to open.');
        const faces = t.faces.map(f => f.face);
        if (edit) { await call('set', { obj: edit.name, prop: 'Faces', value: faces }); return { created: [edit.name] }; }
        return call('shell', { obj: t.faces[0].obj, faces, thickness: num(v.wall) });
      },
    };
    if (!edit) return facePanel(t, hit);
    const { obj: base, value } = edit.props.Faces;
    t.only = base;
    t.onClose = () => { view.hide(null, state); setSel(byName(edit.name) ? [edit.name] : []); };
    setSel([base]);
    view.hide(edit.name, state);
    open(t);
    (async () => {
      for (const face of value) { const f = await faceAt({ obj: base, face }); if (f && tool === t) t.pick(f); }
    })();
  }

  const quickCase = obj => call('shell', { obj, faces: ['top'], thickness: 2 }).then(r => setSel(r.created)).catch(e => toast(e.message, 7000));

  function bolt() {
    open({
      title: 'Printable bolt', ok: 'Make bolt',
      vals: { size: 'M6', head: 'hex', length: 16 },
      fields: [
        { k: 'size', label: 'Size', type: 'select', options: SIZES.map(s => [s, s]) },
        { k: 'head', label: 'Head', type: 'select', options: [['hex', 'Hex'], ['socket', 'Socket (Allen)']] },
        { k: 'length', label: 'Thread length' },
        { k: 'tip', type: 'note', text: 'It matches the "Printed thread" hole. From M5 up prints best.' },
      ],
      apply: v => call('bolt', { size: v.size, head: v.head, length: num(v.length) }),
    });
  }

  // ---------- repeating ----------
  const CUTTERS = ['hole', 'text', 'linear', 'polar', 'mirror'];
  function repeatTarget() {
    let o = byName(getSel().at(-1));
    // a cutter picked in the tree stands for the feature that uses it (a sketch on it doesn't use it)
    const user = () => o.parents.map(byName).find(p => p && p.type !== SKETCH);
    while (o && CUTTERS.includes(o.role) && user()) o = user();
    if (!o) o = target();
    if (!o || o.type === SKETCH || !o.shape) { toast('Select a hole, feature or solid first.'); return null; }
    const feature = o.role === 'feature' || o.type === 'Part::Cut';
    const cutter = feature ? byName(o.children[1]) : null;
    return { o, feature, cutter, box: state.bodies.get((cutter || o).name)?.bbox };
  }
  const whatField = r => (r.feature ? [{ k: 'what', label: 'Repeat', type: 'seg', options: [['feature', r.cutter?.role === 'hole' ? 'The hole' : r.cutter?.role === 'text' ? 'The text' : 'The cut'], ['body', 'Whole part']] }] : []);

  function linear() {
    const r = repeatTarget();
    if (!r) return;
    // "auto" spacing clears the thing itself by 5 mm
    const auto = d => { const i = 'xyz'.indexOf(d), b = r.vals?.what === 'body' ? state.bodies.get(r.o.name)?.bbox : r.box; return b ? Math.ceil(b[i + 3] - b[i] + 5) : 10; };
    const t = {
      title: 'Row / grid', ok: 'Repeat',
      vals: { count: 3, spacing: auto('x'), dir: 'x', count2: 1, spacing2: auto('y'), dir2: 'y', what: r.feature ? 'feature' : 'body' },
      fields: [
        ...whatField(r),
        { k: 'count', label: 'Count', unit: '×' }, { k: 'spacing', label: 'Spacing' },
        { k: 'dir', label: 'Direction', type: 'seg', options: [['x', 'X'], ['y', 'Y'], ['z', 'Z']] },
        { k: 'count2', label: 'Rows', unit: '×' }, { k: 'spacing2', label: 'Row spacing', show: v => num(v.count2) > 1 },
        { k: 'dir2', label: 'Row direction', type: 'seg', options: [['x', 'X'], ['y', 'Y'], ['z', 'Z']], show: v => num(v.count2) > 1 },
        { k: 'tip', type: 'note', text: 'A negative spacing goes the other way.' },
      ],
      onField: k => {
        r.vals = t.vals;
        if (k === 'dir' || k === 'what') setValue('spacing', auto(t.vals.dir));
        if (k === 'dir2' || k === 'what') setValue('spacing2', auto(t.vals.dir2));
      },
      apply: v => call('pattern', { obj: r.o.name, type: 'linear', what: v.what, count: num(v.count), spacing: num(v.spacing), dir: v.dir, count2: num(v.count2), spacing2: num(v.spacing2), dir2: v.dir2 }),
    };
    r.vals = t.vals;
    open(t);
  }

  function polar() {
    const r = repeatTarget();
    if (!r) return;
    open({
      title: 'Circle pattern', ok: 'Repeat',
      vals: { count: 6, angle: 360, own: false, cx: 0, cy: 0, cz: 0, axis: 'z', what: r.feature ? 'feature' : 'body' },
      fields: [
        ...whatField(r),
        { k: 'count', label: 'Count', unit: '×' }, { k: 'angle', label: 'Over angle', unit: '°' },
        { k: 'own', label: 'Choose the centre', type: 'check' },
        { k: 'cx', label: 'Centre X', show: v => v.own }, { k: 'cy', label: 'Centre Y', show: v => v.own }, { k: 'cz', label: 'Centre Z', show: v => v.own },
        { k: 'axis', label: 'Turn around', type: 'seg', options: [['x', 'X'], ['y', 'Y'], ['z', 'Z']], show: v => v.own },
        { k: 'tip', type: 'note', text: 'Without a chosen centre a hole turns around the middle of its face; a whole part makes a ring beside where it is.', show: v => !v.own },
      ],
      apply: v => call('pattern', { obj: r.o.name, type: 'polar', what: v.what, count: num(v.count), angle: num(v.angle), ...(v.own ? { center: [num(v.cx), num(v.cy), num(v.cz)], axis: v.axis } : {}) }),
    });
  }

  function mirror() {
    const r = repeatTarget();
    if (!r) return;
    open({
      title: 'Mirror', ok: 'Mirror',
      vals: { plane: 'yz', where: '', at: 0, keep: true, what: r.feature ? 'feature' : 'body' },
      fields: [
        ...whatField(r),
        { k: 'plane', label: 'Flip', type: 'seg', options: [['yz', 'Left/right'], ['xz', 'Front/back'], ['xy', 'Up/down']] },
        { k: 'where', label: 'Mirror at', type: 'select', options: [['', 'Automatic'], ['center', 'Middle'], ['min', 'Low side'], ['max', 'High side'], ['num', 'A position…']] },
        { k: 'at', label: 'Position', show: v => v.where === 'num' },
        { k: 'keep', label: 'Keep the original', type: 'check' },
      ],
      apply: v => call('mirror', { obj: r.o.name, what: v.what, plane: v.plane, keep: v.keep, at: v.where === 'num' ? num(v.at) : v.where }),
    });
  }

  // ---------- loft and sweep ----------
  const sketches = () => state.objects.filter(o => o.type === SKETCH);
  const picked = () => getSel().filter(n => byName(n)?.type === SKETCH);
  const height = o => { const b = state.bodies.get(o.name)?.bbox; return b ? b[2] + b[5] : 0; };

  function loft() {
    const all = sketches().sort((a, b) => height(a) - height(b));
    if (all.length < 2) return toast('Loft needs two or more sketches at different heights. Draw them first (use the offset when starting a sketch).', 6000);
    open({
      title: 'Loft', ok: 'Loft',
      vals: { list: picked().length >= 2 ? picked() : all.slice(0, 2).map(o => o.name), ruled: false },
      fields: [
        { k: 'tip', type: 'note', text: 'Tick the outlines in order, bottom to top.' },
        { k: 'list', type: 'sketches', options: all.map(o => [o.name, o.label]) },
        { k: 'ruled', label: 'Straight sides', type: 'check' },
      ],
      apply: v => call('loft', { sketches: v.list, ruled: v.ruled }),
    });
  }

  // every end of every edge meets another one
  function closed(o) {
    const ends = new Map();
    for (const e of state.bodies.get(o.name)?.edges || []) {
      for (const p of [e.slice(0, 3), e.slice(-3)]) { const k = p.map(v => v.toFixed(3)).join(); ends.set(k, (ends.get(k) || 0) + 1); }
    }
    return [...ends.values()].every(n => n % 2 === 0);
  }

  function sweep() {
    const all = sketches();
    if (all.length < 2) return toast('Sweep needs two sketches: a closed cross-section and a path line. Draw them first.', 6000);
    // the selected ones first, then: an outline is the cross-section, an open line the path
    const order = [...picked().map(byName), ...all.filter(o => !picked().includes(o.name))];
    const profile = order.find(closed) || order[0];
    const path = order.find(o => o !== profile && !closed(o)) || order.find(o => o !== profile);
    const options = all.map(o => [o.name, o.label]);
    open({
      title: 'Sweep', ok: 'Sweep',
      vals: { profile: profile.name, path: path.name, move: true },
      fields: [
        { k: 'profile', label: 'Cross-section', type: 'select', options },
        { k: 'path', label: 'Path', type: 'select', options },
        { k: 'move', label: 'Move it to the start of the path', type: 'check' },
      ],
      apply: v => call('sweep', { profile: v.profile, path: v.path, move: v.move }),
    });
  }

  onChange(() => {
    // a face that changed or went away (undo, delete, the AI) can't be used any more
    if (tool && !applying && tool.faces.some(f => state.sigs[f.obj] !== f.sig)) close();
  });

  return { hole, text, shell, quickCase, bolt, linear, polar, mirror, loft, sweep, tap, close, get picking() { return !!tool?.pick; }, get open() { return !!tool; } };
}
