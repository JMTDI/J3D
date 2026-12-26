// Settings → Two-step sign-in: the authenticator-app code the public address asks for on top of the password.
const $ = id => document.getElementById(id);
let state = null, setup = null;

async function ask(body) {
  const r = await fetch('/api/2fa', body && { method: 'POST', body: JSON.stringify(body) });
  const out = await r.json();
  if (!r.ok) throw new Error(out.error);
  return out;
}

const failed = e => { $('tf-msg').textContent = e.message; };

// `codes`: fresh recovery codes, shown this once
function draw(codes) {
  const { here, on, recovery } = state;
  $('tf-setup').hidden = !setup;
  $('tf-codes').hidden = !codes;
  $('tf-list').textContent = codes?.join('\n') || '';
  $('tf-go').hidden = !here;
  $('tf-go').textContent = setup ? 'Turn on' : on ? 'Set up again' : 'Set up';
  $('tf-off').hidden = !here || !on && !setup;
  $('tf-off').textContent = setup ? 'Cancel' : 'Turn off';
  $('tf-msg').textContent = !here ? `${on ? 'On' : 'Off'}. Change it on the computer running J3D.`
    : setup ? '' : on ? `On: signing in from the public address also takes a code from your authenticator app. ${recovery} recovery code${recovery === 1 ? '' : 's'} left.`
      : 'Off. The public address needs it. At home nothing changes.';
}

export function show() {
  setup = null;
  $('tf-code').value = '';
  ask().then(s => { state = s; draw(); }, failed);
}

export function init(toast, changed) {
  $('tf-go').onclick = async () => {
    try {
      if (!setup) {
        if (state.on && !confirm('Set up again? The current app entry and recovery codes stop working, and devices signed in from outside have to sign in again.')) return;
        ({ setup } = await ask({ action: 'setup' }));
        $('tf-qr').src = setup.qr;
        $('tf-secret').textContent = setup.secret.match(/.{1,4}/g).join(' ');
        draw();
        return $('tf-code').focus();
      }
      const out = await ask({ action: 'confirm', code: $('tf-code').value });
      setup = null;
      state = out;
      $('tf-code').value = '';
      draw(out.codes);
      changed();
      toast('Two-step sign-in is on');
    } catch (e) { failed(e); }
  };
  $('tf-off').onclick = async () => {
    if (setup) { setup = null; return draw(); }
    if (!confirm('Turn off two-step sign-in? The public address is switched off with it.')) return;
    try {
      state = await ask({ action: 'off' });
      draw();
      changed();
    } catch (e) { failed(e); }
  };
  $('tf-code').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('tf-go').click(); } };
  $('tf-copy').onclick = () => navigator.clipboard.writeText($('tf-list').textContent).then(() => toast('Recovery codes copied'), () => toast('Select the codes and copy them'));
}
