// The tunnel programs J3D downloads when first switched on: official releases, checked against these checksums.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CACHE } from './paths.js';

const CLOUDFLARE = 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/';
// digests from the release index, which zgrok signs (key at https://zgrok.io/security); no build for Intel Macs or ARM Linux
const ZGROK = 'https://downloads.zgrok.io/v0.30.7/zgrok-';
const exe = process.platform === 'win32' ? '.exe' : '';
const target = `${process.platform}-${process.arch}`;

export const PROGRAMS = {
  cloudflare: {
    name: 'cloudflared', file: `cloudflared-2026.12.2${exe}`, override: 'J3D_CLOUDFLARED',
    from: {
      'linux-x64': [`${CLOUDFLARE}cloudflared-linux-amd64`, '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2'],
      'linux-arm64': [`${CLOUDFLARE}cloudflared-linux-arm64`, '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947'],
      'win32-x64': [`${CLOUDFLARE}cloudflared-windows-amd64.exe`, '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264'],
      'darwin-x64': [`${CLOUDFLARE}cloudflared-darwin-amd64.tgz`, 'f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97'],
      'darwin-arm64': [`${CLOUDFLARE}cloudflared-darwin-arm64.tgz`, '9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3'],
    },
  },
  zgrok: {
    name: 'zgrok', file: `zgrok-0.30.7${exe}`, override: 'J3D_ZGROK',
    from: {
      'linux-x64': [`${ZGROK}linux-x64`, 'afff0bbe2b88d68621c3d89d36df73d8ecae5fe83ab33c7d366ae3f405a78157'],
      'win32-x64': [`${ZGROK}windows-x64.exe`, 'f8fe920f1640268a61081d17c7117f0678c0af67c2774db1a75bdc27b19a4dd7'],
      'darwin-arm64': [`${ZGROK}macos-arm64`, '4b288509e37f61d8bf0ce3dc8444a67b5a883b9914bcfdbd0beeb95cb7caba34'],
    },
  },
};

const DIR = join(CACHE, 'tunnel');

export const downloaded = kind => !!process.env[PROGRAMS[kind].override] || existsSync(join(DIR, PROGRAMS[kind].file));
// whether there is one for this kind of computer
export const available = kind => !!(process.env[PROGRAMS[kind].override] || PROGRAMS[kind].from[target]);

// the path of the program, downloading it first if this computer doesn't have it yet
export async function program(kind, { request = fetch, from = PROGRAMS[kind].from[target], dir = DIR } = {}) {
  const { name, file, override } = PROGRAMS[kind];
  if (process.env[override]) return process.env[override];
  const path = join(dir, file);
  if (existsSync(path)) return path;
  if (!from) throw new Error(`there is no ${name} program for this kind of computer`);
  const [url, sha256] = from, part = join(dir, `${kind}.part`), unpacked = join(dir, `${kind}-unpacked`);
  await mkdir(dir, { recursive: true });
  try {
    const res = await request(url);
    if (!res.ok) throw new Error(`the download failed (${res.status})`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
    const hash = createHash('sha256');
    await pipeline(createReadStream(part), hash);
    if (hash.digest('hex') !== sha256) throw new Error('what arrived is not the official program, so it was deleted');
    if (/\.(tgz|tar\.gz)$/.test(url)) {
      await rm(unpacked, { recursive: true, force: true });
      await mkdir(unpacked);
      // Linux, macOS and Windows 10 all come with tar
      await new Promise((ok, no) => execFile('tar', ['-xzf', part, '-C', unpacked], e => (e ? no(e) : ok())));
      await rename(join(unpacked, name + exe), path);
    } else await rename(part, path);
    await chmod(path, 0o755);
    return path;
  } finally {
    await rm(part, { force: true });
    await rm(unpacked, { recursive: true, force: true });
  }
}
