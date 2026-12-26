// Authenticator codes, checked against the reference values of RFC 6238.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { base32, codeAt, match, newRecoveryCodes, newSecret, qrImage, recoveryHash, setupUri } from '../server/totp.js';

const SECRET = base32(Buffer.from('12345678901234567890'));

test('codes are the ones authenticator apps make', () => {
  assert.equal(SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  // the last six digits of the RFC's SHA-1 examples
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']]) {
    assert.equal(codeAt(SECRET, Math.floor(seconds / 30)), code);
  }
});

test('a code works for about a minute either side of now, and only once', () => {
  const time = 1111111109000, step = Math.floor(time / 30000);
  for (const s of [step - 1, step, step + 1]) assert.equal(match(SECRET, codeAt(SECRET, s), -1, time), s);
  for (const s of [step - 2, step + 2]) assert.equal(match(SECRET, codeAt(SECRET, s), -1, time), null);
  assert.equal(match(SECRET, codeAt(SECRET, step), step, time), null, 'used already');
  for (const wrong of ['', '12345', '1234567', 'abcdef', undefined]) assert.equal(match(SECRET, wrong, -1, time), null);
});

test('the setup picture and recovery codes', () => {
  const secret = newSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.match(qrImage(setupUri(secret, 'my pc')), /^data:image\/gif;base64,/);
  assert.equal(setupUri(secret, 'my pc'), `otpauth://totp/J3D:my%20pc?secret=${secret}&issuer=J3D`);
  const codes = newRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  assert.equal(recoveryHash(codes[0].toUpperCase().replace('-', ' ')), recoveryHash(codes[0]));
});
