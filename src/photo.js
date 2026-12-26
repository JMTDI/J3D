// Photo to print: a picture becomes a lithophane (flat or curved, printed standing), a keychain or a flat sign.
// Two-colour keychains and signs change filament (or pause) at the height where the raised parts start.
import * as events from './events.js';
import * as cfg from './slicecfg.js';
import * as orca from './orca.js';
import * as plates from './plates.js';
import { multi } from './layerevents.js';
import { bounds } from './print.js';
import { addModel, heightSolid, layerAbove, newId } from './meshgen.js';

const $ = id => document.getElementById(id);
let ctx, image = null, fileName = '', type = 'litho', loads = 0;

async function readImage(file) {
  const head = new TextDecoder('latin1').decode(await file.slice(4, 12).arrayBuffer());
  const heic = /\.hei[cf]$/i.test(file.name) || /hei[cf]/i.test(file.type) || /^ftyp(hei|hev|mif1|msf1)/.test(head);
  // 'from-image' turns phone photos the way their EXIF tag says
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { throw new Error(heic ? 'This browser can’t read HEIC photos. Save it as JPG or PNG first (on an iPhone: share it as “Most Compatible”).' : 'Could not read that picture — use a PNG or JPG file.'); }
}

// Brightness 0…1 of the picture at (u, v), u to the right and v up, from a copy scaled to the model's resolution.
function sampler(bitmap, w, h) {
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h }), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) / 255;
  return (u, v) => {
    const x = Math.min(1, Math.max(0, u)) * (w - 1), y = (1 - Math.min(1, Math.max(0, v))) * (h - 1);
    const i = Math.min(w - 2, Math.floor(x)), j = Math.min(h - 2, Math.floor(y)), fx = x - i, fy = y - j, k = i + w * j;
    return (lum[k] * (1 - fx) + lum[k + 1] * fx) * (1 - fy) + (lum[k + w] * (1 - fx) + lum[k + w + 1] * fx) * fy;
  };
}

// grid lines from 0 through every break to the end, no further apart than res
function lines(breaks, res) {
  const out = [breaks[0]];
  for (let i = 1; i < breaks.length; i++) {
    const a = breaks[i - 1], b = breaks[i], n = Math.ceil((b - a) / res - 1e-6);
    for (let k = 1; k <= n; k++) out.push(a + (b - a) * k / n);
  }
  return out;
}

