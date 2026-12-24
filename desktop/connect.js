const $ = id => document.getElementById(id);

async function connect(address) {
  $('error').textContent = '';
  $('error').textContent = await window.j3d.connect(address);
}

async function search() {
  $('again').disabled = true;
  $('status').textContent = 'Looking on your network…';
  $('found').replaceChildren();
  const found = await window.j3d.discover();
  for (const f of found) {
    const b = Object.assign(document.createElement('button'), { textContent: f.name || f.url, onclick: () => connect(f.url) });
    b.append(Object.assign(document.createElement('small'), { textContent: f.url + (f.password ? ' · asks for a password' : '') }));
    $('found').append(b);
  }
  $('status').textContent = found.length ? 'Found:' : 'No other J3D found.';
  $('again').disabled = false;
}

document.querySelector('form').onsubmit = e => { e.preventDefault(); connect($('address').value); };
$('again').onclick = search;
search();
