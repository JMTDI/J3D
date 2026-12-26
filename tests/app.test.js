// The app in a real (headless) browser: it loads, and the main path from CAD to a plate works.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { ROOT, box, freecadRoot, hasFreecad, sandbox, sleep, waitFor } from './helpers.js';

const browser = process.env.J3D_BROWSER || ['chromium', 'chromium-browser', 'google-chrome', 'brave-browser']
  .find(b => { try { execFileSync(b, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
const skip = (!browser && 'no Chromium-based browser (set J3D_BROWSER)') || (!hasFreecad() && 'FreeCAD is not installed');
process.env.J3D_FREECAD_ROOT = freecadRoot();
const { home, cleanup } = sandbox();
const downloads = join(home, 'Downloads');
mkdirSync(downloads);
const children = [];
let socket;
after(async () => {
  // anything left open would keep the test run from ending
  socket?.close();
  for (const c of children) {
    try { process.kill(-c.pid, 'SIGKILL'); } catch { /* already gone */ }
    c.stdout?.destroy();
    c.stderr?.destroy();
  }
  await sleep(500);
  cleanup();
});

describe('the app', { skip, timeout: 600000 }, () => {
  let run, send, chooser, port;
  const errors = [];

  test('loads without errors', async () => {
    const start = (cmd, args, env) => {
      const c = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(c);
      return c;
    };
    // never the real tailscale of this computer
    const server = start(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '0', '--host', '127.0.0.1'], { J3D_LAN: '', J3D_DOWNLOADS: downloads, J3D_TAILSCALE: '/bin/false' });
    let log = '';
    server.stdout.on('data', d => { log += d; });
    server.stderr.on('data', d => { log += d; });
    port = await waitFor(() => /127\.0\.0\.1:(\d+)/.exec(log.replace(/\x1b\[[0-9;]*m/g, ''))?.[1], 60)
      .catch(e => { throw new Error(`the server did not start: ${log.slice(-600) || e.message}`); });

    const profile = join(home, 'browser');
    const chrome = start(browser, ['--headless=new', '--remote-debugging-port=0', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', `--user-data-dir=${profile}`, 'about:blank']);
    let said = '';
    chrome.stdout.on('data', d => { said += d; });
    chrome.stderr.on('data', d => { said += d; });
    const debug = await waitFor(() => { try { return readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { return null; } }, 60)
      .catch(() => { throw new Error(`the browser did not start: ${said.slice(-800)}`); });
    const page = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${debug}/json/list`)).json()).find(t => t.type === 'page'), 30);
    const ws = socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; });
    const waiting = new Map();
    let id = 0;
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id) waiting.get(m.id)?.(m);
      if (m.method === 'Page.fileChooserOpened') chooser = m.params;
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === 'Runtime.bindingCalled') errors.push(`blocked by the Content-Security-Policy: ${m.params.payload}`);
    };
    send = (method, params = {}) => new Promise(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
    run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.result.value;
    await send('Runtime.enable');
    await send('Page.enable');
    // what the policy blocks throws nothing, so it is collected with the errors
    await send('Runtime.addBinding', { name: 'blocked' });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('securitypolicyviolation', e => window.blocked(e.violatedDirective + ' ' + e.blockedURI))` });
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    // software rendering at full frame rate would take the whole machine
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.requestAnimationFrame = f => setTimeout(() => f(performance.now()), 100);
      window.draws = 0; const draw = WebGL2RenderingContext.prototype.clear; WebGL2RenderingContext.prototype.clear = function (...a) { window.draws++; return draw.apply(this, a); };` });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
    await waitFor(() => run(`!!window.__fc && window.__fc.state.ready`), 180);
    await run(`document.querySelector('#tabs button[data-ws=cad]').click()`);
    assert.deepEqual(errors, []);
  });

  const tools = () => run(`[...document.querySelectorAll('#fc-toolbar button')].filter(b => b.offsetParent).map(b => b.textContent.trim()).join(' ')`);

  test('the CAD toolbar follows the selection', async () => {
    await run(`document.querySelector('#fc-toolbar [data-add="box"]').click()`);
    await waitFor(async () => /Fillet/.test(await tools()), 60);
    assert.equal(await tools(), 'Box Cylinder More Sketch Hole Shell Text Repeat Fillet Chamfer Check');
    await run(`window.__fc.setSel([])`);
    assert.equal(await tools(), 'Box Cylinder More Sketch Hole Shell Text Repeat Check');
  });

  test('an unnamed part is sent to the plate under its shape and size', async () => {
    await run(`document.getElementById('print').click()`);
    await waitFor(() => run(`document.body.dataset.ws === 'prepare' && document.getElementById('objects').children.length === 1`), 60);
    assert.match(await run(`document.getElementById('objects').textContent`), /Box 20x20x20/);
  });

  test('picking a file imports it, even if memory is cleaned up while the chooser is open', async () => {
    const file = join(home, 'part.stl');
    writeFileSync(file, 'solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 0\nendloop\nendfacet\nendsolid a\n');
    await send('DOM.enable');
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    await run(`document.querySelector('#tabs button[data-ws=lib]').click()`);
    // a real click: only one of those may open a file chooser
    const [x, y] = await run(`(() => { const r = document.querySelector('.lib-file-btn').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    const { backendNodeId } = await waitFor(() => chooser, 10);
    await send('HeapProfiler.collectGarbage');
    await send('DOM.setFileInputFiles', { files: [file], backendNodeId });
    await waitFor(() => run(`/part/.test(document.getElementById('objects').textContent)`), 20);
    assert.equal(await run(`document.body.dataset.ws`), 'prepare');
    assert.deepEqual(errors, []);
  });

  test('what a sliced file says is shown as text, and could not run anyway', async () => {
    // imported names and custom G-code are copied into the G-code the result is read from
    const markup = '<img src=x onerror="window.injected=1">';
    const gcode = [`; estimated printing time (normal mode) = ${markup}`, ';LAYER_CHANGE', ';TYPE:Outer wall', 'G1 X10 Y10 Z0.2', 'G1 X30 Y10 E1', ''].join('\n');
    await run(`window.realFetch = fetch; window.fetch = (u, o) => u === '/api/slice' ? Promise.resolve(new Response(${JSON.stringify(gcode)})) : realFetch(u, o);
      document.querySelector('#tabs button[data-ws=prepare]').click(); document.getElementById('slice').click()`);
    try {
      await waitFor(() => run(`/Time/.test(document.getElementById('stats').textContent)`), 20);
      assert.ok((await run(`document.getElementById('stats').textContent`)).includes(markup));
      assert.equal(await run(`document.querySelectorAll('#stats img').length`), 0);
      assert.deepEqual(errors, []);
      // were markup to get in somewhere else, the page's policy would still not let it run
      await run(`document.body.insertAdjacentHTML('beforeend', '<button id="sneaky" onclick="window.injected=1"></button>'); sneaky.click(); sneaky.remove()`);
      await waitFor(() => errors.length, 10);
      assert.match(errors[0], /Content-Security-Policy: script-src/);
      assert.equal(await run(`window.injected`), undefined);
      errors.length = 0;
    } finally {
      await run(`window.fetch = window.realFetch; document.getElementById('vp-model').click()`);
    }
  });

  test('with a password, the live-reload websocket is closed to other devices', async () => {
    // a raw handshake, as a device that never signed in would send it
    const answer = from => new Promise(done => {
      const socket = connect(Number(port), '127.0.0.1', () => socket.write([
        'GET / HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${Buffer.alloc(16, 1).toString('base64')}`, 'Sec-WebSocket-Protocol: vite-hmr', ...from, '', '',
      ].join('\r\n')));
      let text = '';
      socket.setTimeout(5000, () => socket.destroy());
      socket.on('data', d => { text += d; socket.destroy(); }).on('error', () => {}).on('close', () => done(text.split('\r\n')[0]));
    });
    const password = p => run(`fetch('/api/password', { method: 'POST', body: JSON.stringify({ password: '${p}' }) }).then(r => r.status)`);
    assert.equal(await password('correct horse'), 200);
    try {
      assert.equal(await answer(['X-Forwarded-For: 10.1.1.1']), '');
      assert.match(await answer([]), /101/);
    } finally {
      await password('');
    }
  });

  test('the AI chat builds what it can, asks before running code, and a message can be copied, edited or tried again', async () => {
    const reply = JSON.stringify({ say: 'Made a block.', steps: [{ tool: 'add', args: { kind: 'box', name: 'Block' } }, { tool: 'wobble', args: {} }] });
    const code = "b = doc.addObject('Part::Box', 'ByCode'); b.Placement.Base.x = 30 * len(doc.Objects)";
    const scripted = JSON.stringify({ say: 'Done.', steps: [{ tool: 'exec', args: { code } }] });
    let asked = 0;
    // an AI that always gets a step wrong, and sometimes runs out of room mid-reply
    const ai = createServer((req, res) => {
      let text = '';
      req.on('data', d => { text += d; }).on('end', () => {
        const request = JSON.parse(text || '{}').messages?.findLast(m => m.content.includes('Request:'))?.content;
        if (!request) return res.end('{"data":[]}');
        asked++;
        res.setHeader('Content-Type', 'text/event-stream');
        const content = request.includes('just talk') ? 'I would leave it as it is.' : request.includes('with code') ? scripted : request.includes('cut short') ? reply.slice(0, reply.indexOf('wobble')) : reply;
        setTimeout(() => res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`), request.includes('just talk') ? 700 : 0);
      });
    });
    await new Promise(r => ai.listen(0, '127.0.0.1', r));
    const objects = () => run(`fetch('/api/fc/rpc', { method: 'POST', body: JSON.stringify({ method: 'state', params: {} }) }).then(r => r.json()).then(s => s.objects.length)`);
    const chat = () => run(`[...document.querySelectorAll('.fc-ai-log .fc-msg')].map(m => m.innerText.replace(/\\s+/g, ' '))`);
    const answered = times => waitFor(async () => asked >= times && run(`!document.querySelector('.fc-ai-stop')`), 90);
    const send = text => run(`document.querySelector('.fc-ai-bar input').value = ${JSON.stringify(text)}; document.querySelector('.fc-ai-bar').requestSubmit()`);
    const press = act => run(`document.querySelector('.fc-ai-log [data-act=${act}]').click()`);
    try {
      await run(`fetch('/api/fc/rpc', { method: 'POST', body: JSON.stringify({ method: 'new', params: {} }) }).then(r => r.status)`);
      await run(`document.querySelector('#tabs button[data-ws=cad]').click(); document.getElementById('ai-url').value = 'http://127.0.0.1:${ai.address().port}/v1';
        document.getElementById('ai-model').value = 'stub'; document.getElementById('ask-first').checked = false;
        document.getElementById('model-pick').append(new Option('stub', 'stub')); document.getElementById('model-pick').value = 'stub'; document.querySelector('.fc-ai-fab').click()`);
      await send('make a block');
      await answered(3);
      let [mine, answer] = await chat();
      assert.match(answer, /Made a block.*left out.*Try again/);
      assert.equal(await objects(), 1);

      await press('copy');
      await waitFor(() => run(`/Copied/.test(document.body.innerText)`), 10);
      await press('retry');
      await answered(6);
      assert.equal((await chat()).length, 2);
      assert.equal(await objects(), 1, 'tried again, not built twice');

      await press('edit');
      assert.equal(await run(`document.querySelector('.fc-ai-bar input').value`), 'make a block');
      await send('make it cut short');
      await answered(9);
      [mine, answer] = await chat();
      assert.match(mine, /cut short/);
      assert.match(answer, /1 step .*Try again/);
      assert.equal(await objects(), 1);

      // code from the model is shown, and runs only if allowed
      const shown = () => waitFor(() => run(`document.querySelector('dialog.fc-dlg pre')?.textContent`), 60);
      const choose = label => run(`[...document.querySelectorAll('dialog.fc-dlg button')].find(b => b.textContent === ${JSON.stringify(label)}).click()`);
      await send('make it with code');
      assert.equal(await shown(), code);
      await choose('Don’t run');
      await answered(10);
      assert.match((await chat()).at(-1), /code was not run/);
      assert.equal(await objects(), 1);
      await run(`[...document.querySelectorAll('.fc-ai-log [data-act=retry]')].at(-1).click()`);
      await shown();
      await choose('Run code');
      await answered(11);
      assert.equal(await objects(), 2);

      // an answer in words takes nothing back, not even what was added while the model was still thinking
      await send('just talk');
      await waitFor(() => asked >= 12, 30);
      await run(`window.__fc.call('add', { kind: 'sphere', pos: [150, 150, 0] })`);
      await answered(14);
      assert.equal(await objects(), 3);
      assert.match((await chat()).at(-1), /I would leave it as it is/);
      // and "Undo this" takes back only the AI's edit, while it is the newest
      await send('make it with code');
      await shown();
      await choose('Run code');
      await answered(15);
      assert.equal(await objects(), 4);
      await run(`[...document.querySelectorAll('.fc-ai-log [data-undo]')].at(-1).click()`);
      await waitFor(async () => await objects() === 3, 20);
      assert.deepEqual(errors, []);
    } finally {
      ai.close(); ai.closeAllConnections();
      await run(`document.querySelector('.fc-ai-head [data-a=close]').click(); document.getElementById('ai-url').value = ''; document.querySelector('#tabs button[data-ws=prepare]').click()`);
    }
  });

  // empties the plate and opens a 3MF on it, through the button on the empty plate
  async function openOnEmptyPlate(file) {
    await run(`(() => { window.confirm = () => true; document.getElementById('toast').textContent = ''; document.querySelector('#tabs button[data-ws=prepare]').click(); document.getElementById('vp-model').click();
      const list = document.getElementById('objects');
      while (list.children.length) { list.firstElementChild.click(); document.getElementById('delete').click(); } })()`);
    chooser = null;
    await send('Runtime.evaluate', { expression: `document.getElementById('ob-open3mf').click()`, userGesture: true });
    const { backendNodeId } = await waitFor(() => chooser, 10);
    await send('DOM.setFileInputFiles', { files: [file], backendNodeId });
  }

  // imports a tall block with two regions in it, cuts it, and returns what each half would be sliced with
  async function cutWithRegions(regions, axis, at) {
    const { build3mf } = await import('../server/threemf.js');
    const volume = ([role, size, pos]) => ({ name: role, role, tris: box(size, pos), settings: {} });
    const file = join(home, `regions-${axis}.3mf`);
    writeFileSync(file, build3mf({ bed: { printable_area: ['0x0', '220x0', '220x220', '0x220'], printable_height: '220' }, objects: [{ name: 'tower', volumes: [
      { name: 'tower', tris: box([20, 20, 40], [100, 100, 0]) }, ...regions.map(volume),
    ] }] }));
    await openOnEmptyPlate(file);
    await waitFor(() => run(`document.getElementById('objects').children.length === 3`), 30);
    await run(`[...document.getElementById('objects').children].find(li => /tower/.test(li.textContent)).click(); document.getElementById('cut-open').click()`);
    await run(`(() => { document.querySelector('#cut-axis [data-a=${axis}]').click(); const at = document.getElementById('cut-at'); at.value = ${at}; at.dispatchEvent(new Event('input')); document.getElementById('cut-go').click(); })()`);
    await waitFor(() => run(`/Cut into two parts/.test(document.getElementById('toast').textContent)`), 60);
    return run(`import('/src/orca.js').then(m => { const { plate, orphans } = m.buildPlate();
      return { orphans, parts: Object.fromEntries(plate.objects.map(o => [o.name, o.volumes.map(v => v.role).sort().join()])) }; })`);
  }

  test('cutting a part takes its regions with the halves', async () => {
    // a blocker across the cut goes to both halves, a modifier above it to the top one
    assert.deepEqual(await cutWithRegions([['blocker', [10, 10, 10], [105, 105, 15]], ['modifier', [10, 10, 6], [105, 105, 30]]], 'z', 20),
      { orphans: 0, parts: { 'tower bottom': 'blocker,part', 'tower top': 'blocker,modifier,part' } });
    // front to back runs the other way on screen
    assert.deepEqual(await cutWithRegions([['blocker', [10, 4, 10], [105, 101, 15]], ['modifier', [10, 5, 10], [105, 113, 15]]], 'y', 10),
      { orphans: 0, parts: { 'tower front': 'blocker,part', 'tower back': 'modifier,part' } });
    assert.deepEqual(errors, []);
  });

  const count = () => run(`document.getElementById('objects').children.length`);
  const press = (box, label) => run(`[...document.querySelectorAll('${box} button')].find(b => b.textContent === ${JSON.stringify(label)}).click()`);

  test('an imported object stays one object, and its custom G-code is kept only if you say so', async () => {
    const { build3mf } = await import('../server/threemf.js');
    const volume = (name, size, pos) => ({ name, role: 'part', tris: box(size, pos), settings: {} });
    const file = join(home, 'sign.3mf');
    writeFileSync(file, build3mf({ bed: { printable_area: ['0x0', '220x0', '220x220', '0x220'], printable_height: '220' }, events: [{ z: 2, type: 'gcode', gcode: 'M117 hello' }],
      objects: [{ name: 'sign', volumes: [volume('board', [30, 30, 2], [95, 95, 0]), volume('letters', [10, 10, 2], [105, 105, 2])] }] }));
    await openOnEmptyPlate(file);
    await waitFor(() => run(`/M117 hello/.test(document.querySelector('dialog.gcode pre')?.textContent)`), 20);
    await press('dialog.gcode', 'Leave out');
    await waitFor(async () => await count() === 2, 20);
    await run(`document.getElementById('arrange').click()`);
    // one object of two volumes, the raised one still on the other
    assert.deepEqual(await run(`Promise.all([import('/src/orca.js'), import('/src/events.js')]).then(([o, e]) => { const { plate } = o.buildPlate();
      return { objects: plate.objects.length, bottoms: plate.objects[0].volumes.map(v => +Math.min(...v.tris.filter((_, i) => i % 3 === 2)).toFixed(2)), events: e.get().length }; })`),
    { objects: 1, bottoms: [0, 2], events: 0 });
    assert.deepEqual(errors, []);
  });

  test('a file arriving in Downloads is imported only on a click', async () => {
    const before = await count();
    writeFileSync(join(downloads, 'arrived.stl'), 'solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 0\nendloop\nendfacet\nendsolid a\n');
    await waitFor(() => run(`/arrived\\.stl arrived in Downloads/.test(document.getElementById('dl-offers')?.textContent)`), 30);
    await sleep(1000);
    assert.equal(await count(), before);
    await press('#dl-offers', 'Import');
    await waitFor(async () => await count() === before + 1, 20);
    // spread out, not left in the middle of what was there
    assert.equal(await run(`import('/src/orient.js').then(o => o.crowded())`), false);
    assert.deepEqual(errors, []);
  });

  test('shortcuts leave the plate alone while a dialog is open', async () => {
    const before = await count();
    await run(`document.querySelector('#objects li').click(); document.getElementById('chk-dlg').showModal();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true })); document.getElementById('chk-dlg').close()`);
    assert.equal(await count(), before);
  });

  test('a picked profile is saved at once, and a setting deleted elsewhere stays deleted', async () => {
    const picked = await waitFor(() => run(`(() => { const s = document.getElementById('sl-process'), next = [...s.options].find(o => o.value !== s.value)?.value;
      if (next) { s.value = next; s.dispatchEvent(new Event('change')); } return next; })()`), 30);
    // another device has deleted a setting this one still holds from before
    await run(`fetch('/api/prefs', { method: 'POST', body: JSON.stringify({ set: { 'j3d-deleted': '{"j3d-old-note":1}' } }) }).then(r => r.status)`);
    const old = await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('j3d-old-note', 'from before')` });
    await sleep(1000);
    await send('Page.reload');
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: old.result.identifier });
    await sleep(1000);
    await waitFor(() => run(`!!window.__fc && window.__fc.state.ready && document.getElementById('sl-process').value === ${JSON.stringify(picked)}`), 180);
    await sleep(1000);
    assert.equal(await run(`localStorage.getItem('j3d-old-note')`), null);
    assert.equal(await run(`fetch('/api/prefs').then(r => r.json()).then(p => 'j3d-old-note' in p.data)`), false);
    assert.deepEqual(errors, []);
  });

  test('the plate is still there after a reload, and Clear all can be undone', async () => {
    const plate = () => run(`[...document.querySelectorAll('#objects li')].map(l => l.textContent).join()`);
    const tabs = () => run(`document.querySelectorAll('.plate-tab').length`);
    const reload = async () => {
      await send('Page.reload');
      await sleep(1000);
      await waitFor(() => run(`!!window.__fc && window.__fc.state.ready`), 180);
      await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    };
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    const [before, plates] = [await plate(), await tabs()];
    assert.ok(before);
    await sleep(1000);
    await reload();
    // the imported shapes come back too, not just their names
    await waitFor(async () => await plate() === before, 30);
    assert.equal(await tabs(), plates);
    assert.ok(await run(`import('/src/orca.js').then(m => m.buildPlate().plate.objects[0].volumes[0].tris.length > 100)`));
    await run(`window.confirm = () => true; document.getElementById('clear-all').click()`);
    assert.equal(await plate(), '');
    await run(`document.getElementById('undo').click()`);
    assert.equal(await plate(), before);
    // sending from CAD again, after a reload, replaces what was sent before instead of adding a second copy
    const send_ = async () => {
      await run(`document.querySelector('#tabs button[data-ws=cad]').click(); document.getElementById('print').click()`);
      await sleep(1500);
      await waitFor(() => run(`document.body.dataset.ws === 'prepare'`), 60);
      return run(`document.getElementById('objects').children.length`);
    };
    const sent = await send_();
    await sleep(1000);
    await reload();
    await waitFor(async () => (await plate()).split(',').length === sent, 30);
    assert.equal(await send_(), sent);
    assert.deepEqual(errors, []);
  });

  test('a change made just before the page closes is saved', async () => {
    const count = () => run(`document.getElementById('objects').children.length`);
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    for (let round = 0; round < 3; round++) {
      const before = await count();
      // no time for the delayed save
      await run(`document.querySelector('#objects li').click(); document.getElementById('duplicate').click(); setTimeout(() => location.reload())`);
      await sleep(1000);
      await waitFor(() => run(`!!window.__fc && window.__fc.state.ready`), 180);
      await waitFor(async () => await count() === before + 1, 20);
    }
    assert.deepEqual(errors, []);
  });

  test('earlier versions bring back a plate and a CAD document that were cleared', async () => {
    const count = () => run(`document.getElementById('objects').children.length`);
    const restoreNewest = async () => {
      await waitFor(() => run(`!!document.querySelector('dialog.versions li button')`), 20);
      await run(`document.querySelector('dialog.versions li button').click()`);
    };
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    const before = await count();
    // removed one at a time, then gone for good after a reload: undo can't help
    await run(`(async () => { const list = document.getElementById('objects');
      while (list.children.length) { list.firstElementChild.click(); document.getElementById('delete').click(); await new Promise(r => setTimeout(r, 500)); } })()`);
    await sleep(1000);
    await send('Page.reload');
    await sleep(1000);
    await waitFor(() => run(`!!window.__fc && window.__fc.state.ready`), 180);
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    await sleep(1000);
    assert.equal(await count(), 0);
    await run(`document.getElementById('earlier').click()`);
    await restoreNewest();
    await waitFor(async () => await count() === before, 20);

    await run(`document.querySelector('#tabs button[data-ws=cad]').click()`);
    const names = () => run(`window.__fc.state.objects.map(o => o.label).join()`);
    await run(`window.__fc.call('add', { kind: 'sphere', params: { Radius: 5 }, pos: [0, 0, 0] })`);
    const drawn = await names();
    assert.ok(drawn);
    await run(`(async () => { for (const o of [...window.__fc.state.objects]) if (window.__fc.state.objects.some(x => x.name === o.name)) await window.__fc.call('delete', { obj: o.name }); })()`);
    assert.equal(await names(), '');
    await run(`document.querySelector('#load').click()`);
    await waitFor(() => run(`!!document.querySelector('[data-p=versions]')`), 20);
    await run(`document.querySelector('[data-p=versions]').click()`);
    await restoreNewest();
    await waitFor(async () => await names() === drawn, 30);

    // a scene file with as many parts replaces the plate without removing any: it must still be kept
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    await sleep(1000);
    const plate = () => run(`[...document.querySelectorAll('#objects li')].map(l => l.textContent).join()`);
    const mine = await plate();
    const scene = join(home, 'scene.j3d.json');
    writeFileSync(scene, JSON.stringify({ events: [], parts: Array.from({ length: before }, (_, i) => (
      { type: 'box', name: 'loaded', size: [10, 10, 10], position: [i * 15, 5, 0], rotation: [0, 0, 0], scale: [10, 10, 10], color: '#4f9dff' })) }));
    chooser = null;
    await send('Runtime.evaluate', { expression: `document.getElementById('load').click()`, userGesture: true });
    const { backendNodeId } = await waitFor(() => chooser, 10);
    await send('DOM.setFileInputFiles', { files: [scene], backendNodeId });
    await waitFor(async () => /loaded/.test(await plate()), 20);
    await sleep(1000);
    await send('Page.reload');
    await sleep(1000);
    await waitFor(() => run(`!!window.__fc && window.__fc.state.ready`), 180);
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    await waitFor(async () => /loaded/.test(await plate()), 20);
    await run(`document.getElementById('earlier').click()`);
    await restoreNewest();
    await waitFor(async () => await plate() === mine, 20);
    assert.deepEqual(errors, []);
  });

  test('an idle view is not redrawn all the time', async () => {
    await run(`document.querySelector('#tabs button[data-ws=prepare]').click()`);
    await sleep(2000);
    const before = await run(`window.draws`);
    await sleep(3000);
    const idle = await run(`window.draws`) - before;
    // every frame would be about 30 in this time; idle is four a second at most
    assert.ok(idle > 0 && idle <= 15, `${idle} draws in three seconds`);
    assert.deepEqual(errors, []);
  });

  test('another device signs in on the sign-in page, under the same policy', async () => {
    const password = p => run(`fetch('/api/password', { method: 'POST', body: JSON.stringify({ password: '${p}' }) }).then(r => r.status)`);
    assert.equal(await password('correct horse'), 200);
    // from here on the browser looks like a device that came through a proxy
    await send('Network.enable');
    await send('Network.setExtraHTTPHeaders', { headers: { 'X-Forwarded-For': '10.1.1.1' } });
    try {
      await send('Page.reload');
      await sleep(1000);
      await waitFor(() => run(`!!document.querySelector('input[name=password]')`), 30);
      await run(`document.querySelector('input[name=password]').value = 'correct horse'; document.querySelector('form').requestSubmit()`);
      await sleep(1000);
      await waitFor(async () => errors.length || run(`!!window.__fc && window.__fc.state.ready`), 180);
      assert.deepEqual(errors, []);
    } finally {
      await send('Network.setExtraHTTPHeaders', { headers: {} });
      assert.equal(await password(''), 200);
    }
  });

  test('two-step sign-in is set up in Settings, and a visitor from the internet needs the code', async () => {
    const { codeAt } = await import('../server/totp.js');
    const password = p => run(`fetch('/api/password', { method: 'POST', body: JSON.stringify({ password: '${p}' }) }).then(r => r.status)`);
    assert.equal(await password('a long enough password'), 200);
    await run(`document.getElementById('settings').click()`);
    await waitFor(() => run(`document.getElementById('tf-go').offsetParent && document.getElementById('tf-go').textContent === 'Set up'`), 20);
    await run(`{ const p = document.getElementById('pub-provider'); p.value = 'cloudflare'; p.onchange(); }`);
    await waitFor(() => run(`document.getElementById('pub-msg').textContent === 'Set up two-step sign-in above first.'`), 30);
    await run(`document.getElementById('tf-go').click()`);
    const secret = (await waitFor(() => run(`document.getElementById('tf-secret').textContent`), 20)).replace(/ /g, '');
    assert.ok(await run(`document.getElementById('tf-qr').naturalWidth > 100`), 'the QR code shows');
    await run(`document.getElementById('tf-code').value = '${codeAt(secret, Math.floor(Date.now() / 30000))}'; document.getElementById('tf-go').click()`);
    const codes = (await waitFor(() => run(`document.getElementById('tf-list').textContent`), 20)).split('\n');
    assert.equal(codes.length, 10);
    // setting it up keeps the provider it was being set up for
    await waitFor(() => run(`/No account needed/.test(document.getElementById('pub-msg').textContent)`), 30);
    assert.equal(await run(`document.getElementById('pub-provider').value`), 'cloudflare');
    await run(`document.getElementById('settings-dlg').close()`);
    await send('Network.setExtraHTTPHeaders', { headers: { 'Cf-Connecting-Ip': '203.0.113.7' } });
    try {
      await send('Page.reload');
      await sleep(1000);
      await waitFor(() => run(`!!document.querySelector('input[name=code]')`), 30);
      // the password alone is refused
      await run(`document.querySelector('input[name=password]').value = 'a long enough password'; document.querySelector('input[name=code]').value = '111111x'; document.querySelector('form').requestSubmit()`);
      await waitFor(() => run(`/Wrong password or code/.test(document.querySelector('p').textContent)`), 20);
      await run(`document.querySelector('input[name=code]').value = '${codes[0]}'; document.querySelector('form').requestSubmit()`);
      await sleep(1000);
      await waitFor(async () => errors.length || run(`!!window.__fc && window.__fc.state.ready`), 180);
      // the refused attempt is logged by the browser as a failed request, not an exception
      assert.deepEqual(errors, []);
    } finally {
      await send('Network.setExtraHTTPHeaders', { headers: {} });
      await run(`fetch('/api/2fa', { method: 'POST', body: JSON.stringify({ action: 'off' }) }).then(r => r.status)`);
      assert.equal(await password(''), 200);
    }
  });
});
