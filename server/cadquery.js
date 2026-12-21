// CadQuery engine: a Python venv (created on demand with pip) that runs restricted CadQuery scripts to STEP.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const VENV = join(homedir(), '.cache', 'j3d', 'venv');
const py = () => process.env.J3D_CADQUERY_PYTHON || join(VENV, 'bin', 'python');

let install = null; // { lines, done, error }

const run = (cmd, args, timeout = 120000) => new Promise(ok => execFile(cmd, args, { timeout, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
  ok({ ok: !err, out: String(stdout).trim(), err: String(stderr || err?.message || '').trim() })));

let known; // cached import check
export async function cadqueryStatus() {
  if (install && !install.done) return { state: 'installing', progress: install.lines.slice(-3) };
  if (known === undefined && existsSync(py())) known = (await run(py(), ['-c', 'import cadquery'], 60000)).ok;
  if (known) return { state: 'ready' };
  return { state: 'missing', error: install?.error };
}

export function installCadquery() {
  if (install && !install.done) return;
  known = undefined;
  install = { lines: [], done: false };
  const log = d => { install.lines.push(...String(d).split('\n').filter(Boolean)); install.lines = install.lines.slice(-30); };
  const sh = (cmd, args) => new Promise(ok => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', log); p.stderr.on('data', log);
    p.on('error', e => { log(e.message); ok(1); });
    p.on('close', ok);
  });
  (async () => {
    await mkdir(join(homedir(), '.cache', 'j3d'), { recursive: true });
    if (!existsSync(py()) && await sh(process.env.J3D_PYTHON || 'python3', ['-m', 'venv', VENV])) throw new Error('could not create a Python venv (is python3-venv installed?)');
    if (await sh(py(), ['-m', 'pip', 'install', '--upgrade', 'cadquery'])) throw new Error('pip install cadquery failed: ' + install.lines.slice(-2).join(' '));
  })().catch(e => { install.error = e.message; }).finally(() => { install.done = true; });
}

// Runs one script; `dir` receives the STEP file at `outName`.
export async function runCadquery(source, dir, outName) {
  if (!existsSync(py())) throw new Error('CadQuery is not installed (Model panel → Install CadQuery)');
  const script = join(dir, outName.replace(/\.step$/, '.cq.py'));
  await writeFile(script, source);
  const r = await run(py(), [join(here, 'cq.py'), script, join(dir, outName)], 180000);
  const line = r.out.split('\n').pop();
  try { return JSON.parse(line); } catch { return { ok: false, error: 'CadQuery produced no result: ' + (r.err.split('\n').pop() || 'unknown error') }; }
}
