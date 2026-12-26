// Requests to addresses that a user, a device or a printer chose (AI model, ntfy, printers). None may go to J3D
// itself: it would take them for this computer's own, and so let another device do what only this computer may.
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const servers = new Set();
export const claim = server => { if (server) servers.add(server); };

async function isSelf(url) {
  const u = new URL(url), port = +u.port || (u.protocol === 'https:' ? 443 : 80);
  if (![...servers].some(s => s.address()?.port === port)) return false;
  const mine = new BlockList();
  mine.addSubnet('127.0.0.0', 8);
  mine.addSubnet('0.0.0.0', 8);
  mine.addAddress('::1', 'ipv6');
  mine.addAddress('::', 'ipv6');
  for (const i of Object.values(networkInterfaces()).flat()) mine.addAddress(i.address.split('%')[0], isIP(i.address) === 4 ? 'ipv4' : 'ipv6');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(a => a.address);
  return addresses.some(a => mine.check(a, isIP(a) === 4 ? 'ipv4' : 'ipv6'));
}

// fetch, with every redirect looked at. Only a GET follows one.
export async function send(url, init = {}) {
  for (let hop = 0; hop < 5; hop++) {
    if (await isSelf(url)) throw new Error('J3D can’t send requests to itself');
    // given a form and a signal that has already run out, fetch also throws past every try and ends the server
    init.signal?.throwIfAborted();
    const r = await fetch(url, { ...init, redirect: 'manual' });
    const to = r.status >= 300 && r.status < 400 && r.headers.get('location');
    if (!to) return r;
    r.body?.cancel().catch(() => {});
    const next = new URL(to, url);
    if (init.method && init.method !== 'GET') throw new Error(`that address redirects to ${next.origin}; use it instead`);
    // the key was meant for the address that was typed, not for wherever that one points
    if (next.origin !== new URL(url).origin) init = { ...init, headers: {} };
    url = next.href;
  }
  throw new Error('that address redirects too many times');
}
