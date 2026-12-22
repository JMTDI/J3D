// Touch-first 2D sketching on a plane of the 3D viewport. Produces entities for the FreeCAD "sketch" call, which
// turns them into a fully constrained Sketcher sketch (Width, Height, Radius… stay editable afterwards).
export const PLANES = {
  XY: { n: [0, 0, 1], toW: (u, v, o) => [u, v, o], toL: p => [p.x, p.y], eye: [0, 0, 1], up: [0, 1, 0] },
  XZ: { n: [0, -1, 0], toW: (u, v, o) => [u, -o, v], toL: p => [p.x, p.z], eye: [0, -1, 0], up: [0, 0, 1] },
  YZ: { n: [1, 0, 0], toW: (u, v, o) => [o, u, v], toL: p => [p.y, p.z], eye: [1, 0, 0], up: [0, 0, 1] },
};

export function createSketcher(view, { onHud, onChange }) {
  const { THREE } = view;
  const layer = new THREE.Group();
  view.scene.add(layer);
  let on = false, plane = 'XY', offset = 0, tool = 'rect', ents = [], draft = null, poly = [], snap = 5, hover = null;
  const pointers = new Set();
  const mat = { done: new THREE.LineBasicMaterial({ color: 0xffd36e }), live: new THREE.LineBasicMaterial({ color: 0x37d67a }) };

  const snapv = v => Math.round(v / snap) * snap;
  function local(e) {
    const P = PLANES[plane];
    const pl = new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(...P.n), new THREE.Vector3(...P.toW(0, 0, offset)));
    const ray = new THREE.Raycaster();
    ray.setFromCamera(view.ndc(e), view.camera);
    const hit = ray.ray.intersectPlane(pl, new THREE.Vector3());
    if (!hit) return null;
    const [u, v] = P.toL(hit);
    return [snapv(u), snapv(v)];
  }
  const W = (u, v) => new THREE.Vector3(...PLANES[plane].toW(u, v, offset + 0.05));

  function outline(e) {
    if (e.t === 'rect') return [[e.x, e.y], [e.x + e.w, e.y], [e.x + e.w, e.y + e.h], [e.x, e.y + e.h], [e.x, e.y]];
    if (e.t === 'circle') return Array.from({ length: 65 }, (_, i) => [e.cx + e.r * Math.cos((i / 64) * Math.PI * 2), e.cy + e.r * Math.sin((i / 64) * Math.PI * 2)]);
    return [...e.pts, e.pts[0]];
  }
  function line(pts, m) { return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts.map(p => W(...p))), m); }
  function dot(p) { const m = new THREE.Mesh(new THREE.SphereGeometry(1.4, 10, 10), new THREE.MeshBasicMaterial({ color: 0x37d67a, depthTest: false })); m.position.copy(W(...p)); m.renderOrder = 9; return m; }

  function redraw() {
    layer.clear();
    for (const e of ents) layer.add(line(outline(e), mat.done));
    if (draft) layer.add(line(outline(draft), mat.live));
    if (poly.length) { layer.add(line(hover && poly.length ? [...poly, hover] : poly, mat.live)); poly.forEach(p => layer.add(dot(p))); }
    onChange?.(ents.length);
  }

  function shape(a, b) {
    if (tool === 'rect') {
      const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), w = Math.abs(a[0] - b[0]), h = Math.abs(a[1] - b[1]);
      return w && h ? { t: 'rect', x, y, w, h } : null;
    }
    const r = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return r ? { t: 'circle', cx: a[0], cy: a[1], r } : null;
  }
  const hud = (e, ev) => onHud?.(!e ? '' : e.t === 'rect' ? `${e.w} × ${e.h} mm` : e.t === 'circle' ? `Ø ${(e.r * 2).toFixed(1)} mm` : '', ev);

  function closePoly() {
    if (poly.length >= 3) { ents.push({ t: 'poly', pts: poly.map(p => [...p]) }); }
    poly = []; hover = null; redraw();
  }

  const el = view.el;
  let start = null;
  el.addEventListener('pointerdown', e => {
    if (!on) return;
    pointers.add(e.pointerId);
    if (pointers.size > 1) { draft = null; start = null; redraw(); return; }
    const p = local(e);
    if (!p) return;
    if (tool === 'poly') {
      if (poly.length >= 3 && Math.hypot(p[0] - poly[0][0], p[1] - poly[0][1]) < snap * 1.5) return closePoly();
      if (!poly.length || poly[poly.length - 1][0] !== p[0] || poly[poly.length - 1][1] !== p[1]) poly.push(p);
      redraw(); return;
    }
    start = p;
    el.setPointerCapture?.(e.pointerId);
  });
  el.addEventListener('pointermove', e => {
    if (!on) return;
    const p = local(e);
    if (tool === 'poly') { hover = p; if (poly.length) redraw(); return; }
    if (!start || pointers.size !== 1 || !p) return;
    draft = shape(start, p);
    hud(draft, e);
    redraw();
  });
  const end = e => {
    pointers.delete(e.pointerId);
    if (!on) return;
    if (draft && start) ents.push(draft);
    draft = null; start = null; hud(null);
    redraw();
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);

  return {
    get active() { return on; },
    get tool() { return tool; },
    get count() { return ents.length; },
    get plane() { return plane; },
    get offset() { return offset; },
    start(p, off = 0) {
      on = true; plane = p; offset = off; ents = []; draft = null; poly = [];
      view.setPicking(false);
      view.controls.mouseButtons.LEFT = -1;
      view.controls.touches.ONE = -1;
      const P = PLANES[plane], c = view.controls.target;
      view.controls.target.set(...P.toW(40, 40, offset));
      view.camera.up.set(...P.up);
      const d = Math.max(view.camera.position.distanceTo(c), 160);
      view.camera.position.set(...P.toW(40, 40, offset)).addScaledVector(new THREE.Vector3(...P.eye), d);
      view.controls.update();
      redraw();
    },
    setTool(t) { if (tool === 'poly' && t !== 'poly') closePoly(); tool = t; poly = []; hover = null; redraw(); },
    setSnap(s) { snap = s; },
    closePoly,
    undo() { if (poly.length) poly.pop(); else ents.pop(); redraw(); },
    clear() { ents = []; poly = []; redraw(); },
    entities() { if (poly.length >= 3) closePoly(); return ents.map(e => ({ ...e })); },
    stop() {
      on = false; layer.clear(); ents = []; poly = []; draft = null; pointers.clear();
      view.setPicking(true);
      view.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
      view.controls.touches.ONE = THREE.TOUCH.ROTATE;
      view.camera.up.set(0, 0, 1);
      view.setView('iso');
    },
  };
}
