// Asks for a line of text in a dialog; the desktop app has no window.prompt(). Resolves to null when cancelled.
export function askText(label, value = '') {
  return new Promise(done => {
    const d = document.createElement('dialog');
    d.className = 'ask';
    const form = Object.assign(document.createElement('form'), { method: 'dialog' });
    const field = Object.assign(document.createElement('label'), { textContent: label });
    const input = Object.assign(document.createElement('input'), { value, maxLength: 80 });
    field.append(input);
    const row = Object.assign(document.createElement('div'), { className: 'two' });
    row.append(
      Object.assign(document.createElement('button'), { type: 'button', textContent: 'Cancel', onclick: () => d.close() }),
      Object.assign(document.createElement('button'), { value: 'ok', className: 'primary', textContent: 'OK' }),
    );
    form.append(field, row);
    d.append(form);
    // the page's shortcuts (delete, undo…) stay out of the way while typing
    d.addEventListener('keydown', e => e.stopPropagation());
    d.onclose = () => { d.remove(); done(d.returnValue === 'ok' ? input.value : null); };
    document.body.append(d);
    d.showModal();
    input.select();
  });
}
