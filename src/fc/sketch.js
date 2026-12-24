// The sketch engine: a 2D overlay on the CAD viewport where the user draws, constrains and edits a sketch.
// The sketch is a plain JSON model. Every change is solved by the real FreeCAD Sketcher solver on the server
// ("sketch_solve"), and the solved model is what is drawn. Committing writes it into the document in one undo step.
import { call } from './rpc.js';
import * as G from './skgeom.js';

const { DRAW, DATUM, DEG, TAU, pointOf, pointsOf, geoOf, nearest, poly, anchor, con, shiftCon, plan, makeDim, transformCopy, mirrorAbout, translateBy, rotateBy, symmetryLinks, dist } = G;

const R2 = Math.SQRT1_2;
export const PLANES = {
  XY: { q: [0, 0, 0, 1], frame: o => ({ o: [0, 0, o], x: [1, 0, 0], y: [0, 1, 0], n: [0, 0, 1] }) },
  XZ: { q: [R2, 0, 0, R2], frame: o => ({ o: [0, -o, 0], x: [1, 0, 0], y: [0, 0, 1], n: [0, -1, 0] }) },
  YZ: { q: [0.5, 0.5, 0.5, 0.5], frame: o => ({ o: [o, 0, 0], x: [0, 1, 0], y: [0, 0, 1], n: [1, 0, 0] }) },
};

const COL = { geo: '#eef0fa', fixed: '#46e08a', cons: '#5aa9ff', ext: '#ff6ad5', sel: '#ffb347', hover: '#ffffff', bad: '#ff5a5a', int: '#6f80ab', draft: '#37d67a', dim: '#6fd1ff', ref: '#8ea0c8' };
const GLYPH = { Horizontal: 'H', Vertical: 'V', Parallel: '∥', Perpendicular: '⊥', Tangent: 'T', Equal: '=', PointOnObject: '◎', Symmetric: '⇋', Block: '■' };
export const LABEL = {
  Coincident: 'Coincident', PointOnObject: 'Point on object', Horizontal: 'Horizontal', Vertical: 'Vertical', Parallel: 'Parallel', Perpendicular: 'Perpendicular',
  Tangent: 'Tangent', Equal: 'Equal', Symmetric: 'Symmetric', Block: 'Block', Distance: 'Distance', DistanceX: 'Horizontal distance', DistanceY: 'Vertical distance',
  Angle: 'Angle', Radius: 'Radius', Diameter: 'Diameter', Weight: 'Weight',
};
const HINTS = {
  select: 'Tap to select. Drag a shape to move it. Drag on empty space for a selection box.',
  fillet: 'Tap a corner to round it (the size is in the options).', chamfer: 'Tap a corner to cut it off.', trim: 'Tap the piece of a curve to remove.',
  split: 'Tap a curve where it should be cut in two.', extend: 'Tap a line near the end you want to extend.', mirror: 'Tap the line, axis or point to mirror the selection about.',
};

const strip = g => { const c = { ...g }; delete c.pts; return c; };

