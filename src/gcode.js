import * as THREE from 'three';

// Orca-style feature colours.
export const TYPE_COLORS = {
  'Outer wall': '#ff9d2e', 'Inner wall': '#ffe14d', 'Overhang wall': '#3d8bff', 'Sparse infill': '#e5484d',
  'Internal solid infill': '#a259ff', 'Top surface': '#ff5d8f', 'Bottom surface': '#2fbf71', 'Bridge': '#4cc9f0',
  'Internal Bridge': '#4cc9f0', 'Gap infill': '#ffffff', 'Support': '#3fcf8e', 'Support interface': '#19a974',
  'Skirt': '#9aa4b5', 'Brim': '#9aa4b5', 'Custom': '#6b7280',
};
const colorFor = t => new THREE.Color(TYPE_COLORS[t] || '#9aa4b5');

// Parse G-code into extrusion line segments grouped per layer.
export function parseGcode(text, center) {
  const pos = [], col = [], layerEnd = [], layerZ = [];
  let x = 0, y = 0, z = 0, e = 0, relE = true, absXYZ = true, type = 'Custom', c = colorFor(type), layer = -1;
  const lines = text.split('\n');
  const push = (x0, y0, z0, x1, y1, z1) => {
    pos.push(x0 - center[0], z0, -(y0 - center[1]), x1 - center[0], z1, -(y1 - center[1]));
    col.push(c.r, c.g, c.b, c.r, c.g, c.b);
  };
  // G2 (clockwise) / G3 around (x + i, y + j), drawn as short segments
  const arc = (ccw, i, j, nx, ny, nz) => {
    const cx = x + i, cy = y + j, r = Math.hypot(i, j), a0 = Math.atan2(-j, -i);
    let sweep = Math.atan2(ny - cy, nx - cx) - a0;
    if (ccw && sweep <= 1e-9) sweep += 2 * Math.PI;
    if (!ccw && sweep >= -1e-9) sweep -= 2 * Math.PI;
    const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 18)));
    let px = x, py = y, pz = z;
    for (let k = 1; k <= n; k++) {
      const a = a0 + sweep * k / n;
      const qx = k === n ? nx : cx + r * Math.cos(a), qy = k === n ? ny : cy + r * Math.sin(a), qz = z + (nz - z) * k / n;
      push(px, py, pz, qx, qy, qz);
      px = qx; py = qy; pz = qz;
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.charCodeAt(0) === 59) { // ';'
      // Orca writes ;LAYER_CHANGE ;TYPE: ;Z: — Bambu printers get ; CHANGE_LAYER ; FEATURE: ; Z_HEIGHT:
      const tag = /^; ?(TYPE|FEATURE|Z|Z_HEIGHT):(.*)/.exec(l);
      if (l.startsWith(';LAYER_CHANGE') || l.startsWith('; CHANGE_LAYER')) {
        if (layer >= 0) layerEnd[layer] = pos.length / 3;
        layer++;
      } else if (tag && (tag[1] === 'TYPE' || tag[1] === 'FEATURE')) { type = tag[2].trim(); c = colorFor(type); }
      else if (tag && layer >= 0) layerZ[layer] = parseFloat(tag[2]);
      continue;
    }
    if (l.startsWith('M82')) relE = false;
    else if (l.startsWith('M83')) relE = true;
    else if (l.startsWith('G90')) absXYZ = true;
    else if (l.startsWith('G91')) absXYZ = false;
    else if (l.startsWith('G92')) { const m = /E(-?[\d.]+)/.exec(l); if (m) e = parseFloat(m[1]); }
    else if (l.startsWith('G1 ') || l.startsWith('G0 ') || l.startsWith('G2 ') || l.startsWith('G3 ')) {
      let nx = x, ny = y, nz = z, ne = null, ci = null, cj = null;
      for (const w of l.split(';')[0].trim().split(/\s+/).slice(1)) {
        const v = parseFloat(w.slice(1));
        if (Number.isNaN(v)) continue;
        switch (w[0]) {
          case 'X': nx = absXYZ ? v : x + v; break;
          case 'Y': ny = absXYZ ? v : y + v; break;
          case 'Z': nz = absXYZ ? v : z + v; break;
          case 'E': ne = v; break;
          case 'I': ci = v; break;
          case 'J': cj = v; break;
        }
      }
      let de = 0;
      if (ne !== null) { de = relE ? ne : ne - e; e = relE ? e : ne; }
      if (de > 0 && layer >= 0 && type !== 'Custom') {
        if ((l[1] === '2' || l[1] === '3') && (ci !== null || cj !== null)) arc(l[1] === '3', ci ?? 0, cj ?? 0, nx, ny, nz);
        else if (nx !== x || ny !== y) push(x, y, z, nx, ny, nz);
      }
      x = nx; y = ny; z = nz;
    }
  }
  if (layer >= 0) layerEnd[layer] = pos.length / 3;
  for (let i = 0; i < layerEnd.length; i++) if (layerEnd[i] === undefined) layerEnd[i] = layerEnd[i - 1] || 0;
  return { pos: new Float32Array(pos), col: new Float32Array(col), layerEnd, layerZ };
}

export function gcodeStats(text) {
  const g = re => (re.exec(text) || [])[1];
  // one value per filament slot
  const sum = list => (list ? String(list.split(',').reduce((s, v) => s + (parseFloat(v) || 0), 0)) : undefined);
  return {
    // a line of its own: object names are copied into comments too
    time: g(/^; estimated printing time \(normal mode\) = (.+)/m) || g(/total estimated time: ([^;\n]+)/),
    grams: g(/; total filament used \[g\] = ([\d.]+)/) || sum(g(/; (?:total )?filament (?:used|weight) \[g\] ?[=:] ?([\d., ]+)/)),
    mm: sum(g(/; (?:total )?filament (?:used|length) \[mm\] ?[=:] ?([\d., ]+)/)),
    layers: g(/; total layer number: (\d+)/) || g(/; total layers count = (\d+)/),
  };
}
