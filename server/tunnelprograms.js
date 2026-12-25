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
const ZROK = 'https://github.com/openziti/zrok/releases/download/v2.0.12/zrok_2.0.12_';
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
  zrok: {
    name: 'zrok2', file: `zrok-2.0.12${exe}`, override: 'J3D_ZROK',
    from: {
      'linux-x64': [`${ZROK}linux_amd64.tar.gz`, '36ef9f8637ca241d50a9af5055e6625cca66dea58ee4b77863ace6638c8e9302'],
      'linux-arm64': [`${ZROK}linux_arm64.tar.gz`, '49f5cce01198f3eeec3b207b0ad24b97b0bffd226957b682df4e2bbdbb669f37'],
      'win32-x64': [`${ZROK}windows_amd64.tar.gz`, '139eb5c3cdadb960fedd45210ce87d7f9cdd60c325a2ce6e253b2e1231d8ab83'],
      'darwin-x64': [`${ZROK}darwin_amd64.tar.gz`, '52f292e814c32546c8a9cfb10599a46530e9e5e0782f117a8389b223924e8d0d'],
      'darwin-arm64': [`${ZROK}darwin_arm64.tar.gz`, '34078522b9149560c51f9e68d3c193fd45ca2b4c572e72e976ccb440aa12cc1a'],
    },
  },
};

const DIR = join(CACHE, 'tunnel');

export const downloaded = kind => !!process.env[PROGRAMS[kind].override] || existsSync(join(DIR, PROGRAMS[kind].file));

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
