// The app in a real (headless) browser: it loads, and the main path from CAD to a plate works.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { ROOT, freecadRoot, hasFreecad, sandbox, sleep, waitFor } from './helpers.js';

const browser = process.env.J3D_BROWSER || ['chromium', 'chromium-browser', 'google-chrome', 'brave-browser']
  .find(b => { try { execFileSync(b, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
const skip = (!browser && 'no Chromium-based browser (set J3D_BROWSER)') || (!hasFreecad() && 'FreeCAD is not installed');
process.env.J3D_FREECAD_ROOT = freecadRoot();
const { home, cleanup } = sandbox();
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
  let run, send, chooser;
  const errors = [];

  test('loads without errors', async () => {
    const start = (cmd, args, env) => {
      const c = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(c);
      return c;
    };
    const server = start(process.execPath, ['node_modules/vite/bin/vite.js', '--port', '0', '--host', '127.0.0.1'], { J3D_LAN: '' });
    let log = '';
    server.stdout.on('data', d => { log += d; });
    server.stderr.on('data', d => { log += d; });
    const port = await waitFor(() => /127\.0\.0\.1:(\d+)/.exec(log.replace(/\x1b\[[0-9;]*m/g, ''))?.[1], 60)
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
    };
    send = (method, params = {}) => new Promise(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
    run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.result.value;
    await send('Runtime.enable');
    await send('Page.enable');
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
});
