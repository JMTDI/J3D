// One right-click / long-press menu shared by every workspace.
// Workspaces register a provider: (event) => items | null. Items are [label, fn, shortcut, flags] arrays,
// '-' for a divider, or a plain heading string. flags: 'danger' | 'off' (greyed out).
const providers = [];
let menu = null, swallow = false, shownAt = 0, rightDown = null, items = [], focusIx = -1;

export const addMenu = fn => providers.push(fn);
export const hideMenu = () => { if (menu) menu.style.display = 'none'; };

export function showMenu(x, y, list) {
  list = list.filter((it, i, a) => !(it === '-' && (i === 0 || a[i - 1] === '-' || i === a.length - 1)));
  if (!list.length) return;
  menu.innerHTML = '';
  items = [];
  for (const it of list) {
    if (it === '-') { menu.appendChild(document.createElement('hr')); continue; }
    if (typeof it === 'string') { const h = document.createElement('div'); h.className = 'head'; h.textContent = it; menu.appendChild(h); continue; }
    const [label, fn, key, flags = ''] = it, b = document.createElement('button');
    b.type = 'button';
    b.className = flags.includes('danger') ? 'danger' : '';
    b.disabled = flags.includes('off');
    b.innerHTML = `<span></span><kbd></kbd>`;
    b.firstChild.textContent = label;
    b.lastChild.textContent = key || '';
    b.onclick = () => { if (swallow) return; hideMenu(); fn(); };
    menu.appendChild(b);
    if (!b.disabled) items.push(b);
  }
  focusIx = -1;
  shownAt = performance.now();
  menu.style.cssText = 'display:block;left:0;top:0';
  const pad = 6, top = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sat')) || 0;
  menu.style.maxHeight = innerHeight - top - pad * 2 + 'px';
  menu.style.left = Math.max(pad, Math.min(x, innerWidth - menu.offsetWidth - pad)) + 'px';
  menu.style.top = Math.max(top + pad, Math.min(y, innerHeight - menu.offsetHeight - pad)) + 'px';
}

function open(e) {
  for (const p of providers) {
    const list = p(e);
    if (list?.length) {
      showMenu(e.clientX, e.clientY, list);
      swallow = !e.isTrusted; // lifting the finger after a long-press must not tap the item under it
      return;
    }
  }
}

// A touch long-press has no contextmenu event of its own on iOS, so synthesise one.
export function longPress(el, allow = () => true) {
  let timer = 0, start = null;
  const cancel = () => { clearTimeout(timer); start = null; };
  el.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' || !e.isPrimary || !allow(e)) return;
    start = [e.clientX, e.clientY];
    const target = e.target;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!start) return;
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: start[0], clientY: start[1] }));
      start = null;
    }, 550);
  });
  el.addEventListener('pointermove', e => { if (start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 8) cancel(); });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
}

export function initMenu() {
  menu = document.createElement('div');
  menu.id = 'ctx-menu';
  menu.setAttribute('role', 'menu');
  document.body.appendChild(menu);

  // A right-drag pans the view, so a mouse opens the menu on release, and only if the pointer stayed put.
  addEventListener('pointerdown', e => {
    swallow = false;
    if (menu.contains(e.target)) return;
    if (e.button === 2) rightDown = { x: e.clientX, y: e.clientY, t: performance.now() };
    else { rightDown = null; hideMenu(); }
  }, true);
  addEventListener('pointerup', e => {
    const d = rightDown;
    if (e.button !== 2 || !d) return;
    rightDown = null;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4 || performance.now() - d.t > 600) return;
    hideMenu();
    if (!(e.target.closest && e.target.closest('input:not([type=range]):not([type=checkbox]):not([type=color]), textarea'))) open(e);
  }, true);
  addEventListener('contextmenu', e => {
    if (e.target.closest && e.target.closest('input:not([type=range]):not([type=checkbox]):not([type=color]), textarea')) return; // keep copy/paste
    e.preventDefault();
    e.stopPropagation();
    if (menu.contains(e.target) || rightDown || performance.now() - shownAt < 400) return;
    hideMenu();
    open(e); // long-press, ctrl-click or the menu key
  }, true);

  addEventListener('keydown', e => {
    if (menu.style.display !== 'block') return;
    if (e.key === 'Escape') { hideMenu(); e.stopImmediatePropagation(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && items.length) {
      e.preventDefault(); e.stopPropagation();
      focusIx = (focusIx + step + items.length) % items.length;
      items[focusIx].focus();
    }
  }, true);
  addEventListener('blur', hideMenu);
  addEventListener('wheel', e => { if (!menu.contains(e.target)) hideMenu(); }, { passive: true });
}
