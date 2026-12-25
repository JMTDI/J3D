// Picking a newer installer out of what a J3D computer offers (server/installers.js).
const parts = v => String(v).split('.').map(Number);
export const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// the newest installer for this computer that is newer than `current`, or null. A Linux app running as an AppImage
// gets an AppImage again; an installed one gets a .deb.
export function pick(files, { platform, arch, current, appImage }) {
  const os = { win32: 'win', darwin: 'mac' }[platform] || 'linux';
  const ext = { win: 'exe', mac: 'dmg', linux: appImage ? 'AppImage' : 'deb' }[os];
  return (files || []).filter(f => f.os === os && f.arch === arch && f.name.endsWith('.' + ext) && newer(f.version, current))
    .reduce((best, f) => (!best || newer(f.version, best.version) ? f : best), null);
}
