import * as THREE from 'three';
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

export function download(data, filename, type = 'application/octet-stream') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Clone meshes into a plain group (no gizmo/helpers) for export.
function exportGroup(meshes) {
  const g = new THREE.Group();
  for (const m of meshes) {
    m.updateWorldMatrix(true, false);
    const c = new THREE.Mesh(m.geometry, m.material);
    m.matrixWorld.decompose(c.position, c.quaternion, c.scale);
    g.add(c);
  }
  g.updateMatrixWorld(true);
  return g;
}

export const bounds = meshes => new THREE.Box3().setFromObject(exportGroup(meshes));

export function toSTL(meshes) {
  return new STLExporter().parse(exportGroup(meshes), { binary: true });
}
export const toOBJ = meshes => new OBJExporter().parse(exportGroup(meshes));
export const toGLB = meshes =>
  new Promise((res, err) => new GLTFExporter().parse(exportGroup(meshes), res, err, { binary: true }));

const ffQuery = (cfg, extra = {}) => new URLSearchParams({
  ip: cfg.url.replace(/^https?:\/\//, '').replace(/[:/].*$/, ''), serial: cfg.serial, code: cfg.key, ...extra,
});

export async function flashforgeDetail(cfg) {
  const r = await (await fetch('/api/flashforge/detail?' + ffQuery(cfg))).json();
  if (r.error) throw new Error(r.error);
  if (r.code !== 0) throw new Error(r.message);
  return r.detail;
}

export const slicerAvailable = async () => (await (await fetch('/api/slicer')).json()).available;

export async function sliceStl(blob) {
  const r = await fetch('/api/slice', { method: 'POST', body: blob });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Slicer failed (${r.status})`);
  return r.blob();
}

export async function sendFlashforge(gcode, name, cfg, { print = false, level = true } = {}) {
  const q = ffQuery(cfg, { name, print: print ? '1' : '0', level: level ? '1' : '0' });
  const r = await (await fetch('/api/flashforge/upload?' + q, { method: 'POST', body: gcode })).json();
  if (r.error) throw new Error(r.error);
  if (r.code !== 0) throw new Error(r.message);
}

export async function sendToPrinter(blob, name, cfg) {
  const base = cfg.url.replace(/\/$/, '');
  const form = new FormData();
  form.append('file', blob, name);
  let res;
  if (cfg.type === 'octoprint') {
    form.append('select', 'true');
    res = await fetch(`${base}/api/files/local`, { method: 'POST', headers: { 'X-Api-Key': cfg.key }, body: form });
  } else if (cfg.type === 'moonraker') {
    res = await fetch(`${base}/server/files/upload`, { method: 'POST', headers: cfg.key ? { 'X-Api-Key': cfg.key } : {}, body: form });
  } else throw new Error('No printer configured');
  if (!res.ok) throw new Error(`Printer responded ${res.status}`);
}
