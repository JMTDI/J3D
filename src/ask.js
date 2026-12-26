// Small dialogs that ask something. The desktop app has no window.prompt(), so there is one for a line of text.
function ask(className, ...content) {
  const d = Object.assign(document.createElement('dialog'), { className: 'ask ' + className });
  const form = Object.assign(document.createElement('form'), { method: 'dialog' });
  form.append(...content);
  d.append(form);
  // the page's shortcuts (delete, undo…) stay out of the way while this is open
  d.addEventListener('keydown', e => e.stopPropagation());
  document.body.append(d);
  d.showModal();
  return d;
}
const row = (...buttons) => { const r = Object.assign(document.createElement('div'), { className: 'two' }); r.append(...buttons); return r; };
const button = (textContent, props) => Object.assign(document.createElement('button'), { textContent, ...props });

// Resolves to null when cancelled.
export function askText(label, value = '') {
  return new Promise(done => {
    const field = Object.assign(document.createElement('label'), { textContent: label });
    const input = Object.assign(document.createElement('input'), { value, maxLength: 80 });
    field.append(input);
    const cancel = button('Cancel', { type: 'button' });
    const d = ask('', field, row(cancel, button('OK', { value: 'ok', className: 'primary' })));
    cancel.onclick = () => d.close();
    d.onclose = () => { d.remove(); done(d.returnValue === 'ok' ? input.value : null); };
    input.select();
  });
}

// Shows the custom G-code a file brings along. Resolves to true only for Keep, so Escape or Enter leaves it out.
export function askGcode(events) {
  return new Promise(done => {
    const title = Object.assign(document.createElement('h2'), { textContent: 'This file has custom G-code' });
    const why = Object.assign(document.createElement('p'), { textContent: 'The printer runs it during the print. Keep it only if you trust the file.' });
    const code = Object.assign(document.createElement('pre'), { textContent: events.map(e => `; at ${+(+e.z).toFixed(2)} mm\n${String(e.gcode ?? '').trim()}`).join('\n\n') });
    const keep = button('Keep', { type: 'button' });
    const d = ask('gcode', title, why, code, row(keep, button('Leave out', { value: 'out', className: 'primary', autofocus: true })));
    keep.onclick = () => d.close('keep');
    d.onclose = () => { d.remove(); done(d.returnValue === 'keep'); };
  });
}
