// Library workspace: search Thingiverse / MakerWorld / Printables, import a link or a file, and reopen saved FreeCAD projects.
// Models can go to the Prepare plate or into the CAD workspace as a mesh to edit.
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { import3mf } from './orca.js';
import { setWorkspace } from './prepare.js';
import { call, refresh, state as cad, upload } from './fc/rpc.js';
import { pickFile } from './pick.js';
import { ic } from './fc/icons.js';
import { download } from './print.js';
import { strToU8, unzipSync, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { crowded } from './orient.js';
import extManifest from '../extension/manifest.json?raw';
import extContent from '../extension/content.js?raw';

const $ = id => document.getElementById(id);
const NAMES = { printables: 'Printables', makerworld: 'MakerWorld', thingiverse: 'Thingiverse', cults3d: 'Cults3D', myminifactory: 'MyMiniFactory' };
let ctx, seq = 0, page = 1, query = '', tab = 'discover', busy = false, searches = 0, sheetTurn = 0;
let root, watching = false;

const CAD_FILE = /\.(step|stp|iges|igs|brep|fcstd)$/i;
const MODEL_FILE = /\.(stl|obj|3mf|step|stp|iges|igs|brep|fcstd)$/i;
const ZIP_FILE = /\.zip$/i;
const IMPORTABLE = /\.(stl|obj|3mf|step|stp|iges|igs|brep|fcstd|zip)$/i;
export const ACCEPT = '.stl,.obj,.3mf,.step,.stp,.iges,.igs,.brep,.fcstd,.zip';

// Model sites often hand out a ZIP: these are the model files inside it
function unpack(buf) {
  let left = 40, room = 400e6;
  const out = unzipSync(new Uint8Array(buf), { filter: f => MODEL_FILE.test(f.name) && !/(^|\/)(__MACOSX\/|\._)/.test(f.name) && left-- > 0 && (room -= f.originalSize) >= 0 });
  const files = Object.entries(out).map(([path, data]) => ({ name: path.split('/').pop(), buf: data.slice().buffer }));
  if (!files.length) throw new Error('there are no STL, OBJ, 3MF, STEP or FCStd files in that ZIP');
  return files;
}

const tokenHeader = () => {
  const t = $('lib-token').value.trim(), m = $('lib-mwtoken').value.trim(), k = $('lib-mmfkey').value.trim();
  const cu = $('lib-cultsuser').value.trim(), ck = $('lib-cultskey').value.trim();
  const cults = cu && ck && btoa(String.fromCharCode(...new TextEncoder().encode(`${cu}:${ck}`)));
  return { ...(t && { 'X-Thingiverse-Token': t }), ...(m && { 'X-Makerworld-Token': m }), ...(k && { 'X-Myminifactory-Key': k }), ...(cults && { 'X-Cults-Auth': cults }) };
};
async function api(path) {
  const r = await fetch(path, { headers: tokenHeader() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `server answered ${r.status}`);
  return j;
}

// Adds a mesh file's geometry to the scene as a bed-sitting part
export function addGeometry(geo, name, extra) {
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
  Object.assign(m.userData, extra);
  return size;
}

// `extra` goes onto the added mesh's userData
export async function importBuffer(buf, filename, extra) {
  if (ZIP_FILE.test(filename)) {
    for (const f of unpack(buf)) await importBuffer(f.buf, f.name);
    return;
  }
  if (CAD_FILE.test(filename)) {
    ctx.toast(`Converting ${filename}…`, 4000);
    const r = await fetch('/api/fc/mesh?name=' + encodeURIComponent(filename), { method: 'POST', body: buf });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'could not convert that file');
    buf = await r.arrayBuffer();
    filename = filename.replace(CAD_FILE, '.stl');
  }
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
  } else throw new Error(`.${ext} isn't supported. Use STL, OBJ, 3MF, STEP or FCStd`);
  if (!geo.attributes.position?.count) throw new Error('the file has no triangles');
  const size = addGeometry(geo, filename.replace(/\.[^.]+$/, ''), extra);
  ctx.pushHistory();
  const [bx, by, bz] = ctx.cfg().bed;
  if (size.x > bx || size.z > by || size.y > bz) ctx.toast(`Imported, but ${size.x.toFixed(0)}×${size.z.toFixed(0)}×${size.y.toFixed(0)} mm exceeds the build volume. Scale it before printing`, 7000);
  else ctx.toast(`Added ${filename}`, 3000);
  if (extra?.fromCad) spread();
}

