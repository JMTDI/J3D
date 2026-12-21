import * as THREE from 'three';

// Orca-style feature colours.
export const TYPE_COLORS = {
  'Outer wall': '#ff9d2e', 'Inner wall': '#ffe14d', 'Overhang wall': '#3d8bff', 'Sparse infill': '#e5484d',
  'Internal solid infill': '#a259ff', 'Top surface': '#ff5d8f', 'Bottom surface': '#2fbf71', 'Bridge': '#4cc9f0',
  'Internal Bridge': '#4cc9f0', 'Gap infill': '#ffffff', 'Support': '#3fcf8e', 'Support interface': '#19a974',
  'Skirt': '#9aa4b5', 'Brim': '#9aa4b5', 'Custom': '#6b7280',
};
const colorFor = t => new THREE.Color(TYPE_COLORS[t] || '#9aa4b5');

// Parse G-code into extrusion line segments grouped per layer. Arcs are drawn as chords.
export function parseGcode(text, bed) {
  const pos = [], col = [], layerEnd = [], layerZ = [];
  let x = 0, y = 0, z = 0, e = 0, relE = true, absXYZ = true, type = 'Custom', c = colorFor(type), layer = -1;
  const lines = text.split('\n');
  const push = (x0, y0, z0, x1, y1, z1) => {
    pos.push(x0 - bed[0] / 2, z0, -(y0 - bed[1] / 2), x1 - bed[0] / 2, z1, -(y1 - bed[1] / 2));
    col.push(c.r, c.g, c.b, c.r, c.g, c.b);
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.charCodeAt(0) === 59) { // ';'
      if (l.startsWith(';LAYER_CHANGE')) {
        if (layer >= 0) layerEnd[layer] = pos.length / 3;
        layer++;
      } else if (l.startsWith(';TYPE:')) { type = l.slice(6).trim(); c = colorFor(type); }
      else if (l.startsWith(';Z:') && layer >= 0) layerZ[layer] = parseFloat(l.slice(3));
      continue;
    }
    if (l.startsWith('M82')) relE = false;
    else if (l.startsWith('M83')) relE = true;
    else if (l.startsWith('G90')) absXYZ = true;
    else if (l.startsWith('G91')) absXYZ = false;
    else if (l.startsWith('G92')) { const m = /E(-?[\d.]+)/.exec(l); if (m) e = parseFloat(m[1]); }
    else if (l.startsWith('G1 ') || l.startsWith('G0 ') || l.startsWith('G2 ') || l.startsWith('G3 ')) {
      let nx = x, ny = y, nz = z, ne = null;
      for (const w of l.split(';')[0].trim().split(/\s+/).slice(1)) {
        const v = parseFloat(w.slice(1));
        if (Number.isNaN(v)) continue;
        switch (w[0]) {
          case 'X': nx = absXYZ ? v : x + v; break;
          case 'Y': ny = absXYZ ? v : y + v; break;
          case 'Z': nz = absXYZ ? v : z + v; break;
          case 'E': ne = v; break;
        }
      }
      let de = 0;
      if (ne !== null) { de = relE ? ne : ne - e; e = relE ? e : ne; }
      if (de > 0 && layer >= 0 && type !== 'Custom' && (nx !== x || ny !== y)) push(x, y, z, nx, ny, nz);
      x = nx; y = ny; z = nz;
    }
  }
  if (layer >= 0) layerEnd[layer] = pos.length / 3;
  for (let i = 0; i < layerEnd.length; i++) if (layerEnd[i] === undefined) layerEnd[i] = layerEnd[i - 1] || 0;
  return { pos: new Float32Array(pos), col: new Float32Array(col), layerEnd, layerZ };
}

export function gcodeStats(text) {
  const g = re => (re.exec(text) || [])[1];
  return {
    time: g(/; estimated printing time \(normal mode\) = (.+)/),
    grams: g(/; total filament used \[g\] = ([\d.]+)/),
    mm: g(/; filament used \[mm\] = ([\d.]+)/),
    layers: g(/; total layer number: (\d+)/) || g(/; total layers count = (\d+)/),
  };
}
