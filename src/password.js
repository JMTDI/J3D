// Settings → Password: protects J3D from other devices on the network.
const $ = id => document.getElementById(id);

function draw({ on, here }) {
  for (const id of ['pw-new', 'pw-set', 'pw-remove']) $(id).disabled = !here;
  $('pw-remove').hidden = !on;
  $('pw-set').textContent = on ? 'Change password' : 'Set password';
  $('pw-msg').textContent = !here ? `${on ? 'A password is set' : 'No password is set'}. Change it on the computer running J3D.`
    : on ? 'Other devices must sign in. This computer is never asked.'
      : 'No password: other devices on your network can’t use J3D until you set one. Devices on your tailnet can.';
}

async function ask(password) {
  const r = await fetch('/api/password', password === undefined ? undefined : { method: 'POST', body: JSON.stringify({ password }) });
  const out = await r.json();
  if (!r.ok) throw new Error(out.error);
  return out;
}

export function show() {
  $('pw-new').value = '';
  ask().then(draw, e => { $('pw-msg').textContent = e.message; });
}

export function init(toast, changed) {
  const save = async password => {
    try {
      draw(await ask(password));
      changed();
      $('pw-new').value = '';
      toast(password ? 'Password set. Other devices have to sign in' : 'Password removed');
    } catch (e) { $('pw-msg').textContent = e.message; }
  };
  $('pw-set').onclick = () => ($('pw-new').value ? save($('pw-new').value) : ($('pw-msg').textContent = 'Type a password first'));
  $('pw-remove').onclick = () => confirm('Remove the password? Other devices on your network will no longer be able to use J3D.') && save('');
  $('pw-new').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('pw-set').click(); } };
}
