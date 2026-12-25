// Settings → Public address: reach J3D from anywhere through Tailscale Funnel.
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const linked = text => esc(text).replace(/https:\/\/[^\s]+[^\s.,]/g, url => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`);

function draw(s) {
  const usable = s.here && s.installed && s.signedIn && s.strong;
  $('pub-on').disabled = !usable && !s.on;
  $('pub-on').textContent = s.on ? 'Turn off' : 'Turn on';
  $('pub-on').dataset.on = s.on ? '' : '1';
  $('pub-copy').hidden = !s.url;
  $('pub-copy').dataset.url = s.url || '';
  $('pub-msg').innerHTML = !s.here ? 'Switched on the computer running J3D.'
    : s.on ? `On: ${linked(s.url)}<br>Anyone who has this address gets your sign-in page. It stays up while J3D is running.`
      : s.error ? linked(s.error)
        : !s.installed ? linked('Needs Tailscale, which is free: install it on this computer from https://tailscale.com/download and sign in.')
          : !s.signedIn ? 'Sign in to Tailscale on this computer first (on Linux: sudo tailscale up).'
            : !s.strong ? 'Set a password of at least 12 characters above first.'
              : 'Off. Turning it on gives an address that works from anywhere.';
}

async function ask(on) {
  const r = await fetch('/api/public', on === undefined ? undefined : { method: 'POST', body: JSON.stringify({ on }) });
  const out = await r.json();
  if (!r.ok && out.here !== false) throw new Error(out.error);
  return out;
}

export function show() {
  ask().then(draw, e => { $('pub-msg').textContent = e.message; });
}

export function init(toast) {
  $('pub-on').onclick = async () => {
    const on = !!$('pub-on').dataset.on;
    if (on && !confirm('Put J3D on the internet? Anyone who finds the address can try your password, and J3D can run programs on this computer and control your printers.')) return;
    $('pub-on').disabled = true;
    $('pub-msg').textContent = on ? 'Turning on…' : 'Turning off…';
    try { draw(await ask(on)); } catch (e) { $('pub-msg').textContent = e.message; $('pub-on').disabled = false; }
  };
  $('pub-copy').onclick = () => navigator.clipboard.writeText($('pub-copy').dataset.url).then(() => toast('Address copied'), () => toast('Select the address and copy it'));
}
