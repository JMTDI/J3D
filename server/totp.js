// The second factor for the public address: the time-based codes authenticator apps make (TOTP, RFC 6238), and
// single-use recovery codes for when the app is lost.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import qrcode from 'qrcode-generator';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30000;

export function base32(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0x1fff;
    for (bits += 8; bits >= 5; bits -= 5) out += BASE32[(value >>> (bits - 5)) & 31];
  }
  return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

function unbase32(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const c of text) {
    value = ((value << 5) | BASE32.indexOf(c)) & 0x1fff;
    bits += 5;
    if (bits >= 8) out.push((value >>> (bits -= 8)) & 255);
  }
  return Buffer.from(out);
}

export const newSecret = () => base32(randomBytes(20));

export function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', unbase32(secret)).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

// the time step `code` belongs to (now, or one either side for a clock that is a little off) if it is later than
// `after`, so that a code works once; else null
export function match(secret, code, after = -1, time = Date.now()) {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(time / STEP);
  return [now, now - 1, now + 1].find(step => step > after && timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) ?? null;
}

// what an authenticator app scans to add J3D
export const setupUri = (secret, computer) => `otpauth://totp/J3D:${encodeURIComponent(computer)}?secret=${secret}&issuer=J3D`;

export function qrImage(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createDataURL(5, 20);
}

// without letters and digits that look alike
const SAFE = 'abcdefghjkmnpqrstvwxyz23456789';
export const newRecoveryCodes = () => Array.from({ length: 10 }, () => {
  const code = Array.from({ length: 10 }, () => SAFE[randomInt(SAFE.length)]).join('');
  return `${code.slice(0, 5)}-${code.slice(5)}`;
});
// only hashes are kept; how a code is typed (capitals, spaces, the dash) doesn't matter
export const recoveryHash = code => createHash('sha256').update(String(code).toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex');
