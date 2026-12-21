// Model library: search Thingiverse / Printables, import a link or a local file, and drop the result into the scene.
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { import3mf } from './orca.js';
import { setWorkspace } from './prepare.js';

const $ = id => document.getElementById(id);
let ctx, seq = 0, page = 1, last = null;

const tokenHeader = () => {
  const t = $('lib-token').value.trim(), m = $('lib-mwtoken').value.trim();
  return { ...(t && { 'X-Thingiverse-Token': t }), ...(m && { 'X-Makerworld-Token': m }) };
};
async function api(path) {
  const r = await fetch(path, { headers: tokenHeader() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `server answered ${r.status}`);
  return j;
}

// Adds a mesh file's geometry to the scene as a bed-sitting part
export function addGeometry(geo, name) {
  geo.deleteAttribute('normal'); geo.deleteAttribute('uv');
  const g = geo.index ? geo.toNonIndexed() : geo;
  g.computeBoundingBox();
  const c = g.boundingBox.getCenter(new THREE.Vector3());
  g.translate(-c.x, -c.y, -c.z);
  // STL files are Z-up; the editor is Y-up
  g.rotateX(-Math.PI / 2);
  g.computeBoundingBox();
  const size = g.boundingBox.getSize(new THREE.Vector3());
  g.computeVertexNormals();
  const id = 'lib' + ++seq + '_' + Date.now();
  ctx.cadGeos.set(id, g);
  const m = ctx.addPart({ type: 'mesh', cadId: id, name, position: [0, size.y / 2, 0], color: '#c9ccd1' }, false);
  ctx.restoreLook(m);
  return size;
}

export async function importBuffer(buf, filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  if (ext === '3mf') return import3mf(buf);
  let geo;
  if (ext === 'stl') geo = new STLLoader().parse(buf);
  else if (ext === 'obj') {
    const parts = [];
    new OBJLoader().parse(new TextDecoder().decode(buf)).traverse(o => { if (o.isMesh) parts.push(o.geometry.clone().applyMatrix4(o.matrixWorld)); });
    if (!parts.length) throw new Error('no geometry found in the OBJ');
    geo = parts[0];
    if (parts.length > 1) {
      const pos = parts.flatMap(p => Array.from((p.index ? p.toNonIndexed() : p).attributes.position.array));
      geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    }
  } else throw new Error(`.${ext} isn't supported. Use STL, OBJ or 3MF`);
  if (!geo.attributes.position?.count) throw new Error('the file has no triangles');
  const size = addGeometry(geo, filename.replace(/\.[^.]+$/, ''));
  ctx.pushHistory();
  const [bx, by, bz] = ctx.cfg().bed;
  if (size.x > bx || size.z > by || size.y > bz) ctx.toast(`Imported, but ${size.x.toFixed(0)}×${size.z.toFixed(0)}×${size.y.toFixed(0)} mm exceeds the build volume. Scale it before printing`, 7000);
  else ctx.toast(`Added ${filename}`, 3000);
}

async function fetchAndImport(url, name) {
  const r = await fetch('/api/library/download?url=' + encodeURIComponent(url), { headers: tokenHeader() });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `download failed (${r.status})`);
  const fname = name || decodeURIComponent(r.headers.get('X-File-Name') || 'model.stl');
  await importBuffer(await r.arrayBuffer(), fname);
  return fname;
}

const msg = t => { $('lib-msg').textContent = t || ''; };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };

function card(it) {
  const c = el('div', 'lib-card');
  const img = el('div', 'lib-thumb');
  if (it.thumb) img.style.backgroundImage = `url("${it.thumb}")`;
  c.append(img, el('b', '', it.name), el('span', 'muted', [it.author, it.likes != null && it.likes + ' likes'].filter(Boolean).join(' · ')));
  c.onclick = () => openModel(it);
  return c;
}

async function openModel(it) {
  const box = $('lib-detail'); box.hidden = false; box.replaceChildren(el('p', 'muted', 'Loading files…'));
  try {
    const list = await api(`/api/library/files?provider=${it.provider}&id=${encodeURIComponent(it.id)}`);
    box.replaceChildren();
    const head = el('div', 'lib-head'); head.append(el('b', '', it.name));
    const back = el('button', '', 'Back'); back.onclick = () => { box.hidden = true; }; head.append(back);
    box.append(head);
    const a = el('a', 'muted', 'View on ' + it.provider + ' (check the license before printing or sharing)'); a.href = it.url; a.target = '_blank'; a.rel = 'noopener';
    box.append(a);
    if (list.some(f => f.manual)) box.append(el('p', 'muted', 'This site only allows downloads from its own pages (login or bot check). Download the file there, then drop it onto this page or use "Import file from this device".'));
    if (!list.length) box.append(el('p', 'muted', 'No STL, 3MF or OBJ files were found for this model.'));
    for (const f of list) {
      const row = el('div', 'lib-file');
      row.append(el('span', '', f.name + (f.size ? ` · ${(f.size / 1048576).toFixed(1)} MB` : '')));
      if (f.manual) { row.append(el('span', 'muted', 'download in browser')); box.append(row); continue; }
      for (const [label, prep] of [['Add', false], ['Add & Prepare', true]]) {
        const b = el('button', prep ? 'primary' : '', label);
        b.onclick = async () => {
          b.disabled = true; msg('Downloading…');
          try { await fetchAndImport(f.url, f.name); msg(''); if (prep) { $('lib-dlg').close(); setWorkspace('prepare'); } }
          catch (e) { msg(e.message); } finally { b.disabled = false; }
        };
        row.append(b);
      }
      box.append(row);
    }
  } catch (e) { box.replaceChildren(el('p', 'err', e.message)); }
}

async function run(more) {
  const q = $('lib-q').value.trim();
  if (!q) return;
  page = more ? page + 1 : 1;
  $('lib-detail').hidden = true;
  msg('Searching…');
  try {
    const items = await api(`/api/library/search?provider=${$('lib-provider').value}&q=${encodeURIComponent(q)}&page=${page}`);
    if (!more) $('lib-results').replaceChildren();
    for (const it of items) $('lib-results').append(card(it));
    msg(items.length ? '' : more ? 'No more results.' : 'No results.');
    $('lib-more').hidden = !items.length;
  } catch (e) { msg(e.message); }
}

export function init(c) {
  ctx = c;
  $('lib-open').onclick = () => $('lib-dlg').showModal();
  $('lib-close').onclick = () => $('lib-dlg').close();
  $('lib-go').onclick = () => run(false);
  $('lib-more').onclick = () => run(true);
  $('lib-q').onkeydown = e => { if (e.key === 'Enter') run(false); };
  $('lib-url-go').onclick = async () => {
    const u = $('lib-url').value.trim(); if (!u) return;
    msg('Downloading…');
    try { await fetchAndImport(u); msg(''); $('lib-dlg').close(); } catch (e) { msg(e.message); }
  };
  $('lib-file').onclick = () => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.stl,.obj,.3mf';
    inp.onchange = async () => {
      try { await importBuffer(await inp.files[0].arrayBuffer(), inp.files[0].name); $('lib-dlg').close(); } catch (e) { ctx.toast('Import: ' + e.message, 6000); }
    };
    inp.click();
  };
  // dropping a model file anywhere on the page imports it
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', async e => {
    const f = e.dataTransfer?.files?.[0];
    if (!f || !/\.(stl|obj|3mf)$/i.test(f.name)) return;
    e.preventDefault();
    try { await importBuffer(await f.arrayBuffer(), f.name); } catch (err) { ctx.toast('Import: ' + err.message, 6000); }
  });
}
