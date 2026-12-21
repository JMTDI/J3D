// Interface polish: status bar, shortcuts, empty state, remembered panel state.
const $ = id => document.getElementById(id);
const PRINTERS = { download: 'Download only', octoprint: 'OctoPrint', moonraker: 'Moonraker', flashforge: 'Flashforge AD5X' };
const HINTS = {
  design: '0-6 views · F fit · W/E/R move/rotate/scale · G drop to bed · Ctrl+D duplicate · Del delete',
  prepare: 'Adjust settings on the left, then Slice plate. Keys 0-6 change view, F fits.',
  device: 'Live printer status and controls',
};

export function init(ctx) {
  const chip = (el, text, state) => { el.textContent = text; el.className = 'chip ' + (state || ''); };

  function status() {
    const [x, y, z] = ctx.cfg().bed, type = $('pr-type').value;
    chip($('st-printer'), `${PRINTERS[type] || type} · ${x}×${y}×${z} mm`, type === 'download' ? 'warn' : 'ok');
    $('printer-line').textContent = `0.4 mm nozzle · ${x} × ${y} × ${z} mm`;
    const url = $('ai-url').value.trim(), offline = localStorage.getItem('j3d-offline') === '1';
    if (!url || offline) chip($('st-ai'), 'AI: built-in offline generator', 'warn');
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

  // viewport follows panel/layout changes, not just window resizes
  new ResizeObserver(() => dispatchEvent(new Event('resize'))).observe($('viewport'));

  // prompt box grows with its text; Ctrl+Enter generates
  const p = $('prompt');
  const grow = () => { p.style.height = 'auto'; p.style.height = Math.min(p.scrollHeight, 140) + 'px'; };
  p.addEventListener('input', grow);
  p.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('generate').click(); } });
  $('generate').addEventListener('click', () => setTimeout(grow, 0));

  // keyboard shortcuts (ignored while typing)
  addEventListener('keydown', e => {
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || document.body.dataset.ws !== 'design') return;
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
  if (matchMedia('(max-width: 800px)').matches) $('ai-dock').classList.add('collapsed');
  new MutationObserver(close).observe(body, { attributes: true, attributeFilter: ['data-ws'] });
  addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

  const canvas = ctx.renderer.domElement;
  let timer = 0, start = null;
  const cancel = () => { clearTimeout(timer); start = null; };
  canvas.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' || !e.isPrimary) return;
    start = [e.clientX, e.clientY];
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!start) return;
      canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: start[0], clientY: start[1] }));
      start = null;
    }, 550);
  });
  canvas.addEventListener('pointermove', e => { if (start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 8) cancel(); });
  canvas.addEventListener('pointerup', cancel);
  canvas.addEventListener('pointercancel', cancel);
}

// Right-click menu: object actions on a model, scene actions on empty space (right-drag still pans).
function contextMenu(ctx) {
  const THREE = ctx.THREE, canvas = ctx.renderer.domElement, ray = new THREE.Raycaster();
  const menu = document.createElement('div');
  menu.id = 'ctx-menu';
  document.body.appendChild(menu);
  const hide = () => { menu.style.display = 'none'; };
  const click = id => () => $(id).click();
  const mode = m => () => document.querySelector(`.mode[data-mode=${m}]`).click();

  const focus = obj => {
    const b = new THREE.Box3().setFromObject(obj), c = b.getCenter(new THREE.Vector3()), r = b.getSize(new THREE.Vector3()).length();
    const dir = ctx.camera.position.clone().sub(ctx.orbit.target).normalize();
    ctx.orbit.target.copy(c);
    ctx.camera.position.copy(c).addScaledVector(dir, Math.max(r * 1.8, 40));
  };
  const resetView = () => $('nav-iso').click();

  const objectItems = m => [
    ['Move', mode('translate'), 'W'], ['Rotate', mode('rotate'), 'E'], ['Scale', mode('scale'), 'R'], '-',
    ['Duplicate', click('duplicate'), 'Ctrl+D'], ['Drop to bed', click('drop'), 'G'], ['Focus on object', () => focus(m), ''], '-',
    ...(m.userData.role ? [] : [['Add region here', click('ob-add-modifier')], ['Add support blocker', click('ob-add-blocker')], ['Add support enforcer', click('ob-add-enforcer')], '-']),
    ['Delete', click('delete'), 'Del', true],
  ];
  const sceneItems = () => [
    ['Auto-arrange objects', click('arrange')], ['Reset view', resetView], '-',
    ['Open 3MF…', click('ob-open3mf')], ['Undo', click('undo'), 'Ctrl+Z'], ['Redo', click('redo'), 'Ctrl+Shift+Z'],
  ];

  function show(x, y, items) {
    menu.innerHTML = '';
    for (const it of items) {
      if (it === '-') { menu.appendChild(Object.assign(document.createElement('hr'))); continue; }
      const [label, fn, key, danger] = it, b = document.createElement('button');
      b.className = danger ? 'danger' : '';
      b.innerHTML = `<span>${label}</span><kbd>${key || ''}</kbd>`;
      b.onclick = () => { hide(); fn(); };
      menu.appendChild(b);
    }
    menu.style.display = 'block';
    menu.style.left = Math.min(x, innerWidth - menu.offsetWidth - 6) + 'px';
    menu.style.top = Math.min(y, innerHeight - menu.offsetHeight - 6) + 'px';
  }

  // Capture at window level so the browser's own menu never appears (text fields keep it for copy/paste).
  let down = null;
  addEventListener('pointerdown', e => { if (e.button === 2) down = [e.clientX, e.clientY]; else down = null; }, true);
  addEventListener('contextmenu', e => {
    if (menu.contains(e.target)) return e.preventDefault();
    if (e.target.closest && e.target.closest('input:not([type=range]):not([type=checkbox]):not([type=color]), textarea')) return;
    e.preventDefault();
    e.stopPropagation();
    hide();
    const ws = document.body.dataset.ws;
    const inView = e.target === canvas || (e.target.closest && e.target.closest('#viewport') && !e.target.closest('#tool-bar, #ai-dock, #navcube-wrap, #layer-ctl'));
    if (!inView || ws === 'device' || (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4)) return;
    if (ws === 'prepare') return show(e.clientX, e.clientY, [['Auto-arrange objects', click('arrange')], ['Reset view', resetView], ['Slice plate', click('slice')]]);
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), ctx.camera);
    const hit = ray.intersectObjects(ctx.meshes, false)[0];
    if (hit) { ctx.select(hit.object); show(e.clientX, e.clientY, objectItems(hit.object)); }
    else show(e.clientX, e.clientY, sceneItems());
  }, true);
  addEventListener('pointerdown', e => { if (!menu.contains(e.target) && e.button !== 2) hide(); });
  addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
  addEventListener('blur', hide);
  addEventListener('wheel', hide, { passive: true });
}
