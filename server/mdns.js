// Answers mDNS queries for a .local name (default 3d.local) with this machine's LAN addresses, so an iPad can open
// http://3d.local:<port>/ without knowing the IP. Works next to avahi/systemd-resolved; needs no root.
import { networkInterfaces } from 'node:os';
import mdns from 'multicast-dns';

const lanIps = () => Object.values(networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('172.')).map(i => i.address);

export function publish(name = process.env.J3D_HOST || '3d.local') {
  let m;
  try { m = mdns(); } catch (e) { console.warn('  mDNS unavailable:', e.message); return null; }
  const answers = () => lanIps().map(address => ({ name, type: 'A', ttl: 120, flush: true, data: address }));
  m.on('query', q => {
    if (q.questions.some(x => x.name.toLowerCase() === name && (x.type === 'A' || x.type === 'ANY'))) m.respond({ answers: answers() });
  });
  m.on('error', () => {});
  const announce = () => m.respond({ answers: answers() });
  announce(); setTimeout(announce, 1000);
  return { name, close: () => m.destroy() };
}