const roundRect = (x, y, W, H, r) => {
  const dx = Math.abs(x - W / 2) - (W / 2 - r), dy = Math.abs(y - H / 2) - (H / 2 - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
const circle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;

function number(id, lo, hi, label) {
  const n = Number($(id).value);
  if ($(id).value.trim() === '' || !(n >= lo && n <= hi)) throw new Error(`${label} must be between ${lo} and ${hi}`);
  return n;
}

// The shape as functions of (x, y) on the picture's plane, shared by the preview and the mesh.
function design(cells) {
  const aspect = image.width / image.height;
  if (type === 'litho') {
    const W = number('ph-width', 20, 400, 'Width'), min = number('ph-min', 0.4, 5, 'Thinnest'), max = number('ph-max', 1, 10, 'Thickest');
    const border = number('ph-border', 0, 20, 'Border');
    if (max <= min) throw new Error('Thickest must be more than thinnest');
    if (W - 2 * border < 10) throw new Error('The border leaves no room for the picture');
    const H = (W - 2 * border) / aspect + 2 * border, res = Math.max(0.35, Math.sqrt(W * H / cells));
    const curved = $('ph-shape').value === 'curved', arc = curved ? number('ph-arc', 10, 270, 'Bend') * Math.PI / 180 : 0;
    const pic = sampler(image, Math.ceil((W - 2 * border) / res) + 1, Math.ceil((H - 2 * border) / res) + 1);
    const frame = (x, y) => border > 0 && (x <= border + 1e-6 || x >= W - border - 1e-6 || y <= border + 1e-6 || y >= H - border - 1e-6);
    const R = curved ? W / arc : 0;
    return {
      W, H, min, max, res, xs: lines(border ? [0, border, W - border, W] : [0, W], res), ys: lines(border ? [0, border, H - border, H] : [0, H], res),
      top: (x, y) => (frame(x, y) ? max : min + (1 - pic((x - border) / (W - 2 * border), (y - border) / (H - 2 * border))) * (max - min)),
      // stood up with the picture facing the front; a curved one bulges towards the viewer
      map: curved
        ? (x, y, t) => { const a = (x - W / 2) / R; return [(R + t) * Math.sin(a), R - (R + t) * Math.cos(a), y]; }
        : (x, y, t) => [x - W / 2, -t, y],
    };
  }
  const sign = type === 'sign';
  const W = number('ph-width', 20, 400, 'Width'), base = number('ph-base', 0.6, 10, 'Base'), raise = number('ph-raise', 0.4, 5, 'Raised');
  const holes = sign && $('ph-holes').checked;
  const rim = Math.max(number('ph-rim', 0, 20, 'Rim'), holes ? 8 : 0);
  if (W - 2 * rim < 10) throw new Error('The rim leaves no room for the picture');
  const H = (W - 2 * rim) / aspect + 2 * rim, res = Math.max(sign ? 0.35 : 0.25, Math.sqrt(W * H / cells));
  const corner = Math.min(sign ? 3 : 5, W / 4, H / 4);
  const two = $('ph-style').value === 'two', invert = $('ph-invert').checked, cut = +$('ph-cut').value / 100;
  const pic = sampler(image, Math.ceil((W - 2 * rim) / res) + 1, Math.ceil((H - 2 * rim) / res) + 1);
  const rect = (x, y) => roundRect(x, y, W, H, corner);
  const hole = 4.5, tabR = hole / 2 + 2.5, tabY = H + tabR - 1.5;
  const screws = holes ? [[rim / 2, rim / 2], [W - rim / 2, rim / 2], [rim / 2, H - rim / 2], [W - rim / 2, H - rim / 2]] : [];
  const sdf = sign
    ? (x, y) => screws.reduce((d, [cx, cy]) => Math.max(d, -circle(x, y, cx, cy, 2)), rect(x, y))
    : (x, y) => Math.max(Math.min(rect(x, y), circle(x, y, W / 2, tabY, tabR)), -circle(x, y, W / 2, tabY, hole / 2));
  const xs = lines([-res, W + res], res), ys = lines([-res, (sign ? H : tabY + tabR) + res], res);
  const height = (x, y) => {
    const d = rect(x, y);
    if (d > 0.05) return base; // the keychain's tab
    if (rim > 0 && d > -rim) return base + raise;
    const l = pic((x - rim) / (W - 2 * rim), (y - rim) / (H - 2 * rim)), v = invert ? l : 1 - l;
    return base + raise * (two ? (v > 1 - cut ? 1 : 0) : v);
  };
  return {
    W, H, res, base, raise, two, xs, ys, sdf, top: height,
    keep: (i, j) => sdf((xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2) < 0,
    snap: (x, y) => {
      const d = sdf(x, y), e = res / 10;
      if (Math.abs(d) > res * 1.1) return [x, y];
      const gx = (sdf(x + e, y) - sdf(x - e, y)) / (2 * e), gy = (sdf(x, y + e) - sdf(x, y - e)) / (2 * e), g = gx * gx + gy * gy || 1;
      return [x - d * gx / g, y - d * gy / g];
    },
    map: (x, y, z) => [x - W / 2, y - H / 2, z],
  };
}

const hex = c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));

function preview() {
  const canvas = $('ph-preview');
  canvas.hidden = !image;
  $('ph-add').disabled = !image;
  $('ph-size').textContent = '';
  if (!image) return;
  let d;
  try { d = design(40000); } catch (e) { $('ph-msg').textContent = e.message; $('ph-add').disabled = true; return; }
  $('ph-msg').textContent = '';
  const [x0, x1, y0, y1] = [d.xs[0], d.xs.at(-1), d.ys[0], d.ys.at(-1)];
  const scale = Math.min(420 / (x1 - x0), 300 / (y1 - y0));
  canvas.width = Math.round((x1 - x0) * scale); canvas.height = Math.round((y1 - y0) * scale);
  const g = canvas.getContext('2d'), img = g.createImageData(canvas.width, canvas.height);
  const [one, other] = [hex(orca.slots[0].color), hex(orca.slots[1].color)];
  for (let j = 0; j < canvas.height; j++) for (let i = 0; i < canvas.width; i++) {
    const x = x0 + (i + 0.5) / scale, y = y1 - (j + 0.5) / scale;
    if (d.sdf && d.sdf(x, y) > 0) continue;
    const t = d.top(x, y);
    // a lithophane as it looks lit from behind: thick is dark
    const rgb = type === 'litho' ? Array(3).fill(255 - 235 * (t - d.min) / (d.max - d.min))
      : d.two ? (t > d.base + d.raise / 2 ? other : one)
        : Array(3).fill(225 - 170 * (t - d.base) / d.raise);
    img.data.set([...rgb, 255], (j * canvas.width + i) * 4);
  }
  g.putImageData(img, 0, 0);
  $('ph-size').textContent = type === 'litho' ? `${d.W.toFixed(0)} × ${d.H.toFixed(0)} mm, prints standing up`
    : `${d.W.toFixed(0)} × ${(y1 - y0 - 2 * d.res).toFixed(0)} × ${(d.base + d.raise).toFixed(1)} mm`;
}

// somewhere on the plate that nothing covers yet, as near the middle as possible
function freeSpot(w, d) {
  const [bx, by] = ctx.cfg().bed, taken = ctx.solids().map(m => bounds([m], true));
  const spots = [];
  for (let x = -(bx - w) / 2; x <= (bx - w) / 2; x += 5) for (let y = -(by - d) / 2; y <= (by - d) / 2; y += 5) spots.push([x, y]);
  spots.push([0, 0]);
  spots.sort((a, b) => Math.hypot(...a) - Math.hypot(...b));
  return spots.find(([x, y]) => taken.every(b => x + w / 2 + 4 < b.min.x || x - w / 2 - 4 > b.max.x || -y + d / 2 + 4 < b.min.z || -y - d / 2 - 4 > b.max.z));
}

function add() {
  const c = ctx.cfg(), d = design(type === 'litho' ? 90000 : 80000);
  const tris = heightSolid(d);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i++) { const k = i % 3; if (tris[i] < lo[k]) lo[k] = tris[i]; if (tris[i] > hi[k]) hi[k] = tris[i]; }
  const size = [0, 1, 2].map(k => hi[k] - lo[k]);
  if (size[0] > c.bed[0] || size[1] > c.bed[1] || size[2] > c.bed[2]) throw new Error(`That is ${size.map(s => Math.round(s)).join(' × ')} mm, too big for the plate — make it narrower`);

  const settings = {};
  if (type === 'litho') {
    // solid, or the light would show the infill pattern; the brim keeps the standing plate from tipping
    Object.assign(settings, { sparse_infill_density: '100%', sparse_infill_pattern: 'rectilinear', wall_loops: '3', brim_type: 'outer_only', brim_width: '8' });
    if ($('ph-fine').checked) settings.layer_height = '0.12';
  }
  const two = type !== 'litho' && d.two;
  if (two && !cfg.ready()) throw new Error('The printer profiles are still loading — try again in a moment');
  if (plates.isBusy()) throw new Error('Wait for the slice to finish first');
  const kind = { litho: 'Lithophane', key: 'Keychain', sign: 'Sign' }[type];
  let spot = freeSpot(size[0], size[1]), fresh = false;
  // a colour change colours everything on its plate above that height, so it gets a plate of its own
  if (ctx.solids().length && (two || !spot)) { plates.open(kind); spot = [0, 0]; fresh = true; }
  const id = newId('photo');
  const mesh = addModel(ctx, tris, { name: `${kind} ${fileName}`.trim(), at: spot || [0, 0], settings, color: orca.slots[0].color, owner: id });

  let note = '';
  if (two) {
    const layer = Number(cfg.value('process', 'layer_height')) || 0.2, first = parseFloat(cfg.value('process', 'initial_layer_print_height')) || layer;
    const z = layerAbove(d.base, first, layer), swap = !multi() || $('ph-method').value === 'pause';
    events.set([...events.get(), { z, owner: id, ...(swap ? { type: 'pause', colorChange: true } : { type: 'filament', filament: 2, color: orca.slots[1].color }) }]);
    note = swap ? ` Pauses at ${z} mm so you can swap the filament.` : ` Changes to filament 2 at ${z} mm.`;
  }
  ctx.select(mesh);
  ctx.pushHistory();
  // the preview would still show the previous slice
  $('vp-model').click();
  // shown once the dialog has closed, or it would close with it
  return [`${kind} added${fresh ? ' on a new plate' : ''}.${note}`, note ? 8000 : 4000];
}

