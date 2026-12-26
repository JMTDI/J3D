import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

// File base name from the scene: the most common object name, slugified.
export function autoName(solids, fallback = 'model') {
  const count = new Map();
  for (const m of solids || []) {
    const n = (m.userData?.name || '').trim();
    if (n && !/^(box|sphere|cylinder|cone|torus|mesh)$/i.test(n)) count.set(n, (count.get(n) || 0) + 1);
  }
  const best = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  const slug = (best || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').toLowerCase().slice(0, 40);
  return slug || fallback;
}

export function download(data, filename, type = 'application/octet-stream') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Clone meshes into a plain group (no gizmo/helpers) for export.
function exportGroup(meshes, zUp = false) {
  const g = new THREE.Group();
  if (zUp) g.rotation.x = Math.PI / 2; // editor is Y-up, slicers expect Z-up
  for (const m of meshes) {
    m.updateWorldMatrix(true, false);
    const c = new THREE.Mesh(m.geometry, m.material);
    m.matrixWorld.decompose(c.position, c.quaternion, c.scale);
    g.add(c);
  }
  g.updateMatrixWorld(true);
  return g;
}

// precise measures every vertex; without it a rotated round shape reads bigger than it is
export const bounds = (meshes, precise) => new THREE.Box3().setFromObject(exportGroup(meshes), precise);

export function toSTL(meshes) {
  return new STLExporter().parse(exportGroup(meshes, true), { binary: true });
}
export const toOBJ = meshes => new OBJExporter().parse(exportGroup(meshes, true));
export const toGLB = meshes =>
  new Promise((res, err) => new GLTFExporter().parse(exportGroup(meshes), res, err, { binary: true }));

// The check code and serial number go in headers (URL-encoded, so any characters work), not in the address, which
// ends up in the logs of whatever forwards it (the public address).
export const flashforgeFetch = (what, cfg, extra = {}, init = {}) => fetch(`/api/flashforge/${what}?` + new URLSearchParams({
  ip: cfg.url.replace(/^https?:\/\//, '').replace(/[:/].*$/, ''), ...extra,
}), { ...init, headers: { 'X-Printer-Serial': encodeURIComponent(cfg.serial), 'X-Printer-Code': encodeURIComponent(cfg.key) } });

export async function flashforgeDetail(cfg) {
  const r = await (await flashforgeFetch('detail', cfg)).json();
  if (r.error) throw new Error(r.error);
  if (r.code !== 0) throw new Error(r.message);
  return r.detail;
}

export const slicerInfo = async (model = '') => (await fetch('/api/slicer?' + new URLSearchParams({ model }))).json();
export const slicerAvailable = async () => (await slicerInfo()).available;

const sliced = async r => {
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Slicer failed (${r.status})`);
  const blob = await r.blob();
  blob.sliceId = r.headers.get('X-Slice-Id');
  return blob;
};

export async function slicePlate(plate, opts = {}) {
  // the options go in the body: edited G-code would overflow a URL
  const q = new TextEncoder().encode(new URLSearchParams({ ...opts, plate: '1' }).toString());
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, q.length, true);
  return sliced(await fetch('/api/slice', { method: 'POST', body: new Blob([length, q, JSON.stringify(plate)]) }));
}

export async function sendFlashforge(gcode, name, cfg, { print = false, level = true, tools = [] } = {}) {
  const extra = { name, print: print ? '1' : '0', level: level ? '1' : '0' };
  // Multi-colour: map each used tool to the material-station slot with the same number.
  if (tools.length) extra.mappings = btoa(JSON.stringify(tools.map(t => ({ toolId: t.tool, slotId: t.tool + 1, materialName: t.material, toolMaterialColor: t.color, slotMaterialColor: t.color }))));
  const r = await (await flashforgeFetch('upload', cfg, extra, { method: 'POST', body: gcode })).json();
  if (r.error) throw new Error(r.error);
  if (r.code !== 0) throw new Error(r.message);
}

export async function sendToPrinter(blob, name, cfg, { print = false } = {}) {
  let base = cfg.url.replace(/\/$/, '');
  // a bare address would otherwise be read as a path on J3D itself
  if (!/^https?:\/\//i.test(base)) base = 'http://' + base;
  const form = new FormData();
  form.append('file', blob, name);
  if (print) form.append('print', 'true');
  let res;
  if (cfg.type === 'octoprint') {
    form.append('select', 'true');
    res = await fetch(`${base}/api/files/local`, { method: 'POST', headers: { 'X-Api-Key': cfg.key }, body: form });
  } else if (cfg.type === 'moonraker') {
    res = await fetch(`${base}/server/files/upload`, { method: 'POST', headers: cfg.key ? { 'X-Api-Key': cfg.key } : {}, body: form });
  } else throw new Error('No printer configured');
  if (!res.ok) throw new Error(`Printer responded ${res.status}`);
}
