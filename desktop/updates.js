// Newer installers from a J3D computer (server/installers.js). That computer is reached over plain http and anything
// could be answering at its address, so nothing it says is taken on trust: every installer comes with a signature
// made when it was built (scripts/sign-installers.mjs), over its name and the hash of its contents.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

// the private half is the J3D_SIGNING_KEY secret of the repository
export const PUBLIC_KEY = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAfW6FbiJkR5COWfRn41zyJdunNLb2pjWBDm3W6khWFmI=
-----END PUBLIC KEY-----
`);

const NAME = /^J3D-(\d+\.\d+\.\d+)-(linux|mac|win)-(x64|x86_64|amd64|arm64)\.(AppImage|deb|dmg|exe)$/;
const LARGEST = 4e9;

// what the signature covers
export const signed = (name, sha512) => Buffer.from(`j3d-installer\n${name}\n${sha512}`);

export function genuine({ name, sha512, signature }, key = PUBLIC_KEY) {
  if (!NAME.test(name) || !/^[0-9a-f]{128}$/.test(sha512) || typeof signature !== 'string') return false;
  try { return verify(null, signed(name, sha512), key, Buffer.from(signature, 'base64')); } catch { return false; }
}

const parts = v => String(v).split('.').map(Number);
export const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// the newest genuine installer for this computer that is newer than `current`, or null. Version and system are read
// from the signed name. A Linux app running as an AppImage gets an AppImage again; an installed one gets a .deb.
export function pick(files, { platform, arch, current, appImage, key }) {
  const os = { win32: 'win', darwin: 'mac' }[platform] || 'linux';
  const ext = { win: 'exe', mac: 'dmg', linux: appImage ? 'AppImage' : 'deb' }[os];
  let best = null;
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || !genuine(file, key)) continue;
    const [, version, forOs, chip, type] = NAME.exec(file.name);
    if (forOs !== os || (chip === 'arm64' ? 'arm64' : 'x64') !== arch || type !== ext || !newer(version, best?.version || current)) continue;
    best = { name: file.name, version, sha512: file.sha512, size: Number(file.size) || 0 };
  }
  return best;
}

// Downloads `found` (from pick) into `folder`, and keeps it only if it is the file that was signed. Returns its path.
export async function fetchInstaller(request, url, found, folder, progress) {
  const res = await request(`${url}/api/installers/${found.name}`);
  if (!res.ok) throw new Error(`the download failed (${res.status})`);
  const path = join(folder, found.name), part = path + '.part', hash = createHash('sha512');
  let bytes = 0;
  try {
    await pipeline(res.body, async function* (chunks) {
      for await (const chunk of chunks) {
        if ((bytes += chunk.length) > LARGEST) throw new Error('the download is far too big');
        hash.update(chunk);
        progress?.(found.size ? Math.min(1, bytes / found.size) : 0);
        yield chunk;
      }
    }, createWriteStream(part));
    if (hash.digest('hex') !== found.sha512) throw new Error('what arrived is not the installer that was signed, so it was deleted');
    await rename(part, path);
    return path;
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}