export function createSketcher(view, hooks) {
  const { THREE } = view;
  const stage = view.el.parentElement;
  const cv = document.createElement('canvas');
  cv.className = 'fc-skcanvas';
  stage.insertBefore(cv, view.el.nextSibling);
  const g2 = cv.getContext('2d');
  const touch = matchMedia('(pointer: coarse)').matches;

  let on = false, name = null, F = PLANES.XY.frame(0), model = blank(), status = { ok: true, st: 'ok', dof: 0, fully: false, bad: [] };
  let tool = 'select', sel = [], hover = null, draft = null, cursor = null, cursorSnap = null, chips = [], boxSel = null, dragging = null, pend = null;
  let history = [], future = [], ver = 0, seq = 0, chain = Promise.resolve(), hint = HINTS.select, busyN = 0, opBusy = 0;
  const opts = { auto: true, grid: 5, r: 5, sides: 6, cw: false, construction: false };
  const pointers = new Set();
  const proj = new THREE.Vector3();
  const plane = new THREE.Plane(), ray = new THREE.Raycaster(), hitv = new THREE.Vector3();

  function blank() { return { geometry: [], constraints: [], external: [] }; }
  const emit = () => hooks.onChange?.();
  const toast = (m, ms) => hooks.toast?.(m, ms);

  // ---------- projection ----------
  const W = () => cv.clientWidth, H = () => cv.clientHeight;
  function S(u, v) {
    proj.set(F.o[0] + F.x[0] * u + F.y[0] * v, F.o[1] + F.x[1] * u + F.y[1] * v, F.o[2] + F.x[2] * u + F.y[2] * v).project(view.camera);
    return [((proj.x + 1) / 2) * W(), ((1 - proj.y) / 2) * H()];
  }
  const Sp = p => S(p[0], p[1]);
  const ppm = (p = [0, 0]) => { const a = S(p[0], p[1]), b = S(p[0] + 1, p[1]); return Math.hypot(a[0] - b[0], a[1] - b[1]) || 1; };
  function toLocal(e) {
    plane.setFromNormalAndCoplanarPoint(new THREE.Vector3(...F.n), new THREE.Vector3(...F.o));
    const r = view.el.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), view.camera);
    if (!ray.ray.intersectPlane(plane, hitv)) return null;
    const d = [hitv.x - F.o[0], hitv.y - F.o[1], hitv.z - F.o[2]];
    return [d[0] * F.x[0] + d[1] * F.x[1] + d[2] * F.x[2], d[0] * F.y[0] + d[1] * F.y[1] + d[2] * F.y[2]];
  }
  const px = e => { const r = view.el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const tolPx = e => (!e || e.pointerType === 'mouse' ? 9 : 17);

  // ---------- model plumbing ----------
  const payload = () => ({ geometry: model.geometry.map(strip), constraints: model.constraints, external: model.external.map(strip), ...(model.attach ? { attach: model.attach } : { place: model.place }) });
  const snapshot = () => JSON.stringify({ geometry: model.geometry, constraints: model.constraints, external: model.external });
  const restore = s => { const o = JSON.parse(s); model.geometry = o.geometry; model.constraints = o.constraints; model.external = o.external; ver++; sel = []; };
  const pushHistory = () => { history.push(snapshot()); if (history.length > 120) history.shift(); future = []; };
  const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  function apply(r) {
    model.geometry = r.geometry; model.constraints = r.constraints; model.external = r.external || [];
    if (r.frame) F = r.frame;
    const bad = [...new Set([...(r.conflicting || []), ...(r.redundant || []), ...(r.malformed || [])])];
    status = { ok: r.status === 'ok', st: r.status, dof: r.dof, fully: r.fully && r.status === 'ok', bad, conflicting: r.conflicting || [], redundant: r.redundant || [], error: r.error };
    sel = sel.filter(s => (s.c !== undefined ? s.c < model.constraints.length : s.g >= 0 ? s.g < model.geometry.length : s.g >= -2 || -s.g - 3 < model.external.length));
    if (r.bad?.length) toast(`FreeCAD could not use ${r.bad.length} constraint(s), so they were dropped.`, 5000);
  }

  // Solve the current model. Only the newest queued solve runs, so fast edits do not pile up.
  function solve() {
    const my = ++seq;
    busyN++; emit();
    return serial(async () => {
      try {
        if (my !== seq) return null;
        const reqVer = ver, r = await call('sketch_solve', { model: payload() });
        if (reqVer === ver) apply(r);
        return r;
      } catch (e) { toast(e.message, 6000); return { status: 'error' }; } finally { busyN--; emit(); }
    });
  }

  // Change the model and solve it; if FreeCAD says the change is redundant or conflicting, put everything back.
  // repair(r) may trim what was added when FreeCAD finds some of it redundant.
  async function edit(mutate, what, repair) {
    const before = snapshot(), wasOk = status.ok;
    pushHistory(); mutate(); ver++; emit();
    opBusy++;
    try {
      let r = await solve();
      if (repair && r?.status === 'redundant') { repair(r); ver++; r = await solve(); }
      // FreeCAD could not even read the model: whatever was added has to come out again
      if (r?.status === 'error') { history.pop(); restore(before); await solve(); return false; }
      if (r && r.status !== 'ok' && wasOk) {
        const why = r.status === 'redundant' ? 'it is redundant with the existing constraints' : 'it conflicts with the existing constraints';
        history.pop(); restore(before); await solve();
        toast(`${what || 'That change'} was not applied: ${why}.`, 5000);
        return false;
      }
      return !!r;
    } finally { opBusy--; }
  }

  function runOp(op, label) {
    const before = snapshot();
    pushHistory(); ver++;
    opBusy++;
    return serial(async () => {
      busyN++; emit();
      try {
        const r = await call('sketch_solve', { model: payload(), op });
        if (r.error) { history.pop(); restore(before); toast(r.error, 6000); return false; }
        sel = []; ver++; apply(r);
        if (label) toast(label);
        return true;
      } catch (e) { history.pop(); toast(e.message, 6000); return false; } finally { busyN--; emit(); }
    }).then(ok => { opBusy--; if (!ok) solve(); return ok; });
  }

  // ---------- items, hit tests and snapping ----------
  function* allGeo() {
    for (let i = 0; i < model.geometry.length; i++) yield [i, model.geometry[i]];
    for (let k = 0; k < model.external.length; k++) yield [-k - 3, model.external[k]];
  }

  function hitTest(lp, e, only) {
    const tol = tolPx(e), s = px(e);
    if (!only || only === 'chip') {
      for (const c of chips) if (s[0] >= c.x && s[0] <= c.x + c.w && s[1] >= c.y && s[1] <= c.y + c.h) return { kind: 'chip', idx: c.idx };
      if (only === 'chip') return null;
    }
    if (only !== 'curve') {
      let best = null;
      const tryPt = (g, p, q) => { const sq = Sp(q), d = Math.hypot(sq[0] - s[0], sq[1] - s[1]); if (d <= tol && (!best || d < best.d)) best = { kind: 'pt', g, p, d }; };
      for (const [id, g] of allGeo()) for (const p of pointsOf(g)) tryPt(id, p, pointOf(g, p));
      if (!best) tryPt(-1, 1, [0, 0]);
      if (best) return best;
      if (only === 'pt') return null;
    }
    const sc = ppm(lp);
    let curve = null;
    for (const [id, g] of allGeo()) {
      if (g.t === 'point') continue;
      const d = nearest(g, lp).d * sc;
      if (d <= tol && (!curve || d < curve.d)) curve = { kind: 'curve', g: id, p: 0, d };
    }
    if (curve) return curve;
    for (const id of [-1, -2]) { const d = nearest(geoOf(model, id), lp).d * sc; if (d <= tol && (!curve || d < curve.d)) curve = { kind: 'curve', g: id, p: 0, d }; }
    return curve;
  }

  // Snap a local point. Returns { p, snap }; snap says what it landed on, which becomes an automatic constraint.
  function snapPoint(lp, e, o = {}) {
    const tol = tolPx(e), sc = ppm(lp), s = Sp(lp);
    if (opts.auto) {
      let best = null;
      const cand = (q, snap) => { const t = Sp(q), d = Math.hypot(t[0] - s[0], t[1] - s[1]); if (d <= tol && (!best || d < best.d)) best = { d, p: q, snap }; };
      cand([0, 0], { kind: 'pt', g: -1, p: 1, label: 'Origin' });
      for (const [id, g] of allGeo()) {
        if (o.skip?.(id)) continue;
        for (const p of pointsOf(g)) cand(pointOf(g, p), { kind: 'pt', g: id, p, label: p === 3 ? 'Centre' : 'Endpoint' });
      }
      (draft?.pts || []).forEach((q, i) => cand(q, { kind: 'draft', i, label: i ? 'Point' : 'Start' }));
      if (best) return best;
      for (const [id, g] of allGeo()) if (!o.skip?.(id) && g.t === 'line') cand([(g.x1 + g.x2) / 2, (g.y1 + g.y2) / 2], { kind: 'mid', label: 'Midpoint' });
      if (best) return best;
      for (const [id, g] of [...allGeo(), [-1, G.AXH], [-2, G.AXV]]) {
        if (o.skip?.(id) || g.t === 'point') continue;
        const n = nearest(g, lp), d = n.d * sc;
        if (d <= tol && (!best || d < best.d)) best = { d, p: n.q, snap: { kind: 'curve', g: id, label: id === -1 || id === -2 ? 'Axis' : 'On curve' } };
      }
      if (best) return best;
    }
    if (opts.grid > 0) return { p: [Math.round(lp[0] / opts.grid) * opts.grid, Math.round(lp[1] / opts.grid) * opts.grid], snap: { kind: 'grid' } };
    return { p: lp, snap: null };
  }

  // ---------- drawing ----------
  function stepHint() {
    if (!draft) return;
    const d = DRAW[tool];
    hint = d.need === 'multi' ? d.steps[0] : d.steps[Math.min(draft.pts.length, d.steps.length - 1)];
  }
  const ctxOf = extra => ({ snaps: draft?.snaps || [], closed: false, ...extra });

  function placePoint(lp, snap, e) {
    const d = DRAW[tool];
    if (!d || !draft) return;
    const pts = draft.pts;
    if (d.need === 'multi') {
      // checked by position too: a first corner placed on an existing point snaps to that point instead
      if (tool === 'polyline' && pts.length >= 3 && dist(pts[0], lp) * ppm(lp) < tolPx(e) * 0.8) return finishDraft(true);
      const last = pts[pts.length - 1];
      if (last && dist(last, lp) * ppm(lp) < tolPx(e) * 0.8) { if (pts.length >= d.min) finishDraft(false); return; }
      if (tool === 'polyline' && pts.length >= 3 && snap?.kind === 'draft' && snap.i === 0) return finishDraft(true);
      pts.push(lp); draft.snaps.push(snap);
      stepHint(); emit();
      return;
    }
    pts.push(lp); draft.snaps.push(snap);
    if (pts.length < d.need) { stepHint(); emit(); return; }
    finishDraft(false);
  }

  async function finishDraft(closed) {
    if (!draft) return;
    const d = DRAW[tool], pts = draft.pts.slice(), snaps = draft.snaps.slice();
    draft = { pts: [], snaps: [] }; stepHint(); hooks.onHud?.('');
    const built = d.build(pts, { ...opts }, ctxOf({ snaps, closed }));
    if (!built || !built.geo.length) { toast('That shape has no size. Try again.'); emit(); return; }
    await addBuilt(built, snaps);
  }

  async function addBuilt(built, snaps) {
    const base = model.geometry.length;
    const geo = built.geo.map(g => ({ ...g, c: opts.construction ? true : !!g.c }));
    const own = built.con.map(c => shiftCon(c, base));
    const autos = [];
    if (opts.auto && built.map) {
      built.map.forEach((m, i) => {
        const s = snaps[i];
        if (!m || !s) return;
        const ref = [base + m[0], m[1]];
        if (s.kind === 'pt') autos.push(con('Coincident', [ref, [s.g, s.p]]));
        else if (s.kind === 'curve') autos.push(con('PointOnObject', [ref, [s.g, 0]]));
      });
    }
    const before = snapshot();
    pushHistory();
    model.geometry.push(...geo); model.constraints.push(...own, ...autos); ver++; emit();
    const r = await solve();
    if (r && r.status !== 'ok' && autos.length) {
      const o = JSON.parse(before);
      model.geometry = [...o.geometry, ...geo]; model.constraints = [...o.constraints, ...own]; model.external = o.external; ver++;
      await solve();
      toast('Some automatic constraints were skipped because they conflicted.', 4000);
    }
  }

  function previewBuild(lp, snap) {
    const d = DRAW[tool];
    if (!draft || !d) return null;
    const pts = [...draft.pts, lp], snaps = [...draft.snaps, snap];
    if (d.need !== 'multi' ? pts.length !== d.need : pts.length < 2) return null;
    try { return d.build(pts, { ...opts }, ctxOf({ snaps })); } catch { return null; }
  }

  function hudFor(lp) {
    const f = v => String(Math.round(v * 100) / 100);
    const pts = draft?.pts || [];
    if (!pts.length) return `${f(lp[0])}, ${f(lp[1])}`;
    const a = pts[pts.length - 1];
    if (tool === 'rect' || tool === 'rrect') return `${f(Math.abs(lp[0] - pts[0][0]))} × ${f(Math.abs(lp[1] - pts[0][1]))} mm`;
    if (tool === 'circle') return `Ø ${f(dist(pts[0], lp) * 2)} mm`;
    if (tool === 'polygon') return `R ${f(dist(pts[0], lp))} mm`;
    return `${f(dist(a, lp))} mm  ∠ ${f((Math.atan2(lp[1] - a[1], lp[0] - a[0]) / DEG + 360) % 360)}°`;
  }

  // ---------- pointer handling ----------
  const el = view.el;
  const moved = e => pend && Math.hypot(e.clientX - pend.x, e.clientY - pend.y) > (touch ? 9 : 5);

  el.addEventListener('pointerdown', e => {
    // right and middle buttons pan and open the menu; while an operation runs, ids are about to change
    if (!on || (e.pointerType === 'mouse' && e.button !== 0)) return;
    pointers.add(e.pointerId);
    if (pointers.size > 1) { abandonDrag(); boxSel = null; pend = null; return; }
    if (opBusy) return;
    const lp = toLocal(e);
    if (!lp) return;
    pend = { x: e.clientX, y: e.clientY, id: e.pointerId, lp, moved: false };
    if (tool === 'select') {
      pend.hit = hitTest(lp, e);
      pend.drag = !!pend.hit && (pend.hit.kind === 'pt' || pend.hit.kind === 'curve') && pend.hit.g >= 0;
    } else if (DRAW[tool]?.need === 2 && draft && !draft.pts.length) pend.start = snapPoint(lp, e);
    el.setPointerCapture?.(e.pointerId);
  });

  el.addEventListener('pointermove', e => {
    if (!on || pointers.size > 1) return;
    const lp = toLocal(e);
    if (!lp) return;
    if (pend?.id === e.pointerId && moved(e)) pend.moved = true;
    if (tool === 'select') {
      if (pend?.moved && pend.drag && !dragging) beginDrag();
      else if (pend?.moved && !pend.drag && !dragging && pend.hit?.kind !== 'chip' && !boxSel) boxSel = { a: [pend.x - el.getBoundingClientRect().left, pend.y - el.getBoundingClientRect().top], b: px(e) };
      if (dragging) { if (!dragging.ended) moveDrag(lp, e); return; }
      if (boxSel) { boxSel.b = px(e); return; }
      if (e.pointerType === 'mouse') { const h = hitTest(lp, e); hover = h && h.kind !== 'chip' ? h : null; }
      return;
    }
    if (!DRAW[tool]) return;
    const sp = snapPoint(lp, e);
    cursor = sp.p; cursorSnap = sp.snap;
    hooks.onHud?.(hudFor(sp.p), e);
  });

  el.addEventListener('pointerup', e => {
    pointers.delete(e.pointerId);
    if (!on || !pend || pend.id !== e.pointerId) return;
    const p = pend; pend = null;
    const lp = toLocal(e) || p.lp;
    hooks.onHud?.('');
    if (tool === 'select') {
      if (dragging) { if (!dragging.ended) { moveDrag(lp, e); endDrag(); } return; }
      if (boxSel) return finishBox();
      if (!p.moved) tapSelect(lp, e);
      return;
    }
    if (pointers.size) return;
    if (DRAW[tool]) {
      if (p.moved && p.start && !draft.pts.length) {
        placePoint(p.start.p, p.start.snap, e);
        const sp = snapPoint(lp, e);
        if (dist(sp.p, p.start.p) * ppm(lp) > 4) placePoint(sp.p, sp.snap, e);
        return;
      }
      if (p.moved) return;
      const sp = snapPoint(lp, e);
      cursor = sp.p; cursorSnap = sp.snap;
      placePoint(sp.p, sp.snap, e);
    } else if (MODIFY_TAP[tool] && !p.moved) MODIFY_TAP[tool](lp, e);
  });
  el.addEventListener('pointercancel', e => { pointers.delete(e.pointerId); pend = null; abandonDrag(); boxSel = null; });
  // a long press that opened the menu is not also a tap (heard on the window: the menu stops the event there)
  addEventListener('contextmenu', e => { if (e.target === el) pend = null; }, true);
  el.addEventListener('pointerleave', () => { if (!dragging) { hover = null; hooks.onHud?.(''); } });

  const keyOf = i => (i.c !== undefined ? 'c' + i.c : `${i.g}:${i.p || 0}`);
  function toggleSel(it) {
    const i = sel.findIndex(s => keyOf(s) === keyOf(it));
    if (i >= 0) sel.splice(i, 1); else sel.push(it);
    emit();
  }

  function tapSelect(lp, e) {
    const h = hitTest(lp, e);
    if (!h) { if (sel.length) { sel = []; emit(); } return; }
    if (h.kind === 'chip') {
      const c = model.constraints[h.idx];
      if (c && DATUM.has(c.t) && c.d) return editDatum(h.idx);
      return toggleSel({ c: h.idx });
    }
    toggleSel({ g: h.g, p: h.p });
  }

  function finishBox() {
    const b = boxSel; boxSel = null;
    const x0 = Math.min(b.a[0], b.b[0]), x1 = Math.max(b.a[0], b.b[0]), y0 = Math.min(b.a[1], b.b[1]), y1 = Math.max(b.a[1], b.b[1]);
    const inside = q => { const s = Sp(q); return s[0] >= x0 && s[0] <= x1 && s[1] >= y0 && s[1] <= y1; };
    sel = [...allGeo()].filter(([, g]) => { const pts = g.t === 'point' ? [[g.x, g.y]] : poly(g, 16); return pts.length && pts.every(inside); }).map(([id]) => ({ g: id, p: 0 }));
    emit();
  }

  // ---------- dragging geometry through the solver ----------
  function beginDrag() {
    const h = pend.hit, g = model.geometry[h.g];
    let targets;
    if (h.kind === 'pt') targets = [{ g: h.g, p: h.p }];
    else if (g.t === 'line') targets = [{ g: h.g, p: 1 }, { g: h.g, p: 2 }];
    else if (g.t === 'point') targets = [{ g: h.g, p: 1 }];
    else if (g.t === 'bspline') { toast('Drag a control point circle to reshape a B-spline.'); pend.drag = false; return; }
    else targets = [{ g: h.g, p: 3 }];
    for (const t of targets) t.from = pointOf(model.geometry[t.g], t.p);
    // everything already joined to the dragged point moves with it, so snapping to it would only fight the drag
    const linked = new Set([h.g]), joined = new Set([`${h.g}:${h.p}`]);
    for (let grew = true; grew;) {
      grew = false;
      for (const c of model.constraints) {
        if (!['Coincident', 'Tangent', 'Perpendicular'].includes(c.t) || c.r?.length !== 2 || !(c.r[0][1] > 0 && c.r[1][1] > 0)) continue;
        const [a, b] = c.r.map(([g, p]) => `${g}:${p}`);
        if (joined.has(a) === joined.has(b)) continue;
        joined.add(a); joined.add(b); linked.add(c.r[0][0]); linked.add(c.r[1][0]); grew = true;
      }
    }
    dragging = { targets, linked, start: pend.lp, hit: h, snap: null, before: snapshot(), inflight: false, latest: null, moved: false, ended: false };
  }

  // a second finger or a cancelled pointer drops the drag: the shape goes back where it was
  function abandonDrag() {
    if (!dragging) return;
    const { before } = dragging;
    dragging = null;
    restore(before); solve();
  }

  function moveDrag(lp, e) {
    const d = dragging;
    let cur = lp;
    d.snap = null;
    if (d.targets.length === 1 && d.hit.kind === 'pt') {
      const sp = snapPoint(lp, e, { skip: id => d.linked.has(id) });
      cur = sp.p; d.snap = sp.snap;
    }
    const dx = cur[0] - d.start[0], dy = cur[1] - d.start[1];
    d.latest = d.targets.map(t => ({ g: t.g, p: t.p, x: t.from[0] + dx, y: t.from[1] + dy }));
    pumpDrag();
  }

  async function pumpDrag() {
    const d = dragging;
    if (!d || d.inflight || !d.latest) return;
    const drag = d.latest; d.latest = null; d.inflight = true;
    try {
      const r = await call('sketch_solve', { model: payload(), drag });
      if (dragging === d && r.status !== 'failed' && r.geometry) {
        r.geometry.forEach((ng, i) => { if (model.geometry[i]) model.geometry[i] = { ...model.geometry[i], ...ng }; });
        d.moved = true;
      }
    } catch { /* the final solve reports problems */ } finally { d.inflight = false; if (dragging === d && d.latest) pumpDrag(); }
  }

  async function endDrag() {
    const d = dragging;
    d.ended = true;
    // the last position may still be on its way; it has to arrive before the drag is over
    while ((d.inflight || d.latest) && dragging === d) await new Promise(r => setTimeout(r, 15));
    if (dragging !== d) return;
    dragging = null;
    if (!d.moved) { restore(d.before); solve(); return; }
    history.push(d.before); if (history.length > 120) history.shift(); future = [];
    const add = [];
    if (opts.auto && d.snap && d.targets.length === 1) {
      const t = d.targets[0];
      if (d.snap.kind === 'pt' && !(d.snap.g === t.g && d.snap.p === t.p)) add.push(con('Coincident', [[t.g, t.p], [d.snap.g, d.snap.p]]));
      else if (d.snap.kind === 'curve' && d.snap.g !== t.g) add.push(con('PointOnObject', [[t.g, t.p], [d.snap.g, 0]]));
    }
    model.constraints.push(...add); ver++;
    const r = await solve();
    if (add.length && r && r.status !== 'ok') {
      model.constraints = model.constraints.filter(c => !add.includes(c)); ver++;
      toast('That connection conflicts with the constraints.');
      await solve();
    }
  }

  // ---------- constraints ----------
  const can = nameC => { const r = plan(model, sel, nameC); return r.error ? { ok: false, why: r.error } : { ok: true }; };

  async function constrain(nameC) {
    const r = plan(model, sel, nameC);
    if (r.error) { toast(r.error, 4000); return false; }
    let list;
    if (r.add) {
      list = r.add.filter(c => !model.constraints.some(x => x.t === c.t && JSON.stringify(x.r) === JSON.stringify(c.r)));
      if (!list.length) { toast('Already constrained that way.'); return false; }
    } else if (r.dim) {
      const d = r.dim;
      const v = await hooks.ask?.({ title: LABEL[d.t] || d.t, value: d.value, unit: d.unit === 'deg' ? '°' : 'mm' });
      if (v === null || v === undefined || !Number.isFinite(v)) return false;
      if ((d.t === 'Radius' || d.t === 'Diameter' || d.t === 'Distance') && v <= 0) { toast('Enter a value above zero.'); return false; }
      list = [makeDim(d, v)];
    } else return false;
    const ok = await edit(() => model.constraints.push(...list), LABEL[list[0].t] || 'That constraint');
    if (ok) { sel = []; emit(); }
    return ok;
  }

  async function editDatum(idx) {
    const c = model.constraints[idx];
    if (!c) return;
    const deg = c.t === 'Angle';
    const v = await hooks.ask?.({ title: LABEL[c.t], value: Math.round((deg ? c.v / DEG : c.v) * 1000) / 1000, unit: deg ? '°' : 'mm' });
    if (v === null || v === undefined || !Number.isFinite(v)) return;
    await edit(() => { c.v = deg ? v * DEG : v; }, 'That value');
  }
  const setConstraint = (idx, patch, what) => edit(() => Object.assign(model.constraints[idx], patch), what);
  const removeConstraint = idx => edit(() => { model.constraints.splice(idx, 1); sel = []; });

  // ---------- modify tools that need a tap ----------
  const geoSel = () => [...new Set(sel.filter(s => s.c === undefined && s.g >= 0 && model.geometry[s.g] && model.geometry[s.g].int === undefined).map(s => s.g))];

  const MODIFY_TAP = {
    async fillet(lp, e) {
      const h = hitTest(lp, e, 'pt');
      if (!h || h.g < 0) return toast('Tap the corner where two lines or arcs meet.');
      await runOp({ op: 'fillet', g: h.g, pos: h.p, r: opts.r, chamfer: false }, 'Rounded');
    },
    async chamfer(lp, e) {
      const h = hitTest(lp, e, 'pt');
      if (!h || h.g < 0) return toast('Tap the corner where two lines meet.');
      await runOp({ op: 'fillet', g: h.g, pos: h.p, r: opts.r, chamfer: true }, 'Chamfered');
    },
    async trim(lp, e) {
      const h = hitTest(lp, e, 'curve');
      if (!h || h.g < 0) return toast('Tap the piece of a curve to remove.');
      await runOp({ op: 'trim', g: h.g, at: nearest(model.geometry[h.g], lp).q });
    },
    async split(lp, e) {
      const h = hitTest(lp, e, 'curve');
      if (!h || h.g < 0) return toast('Tap the curve where it should be cut in two.');
      await runOp({ op: 'split', g: h.g, at: nearest(model.geometry[h.g], lp).q });
    },
    async extend(lp, e) {
      const h = hitTest(lp, e, 'curve'), g = h && model.geometry[h.g];
      if (!g || g.t !== 'line') return toast('Tap a line near the end you want to extend.');
      const end = dist(lp, pointOf(g, 1)) < dist(lp, pointOf(g, 2)) ? 1 : 2;
      const v = await hooks.ask?.({ title: 'Extend by', value: Math.round(Math.hypot(g.x2 - g.x1, g.y2 - g.y1) * 25) / 100, unit: 'mm' });
      if (v === null || v === undefined || !Number.isFinite(v)) return;
      await runOp({ op: 'extend', g: h.g, inc: v, end }, 'Extended');
    },
    async mirror(lp, e) {
      const h = hitTest(lp, e);
      // a circle or arc can't serve as a mirror line
      const about = h && h.kind !== 'chip' && (h.kind === 'pt' || h.g < 0 || model.geometry[h.g]?.t === 'line');
      if (!about) return toast('Tap a point, a line or an axis to mirror about.');
      const ids = geoSel().filter(i => i !== h.g);
      if (!ids.length) { setTool('select'); return toast('Select the shapes to mirror first.'); }
      let added = 0;
      const ok = await edit(() => {
        const T = mirrorAbout(model, { g: h.g, p: h.kind === 'pt' ? h.p : 0 }), c = transformCopy(model, ids, T, model.geometry.length);
        added = model.constraints.length;
        model.geometry.push(...c.geo); model.constraints.push(...c.con, ...symmetryLinks(model, c));
      }, 'The mirror', r => {
        model.constraints = model.constraints.filter((c, i) => !(i >= added && r.redundant?.includes(i)));
      });
      if (ok) setTool('select');
    },
  };

  async function copies(kind) {
    const ids = geoSel();
    if (!ids.length) return toast('Select the shapes to copy first.');
    const num = (k, label, value, unit) => ({ k, label, value, unit, int: !unit });
    const f = await hooks.form?.(
      kind === 'array' ? 'Rectangular array' : kind === 'rotate' ? 'Rotate and copy' : 'Copy',
      kind === 'array' ? [num('cols', 'Columns', 3), num('rows', 'Rows', 2), num('dx', 'Column spacing', 20, 'mm'), num('dy', 'Row spacing', 20, 'mm')]
        : kind === 'rotate' ? [num('ang', 'Angle for each copy', 45, '°'), num('n', 'Copies', 1), num('cx', 'Centre X', 0, 'mm'), num('cy', 'Centre Y', 0, 'mm')]
          : [num('dx', 'Move right', 20, 'mm'), num('dy', 'Move up', 0, 'mm'), num('n', 'Copies', 1)]);
    if (!f) return;
    const jobs = [];
    if (kind === 'array') { for (let r = 0; r < f.rows; r++) for (let q = 0; q < f.cols; q++) if (r || q) jobs.push(translateBy(q * f.dx, r * f.dy)); }
    else if (kind === 'rotate') for (let i = 1; i <= f.n; i++) jobs.push(rotateBy([f.cx, f.cy], f.ang * DEG * i));
    else for (let i = 1; i <= f.n; i++) jobs.push(translateBy(f.dx * i, f.dy * i));
    if (!jobs.length || jobs.length > 400) return toast('Choose between 1 and 400 copies.');
    await edit(() => {
      for (const T of jobs) { const cp = transformCopy(model, ids, T, model.geometry.length); model.geometry.push(...cp.geo); model.constraints.push(...cp.con); }
    }, 'The copy');
  }

  async function deleteSel() {
    if (!sel.length) return toast('Select something to delete.');
    const cons = [...new Set(sel.filter(s => s.c !== undefined).map(s => s.c))].sort((a, b) => b - a);
    const ids = geoSel(), ext = [...new Set(sel.filter(s => s.c === undefined && s.g <= -3).map(s => -s.g - 3))].sort((a, b) => b - a);
    if (!cons.length && !ids.length && !ext.length) return toast('Those are helper shapes of an ellipse or B-spline. Delete the ellipse or spline itself.');
    // cleared first: a second Delete must not act on ids that are about to shift
    sel = []; emit();
    if (cons.length) await edit(() => { for (const i of cons) model.constraints.splice(i, 1); });
    if (ids.length) await runOp({ op: 'delete', ids });
    for (const i of ext) await runOp({ op: 'ext_del', i });
  }

  function toggleConstruction() {
    const ids = geoSel();
    if (!ids.length) return toast('Select shapes to turn into construction geometry (or back).');
    return runOp({ op: 'toggle_construction', ids });
  }

  function setTool(t) {
    if (t === 'mirror' && !geoSel().length) return toast('Select the shapes to mirror first, then tap Mirror.');
    tool = t; boxSel = null; cursor = null;
    draft = DRAW[t] ? { pts: [], snaps: [] } : null;
    hint = DRAW[t] ? '' : HINTS[t] || '';
    stepHint(); hooks.onHud?.(''); emit();
  }

  function orient(b) {
    const c = view.controls, cam = view.camera;
    const cx = b ? (b[0] + b[2]) / 2 : 40, cy = b ? (b[1] + b[3]) / 2 : 40;
    const ext = b ? Math.max(b[2] - b[0], b[3] - b[1], 20) : 100;
    const t = F.o.map((v, i) => v + F.x[i] * cx + F.y[i] * cy);
    const d = Math.max((ext * 0.85) / Math.tan((cam.fov / 2) * DEG) / Math.min(1, cam.aspect), 120);
    c.target.set(...t);
    cam.up.set(...F.y);
    cam.position.set(t[0] + F.n[0] * d, t[1] + F.n[1] * d, t[2] + F.n[2] * d);
    c.update();
  }

  const api = {
    get active() { return on; },
    get tool() { return tool; },
    get opts() { return opts; },
    get sel() { return sel; },
    get model() { return model; },
    get status() { return status; },
    get hint() { return hint; },
    get name() { return name; },
    get busy() { return busyN > 0; },
    get canUndo() { return history.length > 0; },
    get canRedo() { return future.length > 0; },
    get drafting() { return !!draft && draft.pts.length > 0; },
    get count() { return model.geometry.filter(g => g.int === undefined).length; },
    get frame() { return F; },
    can, constrain, editDatum, setConstraint, removeConstraint, deleteSel, toggleConstruction, copies, geoSel, setTool, runOp,
    bsplineSel: () => geoSel().filter(i => model.geometry[i].t === 'bspline'),
    setOpt(k, v) { opts[k] = v; emit(); },
    // only shapes of any number of points can be finished early; a half-placed arc or circle can't
    finishDraft: () => (draft && DRAW[tool]?.need === 'multi' && draft.pts.length >= DRAW[tool].min ? finishDraft(false) : null),
    closeDraft: () => (draft && draft.pts.length >= 3 ? finishDraft(true) : null),
    cancelDraft() { if (draft?.pts.length) { draft.pts = []; draft.snaps = []; stepHint(); emit(); return true; } return false; },
    selectAll() { sel = [...allGeo()].filter(([, g]) => g.int === undefined).map(([id]) => ({ g: id, p: 0 })); emit(); },
    clearSel() { sel = []; emit(); },
    clear: () => edit(() => { model.geometry = []; model.constraints = []; sel = []; }),
    addExternal: spec => runOp({ op: 'ext_add', ...spec }, 'Added reference geometry'),
    removeRedundant: () => runOp({ op: 'redundants' }, 'Removed redundant constraints'),
    async undo() { if (history.length) { future.push(snapshot()); restore(history.pop()); emit(); await solve(); } },
    async redo() { if (future.length) { history.push(snapshot()); restore(future.pop()); emit(); await solve(); } },
    result: payload,
    refit() { orient(G.bounds(model)); },
    // Start a new sketch on a standard plane ({ plane, offset }) or a solid's face ({ attach }), or edit a loaded one ({ model, name }).
    async start(o) {
      model = blank(); sel = []; history = []; future = []; ver++; draft = null; hover = null; cursor = null; name = o.name || null;
      status = { ok: true, st: 'ok', dof: 0, fully: false, bad: [] };
      if (o.model) { model = { geometry: o.model.geometry, constraints: o.model.constraints, external: o.model.external || [], attach: o.model.attach || null, place: o.model.place }; F = o.model.frame; }
      else if (o.attach) model.attach = o.attach;
      else { const P = PLANES[o.plane], off = o.offset || 0; F = P.frame(off); model.place = { pos: F.o, q: P.q }; }
      on = true;
      if (o.attach) await solve();
      view.setPicking(false); view.setDeco(false);
      view.controls.mouseButtons.LEFT = -1; view.controls.touches.ONE = -1;
      orient(o.model ? G.bounds(model) : null);
      setTool('select');
    },
    stop() {
      on = false; draft = null; pend = null; dragging = null; boxSel = null; pointers.clear(); name = null;
      g2.clearRect(0, 0, cv.width, cv.height);
      view.setPicking(true); view.setDeco(true);
      view.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
      view.controls.touches.ONE = THREE.TOUCH.ROTATE;
      view.camera.up.set(0, 0, 1);
      view.setView('iso');
      emit();
    },
  };

  // ---------- rendering ----------
  function resizeCanvas() {
    const w = stage.clientWidth, h = stage.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); cv.style.width = w + 'px'; cv.style.height = h + 'px'; }
    g2.setTransform(cv.width / w, 0, 0, cv.height / h, 0, 0);
  }

  const trace = pts => pts.forEach((p, i) => { const s = Sp(p); i ? g2.lineTo(s[0], s[1]) : g2.moveTo(s[0], s[1]); });
  function stroke(pts, color, w = 2, dash = null) {
    if (pts.length < 2) return;
    g2.beginPath(); trace(pts); g2.lineWidth = w; g2.strokeStyle = color; g2.setLineDash(dash || []); g2.stroke(); g2.setLineDash([]);
  }
  function dot(p, color, r = 3.5, ring = false) {
    const s = Sp(p);
    g2.beginPath(); g2.arc(s[0], s[1], r, 0, TAU);
    if (ring) { g2.lineWidth = 1.6; g2.strokeStyle = color; g2.stroke(); } else { g2.fillStyle = color; g2.fill(); }
  }

  function drawGrid() {
    const t = view.controls.target, d = [t.x - F.o[0], t.y - F.o[1], t.z - F.o[2]];
    const lp = [d[0] * F.x[0] + d[1] * F.x[1] + d[2] * F.x[2], d[0] * F.y[0] + d[1] * F.y[1] + d[2] * F.y[2]];
    const sc = ppm(lp);
    let step = 1;
    for (const s of [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]) { step = s; if (s * sc >= 26) break; }
    const r = Math.max(W(), H()) / sc * 0.9;
    const u0 = Math.floor((lp[0] - r) / step) * step, v0 = Math.floor((lp[1] - r) / step) * step;
    g2.lineWidth = 1;
    const major = (x, k) => Math.abs(x / (step * k) - Math.round(x / (step * k))) < 1e-6;
    for (let u = u0; u <= lp[0] + r; u += step) { g2.strokeStyle = major(u, 5) ? 'rgba(160,175,210,.16)' : 'rgba(160,175,210,.07)'; g2.beginPath(); trace([[u, lp[1] - r], [u, lp[1] + r]]); g2.stroke(); }
    for (let v = v0; v <= lp[1] + r; v += step) { g2.strokeStyle = major(v, 5) ? 'rgba(160,175,210,.16)' : 'rgba(160,175,210,.07)'; g2.beginPath(); trace([[lp[0] - r, v], [lp[0] + r, v]]); g2.stroke(); }
    stroke([[-1e5, 0], [1e5, 0]], 'rgba(255,93,93,.75)', 1.5);
    stroke([[0, -1e5], [0, 1e5]], 'rgba(93,255,122,.75)', 1.5);
  }

  const consRefs = idxs => new Set(idxs.flatMap(i => (model.constraints[i]?.r || []).map(r => r[0])));
  function colorOf(id, g, c) {
    if (c.sel.has(id) || c.selCons.has(id)) return COL.sel;
    if (c.hover?.g === id) return COL.hover;
    if (c.bad.has(id)) return COL.bad;
    if (id <= -3) return COL.ext;
    if (g.int !== undefined) return COL.int;
    if (g.c) return COL.cons;
    return status.fully ? COL.fixed : COL.geo;
  }

  const fmtV = v => String(Math.round(v * 100) / 100);
  function dimPlace(c) {
    const ga = c.r[0] && geoOf(model, c.r[0][0]);
    if (!ga) return null;
    const P = (g, p) => { const q = geoOf(model, g); return q ? pointOf(q, p || 1) : null; };
    if (c.t === 'Radius' || c.t === 'Diameter') {
      const a = anchor(ga);
      return { at: a, lead: [[ga.cx ?? a[0], ga.cy ?? a[1]], a], text: (c.t === 'Radius' ? 'R' : 'Ø') + fmtV(c.v) };
    }
    if (c.t === 'Angle') {
      const gb = c.r[1] && geoOf(model, c.r[1][0]), a = anchor(ga);
      return { at: gb ? [(a[0] + anchor(gb)[0]) / 2, (a[1] + anchor(gb)[1]) / 2] : a, text: '∠' + fmtV(c.v / DEG) + '°' };
    }
    const pa = P(c.r[0][0], c.r[0][1]), pb = c.r[1] ? P(c.r[1][0], c.r[1][1]) : null;
    if (!pa) return null;
    if (!pb) return ga.t === 'line' ? { at: anchor(ga), lead: [[ga.x1, ga.y1], [ga.x2, ga.y2]], text: fmtV(c.v) } : { at: pa, text: fmtV(c.v) };
    if (c.t === 'DistanceX') return { at: [(pa[0] + pb[0]) / 2, pa[1]], lead: [pa, [pb[0], pa[1]]], text: fmtV(c.v) };
    if (c.t === 'DistanceY') return { at: [pa[0], (pa[1] + pb[1]) / 2], lead: [pa, [pa[0], pb[1]]], text: fmtV(c.v) };
    return { at: [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2], lead: [pa, pb], text: fmtV(c.v) };
  }

  function chip(text, s, color, idx, selected) {
    g2.font = '600 12px ui-sans-serif, system-ui, sans-serif';
    const w = Math.max(22, g2.measureText(text).width + 14), h = 22, x = s[0] - w / 2, y = s[1] - h / 2;
    g2.beginPath(); g2.roundRect(x, y, w, h, 7);
    g2.fillStyle = selected ? 'rgba(255,179,71,.96)' : 'rgba(18,20,30,.92)'; g2.fill();
    g2.lineWidth = 1.2; g2.strokeStyle = selected ? '#fff' : color; g2.stroke();
    g2.fillStyle = selected ? '#1b1206' : color; g2.textAlign = 'center'; g2.textBaseline = 'middle'; g2.fillText(text, s[0], y + h / 2 + 0.5);
    chips.push({ x, y, w, h, idx });
  }

  function drawConstraints() {
    chips = [];
    const used = new Map();
    const nudge = (s, k) => { const key = Math.round(s[0] / k) + ':' + Math.round(s[1] / k), n = used.get(key) || 0; used.set(key, n + 1); return n; };
    model.constraints.forEach((c, idx) => {
      if (c.t.startsWith('InternalAlignment')) return;
      const isSel = sel.some(s => s.c === idx), bad = status.bad.includes(idx);
      const owner = c.r.length && geoOf(model, c.r[0][0]);
      if (owner && owner.int !== undefined && (c.t === 'Weight' || c.t === 'Equal')) return;
      if (c.t === 'Coincident') {
        const a = geoOf(model, c.r[0][0]);
        if (a) dot(pointOf(a, c.r[0][1] || 1), bad ? COL.bad : isSel ? COL.sel : COL.fixed, 6.5, true);
        return;
      }
      if (DATUM.has(c.t)) {
        const d = dimPlace(c);
        if (!d) return;
        const col = bad ? COL.bad : c.d ? COL.dim : COL.ref;
        if (d.lead) stroke(d.lead, col, 1, [4, 3]);
        const s = Sp(d.at);
        chip(c.d ? d.text : `(${d.text})`, [s[0], s[1] - 18 + nudge(s, 30) * 25], col, idx, isSel);
        return;
      }
      const a = c.r.map(([g]) => geoOf(model, g)).filter(Boolean);
      if (!a.length) return;
      const pts = a.slice(0, 2).map(anchor), at = pts.length > 1 ? [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2] : pts[0];
      const s = Sp(at);
      chip(GLYPH[c.t] || c.t[0], [s[0] + 14 + nudge(s, 26) * 25, s[1] + 14], bad ? COL.bad : COL.fixed, idx, isSel);
    });
  }

  function drawDraft() {
    if (!draft || !DRAW[tool]) return;
    const pts = draft.pts;
    if (pts.length && cursor) {
      stroke([...pts, cursor], 'rgba(55,214,122,.5)', 1.2, [5, 4]);
      const b = previewBuild(cursor, cursorSnap);
      if (b) for (const g of b.geo) if (g.t !== 'point') stroke(poly(g), g.c || opts.construction ? COL.cons : COL.draft, 2.2, g.c || opts.construction ? [6, 4] : null);
    }
    pts.forEach(p => dot(p, COL.draft, 4.5));
    if (cursor) {
      const sn = cursorSnap, s = Sp(cursor), hit = sn && sn.kind !== 'grid';
      g2.beginPath(); g2.arc(s[0], s[1], hit ? 9 : 6, 0, TAU);
      g2.lineWidth = 1.8; g2.strokeStyle = hit ? '#ffd36e' : COL.draft; g2.stroke();
      if (sn?.label) { g2.font = '11px ui-sans-serif, system-ui, sans-serif'; g2.fillStyle = '#ffd36e'; g2.textAlign = 'left'; g2.textBaseline = 'alphabetic'; g2.fillText(sn.label, s[0] + 12, s[1] - 10); }
    }
  }

  view.onFrame(() => {
    if (!on) return;
    resizeCanvas();
    view.camera.updateMatrixWorld();
    g2.clearRect(0, 0, W(), H());
    drawGrid();
    const c = { sel: new Set(sel.filter(s => s.c === undefined).map(s => s.g)), hover, bad: consRefs(status.bad), selCons: consRefs(sel.filter(s => s.c !== undefined).map(s => s.c)) };
    for (const [id, g] of allGeo()) {
      if (g.t === 'point') continue;
      const hot = c.sel.has(id) || c.hover?.g === id;
      stroke(poly(g), colorOf(id, g, c), hot ? 3.2 : g.int !== undefined ? 1.2 : 2.2, g.c || id <= -3 || g.int !== undefined ? [7, 5] : null);
      if (g.t === 'bspline' && g.int === undefined && g.poles) stroke(g.poles, 'rgba(111,128,171,.55)', 1, [3, 4]);
    }
    for (const [id, g] of allGeo()) {
      for (const p of pointsOf(g)) {
        const hot = sel.some(s => s.c === undefined && s.g === id && s.p === p) || (hover?.kind === 'pt' && hover.g === id && hover.p === p);
        dot(pointOf(g, p), hot ? COL.sel : g.t === 'point' ? colorOf(id, g, c) : id <= -3 ? COL.ext : g.int !== undefined ? COL.int : '#a9b4d8', hot ? 6 : g.t === 'point' ? 4.5 : 3.2);
      }
    }
    dot([0, 0], sel.some(s => s.g === -1 && s.p === 1) ? COL.sel : '#ffffff', 4, true);
    drawConstraints();
    drawDraft();
    if (boxSel) {
      const { a, b } = boxSel;
      g2.fillStyle = 'rgba(255,179,71,.10)'; g2.strokeStyle = COL.sel; g2.lineWidth = 1; g2.setLineDash([5, 4]);
      g2.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); g2.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); g2.setLineDash([]);
    }
  });

  return api;
}
