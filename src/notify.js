// Browser notifications for printer events, while the app is open. Chosen per device, so not a synced setting.
import { api } from './printlog.js';

const KEY = 'monitor-notify';
let timer = 0, since = -1;

export const supported = () => 'Notification' in window && window.isSecureContext;
export const enabled = () => supported() && localStorage.getItem(KEY) === '1' && Notification.permission === 'granted';

async function ask() {
  try {
    const r = await api('monitor/events?since=' + since);
    if (since >= 0) {
      for (const e of r.events) {
        // some phones only allow notifications from an installed service worker
        try { new Notification(`${e.printer}: ${e.status}`, { body: e.file, tag: 'j3d-print-' + e.seq }); } catch { /* not supported here */ }
      }
    }
    since = r.seq;
  } catch { /* the server is restarting or away */ }
}

export function start() {
  clearInterval(timer);
  since = -1;
  if (!enabled()) return;
  ask();
  timer = setInterval(ask, 10000);
}

export async function enable(on) {
  if (on) {
    if (await Notification.requestPermission() !== 'granted') throw new Error('The browser blocked notifications for J3D');
    localStorage.setItem(KEY, '1');
  } else localStorage.removeItem(KEY);
  start();
}
