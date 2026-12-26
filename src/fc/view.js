// The CAD viewport: its own Three.js scene, Z-up like FreeCAD, millimetres, touch-first.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { b64 } from './rpc.js';
import { frameGate } from '../redraw.js';
import * as theme from '../theme.js';

const PALETTE = ['#6ea8ff', '#ff9f6e', '#7ee2a8', '#e58cff', '#ffd36e', '#6ee0e0', '#ff7e9d'];
const ACCENT = new THREE.Color();

export function createView(container, { onPick, bed = () => [220, 220, 220] }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true, stencil: true }); // stencil: section caps
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  container.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 20000);
  camera.up.set(0, 0, 1);
  camera.position.set(180, -240, 170);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.12; controls.zoomToCursor = true;
  controls.target.set(0, 0, 20);
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

  scene.add(new THREE.HemisphereLight(0xffffff, 0x445066, 1.3));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  scene.add(sun, sun.target);

  const world = new THREE.Group();
  scene.add(world);
  const items = new Map(); // object name -> { group, mat, edges }
  const deco = new THREE.Group();
  scene.add(deco);
  let sel = new Set();
  let shown = new Map(); // names currently built, with the signature they were built from

  function buildPlate() {
    deco.clear();
    ACCENT.set(theme.color());
    const [bx, by, bz] = bed();
    const gs = Math.ceil(Math.max(bx, by) * 1.4 / 20) * 20;
    const grid = new THREE.GridHelper(gs, gs / 10, theme.color('--grid1'), theme.color('--grid2'));
    grid.rotation.x = Math.PI / 2;
    grid.position.set(bx / 2, by / 2, -0.05);
    grid.material.transparent = true; grid.material.opacity = 0.55;
    deco.add(grid);
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(bx, by), new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.06, side: THREE.DoubleSide, depthWrite: false }));
    plate.position.set(bx / 2, by / 2, -0.02);
    deco.add(plate);
    const vol = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(bx, by, bz)), new THREE.LineBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.22 }));
    vol.position.set(bx / 2, by / 2, bz / 2);
    deco.add(vol);
    const ax = (to, c) => deco.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), to]), new THREE.LineBasicMaterial({ color: c })));
    ax(new THREE.Vector3(40, 0, 0), 0xff5d5d); ax(new THREE.Vector3(0, 40, 0), 0x5dff7a); ax(new THREE.Vector3(0, 0, 40), 0x5d8bff);
  }
  buildPlate();

  function colorFor(o, i) { return o.color ? new THREE.Color(o.color[0], o.color[1], o.color[2]) : new THREE.Color(PALETTE[i % PALETTE.length]); }

  function make(o, body, i) {
    const group = new THREE.Group();
    group.userData.name = o.name;
    let mat = null;
    if (body.vertices) {
      let g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(b64(body.vertices)), 3));
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(b64(body.triangles)), 1));
      g = toCreasedNormals(g, Math.PI / 6);
      mat = new THREE.MeshStandardMaterial({ color: colorFor(o, i), roughness: 0.55, metalness: 0.08, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(g, mat);
      mesh.userData.name = o.name;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 28), new THREE.LineBasicMaterial({ color: 0x0b0d10, transparent: true, opacity: 0.55 }));
      group.add(mesh, edges);
      group.userData.mesh = mesh;
      group.userData.edges = edges;
    } else if (body.edges) {
      const pos = [];
      for (const line of body.edges) for (let k = 0; k + 5 < line.length; k += 3) pos.push(line[k], line[k + 1], line[k + 2], line[k + 3], line[k + 4], line[k + 5]);
      let g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      const ln = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xffd36e }));
      ln.userData.name = o.name;
      group.add(ln);
      group.userData.lines = ln;
    }
    group.userData.mat = mat;
    return group;
  }

  // Sync the scene with the document: leaf bodies are solid, the selected inputs show as ghosts.
  let first = true;
  function drop(g) {
    world.remove(g);
    g.traverse(n => { n.geometry?.dispose(); n.material?.dispose(); });
  }
  function sync(state) {
    const live = new Set();
    state.objects.forEach((o, i) => {
      const body = state.bodies.get(o.name);
      if (!body || !(body.vertices || body.edges)) return;
      live.add(o.name);
      const sig = state.sigs[o.name] + '|' + (o.color || '');
      if (shown.get(o.name) !== sig) {
        const old = items.get(o.name);
        if (old) drop(old);
        const g = make(o, body, i);
        items.set(o.name, g); world.add(g); shown.set(o.name, sig);
      }
    });
    for (const n of [...items.keys()]) if (!live.has(n)) { drop(items.get(n)); items.delete(n); shown.delete(n); }
    restyle(state);
    if (first && items.size) { first = false; fit(); }
  }

  let hidden = null, last = null;
  function restyle(state) {
    last = state;
    for (const o of state.objects) {
      const g = items.get(o.name);
      if (!g) continue;
      if (o.name === hidden) { g.visible = false; continue; }
      const selected = sel.has(o.name);
      const ghost = o.consumed || !o.visible;
      g.visible = o.consumed ? selected : o.visible || selected;
      const m = g.userData.mat;
      if (m) {
        m.transparent = ghost; m.opacity = ghost ? 0.3 : 1; m.depthWrite = !ghost;
        m.emissive.copy(selected ? ACCENT : new THREE.Color(0)); m.emissiveIntensity = selected ? 0.35 : 0;
      }
      const e = g.userData.edges;
      if (e) { e.material.color.set(selected ? ACCENT : 0x0b0d10); e.material.opacity = selected ? 1 : 0.55; }
      const l = g.userData.lines;
      if (l) l.material.color.set(selected ? ACCENT : 0xffd36e);
    }
  }
  addEventListener('j3d-theme', () => { buildPlate(); if (last) restyle(last); });

  function select(names, state) { sel = new Set(names); restyle(state); }

  function box(names) {
    const b = new THREE.Box3();
    for (const [n, g] of items) if (g.visible && (!names || names.includes(n))) b.expandByObject(g);
    return b;
  }

  function fit(names) {
    let b = box(names);
    if (b.isEmpty()) { const [bx, by, bz] = bed(); b = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(bx, by, Math.min(bz, 100))); }
    const c = b.getCenter(new THREE.Vector3()), r = Math.max(b.getSize(new THREE.Vector3()).length() / 2, 15);
    const half = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * Math.min(1, camera.aspect));
    const d = r / Math.sin(half) * 1.2;
    const dir = camera.position.clone().sub(controls.target).normalize();
    controls.target.copy(c);
    camera.position.copy(c).addScaledVector(dir, d);
    controls.update();
  }

  const VIEWS = { iso: [1, -1.3, 0.95], top: [0, -0.0001, 1], front: [0, -1, 0], right: [1, 0, 0], back: [0, 1, 0], left: [-1, 0, 0], bottom: [0, -0.0001, -1] };
  function setView(name, names) {
    const v = new THREE.Vector3(...VIEWS[name]).normalize();
    const d = camera.position.distanceTo(controls.target);
    camera.position.copy(controls.target).addScaledVector(v, d);
    fit(names);
  }

  // ---- picking: a tap (not a drag) selects ----
  const ray = new THREE.Raycaster();
  ray.params.Line.threshold = 2;
  let down = null, picking = true;
  const el = renderer.domElement;
  const ndc = e => { const r = el.getBoundingClientRect(); return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1); };
  el.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId }; });
  el.addEventListener('pointerup', e => {
    const d = down; down = null;
    // a right click opens the menu for the selection; picking here would collapse it to one object
    if (e.button !== 0) return;
    if (!picking || !d || e.pointerId !== d.id || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 500) return;
    onPick(nameAt(e), e);
  });
  function nameAt(e) {
    return rayHit(e)?.object.userData.name || null;
  }
  function rayHit(e, only) {
    ray.setFromCamera(ndc(e), camera);
    const targets = [];
    for (const [name, g] of items) if (g.visible && (!only || only(name))) g.traverse(n => { if ((n.isMesh || n.isLineSegments) && n.userData.name) targets.push(n); });
    return ray.intersectObjects(targets, false).find(h => h.object.isMesh || h.object.userData.name);
  }
  // where on a solid the pointer is, for tools that need the face: `only` filters by object name
  function hitAt(e, only) {
    const h = rayHit(e, only);
    if (!h?.face) return null;
    const n = h.face.normal;
    return { name: h.object.userData.name, point: h.point.toArray(), normal: (n.dot(ray.ray.direction) > 0 ? n.clone().negate() : n).toArray() };
  }

  let framed = false;
  function resize() {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    if (!framed) { framed = true; if (!items.size) { camera.position.set(1, -1.3, 0.95).multiplyScalar(300); fit(); } }
  }
  new ResizeObserver(resize).observe(container);

  let active = false;
  const frameHooks = new Set();
  const due = frameGate(camera, renderer.domElement);
  (function loop() {
    requestAnimationFrame(loop);
    if (!active) return;
    controls.update();
    sun.position.copy(camera.position).add(new THREE.Vector3(80, -40, 120));
    sun.target.position.copy(controls.target);
    if (due()) renderer.render(scene, camera);
    frameHooks.forEach(f => f());
  })();

  return {
    THREE, scene, camera, controls, renderer, el, world, items, sync, select, fit, setView, buildPlate, resize, ndc, nameAt, hitAt,
    setActive(v) { active = v; if (v) resize(); },
    setPicking(v) { picking = v; },
    setDeco(v) { deco.visible = v; },
    onFrame: f => frameHooks.add(f),
    hide(name, state) { hidden = name; restyle(state); },
    boxOf: box,
    snapshot: () => { renderer.render(scene, camera); return renderer.domElement.toDataURL('image/png'); },
  };
}