// Everything arrives in the middle of the plate, so spread it out if it landed on something.
function spread() { if (crowded()) $('arrange').click(); }

async function fetchFile(url, name) {
  const r = await fetch('/api/library/download?url=' + encodeURIComponent(url), { headers: tokenHeader() });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `download failed (${r.status})`);
  return { name: name || decodeURIComponent(r.headers.get('X-File-Name') || 'model.stl'), buf: await r.arrayBuffer() };
}

const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const msg = (t, bad) => { const m = root.querySelector('.lib-msg'); m.textContent = t || ''; m.classList.toggle('bad', !!bad); m.hidden = !t; };

// set as a property: a quote in the address can't end the url() and add styles of its own
function picture(el, url) {
  if (url) el.querySelector('.lib-thumb').style.backgroundImage = `url(${JSON.stringify(String(url))})`;
}

function card(it) {
  const c = document.createElement('button');
  c.type = 'button'; c.className = 'lib-card';
  c.innerHTML = `<div class="lib-thumb">${it.thumb ? '' : ic('box')}</div>
    <b>${esc(it.name)}</b><span>${esc([it.author, it.likes != null && '♥ ' + it.likes].filter(Boolean).join(' · '))}</span><i class="lib-src">${esc(NAMES[it.provider] || it.provider)}</i>`;
  picture(c, it.thumb);
  c.onclick = () => openModel(it);
  return c;
}

// Edit in CAD: STEP/FCStd and STL files go into the live FreeCAD document
async function toCad(buf, name) {
  if (/\.(obj|3mf)$/i.test(name)) throw new Error('OBJ and 3MF files can\'t be opened in CAD. Use "Add to plate".');
  if (await upload(new File([buf], name))) setWorkspace('cad');
}

// CAD files open in FreeCAD, where they stay editable. Meshes go on the plate, unless you're already in CAD.
// Returns true when something was put on the plate.
async function importAny(buf, name) {
  if (ZIP_FILE.test(name)) {
    let plate = false;
    for (const f of unpack(buf)) plate = await importAny(f.buf, f.name) || plate;
    return plate;
  }
  const inCad = document.body.dataset.ws === 'cad';
  if (CAD_FILE.test(name) || (inCad && /\.stl$/i.test(name))) { await toCad(buf, name); return false; }
  await importBuffer(buf, name);
  return true;
}

// A file turning up in Downloads isn't a request to load it (a website can save one there unasked), so each one is
// asked about and only imported on a click. Taking it hands it out once, so other tabs stop offering it.
const offers = new Map(); // id -> { name, ignore }
const takeDownload = id => fetch(`/api/downloads/take?id=${encodeURIComponent(id)}`, { method: 'POST' });

function offer(id, name) {
  // the server repeats what is still waiting each time the connection comes back
  if (offers.has(id)) return;
  // a file saved again replaces the earlier question about it
  for (const o of offers.values()) if (o.name === name) o.ignore();
  let box = $('dl-offers');
  if (!box) document.body.append(box = Object.assign(document.createElement('div'), { id: 'dl-offers' }));
  const card = document.createElement('div');
  const drop = () => { offers.delete(id); card.remove(); };
  const ignore = () => { drop(); takeDownload(id).then(r => r.body?.cancel()).catch(() => {}); };
  const get = async () => {
    drop();
    try {
      const r = await takeDownload(id);
      if (r.status === 404) return ctx.toast(`${name} isn't waiting any more (imported elsewhere, or over an hour old)`, 6000);
      if (!r.ok) throw new Error('it could not be read from Downloads');
      await importFiles([new File([await r.arrayBuffer()], name)]);
    } catch (e) { ctx.toast(`Import ${name}: ${e.message}`, 6000); }
  };
  const button = (textContent, className, onclick) => Object.assign(document.createElement('button'), { type: 'button', textContent, className, onclick });
  card.append(Object.assign(document.createElement('span'), { textContent: `${name} arrived in Downloads: import?` }),
    button('Import', 'primary', get), button('Ignore', '', ignore));
  offers.set(id, { name, ignore });
  box.append(card);
}

