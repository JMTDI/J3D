// Interface polish: status bar, shortcuts, empty state, remembered panel state.
const $ = id => document.getElementById(id);
const PRINTERS = { download: 'Download only', octoprint: 'OctoPrint', moonraker: 'Moonraker', flashforge: 'Flashforge AD5X' };
const HINTS = {
  design: 'W move · E rotate · R scale · G drop to bed · Ctrl+D duplicate · Del delete',
  prepare: 'Adjust settings on the left, then Slice plate. Drag to orbit, scroll to zoom.',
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
}
