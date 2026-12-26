// Filament calibration: temperature tower, flow rate tiles and pressure advance tower for the selected printer and
// filament. The test goes on the plate with its per-height G-code and per-object settings; after printing, the value
// that looked best is saved into a new filament profile, which gets selected.
import * as events from './events.js';
import * as plates from './plates.js';
import * as cfg from './slicecfg.js';
import { printerOf } from './printers.js';
import { addModel, boxUnion, dropOrphans, layerAbove, newId, textRects } from './meshgen.js';

const $ = id => document.getElementById(id);
const LS = 'j3d-cal';
let ctx, useProfiles, listedFor, test = 'temp';

const pending = () => { try { return JSON.parse(localStorage.getItem(LS)); } catch { return null; } };
const first = v => String(v).split(',')[0].trim();
const fil = key => first(cfg.value('filament', key));
const trim = (n, places = 3) => String(+n.toFixed(places));

const TEMPS = { PLA: [230, 190], PETG: [255, 225], ABS: [265, 235], ASA: [270, 240], TPU: [240, 210], PA: [285, 255], PC: [290, 260] };
const FLOW = { coarse: 5, normal: 2, fine: 1 };
const PA_COMMAND = { klipper: v => `SET_PRESSURE_ADVANCE ADVANCE=${v}`, marlin: v => `M900 K${v}`, marlin2: v => `M900 K${v}`, reprapfirmware: v => `M572 D0 S${v}` };
const TITLES = { temp: 'Temperature tower', flow: 'Flow rate test', pa: 'Pressure advance tower' };

// label on a vertical face at y = 0, standing out 0.6 mm towards the front
function faceLabel(text, x, width, z, h) {
  const t = textRects(text, h), x0 = x + (width - t.width) / 2;
  return t.rects.map(([u0, u1, v0, v1]) => [x0 + u0, x0 + u1, -0.6, 0, z + v0, z + v1]);
}

const BASE = 1.2;
// one block per temperature: two posts joined by a bridge, with a small ledge that overhangs
function tempTower(values) {
  const H = 8, boxes = [[-2, 38, -3, 11, 0, BASE]];
  values.forEach((v, i) => {
    const z = BASE + i * H;
    boxes.push([0, 14, 0, 8, z, z + H], [28, 36, 0, 8, z, z + H], [14, 28, 0, 8, z + H - 1, z + H], [36, 39, 0, 8, z + H - 1, z + H],
      ...faceLabel(v.label, 0, 14, z + 1.5, 5));
  });
  return { tris: boxUnion(boxes), H };
}

function paTower(values) {
  const H = 6, W = 40, D = 30;
  const boxes = [[0, W, 0, D, 0, BASE + values.length * H]];
  values.forEach((v, i) => boxes.push(...faceLabel(v.label, 0, W, BASE + i * H + 1, 4)));
  return { tris: boxUnion(boxes), H };
}

// a tile whose top surface is judged, with its percentage on a low tab in front
function flowTile(label) {
  const t = textRects(label, 5), x0 = (26 - t.width) / 2;
  return boxUnion([[0, 26, 0, 26, 0, 2.4], [0, 26, -8, 0, 0, 1], ...t.rects.map(([u0, u1, v0, v1]) => [x0 + u0, x0 + u1, -6.5 + v0, -6.5 + v1, 1, 1.6])]);
}

function series(from, to, step, places) {
  if (![from, to, step].every(Number.isFinite) || step <= 0) throw new Error('Enter a start, an end and a step');
  const n = Math.floor(Math.abs(to - from) / step + 1e-6) + 1, dir = to < from ? -1 : 1;
  if (n < 2 || n > 25) throw new Error(`That makes ${n} steps — use between 2 and 25`);
  return Array.from({ length: n }, (_, i) => +(from + dir * i * step).toFixed(places));
}

