// Things that happen at a height while the plate prints: pauses, filament changes and custom G-code. Each is
// { z, type: 'pause' | 'filament' | 'gcode', filament?, color?, gcode? }; server/threemf.js writes them into the 3MF.
// Callers record a change with ctx.pushHistory(), which also marks the slice out of date.
let list = [];
const listeners = new Set();

export const get = () => list.map(e => ({ ...e }));
export function set(next) {
  list = (Array.isArray(next) ? next : []).filter(e => e && Number(e.z) > 0).map(e => ({ ...e, z: Number(e.z) }));
  listeners.forEach(f => f(get()));
}
export const onChange = f => { listeners.add(f); return () => listeners.delete(f); };
// filament slots that are changed to, which the slicer needs profiles for
export const slots = () => list.filter(e => e.type === 'filament').map(e => e.filament || 1);