const DIALOG = `
  <h2>Photo to print</h2>
  <input type="file" id="ph-file" accept="image/png,image/jpeg,image/heic,image/heif,.heic,.heif" />
  <div class="seg ph-tabs" id="ph-tabs"><button type="button" data-type="litho">Lithophane</button><button type="button" data-type="key">Keychain</button><button type="button" data-type="sign">Sign</button></div>
  <canvas id="ph-preview" hidden></canvas>
  <div id="ph-size" class="muted"></div>
  <div class="two">
    <label>Width mm <input id="ph-width" type="number" min="20" step="any" /></label>
    <label data-for="litho">Shape <select id="ph-shape"><option value="flat">Flat</option><option value="curved">Curved</option></select></label>
    <label data-for="litho" id="ph-arc-row">Bend ° <input id="ph-arc" type="number" min="10" max="270" value="90" /></label>
    <label data-for="litho">Thinnest mm <input id="ph-min" type="number" step="0.1" value="0.8" /></label>
    <label data-for="litho">Thickest mm <input id="ph-max" type="number" step="0.1" value="3" /></label>
    <label data-for="litho">Border mm <input id="ph-border" type="number" step="0.5" value="3" /></label>
    <label data-for="key sign">Base mm <input id="ph-base" type="number" step="0.2" value="2" /></label>
    <label data-for="key sign">Raised mm <input id="ph-raise" type="number" step="0.2" value="1" /></label>
    <label data-for="key sign">Rim mm <input id="ph-rim" type="number" step="0.5" /></label>
    <label data-for="key sign">Style <select id="ph-style"><option value="two">Two colours</option><option value="relief">Raised relief (dark is high)</option></select></label>
    <label data-for="key sign" data-two>Colour change <select id="ph-method"><option value="filament">Filament 2</option><option value="pause">Pause to swap</option></select></label>
    <label data-for="key sign" data-two>Dark / light split <input id="ph-cut" type="range" min="5" max="95" value="50" /></label>
  </div>
  <label class="row" data-for="litho"><input type="checkbox" id="ph-fine" checked /> Fine layers (0.12 mm)</label>
  <label class="row" data-for="key sign"><input type="checkbox" id="ph-invert" /> Raise the light parts instead</label>
  <label class="row" data-for="sign"><input type="checkbox" id="ph-holes" /> Screw holes in the corners</label>
  <div id="ph-msg" class="muted" aria-live="polite"></div>
  <form method="dialog" class="dlg-buttons"><button>Close</button><button type="button" id="ph-add" class="primary" disabled>Add to plate</button></form>`;