function watchDownloads() {
  if (!('EventSource' in window)) return;
  const es = new EventSource('/api/downloads/events');
  es.onopen = () => { watching = true; };
  es.onerror = () => { watching = false; };
  es.addEventListener('ready', e => { const { id, name } = JSON.parse(e.data); offer(id, name); });
}

// Files picked or dropped by hand
export async function importFiles(files) {
  // no need to keep asking about one that was just picked by hand
  for (const o of offers.values()) if (files.some(f => f.name === o.name)) o.ignore();
  let added = false;
  for (const f of files) {
    try { added = await importAny(await f.arrayBuffer(), f.name) || added; } catch (e) { ctx.toast(`Import ${f.name}: ${e.message}`, 6000); }
  }
  if (!added) return;
  spread();
  // show what arrived
  setWorkspace('prepare');
}

// A pasted model page link (not a file link) opens that model's file list
function modelPage(u) {
  const cults = /^https?:\/\/(?:www\.)?cults3d\.com\/[a-z]{2}\/[^/]+\/[^/]+\/([^/?#]+)/i.exec(u);
  // Cults3D's page addresses are translated, so the pasted one is kept
  if (cults) return { provider: 'cults3d', id: cults[1], name: cults[1].replace(/-/g, ' '), url: u.split(/[?#]/)[0] };
  for (const [provider, re, url] of [
    ['printables', /^https?:\/\/(?:www\.)?printables\.com\/(?:[a-z]{2}\/)?model\/(\d+)(?:-([\w-]+))?/i, 'https://www.printables.com/model/'],
    ['thingiverse', /^https?:\/\/(?:www\.)?thingiverse\.com\/thing:(\d+)/i, 'https://www.thingiverse.com/thing:'],
    ['makerworld', /^https?:\/\/(?:www\.)?makerworld\.com\/(?:[a-z]{2}\/)?models\/(\d+)(?:-([\w-]+))?/i, 'https://makerworld.com/en/models/'],
  ]) {
    const m = u.match(re);
    if (m) return { provider, id: m[1], name: m[2]?.replace(/-/g, ' ') || 'Model ' + m[1], url: url + m[1] };
  }
  return null;
}

// The site's own page in a small window: any login or human check happens there, and the watcher picks up the saved file.
function openSite(it) {
  if (!/^https?:\/\//i.test(it.url)) return ctx.toast('No page link for this model', 4000);
  const url = it.provider === 'printables' || it.provider === 'thingiverse' ? it.url.replace(/\/?$/, '/files') : it.url;
  // #j3d tells the add-on in extension/ to show its "Download to J3D" bar
  window.open(url.split('#')[0] + '#j3d', '_blank', 'popup,noopener,width=1100,height=820');
}

// Bottom button of a model sheet: fetches every file when the site allows it, otherwise opens the site to download there
function downloadBar(it, list, manual, close) {
  const bar = document.createElement('div');
  bar.className = 'lib-dl';
  const label = manual ? `Download on ${NAMES[it.provider] || it.provider}` : list.length > 1 ? `Download all ${list.length} files` : 'Download';
  const b = Object.assign(document.createElement('button'), { type: 'button', className: 'primary' });
  b.innerHTML = `${ic('download')}<span>${esc(label)}</span>`;
  b.onclick = manual ? () => openSite(it) : async () => {
    b.disabled = true;
    let failed = 0, added = false;
    for (const [i, f] of list.entries()) {
      b.lastChild.textContent = `Downloading ${i + 1} of ${list.length}…`;
      try { const { name, buf } = await fetchFile(f.url, f.name); added = await importAny(buf, name) || added; }
      catch (e) { failed++; ctx.toast(`${f.name}: ${e.message}`, 6000); }
    }
    if (added) spread();
    b.disabled = false; b.lastChild.textContent = label;
    if (!failed) close();
  };
  bar.append(b);
  return bar;
}

async function openModel(it) {
  const sheet = root.querySelector('.lib-sheet'), turn = ++sheetTurn;
  sheet.hidden = false;
  sheet.innerHTML = '<div class="lib-sheet-in"><p class="lib-hint">Loading files…</p></div>';
  const close = () => { if (turn === sheetTurn) sheet.hidden = true; };
  sheet.onclick = e => { if (e.target === sheet) close(); };
  try {
    // Cults3D never gives apps the files, so there is nothing to ask for
    const cults = it.provider === 'cults3d';
    const list = cults ? [] : await api(`/api/library/files?provider=${it.provider}&id=${encodeURIComponent(it.id)}`);
    // another model was opened while this one loaded
    if (turn !== sheetTurn) return;
    const inner = document.createElement('div');
    inner.className = 'lib-sheet-in';
    inner.innerHTML = `<div class="lib-sheet-head"><div class="lib-thumb big"></div>
      <div><h3>${esc(it.name)}</h3><p class="lib-hint">${esc([it.author, it.provider].filter(Boolean).join(' · '))}</p>
      <a href="${esc(/^https?:\/\//i.test(it.url) ? it.url : '#')}" target="_blank" rel="noopener">View on ${esc(NAMES[it.provider] || it.provider)}</a><p class="lib-hint">Check the licence before printing or sharing.</p></div>
      <button type="button" class="lib-x" title="Close">${ic('x')}</button></div>`;
    picture(inner, it.thumb);
    inner.querySelector('.lib-x').onclick = close;
    const manual = !list.length || list.some(f => f.manual);
    if (cults || list.some(f => f.manual)) {
      const why = cults ? 'Cults3D doesn’t let apps download files.' : it.provider === 'printables' ? 'Printables asks for a human check before downloading.' : it.provider === 'makerworld' ? 'MakerWorld needs you to be logged in (add your token in Settings → Model library).' : 'This site needs you to download in your browser.';
      const how = watching ? ' Tap Download below and save the files there: J3D asks to import them, ZIPs included. Or ' : ' Tap Download below and save the files there, then ';
      const note = Object.assign(document.createElement('p'), { className: 'lib-note', textContent: why + how });
      const b = Object.assign(document.createElement('button'), { type: 'button', className: 'primary', textContent: 'Import downloaded files' });
      b.onclick = () => pickFile(ACCEPT, async files => { close(); await importFiles(files); }, true);
      note.append(b);
      inner.append(note);
    }
    if (!list.length && !cults) inner.append(Object.assign(document.createElement('p'), { className: 'lib-note', textContent: 'No STL, 3MF, OBJ, STEP or FCStd files were found for this model.' }));
    for (const f of list) {
      const row = document.createElement('div');
      row.className = 'lib-file';
      row.innerHTML = `<span>${esc(f.name)}${f.size ? ` <em>${(f.size / 1048576).toFixed(1)} MB</em>` : ''}</span>`;
      if (f.manual) { row.insertAdjacentHTML('beforeend', '<em>download in browser</em>'); inner.append(row); continue; }
      for (const [label, kind] of [['Edit in CAD', 'cad'], ['Add to plate', 'plate'], ['Add & slice', 'prep']]) {
        if (kind === 'cad' && /\.(obj|3mf)$/i.test(f.name)) continue;
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label; b.className = kind === 'prep' ? 'primary' : '';
        b.onclick = async () => {
          b.disabled = true; b.textContent = 'Downloading…';
          try {
            const { name, buf } = await fetchFile(f.url, f.name);
            if (kind === 'cad') await toCad(buf, name);
            else { await importBuffer(buf, name); spread(); if (kind === 'prep') setWorkspace('prepare'); }
            close();
          } catch (e) { ctx.toast(e.message, 6000); } finally { b.disabled = false; b.textContent = label; }
        };
        row.append(b);
      }
      inner.append(row);
    }
    inner.append(downloadBar(it, list, manual, close));
    sheet.replaceChildren(inner);
  } catch (e) {
    if (turn !== sheetTurn) return;
    sheet.innerHTML = `<div class="lib-sheet-in"><p class="lib-note bad">${esc(e.message)}</p><button type="button" class="lib-x2">Close</button></div>`;
    sheet.querySelector('.lib-x2').onclick = close;
  }
}

async function run(more) {
  const q = more ? query : root.querySelector('.lib-q').value.trim();
  // "Load more" waits its turn; a new search replaces whatever is still loading
  if (!q || (more && busy)) return;
  const linked = !more && modelPage(q);
  if (linked) return openModel(linked);
  const turn = ++searches;
  busy = true;
  query = q; page = more ? page + 1 : 1;
  const grid = root.querySelector('.lib-grid');
  if (!more) grid.replaceChildren();
  msg('Searching…');
  try {
    const { items, errors, skipped } = await api(`/api/library/search?provider=${root.querySelector('.lib-prov .on').dataset.p}&q=${encodeURIComponent(q)}&page=${page}`);
    if (turn !== searches) return;
    for (const it of items) grid.append(card(it));
    const notes = [];
    if (!items.length) notes.push(more ? 'No more results.' : 'No results. Try different words.');
    for (const e of errors) notes.push(`${NAMES[e.provider] || e.provider}: ${e.error}`);
    if (skipped.length && !more) notes.push(`Skipped ${skipped.map(p => NAMES[p] || p).join(' and ')} (add a key in Settings → Model library to include ${skipped.length > 1 ? 'them' : 'it'}).`);
    msg(notes.join(' · '), errors.length && !items.length);
    root.querySelector('.lib-more').hidden = !items.length;
  } catch (e) { if (turn === searches) msg(e.message, true); } finally { if (turn === searches) busy = false; }
}

async function showProjects() {
  const box = root.querySelector('.lib-projects');
  box.innerHTML = '<p class="lib-hint">Loading…</p>';
  try {
    const r = await call('projects');
    box.innerHTML = r.projects.length
      ? r.projects.map(p => `<button type="button" class="lib-proj" data-open="${esc(p.name)}">${ic('folder')}<b>${esc(p.name)}</b><span>${new Date(p.mtime).toLocaleString()}</span></button>`).join('')
      : `<p class="lib-hint">No saved projects yet. Save one from the CAD tab and it will show up here. They live in <code>${esc(r.dir)}</code> on the computer running J3D.</p>`;
  } catch (e) { box.innerHTML = `<p class="lib-note bad">${esc(e.message)}</p>`; }
}

function setTab(t) {
  tab = t;
  root.querySelectorAll('.lib-tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  root.querySelector('.lib-discover').hidden = t !== 'discover';
  root.querySelector('.lib-projects').hidden = t !== 'projects';
  if (t === 'projects') showProjects();
}

function build() {
  root.innerHTML = `<div class="lib-top">
      <div class="lib-tabs"><button type="button" data-t="discover" class="on">${ic('search')}Discover</button><button type="button" data-t="projects">${ic('folder')}My projects</button></div>
      <div class="lib-actions"><button type="button" class="lib-file-btn">${ic('upload')}Import file</button></div>
    </div>
    <div class="lib-body">
      <div class="lib-discover">
        <form class="lib-search">
          <div class="lib-prov"><button type="button" data-p="all" class="on">All sites</button><button type="button" data-p="printables">Printables</button><button type="button" data-p="makerworld">MakerWorld</button><button type="button" data-p="thingiverse">Thingiverse</button><button type="button" data-p="cults3d">Cults3D</button><button type="button" data-p="myminifactory">MyMiniFactory</button></div>
          <div class="lib-qrow"><span>${ic('search')}</span><input class="lib-q" type="search" enterkeyhint="search" placeholder="Search models: phone stand, gear, hinge…" autocomplete="off" /><button class="primary">Search</button></div>
          <div class="lib-qrow"><span>${ic('link')}</span><input class="lib-url" type="url" placeholder="…or paste a link to an STL / 3MF / STEP / FCStd file" autocomplete="off" /><button type="button" class="lib-url-go">Import link</button></div>
        </form>
        <p class="lib-msg" hidden></p>
        <div class="lib-empty">${ic('box')}<b>Find something to print</b><span>Search a model site, paste a file link, or drop an STL, OBJ, 3MF, STEP, FCStd or ZIP file anywhere on this page.</span></div>
        <div class="lib-grid"></div>
        <div class="lib-morerow"><button type="button" class="lib-more" hidden>Load more</button></div>
        <p class="lib-hint lib-foot">Models belong to their authors. Check each model's licence before printing or sharing it. Thingiverse, Cults3D and MyMiniFactory need a free key and MakerWorld downloads need a login token (Settings → Model library).</p>
      </div>
      <div class="lib-projects" hidden></div>
    </div>
    <div class="lib-sheet" hidden></div>`;
  const q = root.querySelector('.lib-q');
  root.querySelector('.lib-search').onsubmit = e => { e.preventDefault(); root.querySelector('.lib-empty').hidden = true; run(false); };
  root.querySelector('.lib-prov').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    root.querySelectorAll('.lib-prov button').forEach(x => x.classList.toggle('on', x === b));
    localStorage.setItem('j3d-lib-prov', b.dataset.p);
    if (q.value.trim()) root.querySelector('.lib-search').requestSubmit();
  };
  const saved = localStorage.getItem('j3d-lib-prov');
  if (saved && root.querySelector(`.lib-prov [data-p="${saved}"]`)) root.querySelectorAll('.lib-prov button').forEach(x => x.classList.toggle('on', x.dataset.p === saved));
  root.querySelector('.lib-more').onclick = () => run(true);
  root.querySelector('.lib-tabs').onclick = e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.t); };
  root.querySelector('.lib-url-go').onclick = async () => {
    const u = root.querySelector('.lib-url').value.trim(); if (!u) return;
    const linked = modelPage(u);
    if (linked) return openModel(linked);
    msg('Downloading…');
    try { const { name, buf } = await fetchFile(u); if (await importAny(buf, name)) spread(); msg(''); root.querySelector('.lib-url').value = ''; } catch (e) { msg(e.message, true); }
  };
  // Enter in the link field would otherwise submit the search form
  root.querySelector('.lib-url').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); root.querySelector('.lib-url-go').click(); } };
  root.querySelector('.lib-file-btn').onclick = () => pickFile(ACCEPT, importFiles, true);
  root.querySelector('.lib-projects').onclick = async e => {
    const b = e.target.closest('[data-open]'); if (!b) return;
    try {
      await refresh();
      if (cad.objects.length && !confirm(`Open "${b.dataset.open}"? Unsaved changes to the current CAD document are lost.`)) return;
      await call('open', { name: b.dataset.open }); setWorkspace('cad'); ctx.toast('Opened ' + b.dataset.open);
    } catch (er) { ctx.toast(er.message, 6000); }
  };
}

export function init(c) {
  ctx = c;
  root = $('lib');
  build();
  watchDownloads();
  $('ext-download').onclick = () => download(zipSync({ 'j3d-extension': { 'manifest.json': strToU8(extManifest), 'content.js': strToU8(extContent) } }), 'j3d-extension.zip', 'application/zip');
  // dropping a model file anywhere on the page imports it
  const dragging = on => document.body.classList.toggle('dragging', on);
  addEventListener('dragover', e => { e.preventDefault(); dragging([...(e.dataTransfer?.types || [])].includes('Files')); });
  // no related target: the pointer has left the window
  addEventListener('dragleave', e => { if (!e.relatedTarget) dragging(false); });
  addEventListener('drop', async e => {
    dragging(false);
    const files = [...(e.dataTransfer?.files || [])].filter(f => IMPORTABLE.test(f.name));
    if (!files.length) return;
    e.preventDefault();
    await importFiles(files);
  });
  const prev = c.onWorkspace;
  c.onWorkspace = ws => { prev?.(ws); if (ws === 'lib' && tab === 'projects') showProjects(); };
}