// The values the form asks for, each with the label printed on its piece.
function valuesFor(kind, printer) {
  const num = id => ($(id).value.trim() === '' ? NaN : Number($(id).value));
  if (kind === 'temp') {
    const max = printer.max?.nozzle || 300, list = series(num('cal-from'), num('cal-to'), num('cal-step'), 0);
    if (list.some(t => t < 150 || t > max)) throw new Error(`Keep temperatures between 150 and ${max} °C`);
    return list.map(t => ({ label: String(t), value: t }));
  }
  if (kind === 'pa') {
    const list = series(num('cal-from'), num('cal-to'), num('cal-step'), 4);
    if (list.some(v => v < 0 || v > 1)) throw new Error('Pressure advance must be between 0 and 1');
    return list.map(v => ({ label: trim(v, 4), value: v }));
  }
  const step = FLOW[$('cal-range').value], now = Number(fil('filament_flow_ratio')) || 1;
  return Array.from({ length: 9 }, (_, i) => (i - 4) * step).map(p => ({ label: (p > 0 ? '+' : '') + p, value: +(now * (1 + p / 100)).toFixed(4), percent: p }));
}

function make(kind) {
  const c = ctx.cfg(), printer = printerOf(c.model);
  if (!cfg.ready() || listedFor() !== c.printerId) throw new Error('The printer profiles are still loading — try again in a moment');
  const values = valuesFor(kind, printer), id = newId('cal');
  const flavor = first(cfg.value('machine', 'gcode_flavor'));
  if (kind === 'pa' && !PA_COMMAND[flavor]) throw new Error(`The pressure advance test doesn't know the command for ${flavor || 'this'} firmware`);

  const single = kind === 'temp' ? tempTower(values) : kind === 'pa' ? paTower(values) : null;
  const height = single ? BASE + values.length * single.H : 2.4;
  if (height > c.bed[2]) throw new Error(`The tower would be ${Math.ceil(height)} mm tall, more than the printer allows — use fewer steps`);
  if (plates.isBusy()) throw new Error('Wait for the slice to finish first');
  // other work stays where it is: the test gets its own plate, and an old test on this one is replaced
  if (ctx.meshes.some(m => !m.userData.orca?.cal)) plates.open('Calibration');

  [...ctx.meshes].forEach(ctx.removeMesh);
  events.set([]);
  const color = '#f2754e', name = TITLES[kind];
  const add = (tris, settings, at, label, extra = {}) => addModel(ctx, tris, { name: label || name, at, settings, color, owner: id, extra: { cal: id, ...extra } });
  if (kind === 'temp') add(single.tris, { brim_type: 'outer_only', brim_width: '5', seam_position: 'back' }, [0, 0]);
  if (kind === 'pa') add(single.tris, {
    wall_loops: '1', sparse_infill_density: '0%', top_shell_layers: '0', bottom_shell_layers: '6', outer_wall_speed: '100',
    seam_position: 'back', brim_type: 'outer_only', brim_width: '4',
  }, [0, 0], '', { paTest: true });
  if (kind === 'flow') values.forEach((v, i) => add(flowTile(v.label), {
    print_flow_ratio: String(+(1 + v.percent / 100).toFixed(4)), top_solid_infill_flow_ratio: '1', wall_loops: '3', only_one_wall_top: '1',
    top_shell_layers: '5', bottom_shell_layers: '2', sparse_infill_density: '35%', ironing_type: 'no ironing',
  }, [(i % 3 - 1) * 30, (Math.floor(i / 3) - 1) * 38], `Flow ${v.label}%`));

  if (single) {
    const layer = Number(cfg.value('process', 'layer_height')) || 0.2;
    const start = parseFloat(cfg.value('process', 'initial_layer_print_height')) || layer;
    events.set(values.map((v, i) => ({
      z: layerAbove(BASE + i * single.H, start, layer), type: 'gcode', owner: id,
      gcode: kind === 'temp' ? `M104 S${v.value} ; temperature tower ${v.value}` : `${PA_COMMAND[flavor](v.value)} ; pressure advance tower`,
    })));
  }
  ctx.pushHistory();
  // the preview would still show the previous slice
  $('vp-model').click();
  localStorage.setItem(LS, JSON.stringify({ test: kind, id, model: c.model, filament: $('sl-filament').value, values }));
}

