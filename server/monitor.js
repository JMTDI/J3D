// Watches Flashforge printers from the server, so alerts work with every browser closed. It only polls while
// something needs it: phone alerts, the AI watcher, an open app that asked for notifications, or a print from J3D
// whose outcome is still unknown.
import { randomBytes } from 'node:crypto';
import { jsonFile } from './jsonfile.js';
import { send } from './outbound.js';
import { readPrefs } from './prefs.js';
import * as history from './history.js';
import * as watcher from './watcher.js';

// hidden browser tabs may only run a timer once a minute, hence the long listener timeout
const INTERVAL = 15000, LISTENER_TTL = 150000, STALE_JOB = 12 * 3600e3;
// whole LAN addresses only, the same rule as the Flashforge proxy in vite.config.js
const LAN_HOST = /^((10|127)(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[\w-]+\.local|localhost)$/;

const config = jsonFile('monitor.json', () => ({ alerts: { on: false, server: 'https://ntfy.sh', topic: '' }, watch: { on: false, minutes: 5, pause: false }, outcomes: true }));
const state = jsonFile('monitor-state.json', () => ({ jobs: {}, last: {}, seq: 0, events: [], sent: null }));

const live = new Map();      // printer id → what the last poll saw
const checks = new Map();    // printer id → last AI check and its picture
const checking = new Set();
const retries = new Set();
let running = false, timer = null, busy = false, poked = false, listenerAt = 0, startedAt = 0;

const hostOf = url => String(url || '').trim().replace(/^https?:\/\//i, '').replace(/[:/].*$/, '');

export async function printers() {
  const { data } = await readPrefs();
  let fleet = [];
  try { fleet = JSON.parse(data['j3d-fleet']).printers || []; } catch { /* no printers saved yet */ }
  // an id like "__proto__" would have the watcher write its notes onto every object there is
  return fleet.filter(p => p?.['pr-type'] === 'flashforge' && p['pr-serial'] && LAN_HOST.test(hostOf(p['pr-url'])) && !(String(p.id) in Object.prototype))
    .map(p => ({ id: String(p.id), name: String(p.name || 'Printer').slice(0, 60), host: hostOf(p['pr-url']), serial: String(p['pr-serial']).trim(), code: String(p['pr-key'] || '').trim() }));
}

async function printerApi(p, what, extra = {}) {
  const r = await fetch(`http://${p.host}:8898/${what}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serialNumber: p.serial, checkCode: p.code, ...extra }),
  });
  const out = await r.json();
  if (out.code !== 0) throw new Error(String(out.message || `error ${out.code}`).slice(0, 120));
  return out;
}

function classify(status) {
  const s = String(status || '').toLowerCase();
  if (/^(printing|building|working|heating|calibrate_doing)$/.test(s)) return 'printing';
  if (/^(pause|paused|pausing)$/.test(s)) return 'paused';
  if (/^(completed|complete|finished)$/.test(s)) return 'finished';
  if (/^(cancel|cancelled|canceled|stopped)$/.test(s)) return 'stopped';
  if (s === 'error') return 'error';
  return /^(ready|idle|standby)$/.test(s) ? 'idle' : 'other';
}

// ---- alerts ----
export async function push({ server, topic }, title, message, urgent = false) {
  const r = await send(server, {
    method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic, title, message, priority: urgent ? 5 : 3, tags: [urgent ? 'warning' : 'printer'] }),
  }).catch(e => { throw new Error('cannot reach the ntfy server: ' + (e.cause?.code || e.message)); });
  if (!r.ok) throw Object.assign(new Error(`the ntfy server answered ${r.status}`), { status: r.status });
}

async function deliver(cfg, title, message, urgent, attempt = 0) {
  const note = error => state.update(s => { s.sent = { at: Date.now(), error }; });
  try {
    await push(cfg.alerts, title, message, urgent);
    await note('');
  } catch (e) {
    await note(e.message);
    // a passing network problem shouldn't lose the alert
    if (attempt < 3 && running && !(e.status >= 400 && e.status < 500 && e.status !== 429)) {
      const t = setTimeout(() => { retries.delete(t); deliver(cfg, title, message, urgent, attempt + 1); }, [10000, 60000, 300000][attempt]);
      retries.add(t);
    }
  }
}

// only the printer's name, the file's name and the status ever leave this computer
async function alert(cfg, p, file, status, urgent = false) {
  await state.update(s => {
    s.events.push({ seq: ++s.seq, at: Date.now(), printer: p.name, file, status });
    s.events.splice(0, s.events.length - 30);
  });
  if (cfg.alerts.on && cfg.alerts.topic) deliver(cfg, `${p.name}: ${status}`, `${p.name} – ${file || 'no file'} – ${status}`, urgent);
}

// ---- one printer, one poll ----
async function step(p, d, cfg) {
  const kind = classify(d.status), file = String(d.printFileName || '').slice(0, 160), progress = +d.printProgress || 0;
  const s = await state.read(), before = JSON.stringify([s.jobs[p.id], s.last[p.id]]), last = s.last[p.id], now = Date.now();
  const active = kind === 'printing' || kind === 'paused';
  let job = s.jobs[p.id], news = null;
  const end = (what, label = what) => {
    delete s.jobs[p.id];
    // hours-old news (the computer was off) is recorded but not sent
    if (now - job.seenAt < STALE_JOB) news = [job.file, label, what === 'error'];
    return history.report(p.id, job.file, what, { progress: job.progress, watched: true });
  };

  if (job && active && file && file !== job.file) { delete s.jobs[p.id]; job = null; }
  if (!job) {
    // a print that is already running is picked up quietly
    if (active && file) job = s.jobs[p.id] = { file, at: now, paused: kind === 'paused', progress, bad: 0, alerted: false, checkAt: now + cfg.watch.minutes * 60e3 };
    else if (kind === 'error' && last && last !== 'error') news = [file, 'error', true];
    else if (kind === 'finished' && file) await history.report(p.id, file, 'finished');
  }
  if (job) {
    if (active) {
      if (kind === 'paused' && !job.paused) {
        if (!job.quietPause) news = [job.file, 'paused'];
        job.quietPause = false;
        job.bad = 0;
      }
      job.paused = kind === 'paused';
      job.progress = progress;
      job.seenAt = now;
      job.idle = 0;
      await history.report(p.id, job.file, 'running', { progress, since: job.at });
    } else if (kind === 'finished') await end('finished');
    else if (kind === 'stopped') await end('stopped');
    else if (kind === 'error') await end('error');
    // "ready" twice in a row: the job is gone. A single one can be a hiccup between states.
    else if (kind === 'idle' && ++job.idle >= 2) await end(job.progress >= 0.99 ? 'finished' : 'stopped');
  } else if (kind === 'idle') await history.idle(p.id);
  if (kind !== 'other') s.last[p.id] = kind;

  // seenAt alone changing is not worth a write every poll, but it must not look hours old after a restart
  const stable = v => JSON.stringify(v, (k, x) => (k === 'seenAt' ? Math.floor(x / 600e3) : x));
  if (stable(JSON.parse(before)) !== stable([s.jobs[p.id] ?? null, s.last[p.id]])) await state.update(() => {});
  if (news) await alert(cfg, p, ...news);

  job = s.jobs[p.id];
  const layered = !+d.targetPrintLayer || +d.printLayer >= 2;
  if (cfg.watch.on && job && kind === 'printing' && String(d.status).toLowerCase() === 'printing' && layered && now >= job.checkAt && !checking.has(p.id)) {
    job.checkAt = now + cfg.watch.minutes * 60e3;
    // not awaited: a slow model must not hold up the alerts
    check(p, d.cameraStreamUrl, job).catch(e => console.warn('[monitor] AI check:', e.message));
  }
}

async function look(p, camera) {
  const out = { at: Date.now(), verdict: 'error', reason: '' };
  try {
    const jpeg = await watcher.grabFrame(camera, p.host);
    checks.set(p.id, { ...out, jpeg, verdict: 'checking' });
    const ai = await watcher.aiSettings();
    if (!ai) throw new Error('Set up an AI model in Settings first.');
    Object.assign(out, await watcher.judge(ai, jpeg), { jpeg });
  } catch (e) { out.reason = e.message; out.jpeg = checks.get(p.id)?.jpeg; }
  checks.set(p.id, out);
  return out;
}

async function check(p, camera, job) {
  checking.add(p.id);
  try {
    const { verdict } = await look(p, camera);
    const s = await state.read();
    const same = () => s.jobs[p.id] === job && !job.paused;
    if (!same()) return;
    if (verdict === 'ok') job.bad = 0;
    else if (verdict === 'bad') job.bad++;
    await state.update(() => {});
    const cfg = await config.read();
    // two bad looks in a row, and only once per print
    if (job.bad < 2 || job.alerted || !cfg.watch.on) return;
    const d = (await printerApi(p, 'detail')).detail;
    if (!same() || classify(d.status) !== 'printing' || String(d.printFileName) !== job.file) return;
    job.alerted = true;
    let status = 'may have failed';
    if (cfg.watch.pause) {
      // the alert below already says it was paused
      job.quietPause = true;
      try {
        await printerApi(p, 'control', { payload: { cmd: 'jobCtl_cmd', args: { jobID: '', action: 'pause' } } });
        status += ', print paused';
      } catch {
        job.quietPause = false;
        status += ', could not pause it';
      }
    }
    await state.update(() => {});
    await alert(cfg, p, job.file, status, true);
  } finally { checking.delete(p.id); }
}

async function poll(p, cfg) {
  const l = live.get(p.id) || { failures: 0 };
  live.set(p.id, l);
  if (l.nextTry > Date.now()) return;
  let d;
  try { d = (await printerApi(p, 'detail')).detail; } catch (e) {
    // asleep or switched off: ask less often, and keep what is known about its print
    l.failures++;
    l.nextTry = Date.now() + Math.min(l.failures, 8) * INTERVAL - 1000;
    l.error = e.cause?.code || e.message;
    l.status = '';
    return;
  }
  Object.assign(l, { failures: 0, nextTry: 0, error: '', status: String(d.status), file: String(d.printFileName || ''), progress: +d.printProgress || 0, at: Date.now() });
  await step(p, d, cfg);
}

// ---- the timer ----
function schedule(ms) {
  clearTimeout(timer);
  timer = running ? setTimeout(tick, ms) : null;
  timer?.unref?.();
}

async function forget() {
  const s = await state.read();
  live.clear();
  if (Object.keys(s.jobs).length || Object.keys(s.last).length) await state.update(d => { d.jobs = {}; d.last = {}; });
}

async function tick() {
  timer = null;
  if (busy) return;
  busy = true;
  let again = true;
  try {
    const cfg = await config.read();
    const all = cfg.alerts.on || cfg.watch.on || Date.now() - listenerAt < LISTENER_TTL;
    const open = cfg.outcomes ? await history.waiting() : new Set();
    if (!all && !open.size) {
      // just after a restart an open app may not have asked again yet: keep what is known until it has had the chance
      if (Date.now() - startedAt > 30000) { again = false; await forget(); }
    }
    else {
      const list = (await printers()).filter(p => all || open.has(p.id));
      for (const id of live.keys()) if (!list.some(p => p.id === id)) live.delete(id);
      await Promise.all(list.map(p => poll(p, cfg).catch(e => console.warn('[monitor]', e.message))));
    }
  } catch (e) { console.warn('[monitor]', e.message); }
  busy = false;
  if (poked) { poked = false; schedule(500); }
  else if (again) schedule(INTERVAL);
}

// something changed that may start or stop the polling
export function wake() {
  if (busy) poked = true;
  else schedule(300);
}

export function start() {
  // a restarted dev server loads this module again: the old copy's timer must not keep running beside this one
  globalThis.__j3dMonitorStop?.();
  globalThis.__j3dMonitorStop = stop;
  running = true;
  startedAt = Date.now();
  schedule(2000);
}

export function stop() {
  running = false;
  clearTimeout(timer);
  timer = null;
  for (const t of retries) clearTimeout(t);
  retries.clear();
}

// ---- for the app ----
export function cleanNtfy({ server, topic }) {
  let u;
  try { u = new URL(String(server || '').trim() || 'https://ntfy.sh'); } catch { throw new Error('The ntfy server must be a web address like https://ntfy.sh'); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.search || u.hash) throw new Error('The ntfy server must be a plain http(s) address');
  const t = String(topic || '').trim();
  if (t && !/^[\w-]{1,64}$/.test(t)) throw new Error('The topic may only contain letters, digits, - and _ (at most 64)');
  return { server: u.href.replace(/\/+$/, ''), topic: t };
}

export async function setConfig(patch) {
  const current = await config.read();
  const alerts = { ...current.alerts, ...patch.alerts }, watch = { ...current.watch, ...patch.watch };
  const next = {
    alerts: { on: !!alerts.on, ...cleanNtfy(alerts) },
    watch: { on: !!watch.on, minutes: Math.min(60, Math.max(1, Math.round(+watch.minutes) || 5)), pause: !!watch.pause },
    outcomes: patch.outcomes === undefined ? current.outcomes : !!patch.outcomes,
  };
  if (next.alerts.on && !next.alerts.topic) throw new Error('Choose a topic first');
  if (next.watch.on && !current.watch.on) {
    const s = await state.read();
    for (const job of Object.values(s.jobs)) Object.assign(job, { bad: 0, checkAt: Date.now() + next.watch.minutes * 60e3 });
  }
  await config.update(d => Object.assign(d, next));
  if (!next.watch.on) checks.clear();
  wake();
}

export async function status() {
  const cfg = await config.read(), s = await state.read(), ai = await watcher.aiSettings();
  return {
    config: cfg,
    suggestedTopic: cfg.alerts.topic || 'j3d-' + randomBytes(12).toString('base64url'),
    ai: ai ? ai.model || 'server default' : '',
    polling: !!timer || busy,
    sent: s.sent,
    events: s.events.slice(-10).reverse(),
    printers: (await printers()).map(p => {
      const l = live.get(p.id), c = checks.get(p.id);
      return {
        id: p.id, name: p.name, status: l?.status || '', file: l?.file || '', error: l?.error || '',
        check: c ? { at: c.at, verdict: c.verdict, reason: c.reason, picture: !!c.jpeg, bad: s.jobs[p.id]?.bad || 0 } : null,
      };
    }),
  };
}

// an open app that wants browser notifications keeps asking; that alone is enough to keep polling
export async function events(since) {
  listenerAt = Date.now();
  if (!timer && !busy) wake();
  const s = await state.read();
  return { seq: s.seq, events: since >= 0 ? s.events.filter(e => e.seq > since) : [] };
}

// "Check now": shows what the model says, without counting towards an alert or a pause
export async function checkNow(id) {
  const p = (await printers()).find(x => x.id === id);
  if (!p) throw new Error('unknown printer');
  if (checking.has(id)) throw new Error('A check is already running');
  checking.add(id);
  try {
    const d = (await printerApi(p, 'detail')).detail;
    const { verdict, reason } = await look(p, d.cameraStreamUrl);
    return { verdict, reason };
  } finally { checking.delete(id); }
}

export const picture = id => checks.get(id)?.jpeg;

export async function testVision() {
  const ai = await watcher.aiSettings();
  if (!ai) throw new Error('Set up an AI model in Settings first.');
  await watcher.proveVision(ai, true);
  return { model: ai.model || 'server default' };
}
