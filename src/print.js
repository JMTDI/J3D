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
