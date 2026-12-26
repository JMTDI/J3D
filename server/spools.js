// Filament rolls and which printer slot each one is loaded in (spools.json in the data folder). Kept apart from the
// synced settings because the server changes the remaining weight itself.
import { randomBytes } from 'node:crypto';
import { jsonFile } from './jsonfile.js';

const store = jsonFile('spools.json', () => ({ spools: [], assign: {} }));

const text = (v, n) => String(v ?? '').trim().slice(0, n);
const grams = v => Math.round(Math.min(100000, Math.max(0, +v || 0)) * 100) / 100;

export const list = () => store.read();

export function save(input) {
  const name = text(input.name, 60);
  if (!name) throw new Error('Give the spool a name');
  const fields = {
    name, material: text(input.material, 30) || 'PLA',
    color: /^#[0-9a-f]{6}$/i.test(input.color) ? input.color : '#cccccc',
    total: grams(input.total) || 1000, left: grams(input.left ?? input.total ?? 1000),
    price: Math.min(100000, Math.max(0, +input.price || 0)),
  };
  return store.update(d => {
    const old = d.spools.find(s => s.id === input.id);
    if (old) return Object.assign(old, fields);
    if (d.spools.length >= 500) throw new Error('Too many spools: remove some first');
    const spool = { id: 's' + randomBytes(6).toString('hex'), ...fields };
    d.spools.push(spool);
    return spool;
  });
}

export function remove(id) {
  return store.update(d => {
    d.spools = d.spools.filter(s => s.id !== id);
    for (const slots of Object.values(d.assign)) for (const [k, v] of Object.entries(slots)) if (v === id) delete slots[k];
  });
}

export function assign(printerId, slot, spoolId) {
  const key = text(printerId, 40), n = Math.round(+slot);
  // "__proto__" or "constructor" would name something every object has, and writing there would change them all
  if (!/^\w+$/.test(key) || key in Object.prototype || !(n >= 1 && n <= 4)) throw new Error('unknown printer slot');
  return store.update(d => {
    if (spoolId && !d.spools.some(s => s.id === spoolId)) throw new Error('unknown spool');
    // a roll can only be loaded in one place
    if (spoolId) for (const slots of Object.values(d.assign)) for (const [k, v] of Object.entries(slots)) if (v === spoolId) delete slots[k];
    const slots = (d.assign[key] ||= {});
    if (spoolId) slots[n] = spoolId;
    else delete slots[n];
  });
}

// Puts `give` back on the rolls, takes `take` off them, and returns what was really taken (a roll can't go below 0).
export function adjust(give = [], take = []) {
  return store.update(d => {
    const roll = id => d.spools.find(s => s.id === id);
    for (const g of give) { const s = roll(g.id); if (s) s.left = grams(s.left + g.grams); }
    return take.map(t => {
      const s = roll(t.id);
      if (!s) return null;
      const used = grams(Math.min(s.left, t.grams));
      s.left = grams(s.left - used);
      return { id: t.id, grams: used };
    }).filter(Boolean);
  });
}
