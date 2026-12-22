// On another device (iPad) the server asks for the PIN it printed at start; this retries the failed call after it is entered.
const orig = window.fetch.bind(window);
let asking = null;

function askPin() {
  asking ||= new Promise(done => {
    const d = document.createElement('dialog');
    d.className = 'pin-dlg';
    d.innerHTML = `<form method="dialog"><h3>Enter PIN</h3><p class="muted">J3D is running on your computer. The PIN is shown in the terminal where you started it (<code>npm run lan</code>).</p>
      <input id="pin-in" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="6-digit PIN" />
      <div class="pin-err"></div><button class="primary" value="ok">Unlock</button></form>`;
    document.body.append(d);
    d.showModal();
    const input = d.querySelector('input'), err = d.querySelector('.pin-err');
    d.querySelector('form').onsubmit = async e => {
      e.preventDefault();
      const r = await orig('/api/auth', { method: 'POST', body: JSON.stringify({ pin: input.value.trim() }) });
      if (r.ok) { d.close(); d.remove(); asking = null; done(true); } else { err.textContent = (await r.json().catch(() => ({}))).error || 'Wrong PIN'; input.select(); }
    };
    d.addEventListener('cancel', e => e.preventDefault());
  });
  return asking;
}

window.fetch = async (input, init) => {
  const r = await orig(input, init);
  const u = typeof input === 'string' ? input : input.url || '';
  if (r.status === 401 && u.startsWith('/api/') && !u.startsWith('/api/auth')) {
    if (await askPin()) return orig(input, init);
  }
  return r;
};
