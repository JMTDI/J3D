// FreeCAD TechDraw (technical drawing sheet) and FEM (CalculiX stress test) front-ends.
import * as THREE from 'three';
const $ = id => document.getElementById(id);
let ctx, getScript, cadMesh;
let drawSvg = '';

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'FreeCAD failed');
  return j;
}

function viewBox(fragment) {
  const host = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  host.style.cssText = 'position:absolute;left:-9999px;width:10px;height:10px';
  host.innerHTML = fragment;
  document.body.appendChild(host);
  let b = { x: 0, y: 0, width: 1, height: 1 };
  try { b = host.getBBox(); } catch { /* empty view */ }
  host.remove();
  return b;
}

function sheet(r, title) {
  const W = 420, H = 297, cw = 190, ch = 112;
  const cells = [['front', 'Front', 20, 25], ['top', 'Top', 215, 25], ['right', 'Right', 20, 145], ['iso', 'Isometric', 215, 145]];
  const [bx, by, bz] = r.bbox.map(v => +v.toFixed(2));
  const dims = { front: `${bx} × ${bz}`, top: `${bx} × ${by}`, right: `${by} × ${bz}`, iso: '' };
  let out = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="Helvetica,Arial,sans-serif">
<rect width="${W}" height="${H}" fill="#fff"/><rect x="8" y="8" width="${W - 16}" height="${H - 16}" fill="none" stroke="#000" stroke-width="0.7"/>`;
  for (const [k, label, x, y] of cells) {
    const b = viewBox(r.views[k]);
    const pad = 8, s = Math.min((cw - 2 * pad) / (b.width || 1), (ch - 2 * pad - 8) / (b.height || 1));
    const w = b.width * s, h = b.height * s;
    out += `<rect x="${x}" y="${y}" width="${cw}" height="${ch}" fill="none" stroke="#999" stroke-width="0.25"/>
<svg x="${x + (cw - w) / 2}" y="${y + 4 + (ch - 8 - h) / 2}" width="${w}" height="${h}" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" fill="none" stroke="#000" stroke-width="0.5" style="--vs:1">${r.views[k].replace(/<(path|line|polyline)/g, '<$1 vector-effect="non-scaling-stroke"')}</svg>
<text x="${x + 3}" y="${y + 8}" font-size="5" font-weight="bold">${label}</text>
<text x="${x + cw - 3}" y="${y + ch - 3}" font-size="4.5" text-anchor="end" fill="#444">${dims[k]}</text>`;
  }
  const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  out += `<g transform="translate(${W - 128} ${H - 36})"><rect width="120" height="28" fill="#fff" stroke="#000" stroke-width="0.5"/>
<text x="3" y="7" font-size="5" font-weight="bold">${esc(title)}</text>
<text x="3" y="14" font-size="3.6">Size ${bx} × ${by} × ${bz} mm · Volume ${(r.volume / 1000).toFixed(2)} cm³</text>
<text x="3" y="19.5" font-size="3.6">Surface ${(r.area / 100).toFixed(1)} cm² · CoM ${r.com.map(v => v.toFixed(1)).join(', ')}</text>
<text x="3" y="25" font-size="3.2" fill="#555">Third-angle projection · dashed = hidden · J3D / FreeCAD TechDraw</text></g></svg>`;
  return out;
}

async function makeDrawing() {
  const code = getScript();
  if (!code) return ctx.toast('Add a Model feature first');
  $('dr-status').textContent = 'Projecting with FreeCAD TechDraw…';
  $('draw-dlg').showModal();
  $('dr-sheet').innerHTML = '';
  try {
    const r = await post('/api/freecad/drawing', { script: code, params: {} });
    drawSvg = sheet(r, $('dr-title').value || 'J3D part');
    $('dr-sheet').innerHTML = drawSvg;
    $('dr-status').textContent = '';
  } catch (e) { $('dr-status').textContent = 'Error: ' + e.message; }
}

function downloadDrawing() {
  if (!drawSvg) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([drawSvg], { type: 'image/svg+xml' }));
  a.download = ($('dr-title').value || 'drawing') + '.svg';
  a.click();
}

function printDrawing() {
  if (!drawSvg) return;
  const w = window.open('', '_blank');
  if (!w) return ctx.toast('Allow pop-ups to print');
  w.document.write(`<title>Drawing</title><style>@page{size:A3 landscape;margin:0}body{margin:0}svg{width:100vw;height:auto}</style>${drawSvg}`);
  w.document.close();
  w.onload = () => w.print();
}

const ramp = t => new THREE.Color().setHSL((1 - Math.min(1, Math.max(0, t))) * 0.66, 1, 0.5);
let femResult = null, savedColors = null, femMaterial = 'pla';

// Last stress result still valid for the current model (cleared when the model rebuilds).
export const femSummary = () => (femResult ? { max_vm: femResult.max_vm, max_disp: femResult.max_disp, material: femMaterial } : null);

function legend(r) {
  $('fem-legend').style.display = 'block';
  $('fem-legend').querySelector('.max').textContent = r.max_vm.toPrecision(3) + ' MPa';
}

function paint(r) {
  const m = cadMesh();
  if (!m) return;
  const g = m.geometry, xf = g.userData.xf || { cx: 0, miny: 0, cz: 0 };
  const pts = r.nodes.map(n => [n[0] - xf.cx, n[2] - xf.miny, -n[1] - xf.cz, n[3]]);
  const pos = g.attributes.position, col = new Float32Array(pos.count * 3);
  const cache = new Map(), max = r.max_vm || 1;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i), key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
    let v = cache.get(key);
    if (v === undefined) {
      let best = 1e30;
      for (const p of pts) { const d = (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2; if (d < best) { best = d; v = p[3]; } }
      cache.set(key, v);
    }
    const c = ramp(v / max);
    col.set([c.r, c.g, c.b], i * 3);
  }
  savedColors = g.attributes.color || null;
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  m.material = m.material.clone();
  m.material.vertexColors = true;
  m.material.color.set('#ffffff');
  m.material.needsUpdate = true;
  m.userData.femPaint = true;
}

export function clearStress(invalidate = false) {
  if (invalidate) femResult = null;
  const m = cadMesh();
  if (m && m.userData.femPaint) {
    m.geometry.deleteAttribute('color');
    m.material.vertexColors = false;
    m.material.color.set('#cfd8e3');
    m.material.needsUpdate = true;
    delete m.userData.femPaint;
  }
  $('fem-legend').style.display = 'none';
}

async function runFem() {
  const code = getScript();
  if (!code) return ctx.toast('Add a Model feature first');
  const params = {
    material: $('fem-mat').value, fixed: $('fem-fixed').value, gravity: $('fem-grav').checked, resolution: +$('fem-res').value,
    load: { region: $('fem-region').value, value: +$('fem-load').value, reversed: $('fem-rev').checked },
  };
  $('fem-run').disabled = true;
  $('fem-status').textContent = 'Meshing with gmsh and solving with CalculiX… (can take a minute)';
  try {
    femResult = await post('/api/freecad/fem', { script: code, params });
    femMaterial = params.material;
    const r = femResult;
    $('fem-status').innerHTML = `<b>Max von Mises:</b> ${r.max_vm.toPrecision(3)} MPa · <b>Max displacement:</b> ${r.max_disp.toPrecision(3)} mm · ${r.count} nodes`;
    paint(r);
    legend(r);
    $('fem-dlg').close();
    ctx.toast(`Stress test done — max ${r.max_vm.toPrecision(3)} MPa, deflection ${r.max_disp.toPrecision(3)} mm`, 6000);
  } catch (e) { $('fem-status').textContent = 'Error: ' + e.message; } finally { $('fem-run').disabled = false; }
}

export function init(c, getCode, getMesh) {
  ctx = c; getScript = getCode; cadMesh = getMesh;
  $('an-draw').onclick = makeDrawing;
  $('dr-refresh').onclick = makeDrawing;
  $('dr-svg').onclick = downloadDrawing;
  $('dr-print').onclick = printDrawing;
  $('dr-close').onclick = () => $('draw-dlg').close();
  $('an-fem').onclick = () => { $('fem-status').textContent = ''; $('fem-dlg').showModal(); };
  $('fem-run').onclick = runFem;
  $('fem-close').onclick = () => $('fem-dlg').close();
  $('fem-clear').onclick = clearStress;
}