function show() {
  for (const el of $('photo-dlg').querySelectorAll('[data-for]')) el.hidden = !el.dataset.for.split(' ').includes(type) || ('two' in el.dataset && $('ph-style').value !== 'two');
  $('ph-arc-row').hidden ||= $('ph-shape').value !== 'curved';
  document.querySelectorAll('#ph-tabs button').forEach(b => b.classList.toggle('active', b.dataset.type === type));
}

function pick(next) {
  type = next;
  [$('ph-width').value, $('ph-rim').value] = { litho: [100, 3], key: [45, 1.5], sign: [120, 3] }[type];
  show(); preview();
}

export function init(c) {
  ctx = c;
  const dlg = Object.assign(document.createElement('dialog'), { id: 'photo-dlg', innerHTML: DIALOG });
  document.body.appendChild(dlg);
  pick('litho');
  $('photo-open').onclick = () => {
    // only printers that change filament by themselves can skip the pause
    const auto = multi();
    $('ph-method').options[0].disabled = !auto;
    $('ph-method').value = auto ? 'filament' : 'pause';
    show(); preview();
    dlg.showModal();
  };
  for (const b of dlg.querySelectorAll('#ph-tabs button')) b.onclick = () => pick(b.dataset.type);
  $('ph-file').onchange = async () => {
    const file = $('ph-file').files[0], turn = ++loads;
    if (!file) return;
    image = null; preview();
    $('ph-msg').textContent = 'Reading the picture…';
    try {
      const bitmap = await readImage(file);
      if (turn !== loads) return;
      image = bitmap;
      fileName = file.name.replace(/\.[^.]*$/, '').slice(0, 30);
      preview();
    } catch (e) { if (turn === loads) $('ph-msg').textContent = e.message; }
  };
  let wait;
  dlg.addEventListener('input', e => {
    if (e.target.id === 'ph-file') return;
    show();
    clearTimeout(wait);
    wait = setTimeout(preview, 150);
  });
  $('ph-add').onclick = () => {
    $('ph-add').disabled = true;
    $('ph-msg').textContent = 'Building the model…';
    // let the message paint first
    setTimeout(() => {
      try { const note = add(); dlg.close(); $('ph-msg').textContent = ''; ctx.toast(...note); } catch (e) { $('ph-msg').textContent = e.message; }
      $('ph-add').disabled = false;
    }, 30);
  };
}
