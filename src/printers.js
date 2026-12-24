// Printers J3D can slice for. Shared by the app and the slicer bridge. The two below are built in; every other
// OrcaSlicer printer is added from the catalogue (server/catalog.js) when it is picked.
export const PRINTERS = {
  ad5x: {
    label: 'Flashforge AD5X', vendor: 'Flashforge', machine: 'Flashforge AD5X 0.4 nozzle', bed: [220, 220, 220], nozzle: 0.4,
    max: { nozzle: 300, bed: 110, flow: 24 },
    short: 'AD5X', foreign: /Ender-?3 ?V3 ?SE/i, profiles: /@FF AD5X$/, process: '0.20mm Standard @FF AD5X', filament: 'Flashforge PLA Basic @FF AD5X',
  },
  ender3v3se: {
    label: 'Creality Ender-3 V3 SE', vendor: 'Creality', machine: 'Creality Ender-3 V3 SE 0.4 nozzle', bed: [220, 220, 250], nozzle: 0.4,
    max: { nozzle: 260, bed: 100, flow: 18 },
    short: 'Ender-3 V3 SE', foreign: /@FF |AD5X/, profiles: /@Creality Ender3V3SE 0\.4$|@Ender-3 V3 SE-all$/, process: '0.20mm Standard @Creality Ender3V3SE 0.4', filament: 'CR-PLA @Ender-3 V3 SE-all',
  },
};
export const printerOf = id => (Object.hasOwn(PRINTERS, id) ? PRINTERS[id] : PRINTERS.ad5x);

// Where OrcaSlicer puts plate i of n in a project: a grid running right and towards the front, a fifth of a bed apart.
export const plateOrigin = (i, n, [w, d]) => {
  const cols = Math.ceil(Math.sqrt(n));
  return [(i % cols) * w * 1.2, -Math.floor(i / cols) * d * 1.2];
};

// which presets are the printer's own (rather than imported by the user)
export const isStock = printer => name => (printer.profiles ? printer.profiles.test(name) : !!printer.system?.filament.includes(name));

// In the browser, printers picked before are remembered, so they work as soon as the page loads.
const REMEMBERED = 'j3d-printers';
const remembered = () => { try { return JSON.parse(localStorage.getItem(REMEMBERED)) || []; } catch { return []; } };
if (typeof window !== 'undefined') for (const p of remembered()) PRINTERS[p.id] ??= p;

export function remember(printer) {
  PRINTERS[printer.id] = printer;
  localStorage.setItem(REMEMBERED, JSON.stringify([printer, ...remembered().filter(p => p.id !== printer.id)].slice(0, 20)));
}

// Fetches a printer the browser doesn't know yet (or refreshes one it does).
export async function fetchPrinter(id) {
  const known = PRINTERS[id];
  if (known?.profiles) return known;
  const p = await fetch('/api/printer?' + new URLSearchParams({ id })).then(r => r.json());
  if (p.error) throw new Error(p.error);
  remember(p);
  return p;
}