function removeTest(id) {
  if (plates.isBusy()) return;
  const on = plates.all().find(p => p.meshes.some(m => m.userData.orca?.cal === id));
  if (!on) return;
  plates.show(on.id);
  ctx.meshes.filter(m => m.userData.orca?.cal === id).forEach(ctx.removeMesh);
  dropOrphans(ctx);
  // the plate made for the test goes too
  if (on.name === 'Calibration' && !ctx.meshes.length && plates.count() > 1) plates.remove(on.id);
  else ctx.pushHistory();
}

const describe = (p, v) => (p.test === 'temp' ? `${v.value} °C` : p.test === 'pa' ? v.label : `${v.label} % (${trim(v.value)})`);

async function save(p, v) {
  const c = ctx.cfg();
  if (c.model !== p.model) throw new Error(`This test was made for the ${printerOf(p.model).label} — switch back to that printer first`);
  if (!cfg.ready() || listedFor() !== c.printerId) throw new Error('The printer profiles are still loading — try again in a moment');
  // edits made to the tested filament go into the new profile too
  const same = $('sl-filament').value === p.filament;
  const settings = same ? Object.fromEntries(cfg.modKeys('filament').map(k => [k, cfg.value('filament', k)])) : {};
  if (p.test === 'temp') {
    const extra = same ? Math.max(0, Number(fil('nozzle_temperature_initial_layer')) - Number(fil('nozzle_temperature'))) || 0 : 0;
    Object.assign(settings, { nozzle_temperature: String(v.value), nozzle_temperature_initial_layer: String(Math.min(v.value + extra, printerOf(c.model).max?.nozzle || 300)) });
  } else if (p.test === 'flow') settings.filament_flow_ratio = trim(v.value);
  else Object.assign(settings, { enable_pressure_advance: '1', pressure_advance: String(v.value) });
  const name = p.filament.replace(/\s*@.*$/, '').replace(/ cal( \d+)?$/, '') + ' cal';
  const r = await fetch('/api/profiles/create', { method: 'POST', body: JSON.stringify({ model: p.model, kind: 'filament', base: p.filament, name, settings, update: true }) }).then(r => r.json());
  if (r.error) throw new Error(r.error);
  await useProfiles({ filament: r.name }, { filament: Object.keys(settings) });
  return r.name;
}

function defaults() {
  const printer = printerOf(ctx.cfg().model);
  const range = test === 'temp' ? [...(TEMPS[fil('filament_type').split('-')[0]] || TEMPS.PLA), 5] : [0, printer.vendor === 'Flashforge' ? 0.06 : 0.1, printer.vendor === 'Flashforge' ? 0.005 : 0.01];
  if (test === 'temp') {
    const max = printer.max?.nozzle || 300;
    range[0] = Math.min(range[0], max); range[1] = Math.min(range[1], max);
  }
  [$('cal-from').value, $('cal-to').value, $('cal-step').value] = range;
}

const HELP = {
  temp: 'Each 8 mm block prints at its own temperature (hottest at the bottom by default). Look for clean bridges, little stringing and layers that don’t snap apart.',
  flow: 'Nine tiles with different flow. Pick the one with the smoothest top: no ridges (too much) and no gaps (too little).',
  pa: 'A one-wall tower that changes pressure advance every 6 mm. Pick the height with the sharpest corners: no bulge and no gap. Judge the back and side corners.',
};

