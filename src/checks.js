// Pre-print checks: bed fit, overhangs, thin walls, hole tolerances and (when a stress test has run) strength.
// Everything runs in the browser on the scene meshes; hole sizes come from the Model tree.
import { box, worldTris } from './geom.js';
import * as design from './design.js';
import * as analyze from './analyze.js';

const $ = id => document.getElementById(id);
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let ctx;

const RANK = { pass: 0, info: 0, warn: 1, fail: 2 };
const worst = list => list.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'pass');
const SCREWS = [2, 2.5, 3, 4, 5, 6, 8, 10, 12];
// Typical FDM yield strengths (MPa) along the layers; printed parts are weaker across layers, so they are derated.
const YIELD = { pla: [50, 0.5], petg: [45, 0.5], abs: [40, 0.5], aluminium: [270, 1], steel: [250, 1] };

const normals = tris => {
  const n = new Float32Array(tris.length / 3);
  for (let i = 0, k = 0; i < tris.length; i += 9, k += 3) {
    const ux = tris[i + 3] - tris[i], uy = tris[i + 4] - tris[i + 1], uz = tris[i + 5] - tris[i + 2];
    const vx = tris[i + 6] - tris[i], vy = tris[i + 7] - tris[i + 1], vz = tris[i + 8] - tris[i + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1;
    n[k] = x / l; n[k + 1] = y / l; n[k + 2] = z / l;
  }
  return n;
};
const area = (tris, i) => {
  const ux = tris[i + 3] - tris[i], uy = tris[i + 4] - tris[i + 1], uz = tris[i + 5] - tris[i + 2];
  const vx = tris[i + 6] - tris[i], vy = tris[i + 7] - tris[i + 1], vz = tris[i + 8] - tris[i + 2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
};

// Area share needing support if the part is printed with `down` (unit vector) facing the bed.
function overhang(tris, nrm, down) {
  let lo = Infinity;
  const h = i => -(tris[i] * down[0] + tris[i + 1] * down[1] + tris[i + 2] * down[2]);
  for (let i = 0; i < tris.length; i += 3) lo = Math.min(lo, h(i));
  let bad = 0, all = 0, bed = 0;
  for (let i = 0, k = 0; i < tris.length; i += 9, k += 3) {
    const a = area(tris, i), d = nrm[k] * down[0] + nrm[k + 1] * down[1] + nrm[k + 2] * down[2];
    all += a;
    if (d > 0.7071) {
      if (d > 0.99 && Math.max(h(i), h(i + 3), h(i + 6)) < lo + 0.2) bed += a;
      else bad += a;
    }
  }
  return { share: all ? bad / all : 0, bed, all };
}

const DIRS = { '-Y (as placed)': [0, -1, 0], '+Y': [0, 1, 0], '-X': [-1, 0, 0], '+X': [1, 0, 0], '-Z': [0, 0, -1], '+Z': [0, 0, 1] };
const FACE = { '+Y': 'top', '-X': 'left', '+X': 'right', '-Z': 'back', '+Z': 'front' };

// Nearest-hit distance of a double-sided ray against all triangles (Möller–Trumbore, no allocation).
function nearest(tris, ox, oy, oz, dx, dy, dz) {
  let best = Infinity;
  for (let i = 0; i < tris.length; i += 9) {
    const e1x = tris[i + 3] - tris[i], e1y = tris[i + 4] - tris[i + 1], e1z = tris[i + 5] - tris[i + 2];
    const e2x = tris[i + 6] - tris[i], e2y = tris[i + 7] - tris[i + 1], e2z = tris[i + 8] - tris[i + 2];
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x, det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det, tx = ox - tris[i], ty = oy - tris[i + 1], tz = oz - tris[i + 2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t > 0.03 && t < best) best = t;
  }
  return best;
}

const tick = () => new Promise(r => setTimeout(r));

// Wall thickness: shoot rays inward from random surface points and measure to the opposite surface.
async function thickness(tris, nrm, onProgress) {
  const count = tris.length / 9, want = count > 100000 ? 150 : count > 30000 ? 300 : 500, out = [];
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let s = 0; s < want; s++) {
    const t = Math.floor(rnd() * count), i = t * 9, k = t * 3;
    if (area(tris, i) < 0.05) continue;
    const ox = (tris[i] + tris[i + 3] + tris[i + 6]) / 3, oy = (tris[i + 1] + tris[i + 4] + tris[i + 7]) / 3, oz = (tris[i + 2] + tris[i + 5] + tris[i + 8]) / 3;
    const d = nearest(tris, ox - nrm[k] * 0.02, oy - nrm[k + 1] * 0.02, oz - nrm[k + 2] * 0.02, -nrm[k], -nrm[k + 1], -nrm[k + 2]);
    if (d < Infinity) out.push(d + 0.02);
    if (s % 40 === 39) { onProgress(s / want); await tick(); }
  }
  return out.sort((a, b) => a - b);
}

// Hole diameters declared in the Model tree: Hole features, sketch circles, cut cylinders, CadQuery hole parameters.
export function holeDiameters() {
  const out = [];
  const snap = design.snapshot();
  snap.bodies.forEach(b => b.features.forEach(f => {
    if (f.enabled === false) return;
    const where = `${b.name}`;
    if (f.type === 'hole') out.push({ d: 2 * f.r, where });
    else if (f.type === 'cylinder' && f.op === 'cut') out.push({ d: 2 * f.r, where });
    else if (f.type === 'csketch' || f.type === 'sketch') {
      for (const c of String(f.circles || '').split(/[;\n]/)) { const r = +c.split(',')[2]; if (r > 0) out.push({ d: 2 * r, where }); }
    } else if (f.type === 'cadquery') {
      for (const p of design.cqParams(f.code)) if (/hole|bore/i.test(p.name) && p.value > 0) out.push({ d: p.value, where: `${where} (${p.name})` });
    }
  }));
  return out;
}

function holeCheck() {
  const holes = holeDiameters();
  if (!holes.length) return { id: 'holes', label: 'Hole tolerances', status: 'info', detail: 'No holes found in the Model tree to check.' };
  const issues = [], seen = new Set();
  for (const h of holes) {
    const key = `${h.d.toFixed(2)}|${h.where}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const n = SCREWS.reduce((a, b) => (Math.abs(b - h.d) < Math.abs(a - h.d) ? b : a));
    if (h.d < 1) issues.push({ s: 'fail', t: `Ø${h.d.toFixed(1)} mm hole (${h.where}) is too small to print reliably` });
    else if (h.d >= n - 0.3 && h.d < n + 0.25) issues.push({ s: 'warn', t: `Ø${h.d.toFixed(2)} mm hole (${h.where}) is a tight fit for a ${n} mm screw or pin: FDM holes print about 0.2 mm small. Use Ø${(n + 0.4).toFixed(1)} mm for clearance.` });
  }
  const mates = design.snapshot();
  if (!mates.fuse) for (const b of mates.bodies) if (b.mate.mode !== 'none' && b.mate.ref >= 0 && (+b.mate.gap || 0) < 0.2 && b.features.length)
    issues.push({ s: 'info', t: `${b.name} mates with a ${+b.mate.gap || 0} mm gap. Sliding or snap fits need 0.2–0.4 mm (FDM accuracy is about ±0.5 mm); fine if you will glue it.` });
  const status = worst(issues.map(i => i.s));
  return { id: 'holes', label: 'Hole tolerances', status, detail: issues.length ? issues.map(i => i.t).join('\n') : `${holes.length} hole(s) have printable clearance.` };
}

function bedChecks(items, bed) {
  const rows = [];
  const fit = [];
  let foot = 0;
  for (const it of items) {
    const s = it.size;
    foot += s.x * s.z;
    if (s.x <= bed[0] && s.z <= bed[1] && s.y <= bed[2]) continue;
    if (s.z <= bed[0] && s.x <= bed[1] && s.y <= bed[2]) fit.push({ s: 'warn', t: `${it.name} fits only turned 90° (${s.x.toFixed(0)} × ${s.z.toFixed(0)} mm on a ${bed[0]} × ${bed[1]} bed).` });
    else {
      const k = Math.max(s.x / bed[0], s.z / bed[1], s.y / bed[2]);
      fit.push({ s: 'fail', t: `${it.name} is ${s.x.toFixed(0)} × ${s.z.toFixed(0)} × ${s.y.toFixed(0)} mm; the build volume is ${bed.join(' × ')} mm. Scale to ${Math.floor(100 / k)}% or split it into parts.` });
    }
  }
  if (!fit.length && foot > bed[0] * bed[1] * 0.85) fit.push({ s: 'warn', t: `All parts together use ${(100 * foot / (bed[0] * bed[1])).toFixed(0)}% of the bed; they may need two plates.` });
  rows.push({ id: 'bed', label: 'Bed fit', status: worst(fit.map(f => f.s)), detail: fit.length ? fit.map(f => f.t).join('\n') : `All ${items.length} object(s) fit the ${bed.join(' × ')} mm build volume.` });
  return rows;
}

async function perObject(it, onProgress) {
  const nrm = normals(it.tris), rows = [];
  const cur = overhang(it.tris, nrm, DIRS['-Y (as placed)']);
  let best = ['-Y (as placed)', cur];
  for (const [k, d] of Object.entries(DIRS)) { const o = overhang(it.tris, nrm, d); if (o.share < best[1].share - 0.02) best = [k, o]; }
  const pct = cur.share * 100;
  let detail = `${it.name}: ${pct.toFixed(1)}% of the surface overhangs more than 45°.`;
  if (best[0] !== '-Y (as placed)') detail += ` Printing it on its ${FACE[best[0]]} instead would cut that to ${(best[1].share * 100).toFixed(1)}%.`;
  else if (pct >= 3) detail += ' Add supports, or add chamfers to the overhanging edges.';
  rows.push({ id: 'overhang', label: 'Overhangs', status: pct < 3 ? 'pass' : pct < 15 ? 'warn' : 'fail', detail, obj: it.name });

  const footprint = it.size.x * it.size.z;
  const contact = cur.bed;
  const weak = contact < Math.max(25, footprint * 0.02);
  rows.push({ id: 'bed-contact', label: 'Bed contact', obj: it.name, status: weak ? 'warn' : 'pass',
    detail: weak ? `${it.name}: only ${contact.toFixed(0)} mm² touches the bed. Use a brim, or rotate it onto a flat face.` : `${it.name}: ${contact.toFixed(0)} mm² flat on the bed.` });

  const th = await thickness(it.tris, nrm, onProgress);
  if (th.length < 20) rows.push({ id: 'walls', label: 'Wall thickness', obj: it.name, status: 'info', detail: `${it.name}: could not sample enough of the surface.` });
  else {
    const f08 = th.filter(t => t < 0.8).length / th.length, f12 = th.filter(t => t < 1.2).length / th.length, min = th[0];
    rows.push({ id: 'walls', label: 'Wall thickness', obj: it.name, status: f08 > 0.03 ? 'fail' : f12 > 0.05 ? 'warn' : 'pass',
      detail: `${it.name}: thinnest sampled wall ${min.toFixed(2)} mm; ${(f12 * 100).toFixed(0)}% of samples are under 1.2 mm.${f12 > 0.05 ? ' A 0.4 mm nozzle needs walls of at least 0.8 mm (1.2 mm recommended); thicken them.' : ''}` });
  }
  return rows;
}

function stressCheck() {
  const r = analyze.femSummary();
  if (!r) return { id: 'stress', label: 'Strength (stress test)', status: 'info', detail: 'No stress test has run on this model yet.', action: 'fem' };
  const [yieldMpa, knock] = YIELD[r.material] || YIELD.pla;
  const allow = yieldMpa * knock, sf = allow / Math.max(r.max_vm, 1e-9);
  return { id: 'stress', label: 'Strength (stress test)', status: sf >= 2 ? 'pass' : sf >= 1 ? 'warn' : 'fail',
    detail: `Peak von Mises stress ${r.max_vm.toPrecision(3)} MPa against ${allow.toFixed(0)} MPa usable strength (${r.material.toUpperCase()}${knock < 1 ? `, derated ${knock * 100}% for layer lines` : ''}): safety factor ${sf.toFixed(1)}. ${sf >= 2 ? 'Good margin.' : sf >= 1 ? 'Marginal: thicken the stressed area, add fillets, or use a stronger material.' : 'Expected to break under this load: reinforce it or print it stronger.'}  Deflection ${r.max_disp.toPrecision(3)} mm.`,
    action: 'fem' };
}

export async function runChecks(onProgress = () => {}) {
  const bed = ctx.cfg().bed;
  const THREE = ctx.THREE;
  const items = ctx.solids().map(m => { const tris = worldTris(m); return { name: m.userData.name || 'Part', tris, size: box(tris).getSize(new THREE.Vector3()) }; });
  if (!items.length) return null;
  const rows = [...bedChecks(items, bed)];
  for (let i = 0; i < items.length; i++) rows.push(...await perObject(items[i], p => onProgress((i + p) / items.length)));
  rows.push(holeCheck(), stressCheck());
  return rows;
}

// Cheap synchronous subset used when sending the plate to the slicer.
export function quickProblems() {
  const bed = ctx.cfg().bed, THREE = ctx.THREE;
  const items = ctx.solids().map(m => ({ name: m.userData.name || 'Part', size: box(worldTris(m)).getSize(new THREE.Vector3()) }));
  return bedChecks(items, bed).filter(r => r.status === 'fail' || r.status === 'warn').map(r => r.detail);
}

function render(rows) {
  const list = $('chk-rows');
  list.innerHTML = '';
  const label = { pass: 'Pass', warn: 'Warning', fail: 'Fail', info: 'Note' };
  for (const r of rows) {
    const li = document.createElement('li');
    li.className = 'chk ' + r.status;
    li.innerHTML = `<span class="badge">${label[r.status]}</span><div><b>${esc(r.label)}</b><div class="muted">${esc(r.detail).replace(/\n/g, '<br>')}</div></div>`;
    if (r.action === 'fem') {
      const b = document.createElement('button');
      b.textContent = r.status === 'info' ? 'Run stress test' : 'Re-run'; b.className = 'sm';
      b.onclick = () => { $('chk-dlg').close(); $('an-fem').click(); };
      li.appendChild(b);
    }
    list.appendChild(li);
  }
  const w = worst(rows.map(r => r.status));
  const n = s => rows.filter(r => r.status === s).length;
  $('chk-summary').className = 'chk-summary ' + w;
  $('chk-summary').textContent = w === 'fail' ? `Not ready: ${n('fail')} problem(s) to fix before printing.` : w === 'warn' ? `Printable, with ${n('warn')} warning(s).` : 'Looks good to print.';
}

async function open() {
  if (!ctx.solids().length) return ctx.toast('Add or generate a model first');
  $('chk-dlg').showModal();
  $('chk-summary').className = 'chk-summary';
  $('chk-summary').textContent = 'Checking…';
  $('chk-rows').innerHTML = '';
  $('chk-run').disabled = true;
  try {
    const rows = await runChecks(p => { $('chk-summary').textContent = `Checking… ${Math.round(p * 100)}%`; });
    render(rows);
  } catch (e) { $('chk-summary').textContent = 'Check failed: ' + e.message; } finally { $('chk-run').disabled = false; }
}

export function init(c) {
  ctx = c;
  $('p-check').onclick = open;
  $('chk-run').onclick = open;
  $('chk-close').onclick = () => $('chk-dlg').close();
}
