import { randomBytes } from 'crypto';
import { decrypt, encrypt, signWebhook, verifyWebhook } from './crypto';

test('encrypt roundtrip and tamper detection', () => {
  const key = randomBytes(32).toString('base64');
  const enc = encrypt('whsec_abc', key);
  expect(decrypt(enc, key)).toBe('whsec_abc');
  const [iv, tag, body] = enc.split('.');
  expect(() => decrypt([iv, tag, Buffer.from('x').toString('base64') + body].join('.'), key)).toThrow();
});

test('webhook signature verify', () => {
  const h = signWebhook('{"a":1}', 's3cret');
  expect(verifyWebhook('{"a":1}', h, 's3cret')).toBe(true);
  expect(verifyWebhook('{"a":2}', h, 's3cret')).toBe(false);
  expect(verifyWebhook('{"a":1}', h, 'wrong')).toBe(false);
  expect(verifyWebhook('{"a":1}', signWebhook('{"a":1}', 's3cret', 1000), 's3cret')).toBe(false); // stale
  expect(verifyWebhook('{"a":1}', 'garbage', 's3cret')).toBe(false);
});
