// Signs the installers in release/ so the desktop app will accept them as updates: writes <installer>.sig beside each.
// CI runs it with the J3D_SIGNING_KEY secret (the private key, PEM).
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { genuine, signed } from '../desktop/updates.js';

if (!process.env.J3D_SIGNING_KEY) throw new Error('J3D_SIGNING_KEY is not set');
const key = createPrivateKey(process.env.J3D_SIGNING_KEY);
const folder = process.argv[2] || 'release';

let count = 0;
for (const name of await readdir(folder)) {
  if (!/^J3D-.*\.(AppImage|deb|dmg|exe)$/.test(name)) continue;
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(join(folder, name))) hash.update(chunk);
  const sha512 = hash.digest('hex'), signature = sign(null, signed(name, sha512), key).toString('base64');
  // a key that doesn't match the one built into the app would ship updates nobody accepts
  if (!genuine({ name, sha512, signature })) throw new Error(`${name}: the signing key does not match the app's public key`);
  await writeFile(join(folder, name + '.sig'), JSON.stringify({ sha512, signature }));
  console.log(`signed ${name}`);
  count++;
}
if (!count) throw new Error(`no installers in ${folder}`);