function render() {
  const p = pending(), c = ctx.cfg();
  $('cal-for').textContent = `${printerOf(c.model).label} · filament 1: ${$('sl-filament').value || '…'}`;
  $('cal-pending').hidden = !p;
  if (p) {
    $('cal-what').textContent = `${TITLES[p.test]} for ${p.filament}. After printing it, tap the one that looked best:`;
    $('cal-picks').replaceChildren(...p.values.map(v => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = describe(p, v);
      b.onclick = async () => {
        const buttons = [...$('cal-picks').children];
        buttons.forEach(x => { x.disabled = true; });
        $('cal-msg').textContent = 'Saving profile…';
        try {
          const name = await save(p, v);
          localStorage.removeItem(LS);
          removeTest(p.id);
          $('cal-dlg').close();
          ctx.toast(`Saved and selected: ${name}`, 6000);
        } catch (e) { $('cal-msg').textContent = 'Could not save: ' + e.message; buttons.forEach(x => { x.disabled = false; }); }
      };
      return b;
    }));
  }
  document.querySelectorAll('#cal-tabs button').forEach(b => b.classList.toggle('active', b.dataset.test === test));
  $('cal-numbers').hidden = test === 'flow';
  $('cal-flow').hidden = test !== 'flow';
  $('cal-from-label').textContent = test === 'temp' ? 'Bottom °C' : 'From';
  $('cal-to-label').textContent = test === 'temp' ? 'Top °C' : 'To';
  $('cal-help').textContent = HELP[test];
}

const DIALOG = `
  <h2>Calibrate filament</h2>
  <div id="cal-for" class="muted"></div>
  <div id="cal-pending" hidden>
    <p id="cal-what"></p>
    <div id="cal-picks" class="cal-picks"></div>
    <button type="button" id="cal-discard" class="ghost sm">Discard this test</button>
    <h4>New test</h4>
  </div>
  <div class="seg cal-tabs" id="cal-tabs"><button type="button" data-test="temp">Temperature</button><button type="button" data-test="flow">Flow</button><button type="button" data-test="pa">Pressure advance</button></div>
  <div id="cal-numbers" class="three">
    <label><span id="cal-from-label"></span> <input id="cal-from" type="number" step="any" /></label>
    <label><span id="cal-to-label"></span> <input id="cal-to" type="number" step="any" /></label>
    <label>Step <input id="cal-step" type="number" step="any" /></label>
  </div>
  <div id="cal-flow"><label>Range <select id="cal-range"><option value="coarse">Coarse, ±20 %</option><option value="normal" selected>Normal, ±8 %</option><option value="fine">Fine, ±4 %</option></select></label></div>
  <p id="cal-help" class="muted"></p>
  <div id="cal-msg" class="muted" aria-live="polite"></div>
  <form method="dialog" class="dlg-buttons"><button>Close</button><button type="button" id="cal-make" class="primary">Put test on plate</button></form>`;

// Edits the slicer needs for the test on the plate: cooling slow-down would hide what the pressure advance tower shows.
export const filamentExtra = () => (ctx?.meshes.some(m => m.userData.orca?.paTest) ? 'slow_down_for_layer_cooling = 0' : '');

export function init(c, use, listed) {
  ctx = c; useProfiles = use; listedFor = listed;
  const dlg = Object.assign(document.createElement('dialog'), { id: 'cal-dlg', innerHTML: DIALOG });
  document.body.appendChild(dlg);
  $('cal-open').onclick = () => {
    if (!cfg.ready()) return ctx.toast('The slicer profiles are still loading');
    test = pending()?.test || test;
    $('cal-msg').textContent = '';
    defaults(); render();
    dlg.showModal();
  };
  for (const b of dlg.querySelectorAll('#cal-tabs button')) b.onclick = () => { test = b.dataset.test; $('cal-msg').textContent = ''; defaults(); render(); };
  $('cal-discard').onclick = () => {
    const p = pending();
    localStorage.removeItem(LS);
    if (p) removeTest(p.id);
    render();
  };
  $('cal-make').onclick = () => {
    try {
      make(test);
      dlg.close();
      ctx.toast(`${TITLES[test]} is on the plate. Slice, print, then open Calibrate again to pick the best`, 7000);
    } catch (e) { $('cal-msg').textContent = e.message; }
  };
}
