// "My printers": every printer the user has set up, as in Orca. The settings form always holds the selected one;
// switching saves the form into its entry and loads the next. Kept with the other settings, so devices share it.
const KEY = 'j3d-fleet';
export const FIELDS = ['pr-model', 'pr-type', 'pr-format', 'pr-url', 'pr-key', 'pr-serial', 'bed-x', 'bed-y', 'bed-z', 'sl-process', 'sl-filament'];

let state = null;
try { state = JSON.parse(localStorage.getItem(KEY)); } catch { /* start again */ }
const write = () => localStorage.setItem(KEY, JSON.stringify(state));
const newId = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export const exists = () => !!state?.printers?.length;
export const list = () => state?.printers ?? [];
export const active = () => list().find(p => p.id === state.active) ?? list()[0];

const unused = name => {
  let out = name;
  for (let i = 2; list().some(p => p.name === out); i++) out = `${name} ${i}`;
  return out;
};

// values: the form's fields. A new printer starts with no connection, so nothing prints to the wrong machine.
export function add(name, values) {
  const printer = { id: newId(), name: unused(name), ...values };
  state = { printers: [...list(), printer], active: printer.id };
  write();
  return printer;
}

export function update(values) {
  const p = active();
  if (!p) return;
  Object.assign(p, values);
  write();
}

export function rename(name) {
  const p = active(), clean = name.trim().slice(0, 40);
  if (!p || !clean || clean === p.name) return;
  p.name = unused(clean);
  p.named = true;
  write();
}

// until the user names a printer, it is called after its model
export function autoName(label) {
  const p = active();
  if (!p || p.named || p.name === label) return;
  p.name = '';
  p.name = unused(label);
  write();
}

export function select(id) {
  if (!list().some(p => p.id === id)) return null;
  state.active = id;
  write();
  return active();
}

export function remove(id) {
  if (list().length < 2) return null;
  state.printers = state.printers.filter(p => p.id !== id);
  if (state.active === id) state.active = state.printers[0].id;
  write();
  return active();
}
