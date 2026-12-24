// Finding J3D on this computer and on the home network.
import { networkInterfaces } from 'node:os';

export const PORT = 6978;

// what a J3D server says about itself, or null if that address isn't one
export async function hello(url, ms = 1500) {
  try {
    const found = await (await fetch(url + '/api/hello', { signal: AbortSignal.timeout(ms), redirect: 'error' })).json();
    return found?.app === 'j3d' ? { url, name: String(found.name || '').slice(0, 60), password: !!found.password } : null;
  } catch { return null; }
}

// this computer's home-network addresses (not Docker's or a virtual machine's own networks)
export const addresses = () => Object.entries(networkInterfaces()).filter(([n]) => !/^(docker|br-|veth|virbr|vmnet|vboxnet)/i.test(n))
  .flatMap(([, list]) => list).filter(i => i.family === 'IPv4' && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address)).map(i => i.address);

// Asks every address on the same subnets (/24) for a J3D.
export async function discover(port = PORT, own = addresses()) {
  const targets = [...new Set(own.flatMap(a => Array.from({ length: 254 }, (_, i) => a.replace(/\d+$/, String(i + 1)))))].filter(a => !own.includes(a));
  const found = [];
  let next = 0;
  await Promise.all(Array.from({ length: 64 }, async () => {
    while (next < targets.length) {
      const one = await hello(`http://${targets[next++]}:${port}`, 900);
      if (one) found.push(one);
    }
  }));
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

// what someone types ("192.168.1.20", "pc.local:6978", a full URL) as an origin, or null
export function normalize(text) {
  let t = String(text || '').trim();
  if (!t) return null;
  const typed = /^[a-z][a-z\d+.-]*:\/\//i.test(t);
  if (!typed) t = 'http://' + t;
  try {
    const u = new URL(t);
    if (!/^https?:$/.test(u.protocol) || !u.hostname) return null;
    // an https address (Tailscale) keeps its normal port
    if (!u.port && u.protocol === 'http:') u.port = String(PORT);
    return u.origin;
  } catch { return null; }
}
