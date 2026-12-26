// Interface polish: status bar, shortcuts, empty state, remembered panel state.
import { addMenu, initMenu, longPress } from './ctxmenu.js';
import { printerOf } from './printers.js';
import * as plates from './plates.js';
import { groupOf } from './parts.js';

const $ = id => document.getElementById(id);
const PRINTERS = { download: 'Download only', octoprint: 'OctoPrint', moonraker: 'Moonraker', flashforge: 'Flashforge LAN' };
const HINTS = {
  cad: 'Tap a shape to edit it. Slice & Print sends the model to Prepare.',
  lib: 'Search Thingiverse, MakerWorld and Printables, or import a file from this device.',
  prepare: 'Arrange the plate and adjust settings, then Slice plate. W/E/R move/rotate/scale · G drop · F fit · Ctrl+D duplicate.',
  device: 'Live printer status and controls',
};

export function init(ctx) {
  const chip = (el, text, state) => { el.textContent = text; el.className = 'chip ' + (state || ''); };

  function status() {
    const [x, y, z] = ctx.cfg().bed, type = $('pr-type').value;
    chip($('st-printer'), `${ctx.cfg().name} · ${PRINTERS[type] || type} · ${x}×${y}×${z} mm`, type === 'download' ? 'warn' : 'ok');
    $('printer-line').textContent = `${printerOf(ctx.cfg().model).nozzle} mm nozzle · ${x} × ${y} × ${z} mm`;
    const url = $('ai-url').value.trim(), offline = localStorage.getItem('j3d-offline') === '1';
    if (!url || offline) chip($('st-ai'), 'AI: off', 'warn');
    else chip($('st-ai'), `AI: ${$('ai-model').value || 'server default'}`, 'ok');
    $('st-hint').textContent = HINTS[document.body.dataset.ws] || '';
  }
  new MutationObserver(status).observe(document.body, { attributes: true, attributeFilter: ['data-ws'] });
  addEventListener('change', status);
  setInterval(status, 1500);
  status();

  // empty-state hint follows the scene list
  const list = $('objects');
  const sync = () => $('empty-hint').classList.toggle('show', !list.children.length);
  new MutationObserver(sync).observe(list, { childList: true });
  sync();
  $('wl-open').onclick = () => $('load').click();
  for (const b of $('empty-hint').querySelectorAll('[data-go]')) b.onclick = () => document.querySelector(`#tabs button[data-ws=${b.dataset.go}]`).click();

  // viewport follows panel/layout changes, not just window resizes
  new ResizeObserver(() => dispatchEvent(new Event('resize'))).observe($('viewport'));

  // keyboard shortcuts (ignored while typing or behind a dialog)
  addEventListener('keydown', e => {
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || document.body.dataset.ws !== 'prepare' || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'd') { e.preventDefault(); $('duplicate').click(); }
    else if (e.ctrlKey || e.metaKey || e.altKey) return;
    else if (k === 'w') document.querySelector('.mode[data-mode=translate]').click();
    else if (k === 'e') document.querySelector('.mode[data-mode=rotate]').click();
    else if (k === 'r') document.querySelector('.mode[data-mode=scale]').click();
    else if (k === 'g') $('drop').click();
  });

  // remember which sections the user collapsed
  const key = d => 'j3d-open:' + d.closest('aside').id + ':' + d.querySelector('summary > span').textContent;
  document.querySelectorAll('aside details').forEach(d => {
    const v = localStorage.getItem(key(d));
    if (v !== null) d.open = v === '1';
    d.addEventListener('toggle', () => localStorage.setItem(key(d), d.open ? '1' : '0'));
  });

  initMenu();
  contextMenu(ctx);
  mobile(ctx);
}

// Phone layout: the side panels become drawers; long-press stands in for right-click.
function mobile(ctx) {
  const body = document.body, close = () => body.classList.remove('drawer-left', 'drawer-right');
  const toggle = side => () => { const open = body.classList.contains('drawer-' + side); close(); if (!open) body.classList.add('drawer-' + side); };
  $('m-left').onclick = toggle('left');
  $('m-right').onclick = toggle('right');
  $('m-scrim').onclick = close;
  $('m-open').onclick = () => { close(); $('load').click(); };
  $('m-save').onclick = () => { close(); $('save').click(); };
  new MutationObserver(close).observe(body, { attributes: true, attributeFilter: ['data-ws'] });
  addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

  longPress(ctx.renderer.domElement);
}

// Prepare menu: object actions on a model, plate actions on empty space (right-drag still pans).
function contextMenu(ctx) {
  const THREE = ctx.THREE, canvas = ctx.renderer.domElement, ray = new THREE.Raycaster();
  const click = id => () => $(id).click();
  const mode = m => () => document.querySelector(`.mode[data-mode=${m}]`).click();
  const off = id => ($(id).disabled ? 'off' : '');

  const focus = obj => {
    const b = new THREE.Box3().setFromObject(obj), c = b.getCenter(new THREE.Vector3()), r = b.getSize(new THREE.Vector3()).length();
    const dir = ctx.camera.position.clone().sub(ctx.orbit.target).normalize();
    ctx.orbit.target.copy(c);
    ctx.camera.position.copy(c).addScaledVector(dir, Math.max(r * 1.8, 40));
  };

  // the volumes of an imported object, made into objects of their own
  const split = m => () => {
    const id = groupOf(m);
    for (const o of ctx.meshes) if (groupOf(o) === id) o.userData.orca = { ...o.userData.orca, group: undefined };
    ctx.pushHistory();
    ctx.toast('The parts are separate objects now');
  };

  const objectItems = m => [
    ['Move', mode('translate'), 'W'], ['Rotate', mode('rotate'), 'E'], ['Scale', mode('scale'), 'R'], '-',
    ['Duplicate', click('duplicate'), 'Ctrl+D'], ['Drop to bed', click('drop'), 'G'], ['Focus on object', () => focus(m), 'F'], '-',
    ...(groupOf(m) ? [['Split to objects', split(m)]] : []),
    ...(m.userData.role ? [] : [['Auto-orient', click('orient')], ['Cut…', click('cut-open')], '-', ['Add region here', click('ob-add-modifier')], ['Add support blocker', click('ob-add-blocker')], ['Add support enforcer', click('ob-add-enforcer')], '-']),
    ...plates.menuItems(m),
    ['Delete', click('delete'), 'Del', 'danger'],
  ];
  const plateItems = () => [
    ['Slice plate', click('slice')], ['Auto-arrange objects', click('arrange')], '-',
    ['Reset view', click('nav-iso')], ['Open 3MF…', click('ob-open3mf')], '-',
    ['Undo', click('undo'), 'Ctrl+Z', off('undo')], ['Redo', click('redo'), 'Ctrl+Shift+Z', off('redo')],
  ];

  addMenu(e => {
    // while painting, a held finger is a brush stroke, not a long-press
    if (document.body.dataset.ws !== 'prepare' || document.body.classList.contains('painting')) return null;
    const inView = e.target === canvas || (e.target.closest && e.target.closest('#viewport') && !e.target.closest('#tool-bar, #ai-dock, #navcube-wrap, #layer-ctl, #cut-panel'));
    if (!inView) return null;
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), ctx.camera);
    const hit = ray.intersectObjects(ctx.meshes, false)[0];
    if (!hit) return plateItems();
    ctx.select(hit.object);
    return objectItems(hit.object);
  });
}
