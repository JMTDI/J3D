// CAD-style navigation: view cube, standard views, fit, see-through plate, mouse styles.
const $ = id => document.getElementById(id);
const M = { ROTATE: 0, DOLLY: 1, PAN: 2 };
const STYLES = {
  standard: { LEFT: M.ROTATE, MIDDLE: M.DOLLY, RIGHT: M.PAN },
  freecad: { LEFT: M.PAN, MIDDLE: M.DOLLY, RIGHT: M.ROTATE },
  cad: { LEFT: null, MIDDLE: M.ROTATE, RIGHT: M.PAN },
};
// outward normal, face "right" and "down" in world coordinates (so labels read correctly)
const FACES = {
  Front: { n: [0, 0, 1], u: [1, 0, 0], v: [0, -1, 0] }, Rear: { n: [0, 0, -1], u: [-1, 0, 0], v: [0, -1, 0] },
  Right: { n: [1, 0, 0], u: [0, 0, -1], v: [0, -1, 0] }, Left: { n: [-1, 0, 0], u: [0, 0, 1], v: [0, -1, 0] },
  Top: { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1] }, Bottom: { n: [0, -1, 0], u: [-1, 0, 0], v: [0, 0, 1] },
};
const KEYS = { 0: 'Iso', 1: 'Front', 2: 'Top', 3: 'Right', 4: 'Rear', 5: 'Bottom', 6: 'Left' };

export function init(ctx) {
  const { THREE, camera, orbit } = ctx, half = 35;
  let anim = 0;

  const bounds = () => {
    const b = new THREE.Box3();
    ctx.solids().forEach(m => b.expandByObject(m));
    if (b.isEmpty()) { const [x, y] = ctx.cfg().bed; b.set(new THREE.Vector3(-x / 2, 0, -y / 2), new THREE.Vector3(x / 2, 40, y / 2)); }
    return b;
  };
  const fitDistance = () => {
    const r = bounds().getBoundingSphere(new THREE.Sphere()).radius;
    return Math.max(r, 20) / Math.sin(THREE.MathUtils.degToRad(camera.fov) / 2) * 1.05;
  };

  // Smoothly moves the camera to look at `target` from direction `dir`.
  function go(dir, target, dist) {
    cancelAnimationFrame(anim);
    const t0 = performance.now(), from = camera.position.clone().sub(orbit.target), fromT = orbit.target.clone();
    const d0 = from.length(), a = from.clone().normalize(), b = dir.clone().normalize();
    const q = new THREE.Quaternion().setFromUnitVectors(a, b);
    const step = now => {
      const k = Math.min(1, (now - t0) / 280), e = 1 - Math.pow(1 - k, 3);
      const rot = new THREE.Quaternion().slerp(q, e);
      const v = a.clone().applyQuaternion(rot).multiplyScalar(d0 + (dist - d0) * e);
      orbit.target.lerpVectors(fromT, target, e);
      camera.position.copy(orbit.target).add(v);
      if (k < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  const view = name => {
    const c = bounds().getCenter(new THREE.Vector3());
    const dir = name === 'Iso' ? new THREE.Vector3(1, 0.9, 1.15) : new THREE.Vector3(...FACES[name].n);
    if (name === 'Top' || name === 'Bottom') dir.z += dir.y > 0 ? 0.0001 : -0.0001; // keep "up" defined
    go(dir, c, fitDistance());
  };
  const fit = () => go(camera.position.clone().sub(orbit.target), bounds().getCenter(new THREE.Vector3()), fitDistance());
  ctx.viewTo = view;

  // --- view cube ---
  const cube = $('navcube'), faceEls = [];
  for (const [name, f] of Object.entries(FACES)) {
    const el = document.createElement('div');
    el.textContent = name; el.title = name + ' view';
    el.onclick = () => view(name);
    cube.appendChild(el);
    faceEls.push([el, f]);
  }
  const SR = new THREE.Matrix4(), F = new THREE.Matrix4(), flip = new THREE.Matrix4().makeScale(1, -1, 1), Rm = new THREE.Matrix4();
  function updateCube() {
    Rm.extractRotation(camera.matrixWorldInverse);
    SR.multiplyMatrices(flip, Rm);
    for (const [el, f] of faceEls) {
      const u = new THREE.Vector3(...f.u), v = new THREE.Vector3(...f.v), n = new THREE.Vector3(...f.n).multiplyScalar(half);
      F.makeBasis(u, v, new THREE.Vector3(...f.n)).setPosition(n);
      el.style.transform = `matrix3d(${new THREE.Matrix4().multiplyMatrices(SR, F).elements.join(',')})`;
    }
  }
  let turned = '';
  (function loop() {
    requestAnimationFrame(loop);
    camera.updateMatrixWorld();
    const now = String(camera.matrixWorld.elements);
    if (now !== turned) { turned = now; updateCube(); }
  })();

  // --- buttons, style, plate ---
  $('nav-fit').onclick = fit;
  $('nav-iso').onclick = () => view('Iso');
  const glass = () => localStorage.getItem('j3d-bed') !== 'solid';
  const syncBed = () => $('nav-bed').classList.toggle('active', glass());
  $('nav-bed').onclick = () => { localStorage.setItem('j3d-bed', glass() ? 'solid' : 'glass'); syncBed(); ctx.rebuildBed(); };
  syncBed();

  const style = $('nav-style');
  style.value = localStorage.getItem('j3d-nav') || 'standard';
  const applyStyle = () => { orbit.mouseButtons = { ...STYLES[style.value] }; localStorage.setItem('j3d-nav', style.value); };
  style.onchange = applyStyle;
  applyStyle();

  addEventListener('keydown', e => {
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey || document.body.dataset.ws === 'device' || document.querySelector('dialog[open]')) return;
    if (KEYS[e.key]) view(KEYS[e.key]);
    else if (e.key.toLowerCase() === 'f') fit();
  });
}
