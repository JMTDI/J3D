// Settings → Public address: reach J3D from anywhere through Tailscale Funnel, Cloudflare or zgrok.
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const linked = text => esc(text).replace(/https:\/\/[^\s]+[^\s.,:]/g, url => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`);

const ABOUT = {
  tailscale: 'Needs a free Tailscale account and its app on this computer. The address stays the same.',
  cloudflare: 'No account needed. The address is new each time J3D starts.',
  zgrok: 'Needs a free account at https://zgrok.io: make an API key there and paste it once. The address is new each time J3D starts, and at least daily.',
};
// how big the programs J3D downloads are, in MB
const SIZE = { cloudflare: 40, zgrok: 15 };

let last = null, picked = '';

function draw() {
  const s = last, chosen = $('pub-provider').value, provider = s.providers?.[chosen] || {};
  const ready = s.here && s.strong && s.twoStep && provider.installed && (provider.signedIn || chosen === 'zgrok');
  // a key of the user's own zgrok set-up that is refused can be replaced too
  const askKey = chosen === 'zgrok' && provider.installed && (!provider.signedIn || /API key/.test(s.error || ''));
  $('pub-provider').disabled = !s.here || s.on;
  $('pub-token-row').hidden = !(s.here && askKey && !s.on);
  $('pub-on').disabled = !ready && !s.on;
  $('pub-on').textContent = s.on ? 'Turn off' : 'Turn on';
  $('pub-on').dataset.on = s.on ? '' : '1';
  $('pub-copy').hidden = !s.url;
  $('pub-copy').dataset.url = s.url || '';
  const download = provider.downloaded === false ? ` The first time, J3D downloads its program (about ${SIZE[chosen]} MB).` : '';
  $('pub-msg').innerHTML = !s.here ? 'Switched on the computer running J3D.'
    : s.on ? `On: ${linked(s.url)}<br>Anyone who has this address gets your sign-in page, which asks for your password and a code. It stays up while J3D is running.`
      : s.error && s.provider === chosen ? linked(s.error)
        : chosen === 'tailscale' && !provider.installed ? linked('Needs Tailscale, which is free: install it on this computer from https://tailscale.com/download and sign in.')
          : chosen === 'tailscale' && !provider.signedIn ? 'Sign in to Tailscale on this computer first (on Linux: sudo tailscale up).'
            : chosen === 'zgrok' && !provider.installed ? 'zgrok only runs on Linux and Windows PCs and Apple-chip Macs.'
              : !s.strong ? 'Set a password of at least 12 characters above first.'
                : !s.twoStep ? 'Set up two-step sign-in above first.'
                  : linked(ABOUT[chosen]) + download;
}

async function ask(want) {
  const r = await fetch('/api/public', want === undefined ? undefined : { method: 'POST', body: JSON.stringify(want) });
  const out = await r.json();
  if (!r.ok && out.here !== false) throw new Error(out.error);
  return out;
}

const failed = e => { $('pub-msg').textContent = e.message; };

export function show() {
  ask().then(s => {
    last = s;
    // a provider picked in the list stays picked, e.g. while the password or two-step sign-in is set up for it
    const provider = !s.on && picked || s.provider;
    if (provider) $('pub-provider').value = provider;
    draw();
  }, failed);
}

export function init(toast) {
  $('pub-provider').onchange = () => { picked = $('pub-provider').value; if (last) draw(); };
  $('pub-on').onclick = async () => {
    const on = !!$('pub-on').dataset.on, provider = $('pub-provider').value;
    if (on && !confirm('Put J3D on the internet? Anyone who finds the address can try your password, and J3D can run programs on this computer and control your printers.')) return;
    $('pub-on').disabled = true;
    $('pub-msg').textContent = on ? 'Turning on… this can take a minute.' : 'Turning off…';
    try {
      last = await ask({ on, provider, token: $('pub-token').value.trim() });
      $('pub-token').value = '';
      draw();
    } catch (e) { failed(e); $('pub-on').disabled = false; }
  };
  $('pub-copy').onclick = () => navigator.clipboard.writeText($('pub-copy').dataset.url).then(() => toast('Address copied'), () => toast('Select the address and copy it'));
}
